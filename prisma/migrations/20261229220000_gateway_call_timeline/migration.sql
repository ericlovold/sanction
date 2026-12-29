-- Nullable, without a backfill. Existing reservations cannot prove dispatch.
ALTER TABLE "GatewayReservation"
    ADD COLUMN "attemptedAt" TIMESTAMP(3),
    ADD COLUMN "responseAt" TIMESTAMP(3),
    ADD COLUMN "httpStatus" INTEGER,
    ADD COLUMN "failedAt" TIMESTAMP(3);
