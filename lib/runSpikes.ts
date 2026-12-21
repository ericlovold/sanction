import { createHash } from "node:crypto"
import { db } from "./db"
import { getGatewayRuns } from "./gatewayRuns"
import { withTenant } from "./rls"
import { comparable, runBaseline } from "./runReceiptView"
import { isRunId } from "./runId"
import { sendRunSpikeSlack } from "./webhooks"

const RULE = "gateway_run_spike"
const MINUTE = 60_000

type Spike = {
  agentId: string
  agentName: string
  runId: string
  startedAt: Date
  costUsd: number
  median: number
  count: number
}

// Home reads snapshots only. Viewing a wallet cannot cause a Slack post.
export async function recentRunSpikes(walletId: string, now: Date): Promise<Spike[]> {
  const rows = await withTenant(walletId, tx => tx.usageAlert.findMany({
    where: { walletId, rule: RULE, windowEnd: { gte: new Date(+now - 24 * 60 * MINUTE), lte: now } },
    orderBy: [{ windowEnd: "desc" }, { id: "desc" }], take: 3,
    select: { subjectKey: true, windowStart: true, evidence: true, observedNanos: true, thresholdNanos: true },
  }))
  return rows.flatMap(row => {
    const data = row.evidence
    if (!data || typeof data !== "object" || Array.isArray(data) ||
        typeof data.runId !== "string" || !isRunId(data.runId) ||
        typeof data.agentName !== "string" || typeof data.count !== "number") return []
    return [{
      agentId: row.subjectKey, agentName: data.agentName, runId: data.runId,
      startedAt: row.windowStart, costUsd: Number(row.observedNanos) / 1e9,
      median: Number(row.thresholdNanos) / 2e9, count: data.count,
    }]
  })
}

async function recordSpike(walletId: string, spike: Spike, lastActivity: Date) {
  const dedupeKey = createHash("sha256").update(JSON.stringify([RULE, spike.agentId, spike.runId])).digest("hex")
  const { count } = await withTenant(walletId, tx => tx.usageAlert.createMany({
    data: [{
      walletId, rule: RULE, dedupeKey, subjectType: "agent", subjectKey: spike.agentId, provider: "gateway",
      windowStart: spike.startedAt, windowEnd: lastActivity,
      observedNanos: BigInt(Math.round(spike.costUsd * 1e9)),
      thresholdNanos: BigInt(Math.round(spike.median * 2e9)),
      evidence: { runId: spike.runId, agentName: spike.agentName, count: spike.count },
    }],
    skipDuplicates: true,
  }))
  // The unique insert wins the right to notify. Avoid duplicate posts even if
  // Slack times out after accepting a message. Home survives delivery failures.
  if (!count) return "duplicate"
  if (!await sendRunSpikeSlack(walletId, spike)) return "recorded"
  await withTenant(walletId, tx => tx.usageAlert.updateMany({
    where: { walletId, dedupeKey }, data: { notifiedAt: new Date() },
  }))
  return "sent"
}

type Candidate = { agentId: string; walletId: string; name: string; runId: string; lastActivity: Date }

// Only the authenticated scheduler discovers active agents across wallets.
// Allow five quiet minutes after settlement. This does not imply job completion.
export async function scanRunSpikes(now = new Date()) {
  const deadline = Date.now() + 240_000
  const from = new Date(+now - 60 * MINUTE)
  const quiet = new Date(+now - 5 * MINUTE)
  const candidates = await db.$queryRaw<Candidate[]>`
    SELECT r."agentId", r."walletId", a.name, r."runId", max(r."settledAt") AS "lastActivity"
    FROM "GatewayReservation" r
    JOIN "Agent" a ON a.id = r."agentId" AND a."walletId" = r."walletId"
    WHERE r."runId" IS NOT NULL AND r."settledAt" >= ${from}
    GROUP BY r."agentId", r."walletId", a.name, r."runId"
    HAVING max(r."settledAt") <= ${quiet}
    ORDER BY "lastActivity" DESC, r."agentId", r."runId"
  `
  const groups = new Map<string, Candidate[]>()
  for (const row of candidates) {
    const group = groups.get(row.agentId) ?? []
    group.push(row)
    groups.set(row.agentId, group)
  }
  const result = { checked: 0, recorded: 0, sent: 0, failed: 0, deferred: 0 }
  for (const group of groups.values()) {
    if (Date.now() >= deadline) { result.deferred += group.length; continue }
    const { agentId, walletId, name } = group[0]
    try {
      const { runs, hasMore } = await getGatewayRuns(walletId, agentId)
      for (const { runId, lastActivity } of group) {
        if (Date.now() >= deadline) { result.deferred++; continue }
        // Retrieve a full comparison window if newer runs pushed this one down.
        const offset = runs.findIndex(r => r.runId === runId)
        const needsWindow = offset < 0 || (offset > 0 && hasMore && runs.slice(offset + 1).filter(comparable).length < 7)
        const window = needsWindow ? (await getGatewayRuns(walletId, agentId, runId)).runs : runs.slice(offset)
        if (window[0]?.runId !== runId) continue
        result.checked++
        const run = window[0]
        if (!comparable(run)) continue
        const baseline = runBaseline(run, window.slice(1))
        if (!baseline?.unusual) continue
        // A second call could have settled between discovery and the receipt read.
        const resumed = await db.gatewayReservation.findFirst({
          where: { walletId, agentId, runId, settledAt: { gt: lastActivity } },
          select: { id: true },
        })
        if (resumed) continue
        const delivery = await recordSpike(walletId, {
          agentId, agentName: name, runId, startedAt: run.startedAt, costUsd: run.costUsd,
          median: baseline.median, count: baseline.count,
        }, lastActivity)
        if (delivery !== "duplicate") result.recorded++
        if (delivery === "sent") result.sent++
      }
    } catch {
      result.failed++
    }
  }
  return result
}
