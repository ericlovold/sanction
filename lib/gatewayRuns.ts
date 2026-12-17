import { db } from "@/lib/db"

export type GatewayRun = {
  runId: string
  startedAt: Date
  settled: number
  pending: number
  uncertain: number
  released: number
  denied: number
  complete: boolean
  costUsd: number | null
}

const pageSize = 30

export async function getGatewayRuns(walletId: string, agentId: string) {
  // Page by first activity across both sources before joining usage. A denial
  // can start a run, or be its only record. Keep the whole receipt in one snapshot.
  const rows = await db.$queryRaw<GatewayRun[]>`
    WITH events AS (
      SELECT "runId", "createdAt", false AS denial
      FROM "GatewayReservation"
      WHERE "walletId" = ${walletId} AND "agentId" = ${agentId} AND "runId" IS NOT NULL
      UNION ALL
      SELECT "runId", "createdAt", true AS denial
      FROM "AuthorizationRequest"
      WHERE "agentId" = ${agentId} AND "runId" IS NOT NULL
        AND status = 'denied' AND category = 'gateway' AND kind = 'tool' AND action = 'invoke'
        AND "detailsJson"->>'code' = 'GATEWAY_BUDGET_EXCEEDED'
        AND "detailsJson"->>'wallet_id' = ${walletId}
    ), recent AS (
      SELECT "runId", min("createdAt") AS "startedAt", count(*) FILTER (WHERE denial)::int AS denied
      FROM events
      GROUP BY "runId"
      ORDER BY "startedAt" DESC, "runId"
      LIMIT ${pageSize + 1}
    ), receipts AS (
      SELECT a."runId", a."startedAt", a.denied,
        count(*) FILTER (WHERE r.status = 'settled')::int AS settled,
        count(*) FILTER (WHERE r.status = 'pending')::int AS pending,
        count(*) FILTER (WHERE r.status = 'uncertain')::int AS uncertain,
        count(*) FILTER (WHERE r.status = 'released')::int AS released,
        count(r.id) = count(*) FILTER (
          WHERE r.status = 'released' OR (r.status = 'settled' AND l.id IS NOT NULL)
        ) AS complete,
        sum(l."costUsd"::numeric)::float8 AS recorded
      FROM recent a
      LEFT JOIN "GatewayReservation" r ON r."runId" = a."runId"
        AND r."walletId" = ${walletId} AND r."agentId" = ${agentId}
      LEFT JOIN "TokenLog" l ON l."gatewayReservationId" = r.id AND l."agentId" = r."agentId"
      GROUP BY a."runId", a."startedAt", a.denied
    )
    SELECT "runId", "startedAt", denied, settled, pending, uncertain, released, complete,
      coalesce(recorded, CASE WHEN complete THEN 0 END) AS "costUsd"
    FROM receipts
    ORDER BY "startedAt" DESC, "runId"
  `
  return { runs: rows.slice(0, pageSize), hasMore: rows.length > pageSize }
}
