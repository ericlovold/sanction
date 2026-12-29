-- Keep the concurrent build as the only statement in this migration.
CREATE INDEX CONCURRENTLY "GatewayReservation_agentId_runId_idx" ON "GatewayReservation"("agentId", "runId");
