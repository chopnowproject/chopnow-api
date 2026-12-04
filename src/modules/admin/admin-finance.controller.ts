import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseInterceptors,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { Roles } from '../../shared/decorators/roles.decorator';
import { StripeCircuitBreakerService } from '../../infra/stripe/stripe-circuit-breaker.service';
import { FinanceService } from '../finance/finance.service';
import { PayoutEscalationService } from '../finance/payout-escalation.service';
import { AdminAuditInterceptor } from './admin-audit.interceptor';
import { ADMIN_WRITE_ROLES } from './admin.roles';
import { ListCashoutRequestsDto, RejectCashoutRequestDto } from './dto/cashout.dto';
import {
  ListRefundQueueDto,
  ListRiderBalancesDto,
  ListVendorBalancesDto,
} from './dto/finance-list.dto';
import { ManualMarkPaidDto } from './dto/manual-mark-paid.dto';

@ApiTags('admin-finance')
@ApiBearerAuth()
@UseInterceptors(AdminAuditInterceptor)
@Controller('admin')
export class AdminFinanceController {
  constructor(
    private readonly finance: FinanceService,
    private readonly escalation: PayoutEscalationService,
    private readonly stripeBreaker: StripeCircuitBreakerService,
  ) {}

  @Roles(...ADMIN_WRITE_ROLES)
  @Get('vendors/:vendorId/balance')
  @ApiOperation({
    summary: 'Vendor balance — read from LedgerEntry, signed (positive = platform owes vendor)',
    description:
      "Returns the vendor's current balance plus per-component breakdown " +
      '(gross, commission, penalty, adjustments) accumulated since the last ' +
      'paid VendorPayout (or vendor creation if none). Trusted flag drives ' +
      'the on-demand cashout admin UX per ADR-0005.',
  })
  getVendorBalance(@Param('vendorId', ParseUUIDPipe) vendorId: string) {
    return this.finance.getVendorBalance(vendorId);
  }

  @Roles(...ADMIN_WRITE_ROLES)
  @Get('riders/:riderId/balance')
  @ApiOperation({
    summary: 'Rider balance — read from LedgerEntry, signed (positive = platform owes rider)',
    description:
      "Returns the rider's current balance plus per-component breakdown " +
      '(gross, adjustments) accumulated since the last paid RiderPayout. ' +
      'Riders have no commission or penalty surface in v1 — they earn the ' +
      'rider share of the delivery fee directly. See ADR-0005.',
  })
  getRiderBalance(@Param('riderId', ParseUUIDPipe) riderId: string) {
    return this.finance.getRiderBalance(riderId);
  }

  @Roles(...ADMIN_WRITE_ROLES)
  @Get('finance/vendor-balances')
  @ApiOperation({
    summary: 'Paginated list of vendor balances (sorted by balance DESC)',
    description:
      'Drives the admin financial dashboard. Filter by VendorStatus, ' +
      'VendorType, and minimum balance. Pagination via offset/limit (pilot ' +
      'scope — switch to cursor-based when row counts demand it).',
  })
  listVendorBalances(@Query() query: ListVendorBalancesDto) {
    return this.finance.listVendorBalances(query);
  }

  @Roles(...ADMIN_WRITE_ROLES)
  @Get('finance/rider-balances')
  @ApiOperation({
    summary: 'Paginated list of rider balances (sorted by balance DESC)',
  })
  listRiderBalances(@Query() query: ListRiderBalancesDto) {
    return this.finance.listRiderBalances(query);
  }

  @Roles(...ADMIN_WRITE_ROLES)
  @Get('finance/refund-queue')
  @ApiOperation({
    summary: 'Refund worklist — orders in PaymentStatus.REFUND_PENDING, oldest first',
    description:
      'Manual ops worklist until Story 3.8 (Stripe refund API) wires the ' +
      'automated refund flow. Surfaces order code, vendor name, total, and ' +
      'days since the refund was queued.',
  })
  listRefundQueue(@Query() query: ListRefundQueueDto) {
    return this.finance.listRefundQueue(query);
  }

  @Roles(...ADMIN_WRITE_ROLES)
  @Get('finance/cashout-requests')
  @ApiOperation({
    summary: 'Cashout request queue — INFORMAL vendor on-demand cashouts (ADR-0005, 7.2b)',
    description:
      'Paginated list of vendor-side cashout requests, oldest first. Filter ' +
      'by CashoutRequestStatus. Each row carries vendor name, requested amount, ' +
      'age in hours, and the live isTrusted flag.',
  })
  listCashoutRequests(@Query() query: ListCashoutRequestsDto) {
    return this.finance.listCashoutRequests(query);
  }

  @Roles(...ADMIN_WRITE_ROLES)
  @Post('finance/cashout-requests/:requestId/approve')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Approve a cashout request — creates a VendorPayout via the 7.2a path',
    description:
      'Reads live balance, applies the same negative-balance + minimum-amount ' +
      'guards as the weekly cron, creates a VendorPayout (status PENDING) with ' +
      'paired VENDOR_PAYABLE / STRIPE_BALANCE ledger entries. Refuses if balance ' +
      'changed below MIN_CASHOUT_XAF since request, or open dispute appeared.',
  })
  approveCashoutRequest(@Param('requestId', ParseUUIDPipe) requestId: string, @Req() req: Request) {
    const admin = req.user as { id: string };
    return this.finance.approveCashoutRequest(requestId, admin.id);
  }

  @Roles(...ADMIN_WRITE_ROLES)
  @Post('finance/cashout-requests/:requestId/reject')
  @HttpCode(200)
  @ApiOperation({ summary: 'Reject a cashout request with a reason' })
  async rejectCashoutRequest(
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @Body() dto: RejectCashoutRequestDto,
    @Req() req: Request,
  ) {
    const admin = req.user as { id: string };
    await this.finance.rejectCashoutRequest(requestId, admin.id, dto.reason);
    return { ok: true };
  }

  // ── Escalation (#85) ────────────────────────────────────────────────

  @Roles(...ADMIN_WRITE_ROLES)
  @Get('finance/stripe-circuit')
  @ApiOperation({
    summary: 'Stripe circuit breaker state (#92) — CLOSED / OPEN / HALF_OPEN',
    description:
      'Exposes the breaker state for the admin financial dashboard. When OPEN, ' +
      'every StripeService outbound call (collect, transfer, refund, balance) ' +
      'fails fast with code stripe_circuit_open until the cool-down elapses. ' +
      'Useful when investigating a wave of FAILED payouts.',
  })
  getStripeCircuitState() {
    return this.stripeBreaker.getState();
  }

  @Roles(...ADMIN_WRITE_ROLES)
  @Get('finance/escalations')
  @ApiOperation({
    summary: 'List failed / stuck payouts + refunds needing admin attention',
    description:
      'Returns VendorPayout / RiderPayout in FAILED status or stuck IN_FLIGHT ' +
      'past the 30-min threshold, plus Orders in REFUND_PENDING with refundStripeRef ' +
      'set but no refundedAt after the same threshold. Sorted oldest first. ' +
      'Per ADR-0005 §S3 / #85.',
  })
  listEscalations() {
    return this.escalation.listEscalations();
  }

  @Roles(...ADMIN_WRITE_ROLES)
  @Post('finance/vendor-payouts/:payoutId/retry')
  @HttpCode(200)
  @ApiOperation({ summary: 'Retry a FAILED vendor payout — flips it back to PENDING' })
  retryVendorPayout(@Param('payoutId', ParseUUIDPipe) payoutId: string, @Req() req: Request) {
    const admin = req.user as { id: string };
    return this.finance.retryVendorPayout(payoutId, admin.id);
  }

  @Roles(...ADMIN_WRITE_ROLES)
  @Post('finance/rider-payouts/:payoutId/retry')
  @HttpCode(200)
  @ApiOperation({ summary: 'Retry a FAILED rider payout — flips it back to PENDING' })
  retryRiderPayout(@Param('payoutId', ParseUUIDPipe) payoutId: string, @Req() req: Request) {
    const admin = req.user as { id: string };
    return this.finance.retryRiderPayout(payoutId, admin.id);
  }

  @Roles(...ADMIN_WRITE_ROLES)
  @Post('finance/vendor-payouts/:payoutId/manual-mark-paid')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Manually mark a vendor payout PAID after firing it via the Stripe Dashboard',
    description:
      'Captures the Stripe reference admin used in the manual fire so the audit ' +
      'trail stays connected. Sets status=PAID, paidAt=now. Refuses if the row is ' +
      'already PAID or CANCELLED.',
  })
  manualMarkVendorPayoutPaid(
    @Param('payoutId', ParseUUIDPipe) payoutId: string,
    @Body() dto: ManualMarkPaidDto,
    @Req() req: Request,
  ) {
    const admin = req.user as { id: string };
    return this.finance.manualMarkVendorPayoutPaid(
      payoutId,
      dto.stripeTransferId,
      admin.id,
      dto.note,
    );
  }

  @Roles(...ADMIN_WRITE_ROLES)
  @Post('finance/rider-payouts/:payoutId/manual-mark-paid')
  @HttpCode(200)
  @ApiOperation({ summary: 'Manually mark a rider payout PAID after manual Stripe fire' })
  manualMarkRiderPayoutPaid(
    @Param('payoutId', ParseUUIDPipe) payoutId: string,
    @Body() dto: ManualMarkPaidDto,
    @Req() req: Request,
  ) {
    const admin = req.user as { id: string };
    return this.finance.manualMarkRiderPayoutPaid(
      payoutId,
      dto.stripeTransferId,
      admin.id,
      dto.note,
    );
  }
}
