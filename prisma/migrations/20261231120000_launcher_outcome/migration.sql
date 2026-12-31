CREATE TABLE "GatewayLauncherOutcome" (
    "walletId" TEXT NOT NULL REFERENCES "Wallet"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "agentId" TEXT NOT NULL,
    "runId" UUID NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT (clock_timestamp() AT TIME ZONE 'UTC'),
    "status" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    PRIMARY KEY ("walletId", "agentId", "runId"),
    CHECK (("status", "reason") IN (
        ('completed', 'verified_steps'), ('partial', 'incomplete_steps'),
        ('failed', 'process_failed'), ('unknown', 'unverified')
    ))
);

ALTER TABLE "GatewayLauncherOutcome" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "GatewayLauncherOutcome" FORCE ROW LEVEL SECURITY;
CREATE POLICY "launcher_outcome_read" ON "GatewayLauncherOutcome" FOR SELECT
    USING ("walletId" = ANY(string_to_array(current_setting('app.wallet_ids', true), ',')));
CREATE POLICY "launcher_outcome_append" ON "GatewayLauncherOutcome" FOR INSERT
    WITH CHECK ("walletId" = ANY(string_to_array(current_setting('app.wallet_ids', true), ',')));
