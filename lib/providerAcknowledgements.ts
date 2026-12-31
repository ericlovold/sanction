import { Prisma } from "./generated/prisma/client"
import { withTenant } from "./rls"
import { isRunId as isUuidV4 } from "./runId"

// An internal rehearsal adapter. The fixture supplies trusted call identity
// separately from the report. No live route, client-selected source or payload.
const source = "synthetic-v1"
const kinds = ["accepted", "cancelled", "completed", "failed"] as const
type Scope = { walletId: string; agentId: string; runId: string; reservationId: string }
type Report = { eventId: string; externalRef: string; kind: typeof kinds[number]; sourceAt: string }
export type Acknowledgement = Omit<Report, "sourceAt"> & {
  source: typeof source
  sourceAt: Date
  observedAt: Date
}

function validScope(scope: Scope) {
  return [scope.walletId, scope.agentId, scope.reservationId].every(id =>
    typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id)) &&
    typeof scope.runId === "string" && isUuidV4(scope.runId)
}

function reservation({ walletId, agentId, runId, reservationId }: Scope) {
  return { id: reservationId, walletId, agentId, runId, provider: "synthetic", attemptedAt: { not: null } }
}

export async function bindSyntheticCall(scope: Scope, externalRef: string) {
  if (!validScope(scope) || typeof externalRef !== "string" || !isUuidV4(externalRef)) return "invalid"
  const { walletId, reservationId } = scope
  return withTenant(walletId, async tx => {
    const call = await tx.gatewayReservation.findFirst({ where: reservation(scope), select: { id: true } })
    if (!call) return "unmatched"
    const data = { walletId, source, externalRef, reservationId }
    const inserted = await tx.providerCallLink.createMany({ data: [data], skipDuplicates: true })
    if (inserted.count) return "bound"
    const same = await tx.providerCallLink.findFirst({ where: data, select: { reservationId: true } })
    return same ? "replay" : "conflict"
  })
}

export async function recordSyntheticAcknowledgement(scope: Scope, report: Report) {
  const { externalRef, eventId, kind } = report
  if (!validScope(scope) || typeof externalRef !== "string" || !isUuidV4(externalRef) ||
    typeof eventId !== "string" || !isUuidV4(eventId) || !kinds.includes(kind) ||
    typeof report.sourceAt !== "string" || !/^[1-9]\d{3}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(report.sourceAt)) return "invalid"
  const sourceAt = new Date(report.sourceAt)
  if (!Number.isFinite(sourceAt.valueOf()) || sourceAt.toISOString() !== report.sourceAt) return "invalid"

  const { walletId, reservationId } = scope
  return withTenant(walletId, async tx => {
    const link = await tx.providerCallLink.findFirst({
      where: { walletId, reservationId, source, externalRef, reservation: reservation(scope) },
      select: { reservationId: true },
    })
    if (!link) return "unmatched"

    // Both inserts arbitrate concurrent deliveries in Postgres. A duplicate
    // never replaces the first observation or changes the gateway hold.
    const data = { walletId, source, eventId, externalRef, kind, sourceAt }
    const inserted = await tx.providerAcknowledgement.createMany({ data: [data], skipDuplicates: true })
    if (inserted.count) return "recorded"
    const same = await tx.providerAcknowledgement.findFirst({ where: data, select: { eventId: true } })
    return same ? "replay" : "conflict"
  })
}

const reportLimit = 10

export async function syntheticEvidence(walletId: string, agentId: string, runId: string, ids: string[]) {
  const evidence = new Map<string, { acknowledgements: Acknowledgement[]; moreReports: boolean }>()
  if (!ids.length) return evidence
  return withTenant(walletId, async tx => {
    // Bound each call independently so one busy call cannot hide another.
    const rows = await tx.$queryRaw<(Acknowledgement & { reservationId: string })[]>`
      SELECT l."reservationId", l.source, l."externalRef", e.*
      FROM "ProviderCallLink" l JOIN "GatewayReservation" r ON r.id = l."reservationId"
      CROSS JOIN LATERAL (
        SELECT "eventId", kind, "sourceAt", "observedAt" FROM "ProviderAcknowledgement"
        WHERE "walletId" = l."walletId" AND source = l.source AND "externalRef" = l."externalRef"
        ORDER BY "observedAt" DESC, "eventId" DESC LIMIT ${reportLimit + 1}
      ) e
      WHERE l."walletId" = ${walletId} AND l.source = ${source} AND l."reservationId" IN (${Prisma.join(ids)})
        AND r."walletId" = l."walletId" AND r."agentId" = ${agentId} AND r."runId" = ${runId}::uuid
        AND r.provider = 'synthetic' AND r."attemptedAt" IS NOT NULL
      ORDER BY e."observedAt" DESC, e."eventId" DESC
    `
    for (const { reservationId, ...report } of rows) {
      const entry = evidence.get(reservationId) ?? { acknowledgements: [], moreReports: false }
      if (entry.acknowledgements.length < reportLimit) entry.acknowledgements.push(report)
      else entry.moreReports = true
      evidence.set(reservationId, entry)
    }
    return evidence
  })
}
