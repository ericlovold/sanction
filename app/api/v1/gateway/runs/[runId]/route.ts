import { NextRequest, NextResponse } from "next/server"
import { authenticateAgent } from "@/lib/auth"
import { db } from "@/lib/db"
import { isRunId } from "@/lib/runId"

const headers = { "Cache-Control": "no-store" }

type ReceiptTotals = {
  total: number
  settled: number
  pending: number
  uncertain: number
  released: number
  complete: number
  costUsd: number | null
  denials: number
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ runId: string }> }) {
  const { agent, error } = await authenticateAgent(req)
  if (!agent) return NextResponse.json({ error }, { status: 401, headers })

  const { runId } = await params
  if (!isRunId(runId)) return NextResponse.json({ error: "Invalid run ID" }, { status: 400, headers })

  // A single snapshot keeps settlement and the linked usage observation consistent.
  // Self-reported token logs have no reservation and cannot enter this total.
  const [row] = await db.$queryRaw<ReceiptTotals[]>`
    SELECT count(*)::int AS total,
      count(*) FILTER (WHERE r.status = 'settled')::int AS settled,
      count(*) FILTER (WHERE r.status = 'pending')::int AS pending,
      count(*) FILTER (WHERE r.status = 'uncertain')::int AS uncertain,
      count(*) FILTER (WHERE r.status = 'released')::int AS released,
      count(*) FILTER (WHERE r.status = 'released' OR (r.status = 'settled' AND l.id IS NOT NULL))::int AS complete,
      sum(l."costUsd"::numeric)::float8 AS "costUsd",
      (SELECT count(*)::int FROM "AuthorizationRequest" d
       WHERE d."agentId" = ${agent.id} AND d."runId" = ${runId}::uuid
         AND d.status = 'denied' AND d.category = 'gateway' AND d.kind = 'tool' AND d.action = 'invoke'
         AND d."detailsJson"->>'code' = 'GATEWAY_BUDGET_EXCEEDED'
         AND d."detailsJson"->>'wallet_id' = ${agent.walletId}) AS denials
    FROM "GatewayReservation" r
    LEFT JOIN "TokenLog" l ON l."gatewayReservationId" = r.id AND l."agentId" = r."agentId"
    WHERE r."agentId" = ${agent.id} AND r."walletId" = ${agent.walletId} AND r."runId" = ${runId}::uuid
  `
  if (!row.total && !row.denials) {
    return NextResponse.json({ error: "No gateway records for this run", code: "GATEWAY_RUN_NOT_FOUND" }, { status: 404, headers })
  }

  const complete = row.total === row.complete
  return NextResponse.json({
    run_id: runId,
    recorded_cost_usd: row.costUsd ?? (complete ? 0 : null),
    accounting_complete: complete,
    reservations: { settled: row.settled, pending: row.pending, uncertain: row.uncertain, released: row.released },
    budget_denials: row.denials,
  }, { headers })
}
