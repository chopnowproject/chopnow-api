import { Injectable } from '@nestjs/common';
import { Prisma, StripeWebhookEventType } from '@prisma/client';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../prisma/prisma.service';

// Per ADR-0005 S3 / chopnow-api#88. Persistence-layer idempotency for
// Stripe webhooks. Stripe guarantees a unique `event.id` (evt_...) and may
// re-deliver the same event, so the `eventId` unique constraint on
// `stripe_webhook_events` is the natural dedup key: the second delivery of
// the same event fails the insert with Prisma P2002, which we convert into
// `{ isFirst: false }` so the caller skips its state-mutating logic.
//
// This complements the status-guarded updates used by PaymentsService and
// FinanceService. Both layers must hold: the dedup table prevents redundant
// work + audit records; the status guard prevents the rare case where two
// deliveries arrive within the same millisecond and both win the insert race.

const PRISMA_UNIQUE_VIOLATION = 'P2002';

@Injectable()
export class StripeWebhookDedupService {
  constructor(
    @InjectPinoLogger(StripeWebhookDedupService.name) private readonly logger: PinoLogger,
    private readonly prisma: PrismaService,
  ) {}

  // Records the event in the dedup table. Returns isFirst=true if we won the
  // insert race (caller should run state-mutating logic) or isFirst=false if
  // this Stripe event.id was already processed.
  async markProcessed(args: {
    eventId: string;
    eventType: StripeWebhookEventType;
    reference: string;
    payload: unknown;
  }): Promise<{ isFirst: boolean; existingResult: string | null }> {
    try {
      await this.prisma.stripeWebhookEvent.create({
        data: {
          eventId: args.eventId,
          eventType: args.eventType,
          reference: args.reference,
          payload: args.payload as Prisma.InputJsonValue,
        },
      });
      return { isFirst: true, existingResult: null };
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === PRISMA_UNIQUE_VIOLATION
      ) {
        const existing = await this.prisma.stripeWebhookEvent.findUnique({
          where: { eventId: args.eventId },
          select: { result: true, processedAt: true },
        });
        this.logger.info(
          {
            event: 'stripe_webhook_dedup_hit',
            eventId: args.eventId,
            eventType: args.eventType,
            reference: args.reference,
            originalResult: existing?.result ?? null,
            originalProcessedAt: existing?.processedAt ?? null,
          },
          'Stripe webhook duplicate — dedup hit, no state mutation',
        );
        return { isFirst: false, existingResult: existing?.result ?? null };
      }
      throw err;
    }
  }

  // Records what the first delivery actually did. Cheap audit + makes
  // dedup-hit logs more useful. Best-effort: log on failure.
  async recordResult(args: { eventId: string; result: string }): Promise<void> {
    try {
      await this.prisma.stripeWebhookEvent.updateMany({
        where: { eventId: args.eventId, result: null },
        data: { result: args.result },
      });
    } catch (err) {
      this.logger.warn(
        {
          event: 'stripe_webhook_result_record_failed',
          eventId: args.eventId,
          error: err instanceof Error ? err.message : String(err),
        },
        'Failed to record dedup result — non-critical',
      );
    }
  }
}
