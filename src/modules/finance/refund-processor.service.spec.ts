import { Test } from '@nestjs/testing';
import { EnvService } from '../../infra/config/env.service';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { StripeService } from '../../infra/stripe/stripe.service';
import { pinoLoggerProvider } from '../../shared/testing/pino-mock';
import { LedgerService } from './ledger.service';
import { RefundProcessorService } from './refund-processor.service';

describe('RefundProcessorService', () => {
  let service: RefundProcessorService;
  let prisma: {
    order: { findMany: jest.Mock; update: jest.Mock; updateMany: jest.Mock };
    $transaction: jest.Mock;
  };
  let stripe: { createRefund: jest.Mock };
  let ledger: { recordTransaction: jest.Mock };
  let env: { stripe: { refundsEnabled: boolean } };

  beforeEach(async () => {
    prisma = {
      order: {
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $transaction: jest.fn().mockImplementation(async (cb) => cb(prisma)),
    };
    stripe = {
      createRefund: jest.fn().mockResolvedValue({ refundId: 're_1', status: 'pending' }),
    };
    ledger = { recordTransaction: jest.fn().mockResolvedValue(undefined) };
    env = { stripe: { refundsEnabled: false } };

    const module = await Test.createTestingModule({
      providers: [
        RefundProcessorService,
        { provide: PrismaService, useValue: prisma },
        { provide: StripeService, useValue: stripe },
        { provide: LedgerService, useValue: ledger },
        { provide: EnvService, useValue: env },
        pinoLoggerProvider(RefundProcessorService.name),
      ],
    }).compile();

    service = module.get(RefundProcessorService);
  });

  describe('manual fire mode (STRIPE_REFUNDS_ENABLED=false)', () => {
    it('skips refunds without locking or calling Stripe', async () => {
      prisma.order.findMany.mockResolvedValueOnce([
        { id: 'o-1', code: 'TC-1', totalXAF: 4900, paymentReference: 'pi_1' },
      ]);

      await service.sweepPendingRefunds();

      expect(prisma.order.updateMany).not.toHaveBeenCalled();
      expect(stripe.createRefund).not.toHaveBeenCalled();
      expect(ledger.recordTransaction).not.toHaveBeenCalled();
    });
  });

  describe('refunds enabled', () => {
    beforeEach(() => {
      env.stripe.refundsEnabled = true;
    });

    it('locks the order, calls Stripe, persists refundStripeRef, and writes the release-escrow ledger pair', async () => {
      prisma.order.findMany.mockResolvedValueOnce([
        { id: 'o-1', code: 'TC-1', totalXAF: 4900, paymentReference: 'pi_1' },
      ]);

      await service.sweepPendingRefunds();

      // Lock: status-guarded updateMany stamping refundInitiatedAt
      expect(prisma.order.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'o-1',
          paymentStatus: 'REFUND_PENDING',
          refundInitiatedAt: null,
        },
        data: { refundInitiatedAt: expect.any(Date), refundFailureReason: null },
      });
      // Stripe refund against the original PaymentIntent
      expect(stripe.createRefund).toHaveBeenCalledWith({
        paymentIntentId: 'pi_1',
        amountXAF: 4900,
        orderId: 'o-1',
      });
      // Persisted ref
      expect(prisma.order.update).toHaveBeenCalledWith({
        where: { id: 'o-1' },
        data: { refundStripeRef: 're_1' },
      });
      // Ledger pair: CUSTOMER_ESCROW + / REFUND_PAYABLE −
      expect(ledger.recordTransaction).toHaveBeenCalledTimes(1);
      const [input] = ledger.recordTransaction.mock.calls[0];
      expect(input.eventId).toBe('refund_initiated:o-1');
      expect(input.eventType).toBe('REFUND_ISSUED');
      expect(input.entries).toEqual([
        expect.objectContaining({ account: 'CUSTOMER_ESCROW', amountXAF: 4900, orderId: 'o-1' }),
        expect.objectContaining({ account: 'REFUND_PAYABLE', amountXAF: -4900, orderId: 'o-1' }),
      ]);
    });

    it('rolls back the lock and records failureReason when Stripe throws', async () => {
      prisma.order.findMany.mockResolvedValueOnce([
        { id: 'o-1', code: 'TC-1', totalXAF: 4900, paymentReference: 'pi_1' },
      ]);
      stripe.createRefund.mockRejectedValueOnce(new Error('charge_already_refunded'));

      await service.sweepPendingRefunds();

      expect(prisma.order.update).toHaveBeenCalledWith({
        where: { id: 'o-1' },
        data: { refundInitiatedAt: null, refundFailureReason: 'charge_already_refunded' },
      });
      expect(ledger.recordTransaction).not.toHaveBeenCalled();
    });

    it('race_lost when updateMany returns 0 (another worker already locked)', async () => {
      prisma.order.findMany.mockResolvedValueOnce([
        { id: 'o-1', code: 'TC-1', totalXAF: 4900, paymentReference: 'pi_1' },
      ]);
      prisma.order.updateMany.mockResolvedValueOnce({ count: 0 });

      await service.sweepPendingRefunds();

      expect(stripe.createRefund).not.toHaveBeenCalled();
      expect(ledger.recordTransaction).not.toHaveBeenCalled();
    });

    it('skips orders with no PaymentIntent and records failure reason for admin', async () => {
      prisma.order.findMany.mockResolvedValueOnce([
        { id: 'o-1', code: 'TC-1', totalXAF: 4900, paymentReference: null },
      ]);

      await service.sweepPendingRefunds();

      expect(prisma.order.update).toHaveBeenCalledWith({
        where: { id: 'o-1' },
        data: { refundFailureReason: 'missing_payment_reference' },
      });
      expect(prisma.order.updateMany).not.toHaveBeenCalled();
      expect(stripe.createRefund).not.toHaveBeenCalled();
    });

    it('one row failing does not break the batch', async () => {
      prisma.order.findMany.mockResolvedValueOnce([
        { id: 'o-1', code: 'TC-1', totalXAF: 4900, paymentReference: 'pi_1' },
        { id: 'o-2', code: 'TC-2', totalXAF: 3000, paymentReference: 'pi_2' },
      ]);
      stripe.createRefund
        .mockRejectedValueOnce(new Error('timeout'))
        .mockResolvedValueOnce({ refundId: 're_2', status: 'pending' });

      await service.sweepPendingRefunds();

      // o-1 failed (lock rolled back), o-2 succeeded
      expect(prisma.order.update).toHaveBeenCalledWith({
        where: { id: 'o-1' },
        data: { refundInitiatedAt: null, refundFailureReason: 'timeout' },
      });
      expect(prisma.order.update).toHaveBeenCalledWith({
        where: { id: 'o-2' },
        data: { refundStripeRef: 're_2' },
      });
    });
  });
});
