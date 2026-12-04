import { Injectable } from '@nestjs/common';
import Stripe from 'stripe';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { EnvService } from '../config/env.service';
import { StripeCircuitBreakerService } from './stripe-circuit-breaker.service';

/**
 * Stripe client. Replaces the Campay aggregator (POC-1) with card +
 * dynamic payment methods via the Payment Element.
 *
 * XAF is a Stripe zero-decimal currency, so `amount` is the integer XAF
 * value with no ×100 conversion — the same `totalXAF`/`netXAF` integers the
 * ledger already uses.
 *
 * The SDK client is built lazily on first use (not in the constructor) so
 * the API still boots in environments without Stripe keys (local dev before
 * keys are pasted, CI). Only an actual payment action requires them.
 */

export interface CreatePaymentIntentRequest {
  amountXAF: number;
  orderId: string;
  orderCode: string;
}

export interface CreatePaymentIntentResponse {
  /** Stripe PaymentIntent id (pi_...). Persisted as Order.paymentReference. */
  paymentIntentId: string;
  /** Client secret the Payment Element uses to confirm the payment. */
  clientSecret: string;
  status: Stripe.PaymentIntent.Status;
}

export interface CreateRefundRequest {
  /** The PaymentIntent to refund (Order.paymentReference). */
  paymentIntentId: string;
  amountXAF: number;
  /** Our order id — echoed into refund metadata for reconciliation. */
  orderId: string;
}

export interface CreateRefundResponse {
  /** Stripe refund id (re_...). Persisted on Order.refundStripeRef. */
  refundId: string;
  status: string;
}

/**
 * Outbound payout to a vendor/rider. Stripe pays out via Connect transfers
 * to a connected account. NOTE: Stripe Connect cannot onboard recipients in
 * Cameroon or pay out to MTN MoMo / Orange Money wallets, so this path is
 * NOT operational for the pilot — it ships behind the `transfersEnabled`
 * kill-switch (off by default). See payout worker + CLAUDE.md.
 */
export interface CreateTransferRequest {
  amountXAF: number;
  /** Stripe connected-account id (acct_...). Vendors/riders don't have one yet. */
  destinationAccountId: string;
  /** Our payout id — echoed into transfer metadata. */
  payoutId: string;
  description: string;
}

export interface CreateTransferResponse {
  /** Stripe transfer id (tr_...). Persisted on *Payout.stripeTransferId. */
  transferId: string;
}

// XAF is zero-decimal in Stripe — amount is the raw integer, no ×100.
const STRIPE_CURRENCY = 'xaf';

@Injectable()
export class StripeService {
  private client: Stripe | null = null;

  // Cache the Stripe balance for 60s — the payout worker checks at most
  // once per tick; we don't want to hammer /v1/balance.
  private balanceXAF: number | null = null;
  private balanceFetchedAt = 0;
  private static readonly BALANCE_TTL_MS = 60_000;

  constructor(
    @InjectPinoLogger(StripeService.name) private readonly logger: PinoLogger,
    private readonly env: EnvService,
    private readonly breaker: StripeCircuitBreakerService,
  ) {}

  /** Lazily build (and memoise) the SDK client. Throws if keys are absent. */
  private getClient(): Stripe {
    if (this.client) return this.client;
    const cfg = this.env.requireStripe();
    // apiVersion intentionally omitted — the installed SDK pins the latest
    // version it was built against, which is what we want. Pinning a literal
    // here only risks drifting from the SDK's typed version union.
    this.client = new Stripe(cfg.secretKey);
    return this.client;
  }

  /** Verify + parse a webhook event from its raw body + signature header. */
  constructWebhookEvent(rawBody: Buffer | string, signature: string): Stripe.Event {
    const cfg = this.env.requireStripe();
    return this.getClient().webhooks.constructEvent(rawBody, signature, cfg.webhookSecret);
  }

  async createPaymentIntent(req: CreatePaymentIntentRequest): Promise<CreatePaymentIntentResponse> {
    return this.breaker.wrap('createPaymentIntent', async () => {
      const intent = await this.getClient().paymentIntents.create({
        amount: req.amountXAF,
        currency: STRIPE_CURRENCY,
        description: `TchopNow ${req.orderCode}`,
        metadata: { orderId: req.orderId, orderCode: req.orderCode },
        // Dynamic payment methods — never pass payment_method_types. Methods
        // are enabled from the Dashboard and surfaced by the Payment Element.
        automatic_payment_methods: { enabled: true },
      });
      if (!intent.client_secret) {
        this.logger.error(
          { event: 'stripe_pi_missing_client_secret', orderId: req.orderId },
          'PaymentIntent created without a client_secret',
        );
        throw new Error('stripe_missing_client_secret');
      }
      return {
        paymentIntentId: intent.id,
        clientSecret: intent.client_secret,
        status: intent.status,
      };
    });
  }

  async createRefund(req: CreateRefundRequest): Promise<CreateRefundResponse> {
    return this.breaker.wrap('createRefund', async () => {
      const refund = await this.getClient().refunds.create({
        payment_intent: req.paymentIntentId,
        amount: req.amountXAF,
        metadata: { orderId: req.orderId },
      });
      return { refundId: refund.id, status: refund.status ?? 'pending' };
    });
  }

  // Outbound payout. NON-OPERATIONAL for Cameroon recipients (see interface
  // doc). Kept so the payout worker compiles + is ready if a Connect-eligible
  // market is added; gated off by `transfersEnabled`.
  async createTransfer(req: CreateTransferRequest): Promise<CreateTransferResponse> {
    return this.breaker.wrap('createTransfer', async () => {
      const transfer = await this.getClient().transfers.create({
        amount: req.amountXAF,
        currency: STRIPE_CURRENCY,
        destination: req.destinationAccountId,
        description: req.description,
        metadata: { payoutId: req.payoutId },
      });
      return { transferId: transfer.id };
    });
  }

  // Available Stripe balance in XAF (integer). Cached 60s.
  async getBalance(opts: { forceRefresh?: boolean } = {}): Promise<number> {
    const now = Date.now();
    if (
      !opts.forceRefresh &&
      this.balanceXAF !== null &&
      now - this.balanceFetchedAt < StripeService.BALANCE_TTL_MS
    ) {
      return this.balanceXAF;
    }
    return this.breaker.wrap('getBalance', async () => {
      const balance = await this.getClient().balance.retrieve();
      const xaf = balance.available
        .filter((b) => b.currency === STRIPE_CURRENCY)
        .reduce((sum, b) => sum + b.amount, 0);
      this.balanceXAF = xaf;
      this.balanceFetchedAt = now;
      return xaf;
    });
  }
}
