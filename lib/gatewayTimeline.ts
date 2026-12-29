import { db } from "./db"
import { logger } from "./log"
import { isRunId } from "./runId"

const log = logger("gateway-timeline")
type CallKey = { id: string; walletId: string; agentId: string; runId: string }

// These are observations, never authority. A missing observation must neither
// re-send a request nor prevent settlement of an existing budget hold.
export async function observeGatewayFetch(key: CallKey, send: () => Promise<Response>) {
  const attemptedAt = new Date()
  const record = async (outcome?: { responseAt: Date; httpStatus: number } | { failedAt: Date }) => {
    try {
      await db.gatewayReservation.updateMany({
        where: { ...key, responseAt: null, failedAt: null, ...(!outcome && { attemptedAt: null }) },
        data: { attemptedAt, ...outcome },
      })
    } catch {
      log.warn("Gateway observation unavailable", { reservationId: key.id })
    }
  }
  // Start the dispatch write alongside fetch. The second write carries the
  // original timestamp too, so it can stand alone if the first write failed.
  let attempt: Promise<void> | undefined
  let response: Response
  try {
    const pending = send()
    attempt = record()
    response = await pending
  } catch (error) {
    await Promise.all([attempt, record({ failedAt: new Date() })])
    throw error
  }
  await Promise.all([attempt, record({ responseAt: new Date(), httpStatus: response.status })])
  return response
}

export type GatewayCall = {
  id: string
  provider: string
  model: string
  status: "pending" | "settled" | "released" | "uncertain" | "denied"
  createdAt: Date
  attemptedAt: Date | null
  responseAt: Date | null
  httpStatus: number | null
  failedAt: Date | null
  settledAt: Date | null
}

const pageSize = 20

export async function getGatewayTimeline(walletId: string, agentId: string, runId: string) {
  if (!isRunId(runId)) return { calls: [], hasMore: false }
  // A preview can point at the production database before its migration.
  if (process.env.VERCEL_ENV === "preview") {
    const [column] = await db.$queryRaw<unknown[]>`SELECT 1 FROM pg_catalog.pg_attribute
      WHERE attrelid = '"GatewayReservation"'::regclass AND attname = 'attemptedAt' AND NOT attisdropped`
    if (!column) return { calls: [], hasMore: false }
  }
  // Mirror getGatewayRuns' attribution. A client run label alone never identifies
  // an agent. A budget denial has its own decision ID and no reservation.
  const rows = await db.$queryRaw<GatewayCall[]>`
    SELECT id, provider, model, status, "createdAt", "attemptedAt", "responseAt", "httpStatus", "failedAt", "settledAt"
    FROM "GatewayReservation"
    WHERE "walletId" = ${walletId} AND "agentId" = ${agentId} AND "runId" = ${runId}::uuid
    UNION ALL
    SELECT id, "detailsJson"->>'provider', "detailsJson"->>'model', 'denied', "createdAt", NULL, NULL, NULL, NULL, NULL
    FROM "AuthorizationRequest"
    WHERE "agentId" = ${agentId} AND "runId" = ${runId}::uuid
      AND status = 'denied' AND category = 'gateway' AND kind = 'tool' AND action = 'invoke'
      AND "detailsJson"->>'code' = 'GATEWAY_BUDGET_EXCEEDED'
      AND "detailsJson"->>'wallet_id' = ${walletId}
    ORDER BY "createdAt" DESC, id DESC
    LIMIT ${pageSize + 1}
  `
  return { calls: rows.slice(0, pageSize), hasMore: rows.length > pageSize }
}
