import { walletFreezeState } from "./freeze"
import type { Prisma } from "./generated/prisma/client"
import { withTenant } from "./rls"
import { isRunId } from "./runId"
import { isOutcomeStatus, lockRunAgent, type OutcomeStatus } from "./runOutcome"

export const launcherReasons = {
  completed: "verified_steps", partial: "incomplete_steps", failed: "process_failed", unknown: "unverified",
} as const satisfies Record<OutcomeStatus, string>

export type LauncherReport = { status: OutcomeStatus; reason: typeof launcherReasons[OutcomeStatus] }
export type LauncherOutcome = LauncherReport & { recordedAt: Date }

export function parseLauncherOutcome(value: unknown): LauncherReport | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 2 ||
    !Object.hasOwn(value, "status") || !Object.hasOwn(value, "reason")) return null
  const { status, reason } = value as Record<string, unknown>
  if (!isOutcomeStatus(status) || reason !== launcherReasons[status]) return null
  return { status, reason: launcherReasons[status] }
}

// Preview deployments can share the production DB before this migration ships.
async function available(tx: Prisma.TransactionClient) {
  if (process.env.VERCEL_ENV !== "preview") return true
  const [schema] = await tx.$queryRaw<{ ready: boolean }[]>`
    SELECT to_regclass('"GatewayLauncherOutcome"') IS NOT NULL AS ready
  `
  return schema.ready
}

export async function getLauncherOutcomes(
  walletId: string, agentId: string, runIds: string[],
): Promise<Map<string, LauncherOutcome>> {
  const ids = runIds.filter(isRunId)
  const reports = new Map<string, LauncherOutcome>()
  if (!ids.length) return reports
  return withTenant(walletId, async tx => {
    if (!await available(tx)) return reports
    const rows = await tx.gatewayLauncherOutcome.findMany({
      where: { walletId, agentId, runId: { in: ids } },
      select: { runId: true, status: true, reason: true, recordedAt: true },
    })
    for (const { runId, recordedAt, ...data } of rows) {
      const report = parseLauncherOutcome(data)
      if (report) reports.set(runId, { ...report, recordedAt })
    }
    return reports
  })
}

export async function recordLauncherOutcome(
  walletId: string, agentId: string, runId: string, report: LauncherReport, apiKeyHash: string,
): Promise<"saved" | "conflict" | "missing" | "frozen" | "unavailable"> {
  const parsed = parseLauncherOutcome(report)
  if (!parsed || !apiKeyHash || !isRunId(runId)) return "missing"
  return withTenant(walletId, async tx => {
    if (!await available(tx)) return "unavailable"
    // Recheck the credential after acquiring the lock, including on retries.
    const agent = await lockRunAgent(tx, walletId, agentId, runId)
    if (!agent?.isActive || agent.apiKeyHash !== apiKeyHash ||
      (agent.expiresAt && agent.expiresAt <= new Date())) return "missing"

    const freeze = await walletFreezeState(tx, walletId)
    if (freeze.frozen) return freeze.unverified ? "unavailable" : "frozen"

    const scope = { walletId, agentId, runId }
    const prior = await tx.gatewayLauncherOutcome.findUnique({
      where: { walletId_agentId_runId: scope }, select: { status: true, reason: true },
    })
    if (prior) return prior.status === parsed.status && prior.reason === parsed.reason ? "saved" : "conflict"
    await tx.gatewayLauncherOutcome.create({ data: { ...scope, ...parsed }, select: { runId: true } })
    return "saved"
  })
}
