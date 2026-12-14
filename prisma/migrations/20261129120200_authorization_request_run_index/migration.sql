-- Keep the concurrent build as the only statement in this migration.
CREATE INDEX CONCURRENTLY "AuthorizationRequest_agentId_runId_idx" ON "AuthorizationRequest"("agentId", "runId");
