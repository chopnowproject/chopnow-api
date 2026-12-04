import { Module } from '@nestjs/common';
import { StripeModule } from '../infra/stripe/stripe.module';
import { HealthController } from './health.controller';

@Module({
  // PrismaModule + RedisModule are @Global(), no import needed.
  // StripeModule isn't — pulled in here so the deep /ready probe can
  // inspect the circuit-breaker state (Phase O5).
  imports: [StripeModule],
  controllers: [HealthController],
})
export class HealthModule {}
