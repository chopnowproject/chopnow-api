import { Module } from '@nestjs/common';
import { StripeModule } from '../../infra/stripe/stripe.module';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { StripeWebhookController } from './stripe-webhook.controller';

/**
 * Epic 3 + 7 — Paiements & encaissements (Stripe).
 *
 * Collection: POST /orders/:id/pay creates a Stripe PaymentIntent; the PWA's
 * Payment Element confirms it; payment_intent.succeeded → order CONFIRMED.
 *
 * One webhook endpoint (/webhooks/stripe) receives all events; refund +
 * payout events are fanned out to the finance module via domain events.
 *
 * Idempotency: Redis lock on /pay + Stripe event.id dedup table +
 * Order.paymentReference @unique + status-guarded ledger write.
 */
@Module({
  imports: [StripeModule],
  controllers: [PaymentsController, StripeWebhookController],
  providers: [PaymentsService],
  exports: [PaymentsService],
})
export class PaymentsModule {}
