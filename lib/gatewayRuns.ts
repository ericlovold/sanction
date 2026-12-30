import { Prisma } from "./generated/prisma/client"
import { hasTokenCacheColumns } from "./tokenCacheColumns"
import { isRunId } from "./runId"
import { db } from "@/lib/db"

export type GatewayRunModel = {
  provider: string
  model: string
  calls: number
  tokensIn: number
  tokensOut: number
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  costUsd: number
}

export type GatewayRun = {
  models: GatewayRunModel[]
  execution?: {
    ok: number
    errors: number
    failed: number
    attempted: number
    unknown: number
    lastError: number | null
  }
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

export async function getGatewayRuns(walletId: string, agentId: string, anchor?: string) {
  if (anchor !== undefined && !isRunId(anchor)) return { runs: [], hasMore: false }
  // Keep receipt links stable even after the agent has run another 30 times.
  const anchorFilter = anchor ? Prisma.sql`
    JOIN (SELECT "startedAt" AS cutoff FROM grouped WHERE "runId" = ${anchor}::uuid) target
      ON "startedAt" < cutoff OR ("startedAt" = cutoff AND "runId" >= ${anchor}::uuid)
  ` : Prisma.empty
  // Page by first activity across both sources before joining usage. A denial
  // can start a run, or be its only record. Keep the whole receipt in one snapshot.
  const cacheTotals = await hasTokenCacheColumns(db) ? Prisma.sql`
        -- A partial cache count would understate usage. Preserve explicit zeros.
        CASE WHEN count(l."cacheReadTokens") = count(l.id)
          THEN sum(l."cacheReadTokens") END AS "cacheReadTokens",
        CASE WHEN count(l."cacheWriteTokens") = count(l.id)
          THEN sum(l."cacheWriteTokens") END AS "cacheWriteTokens"
    ` : Prisma.sql`NULL::bigint AS "cacheReadTokens", NULL::bigint AS "cacheWriteTokens"`
  // Pre-migration previews share production's database. Missing fields read as
  // null through JSON there. Keep direct column reads on the production path.
  const observations = process.env.VERCEL_ENV === "preview" ? Prisma.sql`
    (to_jsonb(r)->>'attemptedAt')::timestamp AS "attemptedAt",
    (to_jsonb(r)->>'responseAt')::timestamp AS "responseAt",
    (to_jsonb(r)->>'httpStatus')::int AS "httpStatus",
    (to_jsonb(r)->>'failedAt')::timestamp AS "failedAt"
  ` : Prisma.sql`r."attemptedAt", r."responseAt", r."httpStatus", r."failedAt"`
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
    ), grouped AS (
      SELECT "runId", min("createdAt") AS "startedAt", count(*) FILTER (WHERE denial)::int AS denied
      FROM events
      GROUP BY "runId"
    ), recent AS (
      SELECT grouped.* FROM grouped ${anchorFilter}
      ORDER BY "startedAt" DESC, "runId"
      LIMIT ${pageSize + 1}
    ), scoped AS (
      SELECT a.*, r.id, r."agentId", r.provider, r.status, ${observations}
      FROM recent a
      LEFT JOIN "GatewayReservation" r ON r."runId" = a."runId"
        AND r."walletId" = ${walletId} AND r."agentId" = ${agentId}
    ), execution AS (
      -- Count every reservation once, independent of accounting and timeline pagination.
      SELECT "runId", jsonb_build_object(
        'ok', count(*) FILTER (WHERE outcome = 'ok'),
        'errors', count(*) FILTER (WHERE outcome = 'error'),
        'failed', count(*) FILTER (WHERE outcome = 'failed'),
        'attempted', count(*) FILTER (WHERE outcome = 'attempted'),
        'unknown', count(id) FILTER (WHERE outcome = 'unknown'),
        'lastError', (array_agg("httpStatus" ORDER BY "responseAt" DESC, id DESC)
          FILTER (WHERE outcome = 'error'))[1]
      ) AS execution
      FROM (
        SELECT "runId", id, "responseAt", "httpStatus", CASE
          WHEN "responseAt" IS NOT NULL AND "httpStatus" BETWEEN 200 AND 299 THEN 'ok'
          WHEN "responseAt" IS NOT NULL AND "httpStatus" IS NOT NULL THEN 'error'
          WHEN "responseAt" IS NULL AND "failedAt" IS NOT NULL THEN 'failed'
          WHEN "responseAt" IS NULL AND "attemptedAt" IS NOT NULL THEN 'attempted'
          ELSE 'unknown'
        END AS outcome
        FROM scoped
      ) observed
      GROUP BY "runId"
    ), per_model AS (
      SELECT r."runId", r."startedAt", r.denied, r.provider, l.model,
        count(l.id) AS calls,
        sum(l."tokensIn") AS "tokensIn", sum(l."tokensOut") AS "tokensOut",
        ${cacheTotals},
        count(*) FILTER (WHERE r.status = 'settled')::int AS settled,
        count(*) FILTER (WHERE r.status = 'pending')::int AS pending,
        count(*) FILTER (WHERE r.status = 'uncertain')::int AS uncertain,
        count(*) FILTER (WHERE r.status = 'released')::int AS released,
        count(r.id) = count(*) FILTER (
          WHERE r.status = 'released' OR (r.status = 'settled' AND l.id IS NOT NULL)
        ) AS complete,
        sum(l."costUsd"::numeric) AS recorded
      FROM scoped r
      LEFT JOIN "TokenLog" l ON l."gatewayReservationId" = r.id AND l."agentId" = r."agentId"
      GROUP BY r."runId", r."startedAt", r.denied, r.provider, l.model
    )
    SELECT "runId", "startedAt", denied, e.execution,
      sum(settled)::int AS settled, sum(pending)::int AS pending,
      sum(uncertain)::int AS uncertain, sum(released)::int AS released,
      bool_and(complete) AS complete,
      coalesce(sum(recorded), CASE WHEN bool_and(complete) THEN 0 END)::float8 AS "costUsd",
      coalesce(jsonb_agg(jsonb_build_object(
        'provider', provider, 'model', model, 'calls', calls,
        'tokensIn', "tokensIn", 'tokensOut', "tokensOut",
        'cacheReadTokens', "cacheReadTokens", 'cacheWriteTokens', "cacheWriteTokens",
        'costUsd', recorded
      ) ORDER BY recorded DESC, provider, model) FILTER (WHERE calls > 0), '[]'::jsonb) AS models
    FROM per_model JOIN execution e USING ("runId")
    GROUP BY "runId", "startedAt", denied, e.execution
    ORDER BY "startedAt" DESC, "runId"
  `
  return { runs: rows.slice(0, pageSize), hasMore: rows.length > pageSize }
}
