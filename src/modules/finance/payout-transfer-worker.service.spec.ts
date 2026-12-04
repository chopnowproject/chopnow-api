import { Test } from '@nestjs/testing';
import { EnvService } from '../../infra/config/env.service';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { StripeService } from '../../infra/stripe/stripe.service';
import { pinoLoggerProvider } from '../../shared/testing/pino-mock';
import { PayoutTransferWorker } from './payout-transfer-worker.service';

describe('PayoutTransferWorker', () => {
  let service: PayoutTransferWorker;
  let prisma: {
    vendorPayout: { findMany: jest.Mock; updateMany: jest.Mock; update: jest.Mock };
    riderPayout: { findMany: jest.Mock; updateMany: jest.Mock; update: jest.Mock };
  };
  let stripe: { createTransfer: jest.Mock; getBalance: jest.Mock };
  let env: { stripe: { transfersEnabled: boolean } };

  beforeEach(async () => {
    prisma = {
      vendorPayout: {
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({}),
      },
      riderPayout: {
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    stripe = {
      createTransfer: jest.fn().mockResolvedValue({ transferId: 'tr_1' }),
      // Large enough that none of the per-test payouts trip the
      // insufficient-balance branch by default. Individual tests override.
      getBalance: jest.fn().mockResolvedValue(10_000_000),
    };
    env = { stripe: { transfersEnabled: false } };

    const module = await Test.createTestingModule({
      providers: [
        PayoutTransferWorker,
        { provide: PrismaService, useValue: prisma },
        { provide: StripeService, useValue: stripe },
        { provide: EnvService, useValue: env },
        pinoLoggerProvider(PayoutTransferWorker.name),
      ],
    }).compile();

    service = module.get(PayoutTransferWorker);
  });

  describe('sweepPendingTransfers (manual fire mode — STRIPE_TRANSFERS_ENABLED=false)', () => {
    it('skips every PENDING payout without locking when transfers are disabled', async () => {
      prisma.vendorPayout.findMany.mockResolvedValueOnce([
        { id: 'v-payout-1', momoPhone: '+237670000001', netXAF: 4230 },
      ]);
      prisma.riderPayout.findMany.mockResolvedValueOnce([
        { id: 'r-payout-1', momoPhone: '+237670000002', netXAF: 1560 },
      ]);

      await service.sweepPendingTransfers();

      // No status flips, no Stripe calls.
      expect(prisma.vendorPayout.updateMany).not.toHaveBeenCalled();
      expect(prisma.riderPayout.updateMany).not.toHaveBeenCalled();
      expect(stripe.createTransfer).not.toHaveBeenCalled();
    });
  });

  describe('sweepPendingTransfers (transfers enabled)', () => {
    beforeEach(() => {
      env.stripe.transfersEnabled = true;
    });

    it('flips PENDING → IN_FLIGHT, fires the Stripe transfer, and persists stripeTransferId on success', async () => {
      prisma.vendorPayout.findMany.mockResolvedValueOnce([
        { id: 'v-payout-1', momoPhone: '+237670000001', netXAF: 4230 },
      ]);

      await service.sweepPendingTransfers();

      // Status guard
      expect(prisma.vendorPayout.updateMany).toHaveBeenCalledWith({
        where: { id: 'v-payout-1', status: 'PENDING' },
        data: { status: 'IN_FLIGHT', sentAt: expect.any(Date) },
      });
      // Stripe call
      expect(stripe.createTransfer).toHaveBeenCalledWith(
        expect.objectContaining({ amountXAF: 4230, payoutId: 'v-payout-1' }),
      );
      // Reference persisted
      expect(prisma.vendorPayout.update).toHaveBeenCalledWith({
        where: { id: 'v-payout-1' },
        data: { stripeTransferId: 'tr_1' },
      });
    });

    it('marks payout FAILED when Stripe throws', async () => {
      prisma.vendorPayout.findMany.mockResolvedValueOnce([
        { id: 'v-payout-1', momoPhone: '+237670000001', netXAF: 4230 },
      ]);
      stripe.createTransfer.mockRejectedValueOnce(new Error('account_invalid'));

      await service.sweepPendingTransfers();

      expect(prisma.vendorPayout.update).toHaveBeenCalledWith({
        where: { id: 'v-payout-1' },
        data: { status: 'FAILED', failureReason: 'account_invalid' },
      });
    });

    it('race_lost when updateMany matches zero (another worker already locked the row)', async () => {
      prisma.vendorPayout.findMany.mockResolvedValueOnce([
        { id: 'v-payout-1', momoPhone: '+237670000001', netXAF: 4230 },
      ]);
      prisma.vendorPayout.updateMany.mockResolvedValueOnce({ count: 0 });

      await service.sweepPendingTransfers();

      expect(stripe.createTransfer).not.toHaveBeenCalled();
      expect(prisma.vendorPayout.update).not.toHaveBeenCalled();
    });

    it('processes vendor + rider payouts in the same run', async () => {
      prisma.vendorPayout.findMany.mockResolvedValueOnce([
        { id: 'v-payout-1', momoPhone: '+237670000001', netXAF: 4230 },
      ]);
      prisma.riderPayout.findMany.mockResolvedValueOnce([
        { id: 'r-payout-1', momoPhone: '+237670000002', netXAF: 1560 },
      ]);

      await service.sweepPendingTransfers();

      expect(stripe.createTransfer).toHaveBeenCalledTimes(2);
      const payoutIds = stripe.createTransfer.mock.calls.map(
        (c: [{ payoutId: string }]) => c[0].payoutId,
      );
      expect(payoutIds).toContain('v-payout-1');
      expect(payoutIds).toContain('r-payout-1');
    });

    it('one row failing does not break the batch', async () => {
      prisma.vendorPayout.findMany.mockResolvedValueOnce([
        { id: 'v-1', momoPhone: '+237670000001', netXAF: 4230 },
        { id: 'v-2', momoPhone: '+237670000002', netXAF: 2500 },
      ]);
      stripe.createTransfer
        .mockRejectedValueOnce(new Error('timeout'))
        .mockResolvedValueOnce({ transferId: 'tr_2' });

      await service.sweepPendingTransfers();

      expect(prisma.vendorPayout.update).toHaveBeenCalledWith({
        where: { id: 'v-1' },
        data: { status: 'FAILED', failureReason: 'timeout' },
      });
      expect(prisma.vendorPayout.update).toHaveBeenCalledWith({
        where: { id: 'v-2' },
        data: { stripeTransferId: 'tr_2' },
      });
    });
  });

  describe('Stripe balance pre-check (#89)', () => {
    beforeEach(() => {
      env.stripe.transfersEnabled = true;
    });

    it('skips the entire sweep if Stripe balance retrieval fails', async () => {
      stripe.getBalance.mockRejectedValueOnce(new Error('stripe down'));
      prisma.vendorPayout.findMany.mockResolvedValueOnce([
        { id: 'v-1', momoPhone: '+237670000001', netXAF: 4230 },
      ]);

      await service.sweepPendingTransfers();

      expect(prisma.vendorPayout.findMany).not.toHaveBeenCalled();
      expect(prisma.vendorPayout.updateMany).not.toHaveBeenCalled();
      expect(stripe.createTransfer).not.toHaveBeenCalled();
    });

    it('skips a single payout when remaining balance < netXAF', async () => {
      stripe.getBalance.mockResolvedValueOnce(1000);
      prisma.vendorPayout.findMany.mockResolvedValueOnce([
        { id: 'v-1', momoPhone: '+237670000001', netXAF: 4230 },
      ]);

      await service.sweepPendingTransfers();

      expect(prisma.vendorPayout.updateMany).not.toHaveBeenCalled();
      expect(stripe.createTransfer).not.toHaveBeenCalled();
    });

    it('deducts each initiated transfer from remaining balance, stopping when it runs out', async () => {
      stripe.getBalance.mockResolvedValueOnce(5000);
      prisma.vendorPayout.findMany.mockResolvedValueOnce([
        { id: 'v-1', momoPhone: '+237670000001', netXAF: 2000 },
        { id: 'v-2', momoPhone: '+237670000002', netXAF: 2000 },
        { id: 'v-3', momoPhone: '+237670000003', netXAF: 2000 },
      ]);

      await service.sweepPendingTransfers();

      expect(stripe.createTransfer).toHaveBeenCalledTimes(2);
    });

    it('does not fetch balance when STRIPE_TRANSFERS_ENABLED=false', async () => {
      env.stripe.transfersEnabled = false;
      prisma.vendorPayout.findMany.mockResolvedValueOnce([
        { id: 'v-1', momoPhone: '+237670000001', netXAF: 4230 },
      ]);

      await service.sweepPendingTransfers();

      expect(stripe.getBalance).not.toHaveBeenCalled();
    });
  });
});
