-- The Agent update serializes controls for the same agent. Assign the order
-- after that write. The database clock here samples insert time, not commit.
CREATE TABLE "AgentControlReceipt" (
    "id" TEXT PRIMARY KEY,
    "walletId" TEXT NOT NULL REFERENCES "Wallet"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "agentId" TEXT NOT NULL,
    "ordinal" BIGSERIAL NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT (clock_timestamp() AT TIME ZONE 'UTC'),
    "active" BOOLEAN NOT NULL,
    "source" TEXT NOT NULL,
    "actorUserId" TEXT,
    "tokensRevoked" INTEGER NOT NULL,
    CHECK (("source" = 'dashboard_user' AND "actorUserId" IS NOT NULL)
        OR ("source" IN ('dashboard_key', 'api_key') AND "actorUserId" IS NULL)),
    CHECK ("tokensRevoked" >= 0 AND (NOT "active" OR "tokensRevoked" = 0))
);
CREATE INDEX "AgentControlReceipt_walletId_agentId_ordinal_idx"
    ON "AgentControlReceipt"("walletId", "agentId", "ordinal");

ALTER TABLE "AgentControlReceipt" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AgentControlReceipt" FORCE ROW LEVEL SECURITY;
CREATE POLICY "control_read" ON "AgentControlReceipt" FOR SELECT
    USING ("walletId" = ANY(string_to_array(current_setting('app.wallet_ids', true), ',')));
CREATE POLICY "control_append" ON "AgentControlReceipt" FOR INSERT
    WITH CHECK ("walletId" = ANY(string_to_array(current_setting('app.wallet_ids', true), ',')));
