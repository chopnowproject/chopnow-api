import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { OrderStatus, PaymentStatus, StripeWebhookEventType } from '@prisma/client';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import type Stripe from 'stripe';
import { EnvService } from '../../infra/config/env.service';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { RedisService } from '../../infra/redis/redis.service';
import { StripeWebhookDedupService } from '../../infra/stripe/stripe-webhook-dedup.service';
import { StripeService } from '../../infra/stripe/stripe.service';
import { DomainEvents } from '../../shared/events/domain-events';

const PAY_LOCK_TTL_SECONDS = 30; // POST /pay re-entry guard

const PAYABLE_STATUSES: ReadonlySet<OrderStatus> = new Set([
  OrderStatus.PENDING,
  // CONFIRMED orders are already paid — never re-pay.
]);

export interface InitiatePaymentResult {
  /** Client secret the Payment Element uses to confirm (pi_..._secret_...). */
  clientSecret: string;
  /** PaymentIntent id (pi_...) — also stored as Order.paymentReference. */
  paymentIntentId: string;
  /** Publishable key for Stripe.js init. Null if not configured server-side. */
  publishableKey: string | null;
}

@Injectable()
export class PaymentsService {
  constructor(
    @InjectPinoLogger(PaymentsService.name) private readonly logger: PinoLogger,
    private readonly prisma: PrismaService,
    private readonly stripe: StripeService,
    private readonly redis: RedisService,
    private readonly events: EventEmitter2,
    private readonly env: EnvService,
    private readonly dedup: StripeWebhookDedupService,
  ) {}

  /**
   * Create (or re-create) a Stripe PaymentIntent for an order and hand the
   * client secret back to the PWA's Payment Element.
   *
   * Pre-conditions:
   *   - Order belongs to the calling user.
   *   - Order.status is PENDING (not yet paid / cancelled / in delivery).
   *   - paymentStatus ∈ {PENDING, FAILED} — allows retry of a failed attempt;
   *     PROCESSING is rejected so a double-submit can't mint two intents.
   */
  async initiatePayment(orderId: string, userId: string): Promise<InitiatePaymentResult> {
    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!order || order.userId !== userId) throw new NotFoundException('order_not_found');
    if (!PAYABLE_STATUSES.has(order.status)) {
      throw new ConflictException({
        code: 'order_not_payable',
        message: 'This order can no longer be paid (already paid, cancelled, or in delivery).',
      });
    }
    if (order.paymentStatus === PaymentStatus.PROCESSING) {
      throw new ConflictException({
        code: 'payment_already_processing',
        message: 'A payment is already in flight for this order.',
      });
    }

    // Re-entry lock — protects against double-click + concurrent requests in
    // the small window before paymentStatus flips to PROCESSING.
    const lockKey = `pay:order:${order.id}`;
    const acquired = await this.redis.setNX(lockKey, '1', PAY_LOCK_TTL_SECONDS);
    if (!acquired) {
      throw new ConflictException({
        code: 'payment_already_processing',
        message: 'A payment is already in flight for this order.',
      });
    }

    try {
      const intent = await this.stripe.createPaymentIntent({
        amountXAF: order.totalXAF,
        orderId: order.id,
        orderCode: order.code,
      });

      await this.prisma.order.update({
        where: { id: order.id },
        data: {
          paymentReference: intent.paymentIntentId,
          paymentStatus: PaymentStatus.PROCESSING,
        },
      });

      return {
        clientSecret: intent.clientSecret,
        paymentIntentId: intent.paymentIntentId,
        publishableKey: this.env.stripe.publishableKey ?? null,
      };
    } catch (err) {
      // Free the lock on failure so the user can retry.
      await this.redis.del(lockKey);
      throw err;
    }
  }

  /**
   * Single entry point for every verified Stripe webhook event (the
   * controller has already checked the signature). Dedups on Stripe's
   * `event.id`, then routes:
   *   - payment_intent.*  → handled inline (collection → order CONFIRMED)
   *   - charge/refund.*   → emitted to the finance module (refund settlement)
   *   - transfer/payout.* → emitted to the finance module (payout settlement)
   */
  async handleStripeEvent(event: Stripe.Event): Promise<{ received: true }> {
    const eventType = classifyEvent(event.type);
    if (!eventType) {
      // Not an event we act on (e.g. account/balance notifications).
      return { received: true };
    }

    const reference = extractObjectId(event);
    const dedup = await this.dedup.markProcessed({
      eventId: event.id,
      eventType,
      reference,
      payload: event as unknown,
    });
    if (!dedup.isFirst) return { received: true };

    let result: string;
    if (eventType === StripeWebhookEventType.PAYMENT) {
      result = await this.handlePaymentIntentEvent(event);
    } else if (eventType === StripeWebhookEventType.REFUND) {
      this.events.emit(DomainEvents.STRIPE_REFUND_EVENT, { event });
      result = 'refund_event_dispatched';
    } else {
      this.events.emit(DomainEvents.STRIPE_TRANSFER_EVENT, { event });
      result = 'transfer_event_dispatched';
    }

    await this.dedup.recordResult({ eventId: event.id, result });
    return { received: true };
  }

  private async handlePaymentIntentEvent(event: Stripe.Event): Promise<string> {
    const pi = event.data.object as Stripe.PaymentIntent;
    const order = await this.prisma.order.findFirst({
      where: {
        OR: [
          { paymentReference: pi.id },
          ...(pi.metadata?.orderId ? [{ id: pi.metadata.orderId }] : []),
        ],
      },
    });
    if (!order) {
      this.logger.warn(
        { event: 'stripe_webhook_unknown_payment_intent', paymentIntentId: pi.id },
        'Stripe PaymentIntent event for unknown order',
      );
      return 'no_match';
    }

    if (event.type === 'payment_intent.succeeded') {
      // Belt + suspenders with OrderPaymentLifecycleService's own status guard.
      this.events.emit(DomainEvents.PAYMENT_SUCCEEDED, {
        orderId: order.id,
        providerReference: pi.id,
      });
      return 'order_paid_event_emitted';
    }

    if (
      event.type === 'payment_intent.payment_failed' ||
      event.type === 'payment_intent.canceled'
    ) {
      if (order.paymentStatus !== PaymentStatus.PAID) {
        await this.prisma.order.update({
          where: { id: order.id },
          data: { paymentStatus: PaymentStatus.FAILED },
        });
        this.events.emit(DomainEvents.PAYMENT_FAILED, { orderId: order.id, reason: event.type });
        return `payment_${event.type}`;
      }
      return 'already_paid_ignored';
    }

    return 'ignored_non_terminal';
  }
}

/** Map a Stripe event type to our coarse dedup bucket, or null to ignore. */
function classifyEvent(type: string): StripeWebhookEventType | null {
  if (type.startsWith('payment_intent.')) return StripeWebhookEventType.PAYMENT;
  if (
    type.startsWith('charge.refund') ||
    type.startsWith('refund.') ||
    type === 'charge.refunded'
  ) {
    return StripeWebhookEventType.REFUND;
  }
  if (type.startsWith('transfer.') || type.startsWith('payout.')) {
    return StripeWebhookEventType.TRANSFER;
  }
  return null;
}

/** The Stripe object id this event concerns (pi_/re_/tr_...). */
function extractObjectId(event: Stripe.Event): string {
  const obj = event.data.object as { id?: string };
  return obj.id ?? event.id;
}
