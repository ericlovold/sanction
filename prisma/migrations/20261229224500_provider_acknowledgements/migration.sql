-- CreateTable
CREATE TABLE "ProviderCallLink" (
    "reservationId" TEXT NOT NULL,
    "walletId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "externalRef" UUID NOT NULL,

    CONSTRAINT "ProviderCallLink_pkey" PRIMARY KEY ("reservationId")
);

-- CreateTable
CREATE TABLE "ProviderAcknowledgement" (
    "walletId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "externalRef" UUID NOT NULL,
    "eventId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "sourceAt" TIMESTAMP(3) NOT NULL,
    "observedAt" TIMESTAMP(3) NOT NULL DEFAULT (clock_timestamp() AT TIME ZONE 'UTC'::text),

    CONSTRAINT "ProviderAcknowledgement_pkey" PRIMARY KEY ("walletId","source","eventId")
);

-- CreateIndex
CREATE UNIQUE INDEX "ProviderCallLink_walletId_source_externalRef_key" ON "ProviderCallLink"("walletId", "source", "externalRef");

-- CreateIndex
CREATE INDEX "ProviderAcknowledgement_history_idx" ON "ProviderAcknowledgement"("walletId", "source", "externalRef", "observedAt", "eventId");

-- AddForeignKey
ALTER TABLE "ProviderCallLink" ADD CONSTRAINT "ProviderCallLink_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "GatewayReservation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProviderAcknowledgement" ADD CONSTRAINT "ProviderAcknowledgement_walletId_source_externalRef_fkey" FOREIGN KEY ("walletId", "source", "externalRef") REFERENCES "ProviderCallLink"("walletId", "source", "externalRef") ON DELETE CASCADE ON UPDATE CASCADE;

-- Fixture-only provenance. A live adapter needs its own trust review.
ALTER TABLE "ProviderCallLink" ADD CHECK ("source" = 'synthetic-v1');
ALTER TABLE "ProviderAcknowledgement" ADD CHECK ("kind" IN ('accepted', 'completed', 'cancelled', 'failed'));

ALTER TABLE "ProviderCallLink" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ProviderCallLink" FORCE ROW LEVEL SECURITY;
CREATE POLICY "link_read" ON "ProviderCallLink" FOR SELECT
    USING ("walletId" = ANY(string_to_array(current_setting('app.wallet_ids', true), ',')));
CREATE POLICY "link_append" ON "ProviderCallLink" FOR INSERT
    WITH CHECK ("walletId" = ANY(string_to_array(current_setting('app.wallet_ids', true), ','))
      AND EXISTS (SELECT FROM "GatewayReservation" r WHERE r.id = "ProviderCallLink"."reservationId"
          AND r."walletId" = "ProviderCallLink"."walletId" AND r.provider = 'synthetic'
          AND r."runId" IS NOT NULL AND r."attemptedAt" IS NOT NULL));

ALTER TABLE "ProviderAcknowledgement" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ProviderAcknowledgement" FORCE ROW LEVEL SECURITY;
CREATE POLICY "report_read" ON "ProviderAcknowledgement" FOR SELECT
    USING ("walletId" = ANY(string_to_array(current_setting('app.wallet_ids', true), ',')));
CREATE POLICY "report_append" ON "ProviderAcknowledgement" FOR INSERT
    WITH CHECK ("walletId" = ANY(string_to_array(current_setting('app.wallet_ids', true), ',')));
