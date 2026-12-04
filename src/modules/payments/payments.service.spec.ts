import { Test } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { OrderStatus, PaymentMethod, PaymentStatus } from '@prisma/client';
import type Stripe from 'stripe';
import { PaymentsService } from './payments.service';
import { StripeWebhookDedupService } from '../../infra/stripe/stripe-webhook-dedup.service';
import { StripeService } from '../../infra/stripe/stripe.service';
import { EnvService } from '../../infra/config/env.service';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { RedisService } from '../../infra/redis/redis.service';
import { DomainEvents } from '../../shared/events/domain-events';
import { pinoLoggerProvider } from '../../shared/testing/pino-mock';

// Minimal Stripe.Event factory for the handler tests.
function stripeEvent(type: string, object: Record<string, unknown>, id = 'evt_1'): Stripe.Event {
  return { id, type, data: { object } } as unknown as Stripe.Event;
}

describe('PaymentsService', () => {
  let service: PaymentsService;
  let prisma: { order: { findUnique: jest.Mock; findFirst: jest.Mock; update: jest.Mock } };
  let stripe: { createPaymentIntent: jest.Mock };
  let redis: { setNX: jest.Mock; del: jest.Mock };
  let events: { emit: jest.Mock };
  let env: { stripe: { publishableKey?: string } };
  let dedup: { markProcessed: jest.Mock; recordResult: jest.Mock };

  beforeEach(async () => {
    prisma = {
      order: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    stripe = {
      createPaymentIntent: jest.fn().mockResolvedValue({
        paymentIntentId: 'pi_1',
        clientSecret: 'pi_1_secret_abc',
        status: 'requires_payment_method',
      }),
    };
    redis = {
      setNX: jest.fn().mockResolvedValue(true),
      del: jest.fn().mockResolvedValue(1),
    };
    events = { emit: jest.fn() };
    env = { stripe: { publishableKey: 'pk_test_123' } };
    dedup = {
      markProcessed: jest.fn().mockResolvedValue({ isFirst: true, existingResult: null }),
      recordResult: jest.fn().mockResolvedValue(undefined),
    };

    const module = await Test.createTestingModule({
      providers: [
        PaymentsService,
        pinoLoggerProvider(PaymentsService.name),
        { provide: PrismaService, useValue: prisma },
        { provide: StripeService, useValue: stripe },
        { provide: RedisService, useValue: redis },
        { provide: EventEmitter2, useValue: events },
        { provide: EnvService, useValue: env },
        { provide: StripeWebhookDedupService, useValue: dedup },
      ],
    }).compile();
    service = module.get(PaymentsService);
  });

  describe('initiatePayment', () => {
    function payableOrder() {
      prisma.order.findUnique.mockResolvedValue({
        id: 'order-1',
        userId: 'user-1',
        code: 'TC-AB12C',
        totalXAF: 3500,
        status: OrderStatus.PENDING,
        paymentMethod: PaymentMethod.CARD,
        paymentStatus: PaymentStatus.PENDING,
      });
    }

    it('creates a PaymentIntent, flips paymentStatus to PROCESSING, and returns the client secret', async () => {
      payableOrder();
      const result = await service.initiatePayment('order-1', 'user-1');

      expect(stripe.createPaymentIntent).toHaveBeenCalledWith({
        amountXAF: 3500,
        orderId: 'order-1',
        orderCode: 'TC-AB12C',
      });
      expect(prisma.order.update).toHaveBeenCalledWith({
        where: { id: 'order-1' },
        data: {
          paymentReference: 'pi_1',
          paymentStatus: PaymentStatus.PROCESSING,
        },
      });
      expect(result).toEqual({
        clientSecret: 'pi_1_secret_abc',
        paymentIntentId: 'pi_1',
        publishableKey: 'pk_test_123',
      });
    });

    it('rejects when order is no longer PENDING', async () => {
      prisma.order.findUnique.mockResolvedValue({
        id: 'order-1',
        userId: 'user-1',
        status: OrderStatus.CANCELLED,
        paymentStatus: PaymentStatus.PENDING,
      });
      await expect(service.initiatePayment('order-1', 'user-1')).rejects.toMatchObject({
        response: { code: 'order_not_payable' },
      });
    });

    it('rejects when a payment is already PROCESSING', async () => {
      prisma.order.findUnique.mockResolvedValue({
        id: 'order-1',
        userId: 'user-1',
        status: OrderStatus.PENDING,
        paymentStatus: PaymentStatus.PROCESSING,
      });
      await expect(service.initiatePayment('order-1', 'user-1')).rejects.toMatchObject({
        response: { code: 'payment_already_processing' },
      });
    });

    it('rejects when the Redis re-entry lock is held (double-click)', async () => {
      payableOrder();
      redis.setNX.mockResolvedValueOnce(false);
      await expect(service.initiatePayment('order-1', 'user-1')).rejects.toMatchObject({
        response: { code: 'payment_already_processing' },
      });
      expect(stripe.createPaymentIntent).not.toHaveBeenCalled();
    });

    it('frees the lock if Stripe throws so the user can retry', async () => {
      payableOrder();
      stripe.createPaymentIntent.mockRejectedValueOnce(new Error('stripe_http_502'));
      await expect(service.initiatePayment('order-1', 'user-1')).rejects.toThrow('stripe_http_502');
      expect(redis.del).toHaveBeenCalledWith('pay:order:order-1');
    });

    it('returns 404 when order belongs to a different user', async () => {
      prisma.order.findUnique.mockResolvedValue({
        id: 'order-1',
        userId: 'someone-else',
        status: OrderStatus.PENDING,
        paymentStatus: PaymentStatus.PENDING,
      });
      await expect(service.initiatePayment('order-1', 'user-1')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('handleStripeEvent', () => {
    it('emits payment.succeeded on payment_intent.succeeded', async () => {
      prisma.order.findFirst.mockResolvedValue({
        id: 'order-1',
        paymentStatus: PaymentStatus.PROCESSING,
      });
      await service.handleStripeEvent(
        stripeEvent('payment_intent.succeeded', { id: 'pi_1', metadata: { orderId: 'order-1' } }),
      );
      expect(events.emit).toHaveBeenCalledWith(
        DomainEvents.PAYMENT_SUCCEEDED,
        expect.objectContaining({ orderId: 'order-1', providerReference: 'pi_1' }),
      );
    });

    it('is a no-op when the event was already processed (dedup not-first)', async () => {
      dedup.markProcessed.mockResolvedValueOnce({ isFirst: false, existingResult: 'order_paid' });
      await service.handleStripeEvent(stripeEvent('payment_intent.succeeded', { id: 'pi_1' }));
      expect(prisma.order.findFirst).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('no-ops when the PaymentIntent matches no order', async () => {
      prisma.order.findFirst.mockResolvedValue(null);
      await service.handleStripeEvent(
        stripeEvent('payment_intent.succeeded', { id: 'pi_unknown' }),
      );
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('marks the order FAILED on payment_intent.payment_failed', async () => {
      prisma.order.findFirst.mockResolvedValue({
        id: 'order-1',
        paymentStatus: PaymentStatus.PROCESSING,
      });
      await service.handleStripeEvent(stripeEvent('payment_intent.payment_failed', { id: 'pi_1' }));
      expect(prisma.order.update).toHaveBeenCalledWith({
        where: { id: 'order-1' },
        data: { paymentStatus: PaymentStatus.FAILED },
      });
      expect(events.emit).toHaveBeenCalledWith(
        DomainEvents.PAYMENT_FAILED,
        expect.objectContaining({ orderId: 'order-1', reason: 'payment_intent.payment_failed' }),
      );
    });

    it('does NOT flip an already-PAID order on a stale failure event', async () => {
      prisma.order.findFirst.mockResolvedValue({
        id: 'order-1',
        paymentStatus: PaymentStatus.PAID,
      });
      await service.handleStripeEvent(stripeEvent('payment_intent.payment_failed', { id: 'pi_1' }));
      expect(prisma.order.update).not.toHaveBeenCalled();
    });

    it('ignores event types we do not act on (no dedup row, no work)', async () => {
      await service.handleStripeEvent(stripeEvent('customer.created', { id: 'cus_1' }));
      expect(dedup.markProcessed).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('fans refund events out to the finance module', async () => {
      await service.handleStripeEvent(stripeEvent('charge.refunded', { id: 'ch_1' }));
      expect(events.emit).toHaveBeenCalledWith(
        DomainEvents.STRIPE_REFUND_EVENT,
        expect.objectContaining({ event: expect.objectContaining({ type: 'charge.refunded' }) }),
      );
    });

    it('fans transfer events out to the finance module', async () => {
      await service.handleStripeEvent(stripeEvent('transfer.created', { id: 'tr_1' }));
      expect(events.emit).toHaveBeenCalledWith(
        DomainEvents.STRIPE_TRANSFER_EVENT,
        expect.objectContaining({ event: expect.objectContaining({ type: 'transfer.created' }) }),
      );
    });
  });
});
