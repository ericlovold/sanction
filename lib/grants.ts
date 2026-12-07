import { canonicalToolRequest, openToolRequest } from "./toolRequest"
import type { db } from "./db"
import { reserveCascadeDailySpend, type CascadeTx, type WalletBudgetNode } from "./cascadeBudget"
import type { DecisionCode } from "./decisions"
import { normalizeCategory } from "./category"

export type GrantErrorCode = Extract<
  DecisionCode,
  | "EXEC_BUDGET_EXCEEDED"
  | "GRANT_NOT_FOUND"
  | "GRANT_ALREADY_USED"
  | "GRANT_EXPIRED"
  | "GRANT_MISMATCH"
  | "GRANT_UNSUPPORTED"
  | "POLICY_DENIED"
>

export type GrantConsumeResult =
  | { ok: true; request: SpendRequest; grantId: string; grantExpiresAt: Date | null; consumedAt: Date }
  | { ok: false; code: GrantErrorCode; status: 403 | 404 | 409; reason: string; auditReason?: "human_approval_required"; replay?: { originalRequestId: string; grantId: string } }

type GrantClient = CascadeTx & Pick<typeof db, "authorizationRequest" | "executionToken" | "grant">

type SpendRequest = {
  id: string
  status: string
  decisionNote: string | null
  amountUsd: number
  merchant: string
  decidedAt: Date | null
}

type SpendGrant = {
  issuedBy?: string
  id: string
  walletId: string
  agentId: string
  actionType: string
  status: string
  resourceJson: unknown
  sourceType: string | null
  sourceId: string | null
  expiresAt: Date | null
}

export type SpendGrantRequest = {
  action: string
  amountUsd: number
  amountCents: number
  merchant: string
  category: string
  description?: string
}

export type ProvisionGrantRequest = {
  resource: string
  lineItem: string
  quantity: number
  amountUsd: number
  amountCents: number
  category: string
  description?: string
}

// Must run inside the caller's transaction. When execTokenId is set, scope it
// to the authenticated agent's input.walletId with withTenant/scopeTenant:
// execution tokens are RLS-protected. A parent-cap failure after the
// guarded consume update relies on rollback to leave the grant active.
export async function consumeSpendGrant(
  client: GrantClient,
  input: {
    grantId: string
    walletId: string
    agentId: string
    request: SpendGrantRequest
    ancestorChain: WalletBudgetNode[]
    execTokenId: string | null
    now?: Date
  },
): Promise<GrantConsumeResult> {
  return consumeGrantCore(client, {
    ...input,
    amountUsd: input.request.amountUsd,
    amountCents: input.request.amountCents,
    expectedActionType: `spend.${input.request.action}`,
    matches: (resourceJson) => spendGrantMatches(resourceJson, input.request),
    unsupportedReason: "Grant is not valid for this spend request",
    mismatchReason: "Grant does not authorize this spend request",
  })
}

// Same flow, provision shape: the grant must carry the exact provision the owner
// approved (resource, line item, quantity, amount). Runs inside the caller's
// transaction like consumeSpendGrant.
export async function consumeProvisionGrant(
  client: GrantClient,
  input: {
    grantId: string
    walletId: string
    agentId: string
    request: ProvisionGrantRequest
    ancestorChain: WalletBudgetNode[]
    execTokenId: string | null
    now?: Date
  },
): Promise<GrantConsumeResult> {
  return consumeGrantCore(client, {
    ...input,
    amountUsd: input.request.amountUsd,
    amountCents: input.request.amountCents,
    expectedActionType: "provision.allocate",
    matches: (resourceJson) => provisionGrantMatches(resourceJson, input.request),
    unsupportedReason: "Grant is not valid for this provision request",
    mismatchReason: "Grant does not authorize this provision request",
  })
}

export type ToolGrantRequest = {
  tool: string
  server?: string
  arguments?: Record<string, unknown>
}

// Tool grants carry no dollar amount — the cascade reserve is a 0-cent no-op —
// but consumption is still one-use, expiring, and settles the source request.
// Runs inside the caller's transaction like the other consumers.
export async function consumeToolGrant(
  client: GrantClient,
  input: {
    grantId: string
    walletId: string
    agentId: string
    request: ToolGrantRequest
    requireHumanApproval?: boolean
    now?: Date
  },
): Promise<GrantConsumeResult> {
  return consumeGrantCore(client, {
    ...input,
    amountUsd: 0,
    amountCents: 0,
    ancestorChain: [],
    execTokenId: null,
    expectedActionType: "tool.invoke",
    matches: (resourceJson) => toolGrantMatches(resourceJson, input.request, input.walletId),
    unsupportedReason: "Grant is not valid for this tool invocation",
    mismatchReason: "Grant does not authorize this tool invocation",
  })
}

export type CapabilityGrantRequest = { capability: string }

// Capability grants (CAP-1): no dollar amount, one-use, expiring — the tool
// pattern applied to acquired capability. Runs inside the caller's transaction.
export async function consumeCapabilityGrant(
  client: GrantClient,
  input: {
    grantId: string
    walletId: string
    agentId: string
    request: CapabilityGrantRequest
    now?: Date
  },
): Promise<GrantConsumeResult> {
  return consumeGrantCore(client, {
    ...input,
    amountUsd: 0,
    amountCents: 0,
    ancestorChain: [],
    execTokenId: null,
    expectedActionType: "capability.use",
    matches: (resourceJson) => {
      const resource = asRecord(resourceJson)
      return resource.kind === "capability" && resource.capability === input.request.capability
    },
    unsupportedReason: "Grant is not valid for this capability",
    mismatchReason: "Grant does not authorize this capability",
  })
}

async function consumeGrantCore(
  client: GrantClient,
  input: {
    grantId: string
    walletId: string
    agentId: string
    amountUsd: number
    amountCents: number
    ancestorChain: WalletBudgetNode[]
    execTokenId: string | null
    now?: Date
    expectedActionType: string
    requireHumanApproval?: boolean
    matches: (resourceJson: unknown) => boolean | Promise<boolean>
    unsupportedReason: string
    mismatchReason: string
  },
): Promise<GrantConsumeResult> {
  const now = input.now ?? new Date()
  const grant = await client.grant.findUnique({ where: { id: input.grantId } }) as SpendGrant | null

  if (!grant || grant.walletId !== input.walletId || grant.agentId !== input.agentId) {
    return denyGrant("GRANT_NOT_FOUND", 404, "Grant not found")
  }
  if (grant.actionType !== input.expectedActionType || grant.sourceType !== "authorization_request" || !grant.sourceId) {
    return denyGrant("GRANT_UNSUPPORTED", 403, input.unsupportedReason)
  }
  if (input.requireHumanApproval && (!grant.issuedBy || grant.issuedBy === "policy_timeout")) {
    return { ok: false, code: "GRANT_UNSUPPORTED", status: 403, reason: "This request requires a human-issued approval grant", auditReason: "human_approval_required" }
  }
  const replayDenied = (): GrantConsumeResult => ({
    ok: false, code: "GRANT_ALREADY_USED", status: 409, reason: "Grant already consumed",
    // Only tool replay auditing consumes this linkage. Ownership and source
    // validation above must precede exposing the original request identity.
    ...(input.expectedActionType === "tool.invoke"
      ? { replay: { originalRequestId: grant.sourceId!, grantId: grant.id } } : {}),
  })
  if (grant.status === "consumed") return replayDenied()
  if (grant.status !== "active") return denyGrant("GRANT_NOT_FOUND", 404, `Grant is ${grant.status}`)
  if (grant.expiresAt && grant.expiresAt <= now) {
    await client.grant.updateMany({ where: { id: grant.id, status: "active" }, data: { status: "expired" } })
    return denyGrant("GRANT_EXPIRED", 403, "Grant expired")
  }
  if (!(await input.matches(grant.resourceJson))) {
    return denyGrant("GRANT_MISMATCH", 403, input.mismatchReason)
  }

  if (input.execTokenId) {
    const exec = await client.executionToken.findUnique({ where: { id: input.execTokenId } })
    if (!exec || exec.status !== "active" || exec.expiresAt < now) {
      return denyGrant("POLICY_DENIED", 403, "Execution token expired or revoked")
    }
    if (Math.round((exec.spentUsd + input.amountUsd) * 100) > Math.round(exec.budgetUsd * 100)) {
      return denyGrant("EXEC_BUDGET_EXCEEDED", 403, "Execution budget exceeded")
    }
  }

  const consumed = await client.grant.updateMany({
    where: { id: grant.id, status: "active", OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
    data: { status: "consumed", consumedAt: now },
  })
  if (consumed.count === 0) {
    // A losing concurrent redemption may have read an active grant. Confirm
    // consumption before attributing the denial to an already-used grant.
    if (input.expectedActionType === "tool.invoke") {
      const latest = await client.grant.findUnique({ where: { id: grant.id } })
      if (latest?.status === "consumed" && latest.walletId === input.walletId
        && latest.agentId === input.agentId && latest.sourceId === grant.sourceId
        && latest.sourceType === grant.sourceType && latest.actionType === grant.actionType) return replayDenied()
    }
    return denyGrant("GRANT_ALREADY_USED", 409, "Grant already consumed")
  }

  await reserveCascadeDailySpend(client, input.walletId, input.amountCents, now, input.ancestorChain, grant.sourceId)

  const request = await client.authorizationRequest.update({
    where: { id: grant.sourceId },
    data: { status: "approved", decidedAt: now, decisionNote: "Grant consumed" },
  })
  if (input.execTokenId) {
    await client.executionToken.update({ where: { id: input.execTokenId }, data: { spentUsd: { increment: input.amountUsd } } })
  }

  return { ok: true, request, grantId: grant.id, grantExpiresAt: grant.expiresAt, consumedAt: now }
}

export function spendGrantMatches(resourceJson: unknown, request: SpendGrantRequest): boolean {
  const resource = asRecord(resourceJson)
  const approvedAmount = typeof resource.amount_usd === "number" ? Math.round(resource.amount_usd * 100) : null
  const approvedDescription = stringValue(resource.description)
  const requestDescription = stringValue(request.description)

  return (
    resource.kind === "spend" &&
    resource.action === request.action &&
    approvedAmount === request.amountCents &&
    resource.merchant === request.merchant &&
    categoryMatches(resource.category, request.category) &&
    approvedDescription === requestDescription
  )
}

export async function toolGrantMatches(resourceJson: unknown, request: ToolGrantRequest, walletId: string): Promise<boolean> {
  // Old grants contain no argument evidence. Fail closed; request a fresh
  // escalation rather than silently widening legacy authority.
  try {
    const approved = await openToolRequest(walletId, resourceJson)
    return approved !== null && approved === canonicalToolRequest(request)
  } catch {
    return false // corrupt ciphertext, unavailable key, or invalid request
  }
}

export function provisionGrantMatches(resourceJson: unknown, request: ProvisionGrantRequest): boolean {
  const resource = asRecord(resourceJson)
  const approvedAmount = typeof resource.amount_usd === "number" ? Math.round(resource.amount_usd * 100) : null
  const approvedDescription = stringValue(resource.description)
  const requestDescription = stringValue(request.description)

  return (
    resource.kind === "provision" &&
    resource.resource === request.resource &&
    resource.line_item === request.lineItem &&
    resource.quantity === request.quantity &&
    approvedAmount === request.amountCents &&
    categoryMatches(resource.category, request.category) &&
    approvedDescription === requestDescription
  )
}

// Requests are normalised on entry (lib/category.ts); an approval recorded
// before that carries the category as the agent sent it. Compare both sides
// normalised so such an approval still redeems for the request it approved.
function categoryMatches(approved: unknown, requested: string): boolean {
  return typeof approved === "string" && normalizeCategory(approved) === normalizeCategory(requested)
}

function denyGrant(code: GrantErrorCode, status: 403 | 404 | 409, reason: string): GrantConsumeResult {
  return { ok: false, code, status, reason }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function stringValue(value: unknown) {
  return typeof value === "string" && value.trim() ? value : null
}
