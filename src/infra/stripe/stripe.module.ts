import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { StripeCircuitBreakerService } from './stripe-circuit-breaker.service';
import { StripeWebhookDedupService } from './stripe-webhook-dedup.service';
import { StripeService } from './stripe.service';

@Module({
  imports: [PrismaModule],
  providers: [StripeService, StripeWebhookDedupService, StripeCircuitBreakerService],
  exports: [StripeService, StripeWebhookDedupService, StripeCircuitBreakerService],
})
export class StripeModule {}
