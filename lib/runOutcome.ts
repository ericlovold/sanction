import type { Prisma } from "./generated/prisma/client"
import { withTenant } from "./rls"
import { isRunId } from "./runId"

export type OutcomeStatus = "completed" | "partial" | "failed" | "unknown"
export type RunOutcome = { status: OutcomeStatus; recordedAt: Date }

export function isOutcomeStatus(value: unknown): value is OutcomeStatus {
  return value === "completed" || value === "partial" || value === "failed" || value === "unknown"
}

// A preview may share the production database before the migration lands.
async function outcomesAvailable(tx: Prisma.TransactionClient) {
  if (process.env.VERCEL_ENV !== "preview") return true
  const [schema] = await tx.$queryRaw<{ ready: boolean }[]>`
    SELECT to_regclass('"GatewayRunOutcome"') IS NOT NULL AS ready
  `
  return schema.ready
}

export async function getRunOutcomes(
  walletId: string, agentId: string, runIds: string[],
): Promise<Map<string, RunOutcome> | null> {
  const ids = runIds.filter(isRunId)
  return withTenant(walletId, async tx => {
    if (!await outcomesAvailable(tx)) return null
    if (!ids.length) return new Map<string, RunOutcome>()
    const rows = await tx.$queryRaw<(RunOutcome & { runId: string })[]>`
      SELECT DISTINCT ON ("runId") "runId", status, "recordedAt"
      FROM "GatewayRunOutcome"
      WHERE "walletId" = ${walletId} AND "agentId" = ${agentId} AND "runId" = ANY(${ids}::uuid[])
      ORDER BY "runId", ordinal DESC
    `
    return new Map(rows.map(({ runId, status, recordedAt }) => [runId, { status, recordedAt }]))
  })
}

// Both writers must establish run membership under the same agent lock.
export async function lockRunAgent(
  tx: Prisma.TransactionClient, walletId: string, agentId: string, runId: string,
) {
  // Match getGatewayRuns, including runs with only a gateway budget denial.
  const [run] = await tx.$queryRaw<{ apiKeyHash: string; isActive: boolean; expiresAt: Date | null }[]>`
    SELECT "apiKeyHash", "isActive", "expiresAt" FROM "Agent"
    WHERE id = ${agentId} AND "walletId" = ${walletId}
      AND (EXISTS (
        SELECT 1 FROM "GatewayReservation"
        WHERE "walletId" = ${walletId} AND "agentId" = ${agentId} AND "runId" = ${runId}::uuid
      ) OR EXISTS (
        SELECT 1 FROM "AuthorizationRequest"
        WHERE "agentId" = ${agentId} AND "runId" = ${runId}::uuid
          AND status = 'denied' AND category = 'gateway' AND kind = 'tool' AND action = 'invoke'
          AND "detailsJson"->>'code' = 'GATEWAY_BUDGET_EXCEEDED'
          AND "detailsJson"->>'wallet_id' = ${walletId}
      ))
    FOR NO KEY UPDATE
  `
  return run
}

// Called after dashboard authorization. Hold the agent in its wallet through
// insertion and serialize corrections before the database assigns ordinals.
export async function recordRunOutcome(input: {
  walletId: string; agentId: string; runId: string; status: OutcomeStatus; actorUserId: string | null
}): Promise<boolean> {
  const { walletId, agentId, runId, status, actorUserId } = input
  if (!isRunId(runId) || !isOutcomeStatus(status)) return false
  return withTenant(walletId, async tx => {
    if (!await outcomesAvailable(tx)) return false
    const run = await lockRunAgent(tx, walletId, agentId, runId)
    if (!run) return false
    await tx.gatewayRunOutcome.create({
      data: { walletId, agentId, runId, status, actorUserId },
      select: { id: true },
    })
    return true
  })
}
