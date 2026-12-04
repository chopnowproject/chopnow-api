import { Controller, HttpCode, Param, ParseUUIDPipe, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { PaymentsService } from './payments.service';

@ApiTags('payments')
@ApiBearerAuth()
@Controller('orders')
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Post(':orderId/pay')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Create a Stripe PaymentIntent for an order (Stories 3.3, 3.4)',
    description:
      'Creates a PaymentIntent and returns its client secret + publishable key so the ' +
      "PWA's embedded Payment Element can confirm the payment. The order flips to " +
      'CONFIRMED + PAID once the payment_intent.succeeded webhook lands. Error codes: ' +
      'order_not_payable, payment_already_processing.',
  })
  initiatePayment(@Req() req: Request, @Param('orderId', new ParseUUIDPipe()) orderId: string) {
    return this.payments.initiatePayment(orderId, (req.user as { id: string }).id);
  }
}
