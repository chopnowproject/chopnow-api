import {
  BadRequestException,
  Controller,
  Headers,
  HttpCode,
  Post,
  RawBodyRequest,
  Req,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import type { Request } from 'express';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { StripeService } from '../../infra/stripe/stripe.service';
import { Public } from '../../shared/decorators/public.decorator';
import { PaymentsService } from './payments.service';

/**
 * Single Stripe webhook receiver — replaces the three Campay webhook URLs
 * (collect / transfer / refund). Stripe POSTs every event type here.
 *
 * Signature verification uses the RAW request body + the `stripe-signature`
 * header (enabled via `rawBody: true` in main.ts). Verification happens here
 * — not in a guard — because a guard can't cleanly reach the raw bytes. An
 * event that fails verification never reaches `handleStripeEvent` and never
 * writes a dedup row.
 *
 * Returns 200 for every verified event (even ones we don't act on) so Stripe
 * stops retrying; a 400 is reserved for signature/parse failures, which
 * Stripe surfaces in the Dashboard.
 */
@Controller({ path: 'webhooks/stripe', version: VERSION_NEUTRAL })
export class StripeWebhookController {
  constructor(
    @InjectPinoLogger(StripeWebhookController.name) private readonly logger: PinoLogger,
    private readonly stripe: StripeService,
    private readonly payments: PaymentsService,
  ) {}

  @Public()
  @Post()
  @HttpCode(200)
  @ApiExcludeEndpoint()
  async receive(
    @Req() req: RawBodyRequest<Request>,
    @Headers('stripe-signature') signature?: string,
  ) {
    if (!signature) throw new BadRequestException('missing_stripe_signature');
    if (!req.rawBody) throw new BadRequestException('missing_raw_body');

    let event;
    try {
      event = this.stripe.constructWebhookEvent(req.rawBody, signature);
    } catch (err) {
      this.logger.warn(
        {
          event: 'stripe_webhook_bad_signature',
          ip: req.ip,
          error: err instanceof Error ? err.message : String(err),
        },
        'Stripe webhook rejected — signature verification failed',
      );
      throw new BadRequestException('invalid_signature');
    }

    return this.payments.handleStripeEvent(event);
  }
}
