import { sealToolRequest } from "./toolRequest"
import { after } from "next/server"
import { db } from "./db"
import { deliverEvent } from "./webhooks"
import { humanRejectionNote } from "./decisions"

export type ApprovalDecision = "approve" | "reject"

const SOURCE_AUTHORIZATION_REQUEST = "authorization_request"
const DEFAULT_SPEND_GRANT_TTL_MINS = 15

type ApprovalClient = Pick<typeof db, "pendingApproval">
type ApprovalWorkflowClient = Pick<typeof db, "pendingApproval" | "authorizationRequest" | "grant">

type EscalationPolicy = { escalationTimeoutMins: number; escalationTimeoutAction: string } | null
type DecisionFields = { status: string; decisionNote: string | null; decidedAt: Date | null }

type SpendApprovalRequest = {
  id: string
  agentId: string
  action: string
  amountUsd: number
  merchant: string
  category: string
  description: string | null
  createdAt: Date
}

type ApprovalRecord = {
  id: string
  walletId: string
  agentId: string
  actionType: string
  status: string
  subjectJson: unknown
  resourceJson: unknown
  constraintsJson: unknown | null
  sourceType: string | null
  sourceId: string | null
  expiresAt: Date | null
  createdAt: Date
  resolvedAt?: Date | null
  resolutionNote?: string | null
  agent?: { name: string }
}

export function spendActionType(action: string) {
  return `spend.${action}`
}

export const PROVISION_ACTION_TYPE = "provision.allocate"

export const TOOL_ACTION_TYPE = "tool.invoke"

export const CAPABILITY_ACTION_TYPE = "capability.use"

// Capability escalation (CAP-1) → the same PendingApproval/Grant workflow.
// resourceJson carries the capability id so the minted grant matches exactly
// on redemption and renders in the inbox.
export async function createCapabilityPendingApproval(
  client: ApprovalClient,
  input: {
    walletId: string
    agentName: string
    request: { id: string; agentId: string; capability: string; createdAt: Date }
    policy: Exclude<EscalationPolicy, null>
    reason: string
  },
) {
  const { walletId, agentName, request, policy, reason } = input
  const expiresAt =
    policy.escalationTimeoutMins > 0
      ? new Date(request.createdAt.getTime() + policy.escalationTimeoutMins * 60_000)
      : null

  return client.pendingApproval.create({
    data: {
      walletId,
      agentId: request.agentId,
      actionType: CAPABILITY_ACTION_TYPE,
      subjectJson: { agent_id: request.agentId, agent_name: agentName },
      resourceJson: { kind: "capability", capability: request.capability },
      constraintsJson: {
        one_use: true,
        grant_ttl_mins: DEFAULT_SPEND_GRANT_TTL_MINS,
        timeout_mins: policy.escalationTimeoutMins,
        timeout_action: policy.escalationTimeoutAction,
      },
      reason,
      code: "ESCALATION_REQUIRED",
      sourceType: SOURCE_AUTHORIZATION_REQUEST,
      sourceId: request.id,
      expiresAt,
      createdAt: request.createdAt,
    } as never,
  })
}

type ToolApprovalRequest = {
  id: string
  agentId: string
  tool: string
  server: string | null
  arguments?: Record<string, unknown>
  createdAt: Date
}

// Tool escalation → the same PendingApproval/Grant workflow as spend and
// provision. resourceJson carries the tool identity so the minted grant can be
// matched exactly on retry (toolGrantMatches) and rendered in the inbox.
export async function createToolPendingApproval(
  client: ApprovalClient,
  input: {
    walletId: string
    agentName: string
    request: ToolApprovalRequest
    policy: Exclude<EscalationPolicy, null>
    reason: string
  },
) {
  const { walletId, agentName, request, policy, reason } = input
  const expiresAt =
    policy.escalationTimeoutMins > 0
      ? new Date(request.createdAt.getTime() + policy.escalationTimeoutMins * 60_000)
      : null

  const requestBinding = await sealToolRequest(walletId, request)

  return client.pendingApproval.create({
    data: {
      walletId,
      agentId: request.agentId,
      actionType: TOOL_ACTION_TYPE,
      subjectJson: { agent_id: request.agentId, agent_name: agentName },
      resourceJson: {
        kind: "tool",
        tool: request.tool,
        server: request.server,
        requestBinding,
      },
      constraintsJson: {
        one_use: true,
        grant_ttl_mins: DEFAULT_SPEND_GRANT_TTL_MINS,
        timeout_mins: policy.escalationTimeoutMins,
        timeout_action: policy.escalationTimeoutAction,
      },
      reason,
      code: "ESCALATION_REQUIRED",
      sourceType: SOURCE_AUTHORIZATION_REQUEST,
      sourceId: request.id,
      expiresAt,
      createdAt: request.createdAt,
    } as never,
  })
}

type ProvisionApprovalRequest = {
  id: string
  agentId: string
  amountUsd: number
  category: string
  description: string | null
  createdAt: Date
  resource: string
  lineItem: string
  quantity: number
  unitPriceUsd: number | null
}

// Provision escalation → the same PendingApproval/Grant workflow as spend.
// resourceJson carries the full provision shape so the minted grant can be
// matched exactly on retry (provisionGrantMatches) and rendered natively in
// the approval inbox.
export async function createProvisionPendingApproval(
  client: ApprovalClient,
  input: {
    walletId: string
    agentName: string
    request: ProvisionApprovalRequest
    policy: Exclude<EscalationPolicy, null>
    reason: string
  },
) {
  const { walletId, agentName, request, policy, reason } = input
  const expiresAt =
    policy.escalationTimeoutMins > 0
      ? new Date(request.createdAt.getTime() + policy.escalationTimeoutMins * 60_000)
      : null

  return client.pendingApproval.create({
    data: {
      walletId,
      agentId: request.agentId,
      actionType: PROVISION_ACTION_TYPE,
      subjectJson: { agent_id: request.agentId, agent_name: agentName },
      resourceJson: {
        kind: "provision",
        resource: request.resource,
        line_item: request.lineItem,
        quantity: request.quantity,
        unit_price_usd: request.unitPriceUsd,
        amount_usd: request.amountUsd,
        category: request.category,
        description: request.description,
      },
      constraintsJson: {
        one_use: true,
        grant_ttl_mins: DEFAULT_SPEND_GRANT_TTL_MINS,
        timeout_mins: policy.escalationTimeoutMins,
        timeout_action: policy.escalationTimeoutAction,
      },
      reason,
      code: "ESCALATION_REQUIRED",
      sourceType: SOURCE_AUTHORIZATION_REQUEST,
      sourceId: request.id,
      expiresAt,
      createdAt: request.createdAt,
    } as never,
  })
}

export async function createSpendPendingApproval(
  client: ApprovalClient,
  input: {
    walletId: string
    agentName: string
    request: SpendApprovalRequest
    reason?: string
    code?: string
    policy: Exclude<EscalationPolicy, null>
  },
) {
  const { walletId, agentName, request, policy } = input
  const expiresAt =
    policy.escalationTimeoutMins > 0
      ? new Date(request.createdAt.getTime() + policy.escalationTimeoutMins * 60_000)
      : null

  return client.pendingApproval.create({
    data: {
      walletId,
      agentId: request.agentId,
      actionType: spendActionType(request.action),
      subjectJson: { agent_id: request.agentId, agent_name: agentName },
      resourceJson: {
        kind: "spend",
        action: request.action,
        amount_usd: request.amountUsd,
        merchant: request.merchant,
        category: request.category,
        description: request.description,
      },
      constraintsJson: {
        one_use: true,
        grant_ttl_mins: DEFAULT_SPEND_GRANT_TTL_MINS,
        timeout_mins: policy.escalationTimeoutMins,
        timeout_action: policy.escalationTimeoutAction,
      },
      reason: input.reason ?? "Exceeds escalation threshold",
      code: input.code ?? "ESCALATION_REQUIRED",
      sourceType: SOURCE_AUTHORIZATION_REQUEST,
      sourceId: request.id,
      expiresAt,
      createdAt: request.createdAt,
    } as never,
  })
}

// Resolving an approval = owner decision -> optional grant -> legacy spend row
// terminal state. request_id remains accepted for old API clients.
export async function resolveApproval(
  // Authority to decide. A single wallet (the API's owner-authenticated wallet)
  // or a whole subtree of ids (the dashboard: an org owner clears escalations in
  // any pool below them). The approval always resolves against its OWN wallet —
  // this set only gates who is allowed to decide it.
  authorizedWallets: string | string[],
  approvalOrRequestId: string,
  decision: ApprovalDecision,
  note?: string,
  // Who decided (Art 14 human-oversight evidence). The accountable owner
  // identity: the signed-in human's email for dashboard/social sign-in, the
  // wallet's owner email for a management key. Defaults to "owner" only when a
  // caller supplies nothing, so evidence never silently loses the actor.
  resolvedBy: string = "owner",
) {
  const authorizedWalletIds = Array.isArray(authorizedWallets) ? authorizedWallets : [authorizedWallets]
  const approval = await db.pendingApproval.findFirst({
    where: {
      walletId: { in: authorizedWalletIds },
      OR: [
        { id: approvalOrRequestId },
        { sourceType: SOURCE_AUTHORIZATION_REQUEST, sourceId: approvalOrRequestId },
      ],
    },
    include: { agent: { select: { name: true } } },
  })

  if (!approval) return resolveLegacyAuthorizationRequest(authorizedWalletIds, approvalOrRequestId, decision, note, resolvedBy)

  const wasExpired = await settlePendingApprovalIfExpired(approval)
  if (wasExpired) {
    return { ok: false as const, error: "Approval expired", status: 409 as const }
  }

  if (approval.status !== "pending") {
    return { ok: false as const, error: `Approval already ${approval.status}`, status: 409 as const }
  }

  const approvalStatus = decision === "approve" ? "approved" : "denied"
  const requestStatus = decision === "approve" ? "approved" : "denied"
  const resolutionNote = note?.trim() || (decision === "approve" ? `Approved by ${resolvedBy}` : `Rejected by ${resolvedBy}`)
  const resolvedAt = new Date()

  const result = await db.$transaction(async (tx) => {
    const client = tx as ApprovalWorkflowClient
    const updatedCount = await client.pendingApproval.updateMany({
      where: { id: approval.id, walletId: approval.walletId, status: "pending" },
      data: { status: approvalStatus, resolvedAt, resolvedBy, resolutionNote },
    })
    if (updatedCount.count === 0) return { ok: false as const }

    const updatedApproval = await client.pendingApproval.findUnique({
      where: { id: approval.id },
      include: { agent: { select: { name: true } } },
    })
    if (!updatedApproval) return { ok: false as const }

    const grant =
      decision === "approve"
        ? await client.grant.create({
            data: {
              walletId: approval.walletId,
              agentId: approval.agentId,
              actionType: approval.actionType,
              subjectJson: approval.subjectJson,
              resourceJson: approval.resourceJson,
              constraintsJson: approval.constraintsJson,
              sourceType: approval.sourceType,
              sourceId: approval.sourceId,
              issuedBy: resolvedBy,
              issuedFromApprovalId: approval.id,
              justification: resolutionNote,
              expiresAt: grantExpiresAt(approval.constraintsJson, resolvedAt),
            } as never,
          })
        : null

    const request =
      approval.sourceType === SOURCE_AUTHORIZATION_REQUEST && approval.sourceId
        ? await settleSourceAuthorization(
            client,
            approval.sourceId,
            requestStatus,
            resolvedAt,
            // The request's decisionNote is what replay derives the reason code
            // from, so a rejection is stored in its marked form there. The
            // approval's own resolutionNote keeps the reviewer's words as typed.
            decision === "reject" ? humanRejectionNote(note, resolvedBy) : resolutionNote,
          )
        : null

    return { ok: true as const, approval: updatedApproval, grant, request }
  })

  if (!result.ok) {
    return { ok: false as const, error: "Approval already resolved", status: 409 as const }
  }

  after(() =>
    Promise.all([
      deliverEvent(approval.walletId, "approval.resolved", {
        approval_id: result.approval.id,
        grant_id: result.grant?.id,
        request_id: result.request?.id ?? approval.sourceId,
        status: result.approval.status,
        decision,
        action_type: result.approval.actionType,
        agent: result.approval.agent.name,
        resource: result.approval.resourceJson,
        note: result.approval.resolutionNote,
      }),
      deliverEvent(approval.walletId, "escalation.resolved", {
        approval_id: result.approval.id,
        grant_id: result.grant?.id,
        request_id: result.request?.id ?? approval.sourceId,
        status: result.request?.status ?? result.approval.status,
        decision,
        agent: result.approval.agent.name,
        resource: result.approval.resourceJson,
        note: result.approval.resolutionNote,
      }),
    ]),
  )

  return { ...result, status: 200 as const }
}

async function resolveLegacyAuthorizationRequest(
  authorizedWalletIds: string[],
  requestId: string,
  decision: ApprovalDecision,
  note?: string,
  // Deprecated escalation path (pre-PendingApproval rows): AuthorizationRequest
  // has no resolvedBy column, so the actor is named in decisionNote instead.
  resolvedBy: string = "owner",
) {
  const reqRow = await db.authorizationRequest.findUnique({
    where: { id: requestId },
    include: { agent: { select: { walletId: true, name: true } } },
  })

  if (!reqRow || !authorizedWalletIds.includes(reqRow.agent.walletId)) {
    return { ok: false as const, error: "Request not found", status: 404 as const }
  }
  if (reqRow.status !== "escalated") {
    return { ok: false as const, error: `Request already ${reqRow.status}`, status: 409 as const }
  }

  const walletId = reqRow.agent.walletId
  const status = decision === "approve" ? "approved" : "denied"
  const decisionNote = decision === "approve" ? note?.trim() || `Approved by ${resolvedBy}` : humanRejectionNote(note, resolvedBy)

  // Guarded on status: a concurrent approve/deny race has exactly one winner.
  const res = await db.authorizationRequest.updateMany({
    where: { id: requestId, status: "escalated" },
    data: { status, decidedAt: new Date(), decisionNote },
  })
  const updated = await db.authorizationRequest.findUnique({ where: { id: requestId } })
  if (res.count === 0 || !updated) {
    return { ok: false as const, error: `Request already ${updated?.status ?? "resolved"}`, status: 409 as const }
  }

  after(() =>
    deliverEvent(walletId, "escalation.resolved", {
      request_id: updated.id, status: updated.status, decision, agent: reqRow.agent.name,
      amount_usd: updated.amountUsd, merchant: updated.merchant, note: updated.decisionNote,
    }),
  )

  return { ok: true as const, request: updated, status: 200 as const }
}

export async function listPendingApprovals(walletId: string) {
  const rows = await db.pendingApproval.findMany({
    where: { walletId, status: "pending" },
    orderBy: { createdAt: "asc" },
    include: { agent: { select: { name: true } } },
  })

  const stillPending = []
  for (const row of rows) {
    const wasExpired = await settlePendingApprovalIfExpired(row)
    if (!wasExpired) stillPending.push(row)
  }
  return stillPending
}

/**
 * True when an approved request was settled through a PendingApproval (human or
 * policy-timeout approve), which minted a one-use grant. An idempotent replay of
 * such a row is status only — the grant, not the key, authorizes the attempt.
 * Policy-approved rows and legacy pre-PendingApproval rows have no approval.
 */
export async function approvedViaGrant(r: { id: string; status: string }): Promise<boolean> {
  if (r.status !== "approved") return false
  const approval = await db.pendingApproval.findFirst({
    where: { sourceType: SOURCE_AUTHORIZATION_REQUEST, sourceId: r.id },
    select: { id: true },
  })
  return approval !== null
}

/** True once an escalated request has passed its policy timeout. 0 mins = never. */
export function escalationExpired(createdAt: Date, timeoutMins: number): boolean {
  if (timeoutMins <= 0) return false
  return Date.now() > createdAt.getTime() + timeoutMins * 60_000
}

/**
 * Settle an escalated request to its fallback terminal state once the policy
 * timeout has elapsed (UX-2). Fail-closed (deny) by default. The guarded
 * updateMany races safely against a concurrent owner decision — only one writer
 * wins; if we lose, the authoritative row is returned. Returns the decision
 * fields the caller should report.
 */
export async function settleIfExpired(
  row: { id: string; status: string; decisionNote: string | null; decidedAt: Date | null; createdAt: Date; detailsJson?: unknown },
  policy: EscalationPolicy,
): Promise<DecisionFields> {
  const current = { status: row.status, decisionNote: row.decisionNote, decidedAt: row.decidedAt }
  // A caller-requested human decision cannot become a machine approval when
  // the wallet policy changes. Its original bounded deadline travels with it.
  const details = asRecord(row.detailsJson)
  const requiresApproval = details.require_approval === true
  const recordedTimeout = numberFromConstraints(details, "approval_timeout_mins")
  const timeoutMins = requiresApproval
    ? recordedTimeout && recordedTimeout > 0 ? recordedTimeout : 60
    : policy?.escalationTimeoutMins ?? 0
  if (row.status !== "escalated" || !escalationExpired(row.createdAt, timeoutMins)) {
    return current
  }

  const status = !requiresApproval && policy?.escalationTimeoutAction === "approve" ? "approved" : "denied"
  const decidedAt = new Date()
  const decisionNote = `Escalation timed out after ${timeoutMins}m — auto-${status} by policy`

  return settleTimedOutAuthorization(row.id, status, decidedAt, decisionNote, current)
}

async function settlePendingApprovalIfExpired(approval: ApprovalRecord) {
  if (approval.status !== "pending" || !approval.expiresAt || Date.now() <= approval.expiresAt.getTime()) {
    return false
  }

  const timeoutAction = timeoutActionFromConstraints(approval.constraintsJson)
  const requestStatus = timeoutAction === "approve" ? "approved" : "denied"
  const resolvedAt = new Date()
  const timeoutMins = timeoutMinsFromConstraints(approval.constraintsJson, approval.createdAt, approval.expiresAt)
  const resolutionNote = `Escalation timed out after ${timeoutMins}m — auto-${requestStatus} by policy`

  const result = await db.$transaction(async (tx) => {
    const client = tx as ApprovalWorkflowClient
    const updated = await client.pendingApproval.updateMany({
      where: { id: approval.id, status: "pending" },
      data: { status: "expired", resolvedAt, resolvedBy: "policy_timeout", resolutionNote },
    })
    if (updated.count === 0) return false

    // A timeout-APPROVE is an approval: mint the same one-use grant a human
    // decision would, or the "approved" state is unredeemable — AARP pollers
    // see approved with nothing to present and re-evaluation re-escalates.
    if (requestStatus === "approved") {
      await mintTimeoutGrant(client, approval, resolvedAt, resolutionNote)
    }

    if (approval.sourceType === SOURCE_AUTHORIZATION_REQUEST && approval.sourceId) {
      await settleSourceAuthorization(client, approval.sourceId, requestStatus, resolvedAt, resolutionNote)
    }
    return true
  })

  return result
}

/** The grant a policy timeout-approve mints — resolveApproval's shape, machine-issued. */
async function mintTimeoutGrant(
  client: ApprovalWorkflowClient,
  approval: Pick<ApprovalRecord, "id" | "walletId" | "agentId" | "actionType" | "subjectJson" | "resourceJson" | "constraintsJson" | "sourceType" | "sourceId">,
  resolvedAt: Date,
  justification: string,
) {
  await client.grant.create({
    data: {
      walletId: approval.walletId,
      agentId: approval.agentId,
      actionType: approval.actionType,
      subjectJson: approval.subjectJson,
      resourceJson: approval.resourceJson,
      constraintsJson: approval.constraintsJson,
      sourceType: approval.sourceType,
      sourceId: approval.sourceId,
      issuedBy: "policy_timeout",
      issuedFromApprovalId: approval.id,
      justification,
      expiresAt: grantExpiresAt(approval.constraintsJson, resolvedAt),
    } as never,
  })
}

async function settleTimedOutAuthorization(
  requestId: string,
  status: string,
  decidedAt: Date,
  decisionNote: string,
  current: DecisionFields,
) {
  return db.$transaction(async (tx) => {
    const client = tx as ApprovalWorkflowClient
    const res = await client.authorizationRequest.updateMany({
      where: { id: requestId, status: "escalated" },
      data: { status, decidedAt, decisionNote },
    })
    if (res.count === 0) {
      const fresh = await client.authorizationRequest.findUnique({ where: { id: requestId } })
      return fresh ? { status: fresh.status, decisionNote: fresh.decisionNote, decidedAt: fresh.decidedAt } : current
    }

    // Read the approval BEFORE expiring it — a timeout-approve mints the grant
    // this approval would have carried (see mintTimeoutGrant). Legacy
    // escalations with no PendingApproval have nothing to mint from.
    const approval = await client.pendingApproval.findFirst({
      where: { sourceType: SOURCE_AUTHORIZATION_REQUEST, sourceId: requestId, status: "pending" },
    })
    await client.pendingApproval.updateMany({
      where: { sourceType: SOURCE_AUTHORIZATION_REQUEST, sourceId: requestId, status: "pending" },
      data: { status: "expired", resolvedAt: decidedAt, resolvedBy: "policy_timeout", resolutionNote: decisionNote },
    })
    if (status === "approved" && approval) {
      await mintTimeoutGrant(client, approval, decidedAt, decisionNote)
    }
    return { status, decisionNote, decidedAt }
  })
}

async function settleSourceAuthorization(
  client: Pick<typeof db, "authorizationRequest">,
  requestId: string,
  status: string,
  decidedAt: Date,
  decisionNote: string,
) {
  await client.authorizationRequest.updateMany({
    where: { id: requestId, status: "escalated" },
    data: { status, decidedAt, decisionNote },
  })
  return client.authorizationRequest.findUnique({ where: { id: requestId } })
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function grantExpiresAt(constraints: unknown, now: Date) {
  const ttl = numberFromConstraints(constraints, "grant_ttl_mins") ?? DEFAULT_SPEND_GRANT_TTL_MINS
  return new Date(now.getTime() + ttl * 60_000)
}

function timeoutActionFromConstraints(constraints: unknown): "approve" | "deny" {
  return asRecord(constraints).timeout_action === "approve" ? "approve" : "deny"
}

function timeoutMinsFromConstraints(constraints: unknown, createdAt: Date, expiresAt: Date) {
  const configured = numberFromConstraints(constraints, "timeout_mins")
  if (configured !== undefined) return configured
  return Math.max(0, Math.round((expiresAt.getTime() - createdAt.getTime()) / 60_000))
}

function numberFromConstraints(constraints: unknown, key: string) {
  const value = asRecord(constraints)[key]
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}
