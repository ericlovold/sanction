CREATE TABLE "GatewayRunOutcome" (
    "id" TEXT PRIMARY KEY,
    "walletId" TEXT NOT NULL REFERENCES "Wallet"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "agentId" TEXT NOT NULL,
    "runId" UUID NOT NULL,
    "ordinal" BIGSERIAL NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT (clock_timestamp() AT TIME ZONE 'UTC'),
    "status" TEXT NOT NULL CHECK ("status" IN ('completed', 'partial', 'failed', 'unknown')),
    "actorUserId" TEXT
);
CREATE INDEX "GatewayRunOutcome_walletId_agentId_runId_ordinal_idx"
    ON "GatewayRunOutcome"("walletId", "agentId", "runId", "ordinal" DESC);

ALTER TABLE "GatewayRunOutcome" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "GatewayRunOutcome" FORCE ROW LEVEL SECURITY;
CREATE POLICY "run_outcome_read" ON "GatewayRunOutcome" FOR SELECT
    USING ("walletId" = ANY(string_to_array(current_setting('app.wallet_ids', true), ',')));
CREATE POLICY "run_outcome_append" ON "GatewayRunOutcome" FOR INSERT
    WITH CHECK ("walletId" = ANY(string_to_array(current_setting('app.wallet_ids', true), ',')));
