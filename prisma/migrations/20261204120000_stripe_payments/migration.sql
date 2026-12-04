-- Campay → Stripe migration.
-- Orders/payouts tables are empty at migration time, so the enum value
-- removals and column renames carry no data.

-- CreateEnum
CREATE TYPE "StripeWebhookEventType" AS ENUM ('PAYMENT', 'REFUND', 'TRANSFER');

-- AlterEnum: LedgerAccount CAMPAY_FLOAT → STRIPE_BALANCE
BEGIN;
CREATE TYPE "LedgerAccount_new" AS ENUM ('CUSTOMER_ESCROW', 'VENDOR_PAYABLE', 'RIDER_PAYABLE', 'PLATFORM_REVENUE', 'PLATFORM_RESERVE', 'STRIPE_BALANCE', 'REFUND_PAYABLE');
ALTER TABLE "ledger_entries" ALTER COLUMN "account" TYPE "LedgerAccount_new" USING ("account"::text::"LedgerAccount_new");
ALTER TYPE "LedgerAccount" RENAME TO "LedgerAccount_old";
ALTER TYPE "LedgerAccount_new" RENAME TO "LedgerAccount";
DROP TYPE "public"."LedgerAccount_old";
COMMIT;

-- AlterEnum: PaymentMethod MTN_MOMO|ORANGE_MONEY → CARD
BEGIN;
CREATE TYPE "PaymentMethod_new" AS ENUM ('CARD');
ALTER TABLE "orders" ALTER COLUMN "paymentMethod" TYPE "PaymentMethod_new" USING ("paymentMethod"::text::"PaymentMethod_new");
ALTER TYPE "PaymentMethod" RENAME TO "PaymentMethod_old";
ALTER TYPE "PaymentMethod_new" RENAME TO "PaymentMethod";
DROP TYPE "public"."PaymentMethod_old";
COMMIT;

-- AlterTable: orders.refundCampayRef → refundStripeRef
ALTER TABLE "orders" DROP COLUMN "refundCampayRef",
ADD COLUMN     "refundStripeRef" TEXT;

-- AlterTable: rider_payouts.campayRef → stripeTransferId
ALTER TABLE "rider_payouts" DROP COLUMN "campayRef",
ADD COLUMN     "stripeTransferId" TEXT;

-- AlterTable: vendor_payouts.campayRef → stripeTransferId
ALTER TABLE "vendor_payouts" DROP COLUMN "campayRef",
ADD COLUMN     "stripeTransferId" TEXT;

-- Replace the Campay webhook dedup table with the Stripe one
DROP TABLE "campay_webhook_events";
DROP TYPE "CampayWebhookEventType";

-- CreateTable
CREATE TABLE "stripe_webhook_events" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "eventType" "StripeWebhookEventType" NOT NULL,
    "reference" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "result" TEXT,
    "processedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stripe_webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "stripe_webhook_events_eventId_key" ON "stripe_webhook_events"("eventId");
CREATE INDEX "stripe_webhook_events_eventType_processedAt_idx" ON "stripe_webhook_events"("eventType", "processedAt");
CREATE INDEX "stripe_webhook_events_reference_idx" ON "stripe_webhook_events"("reference");
CREATE UNIQUE INDEX "orders_refundStripeRef_key" ON "orders"("refundStripeRef");
CREATE UNIQUE INDEX "rider_payouts_stripeTransferId_key" ON "rider_payouts"("stripeTransferId");
CREATE UNIQUE INDEX "vendor_payouts_stripeTransferId_key" ON "vendor_payouts"("stripeTransferId");
