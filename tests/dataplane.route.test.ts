import { decisionCode } from "../lib/decisions"
import { canonicalToolRequest, openToolRequest, sealToolRequest } from "../lib/toolRequest"
import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"
import { hashApiKey } from "../lib/apiKey"
import { replayEvidence } from "../lib/evidence"
import type { Prisma } from "../lib/generated/prisma/client"

// Route-handler tests (mocked Prisma) for the remaining untested data-plane and
// management surfaces: tool authorization, token logging + daily token budget,
// authorization status polling, and the owner-only policy/stats endpoints.
// The shared theme: every surface fails closed — no key, wrong key, or a key
// from another wallet gets a 401/403, never data.
const { dbMock } = vi.hoisted(() => ({
  dbMock: {
    agent: { findUnique: vi.fn(), update: vi.fn(), findMany: vi.fn() },
    wallet: { findUnique: vi.fn() },
    policy: { findUnique: vi.fn() },
    tokenLog: { create: vi.fn(), aggregate: vi.fn(), findMany: vi.fn(), count: vi.fn() },
    gatewayReservation: { findMany: vi.fn() },
    walletDecisionCounter: { upsert: vi.fn(async () => ({})), aggregate: vi.fn(async () => ({ _sum: { count: 0 } })) },
    authorizationRequest: { findUnique: vi.fn(), aggregate: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn() },
    grant: { findFirst: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
    pendingApproval: { count: vi.fn(), create: vi.fn() },
    $transaction: vi.fn(),
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(),
  },
}))
vi.mock("@/lib/credentialCrypto", async (orig) => {
  const mod = await orig<typeof import("@/lib/credentialCrypto")>()
  const key = Buffer.alloc(32, 7)
  return { ...mod,
    encryptCredentialEnvelope: async (text: string, wallet: string, label: string) => ({ blob: mod.encryptV3(text, key, wallet, label), keyId: "test-key" }),
    decryptCredentialEnvelope: async (r: { encryptedValue: string; walletId: string; label: string }) => mod.decryptV3(r.encryptedValue, key, r.walletId, r.label),
  }
})

vi.mock("@/lib/db", () => ({ db: dbMock }))
vi.mock("next/server", async (orig) => {
  const mod = await orig<typeof import("next/server")>()
  return { ...mod, after: () => {} }
})
vi.mock("@/lib/thresholds", () => ({ notifyTokenBudgetThreshold: vi.fn(async () => {}) }))
vi.mock("@/lib/webhooks", () => ({ deliverEvent: vi.fn(async () => {}), APPROVE_URL: "https://test.local/approve", approveUrlFor: (id?: string) => `https://test.local/approve${id ? `?review=${encodeURIComponent(id)}` : ""}` }))
vi.mock("@/lib/email", () => ({ sendEscalationEmail: vi.fn(async () => {}) }))
vi.mock("@/lib/cascadeBudget", async (orig) => {
  const mod = await orig<typeof import("@/lib/cascadeBudget")>()
  return { ...mod, reserveCascadeDailySpend: vi.fn(async () => []) }
})
// Timeout-settling logic is covered by approvals.test.ts; pass rows through here.
vi.mock("@/lib/approvals", async (orig) => {
  const mod = await orig<typeof import("@/lib/approvals")>()
  return { ...mod, settleIfExpired: vi.fn(async (r: unknown) => r) }
})
// Policy validation/update math is covered by policy.test.ts.
vi.mock("@/lib/policy", async (orig) => {
  const mod = await orig<typeof import("@/lib/policy")>()
  return { ...mod, applyPolicyUpdate: vi.fn() }
})

import { POST as authorizeTool } from "../app/api/v1/authorize/tool/route"
import { POST as logTokens } from "../app/api/v1/tokens/route"
import { GET as authStatus } from "../app/api/v1/authorize/[id]/route"
import { GET as getPolicy, PATCH as patchPolicy } from "../app/api/v1/wallets/policy/route"
import { GET as getStats } from "../app/api/v1/wallets/stats/route"
import { applyPolicyUpdate } from "../lib/policy"

const KEY = "pxy_testagentkey"
const SK = "sk_testmanagementkey"
const WID = "wallet_1"
const AID = "agent_1"

const POLICY = {
  id: "pol_1",
  walletId: WID,
  currentRevision: 1,
  dailyTokenBudgetUsd: 1_000, // $10/day token budget
  dailySpendBudgetUsd: 5_000,
  subtreeDailyCapUsd: null,
  perTransactionMaxUsd: 10_000,
  autoApproveUnderUsd: 1_000,
  escalateOverUsd: 5_000,
  allowedCategories: [],
  blockedCategories: [],
  allowedTools: [],
  blockedTools: ["shell.exec"],
  escalateTools: ["payments.charge"],
  allowedResources: [],
  blockedResources: [],
  escalateResources: [],
  escalationTimeoutMins: 0,
  escalationTimeoutAction: "deny",
  updatedAt: new Date(),
}

const AGENT = {
  id: AID,
  walletId: WID,
  name: "tenet",
  isActive: true,
  lastUsedAt: new Date(),
  dailyTokenBudgetUsd: null,
  dailySpendBudgetUsd: null,
  perTransactionMaxUsd: null,
  escalateOverUsd: null,
  apiKeyHash: hashApiKey(KEY),
  wallet: { id: WID, ownerEmail: "owner@example.com", policy: POLICY },
}

const OWNER_WALLET = { id: WID, name: "Acme", parentId: null, mgmtKeyHash: hashApiKey(SK), mgmtKeyPrefix: "sk_testmana" }

function req(method: string, url: string, opts: { headers?: Record<string, string>; body?: unknown } = {}) {
  return new NextRequest("https://test.local" + url, {
    method,
    headers: { "content-type": "application/json", ...(opts.headers ?? {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
}
const agentH = { "x-api-key": KEY }
const mgmtH = { "x-mgmt-key": SK }

beforeEach(() => {
  vi.clearAllMocks()
  dbMock.agent.findUnique.mockResolvedValue(AGENT)
  dbMock.agent.update.mockResolvedValue({})
  dbMock.wallet.findUnique.mockResolvedValue(OWNER_WALLET)
  dbMock.gatewayReservation.findMany.mockResolvedValue([])
  dbMock.$transaction.mockImplementation(async (fn: (tx: typeof dbMock) => unknown) => fn(dbMock))
  dbMock.$executeRaw.mockResolvedValue(undefined)
})

// ── /v1/authorize/tool (ADR-0009 M3) ────────────────────────────────────────

describe("authorize/tool — tool governance", () => {
  it("401 without an API key", async () => {
    expect((await authorizeTool(req("POST", "/api/v1/authorize/tool", { body: { tool: "x" } }))).status).toBe(401)
  })

  it("400 on an empty tool name", async () => {
    expect((await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: { tool: "" } }))).status).toBe(400)
  })

  it("fails closed with NO_POLICY when the wallet has no policy", async () => {
    dbMock.agent.findUnique.mockResolvedValue({ ...AGENT, wallet: { ...AGENT.wallet, policy: null } })
    const res = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: { tool: "web.search" } }))
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe("NO_POLICY")
  })

  it("allows an unlisted tool when the allow-list is empty (governance is opt-in)", async () => {
    const res = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: { tool: "web.search" } }))
    expect(res.status).toBe(200)
    expect((await res.json())).toMatchObject({ authorized: true, status: "allowed", tool: "web.search" })
  })

  it("denies a blocked tool and persists the denial as an audit row", async () => {
    dbMock.authorizationRequest.create.mockResolvedValue({ id: "req_d1", createdAt: new Date() })
    const res = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: { tool: "shell.exec" } }))
    expect(res.status).toBe(403)
    expect((await res.json())).toMatchObject({ authorized: false, status: "denied", request_id: "req_d1" })
    expect(dbMock.authorizationRequest.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          kind: "tool", action: "invoke", amountUsd: 0, merchant: "shell.exec", status: "denied",
          decidedAt: expect.any(Date),
          decisionContextJson: expect.objectContaining({ ladder: "tool", effect: "deny" }),
        }),
      }),
    )
  })

  it("persists a deny from a non-empty allow-list (the no-egress policy shape)", async () => {
    dbMock.agent.findUnique.mockResolvedValue({
      ...AGENT,
      wallet: { ...AGENT.wallet, policy: { ...POLICY, allowedTools: ["local.ollama", "local.chroma"] } },
    })
    dbMock.authorizationRequest.create.mockResolvedValue({ id: "req_d2", createdAt: new Date() })
    const res = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: { tool: "anthropic.messages" } }))
    expect(res.status).toBe(403)
    expect((await res.json())).toMatchObject({ authorized: false, status: "denied", code: "TOOL_NOT_ALLOWED", request_id: "req_d2" })
    expect(dbMock.authorizationRequest.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          merchant: "anthropic.messages",
          status: "denied",
          decisionContextJson: expect.objectContaining({
            effect: "deny",
            ctx: expect.objectContaining({ allowedTools: ["local.ollama", "local.chroma"] }),
          }),
        }),
      }),
    )
  })

  it("escalates an escalate-listed tool: 200, persisted, and lands in the approval inbox", async () => {
    dbMock.authorizationRequest.create.mockResolvedValue({ id: "req_t1", createdAt: new Date() })
    dbMock.pendingApproval.create.mockResolvedValue({ id: "pa_t1" })
    const res = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: { tool: "payments.charge", server: "stripe" } }))
    expect(res.status).toBe(200)
    expect((await res.json())).toMatchObject({ authorized: false, status: "escalated", request_id: "req_t1" })
    // The audit row: kind tool, $0, tool name in the shared display column.
    expect(dbMock.authorizationRequest.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ kind: "tool", action: "invoke", amountUsd: 0, merchant: "payments.charge", status: "escalated" }),
      }),
    )
    // The inbox item, one-use grant contract attached.
    expect(dbMock.pendingApproval.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          actionType: "tool.invoke",
          resourceJson: expect.objectContaining({ kind: "tool", tool: "payments.charge", server: "stripe", requestBinding: expect.objectContaining({ version: 1 }) }),
          sourceId: "req_t1",
        }),
      }),
    )
  })

  it("replays a persisted escalation for a repeated Idempotency-Key without re-deciding", async () => {
    dbMock.authorizationRequest.findUnique.mockResolvedValue({ id: "req_t1", status: "escalated", decisionNote: "Tool requires approval" })
    const res = await authorizeTool(
      req("POST", "/api/v1/authorize/tool", { headers: { ...agentH, "idempotency-key": "idem-t1" }, body: { tool: "payments.charge" } }),
    )
    expect(res.status).toBe(200)
    expect((await res.json())).toMatchObject({ status: "escalated", request_id: "req_t1", code: "TOOL_ESCALATION_REQUIRED" })
    expect(dbMock.authorizationRequest.create).not.toHaveBeenCalled()
  })

  // The code is not stored: replay re-derives it from the persisted note. Run
  // the real first call, feed the row it wrote back as the replay, and the two
  // answers must agree — a tool allow-list denial used to come back as
  // CATEGORY_NOT_ALLOWED and a blocked tool as POLICY_DENIED.
  const hour = new Date().getUTCHours()
  const elsewhere: [number, number] = [(hour + 2) % 24, (hour + 3) % 24] // a window the current hour is outside of
  it.each([
    ["TOOL_BLOCKED", {}, "shell.exec"],
    ["TOOL_NOT_ALLOWED", { allowedTools: ["local.ollama"] }, "anthropic.messages"],
    ["TOOL_CONDITION_BLOCKED", { toolConditions: [{ pattern: "deploy.*", effect: "block", when: { outside_hours_utc: elsewhere } }] }, "deploy.prod"],
    ["TOOL_ESCALATION_REQUIRED", {}, "payments.charge"],
    ["TOOL_CONDITION_ESCALATION_REQUIRED", { toolConditions: [{ pattern: "deploy.*", effect: "escalate", when: { outside_hours_utc: elsewhere } }] }, "deploy.prod"],
  ])("an idempotent replay of %s returns the first call's code", async (code, policyOver, tool) => {
    dbMock.agent.findUnique.mockResolvedValue({ ...AGENT, wallet: { ...AGENT.wallet, policy: { ...POLICY, ...policyOver } } })
    dbMock.authorizationRequest.findUnique.mockResolvedValue(null)
    dbMock.authorizationRequest.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "req_rt", createdAt: new Date(), ...data }))
    dbMock.pendingApproval.create.mockResolvedValue({ id: "pa_rt" })
    const call = () => authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: { ...agentH, "idempotency-key": "idem-rt" }, body: { tool } }))

    const firstRes = await call()
    const first = await firstRes.json()
    expect(first.code).toBe(code)

    const row = dbMock.authorizationRequest.create.mock.calls[0][0].data
    dbMock.authorizationRequest.findUnique.mockResolvedValue({ id: "req_rt", ...row })
    const replayRes = await call()
    const replay = await replayRes.json()
    expect(replayRes.status).toBe(firstRes.status)
    expect(replay).toMatchObject({ status: first.status, code: first.code, remediation: first.remediation, reason: first.reason, request_id: "req_rt" })
    expect(dbMock.authorizationRequest.create).toHaveBeenCalledOnce() // the replay decided nothing new
  })

  it("replays a human rejection as ESCALATION_REJECTED, whatever the reviewer typed", async () => {
    dbMock.authorizationRequest.findUnique.mockResolvedValue({
      id: "req_t1", status: "denied", decisionNote: "Rejected by reviewer: Category looks wrong for this tool",
    })
    const res = await authorizeTool(
      req("POST", "/api/v1/authorize/tool", { headers: { ...agentH, "idempotency-key": "idem-t1" }, body: { tool: "payments.charge" } }),
    )
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body).toMatchObject({ authorized: false, status: "denied", code: "ESCALATION_REJECTED", reason: "Rejected by reviewer: Category looks wrong for this tool" })
    expect(body.remediation).toContain("human reviewer rejected")
  })

  it.each(["Owner approved", "Grant consumed"])("approved replay is status-only: %s", async (decisionNote) => {
    dbMock.authorizationRequest.findUnique.mockResolvedValue({ id: "req_t1", status: "approved", decisionNote })
    const res = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: { ...agentH, "idempotency-key": "idem" }, body: { tool: "shell.exec", arguments: { command: "changed" } } }))
    expect(await res.json()).toMatchObject({ authorized: false, status: "denied", approval_status: "approved" })
    expect(dbMock.grant.updateMany).not.toHaveBeenCalled()
  })

  it("observed tool replays never become fresh permission after enforcement changes", async () => {
    dbMock.authorizationRequest.findUnique.mockResolvedValue({ id: "r", status: "denied", decisionNote: "Blocked", detailsJson: { observed: true } })
    const res = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: { ...agentH, "idempotency-key": "old" }, body: { tool: "shell.exec" } }))
    expect(await res.json()).toMatchObject({ authorized: false, status: "denied", mode: "observe" })
  })

  it("binds the legacy SDK input field and rejects conflicting aliases", async () => {
    dbMock.grant.findUnique.mockResolvedValue({ id: "g", walletId: WID, agentId: AID, actionType: "tool.invoke", status: "active", sourceType: "authorization_request", sourceId: "r", expiresAt: null, resourceJson: { requestBinding: await sealToolRequest(WID, { tool: "deploy", arguments: { ref: "abc" } }) } })
    const res = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: { tool: "deploy", input: { ref: "changed" }, grant_id: "g" } }))
    expect(await res.json()).toMatchObject({ authorized: false, code: "GRANT_MISMATCH" })
    expect(dbMock.grant.updateMany).not.toHaveBeenCalled()
    dbMock.grant.updateMany.mockResolvedValue({ count: 1 })
    dbMock.authorizationRequest.update.mockResolvedValue({ id: "r" })
    const same = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: { tool: "deploy", input: { ref: "abc" }, grant_id: "g" } }))
    expect(await same.json()).toMatchObject({ authorized: true, grant_status: "consumed" })
    const invalid = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: { tool: "deploy", arguments: {}, input: { ref: "abc" } } }))
    expect(invalid.status).toBe(400)
  })

  it("rejects legacy tool grants even when tool/server match", async () => {
    dbMock.grant.findUnique.mockResolvedValue({ id: "g", walletId: WID, agentId: AID, actionType: "tool.invoke", status: "active", resourceJson: { kind: "tool", tool: "read", server: null }, sourceType: "authorization_request", sourceId: "r", expiresAt: null })
    const res = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: { tool: "read", grant_id: "g" } }))
    expect(await res.json()).toMatchObject({ authorized: false, code: "GRANT_MISMATCH" })
    expect(dbMock.grant.updateMany).not.toHaveBeenCalled()
  })

  it("replays a timed-out escalation with ESCALATION_TIMED_OUT, not a bare denial (F-1)", async () => {
    dbMock.authorizationRequest.findUnique.mockResolvedValue({
      id: "req_t1", status: "denied", decisionNote: "Escalation timed out after 240m — auto-denied by policy",
    })
    const res = await authorizeTool(
      req("POST", "/api/v1/authorize/tool", { headers: { ...agentH, "idempotency-key": "idem-t1" }, body: { tool: "payments.charge" } }),
    )
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body).toMatchObject({ authorized: false, status: "denied", code: "ESCALATION_TIMED_OUT" })
    expect(body.remediation).toContain("approval deadline")
  })

  it("redeems an approved tool grant: one-use consumption authorizes the invocation", async () => {
    dbMock.grant.findUnique.mockResolvedValue({
      id: "grant_t1", walletId: WID, agentId: AID, actionType: "tool.invoke", status: "active",
      resourceJson: { kind: "tool", tool: "payments.charge", server: "stripe", requestBinding: await sealToolRequest(WID, { tool: "payments.charge", server: "stripe" }) },
      sourceType: "authorization_request", sourceId: "req_t1", expiresAt: null,
    })
    dbMock.grant.updateMany.mockResolvedValue({ count: 1 })
    dbMock.authorizationRequest.update.mockResolvedValue({ id: "req_t1", status: "approved" })
    const res = await authorizeTool(
      req("POST", "/api/v1/authorize/tool", { headers: agentH, body: { tool: "payments.charge", server: "stripe", grant_id: "grant_t1" } }),
    )
    expect(res.status).toBe(200)
    expect((await res.json())).toMatchObject({ authorized: true, status: "allowed", grant_id: "grant_t1", grant_status: "consumed" })
  })

  it.each([
    { tool: "shell.exec", server: "stripe", arguments: { amount: 1 } },
    { tool: "payments.charge", server: "other", arguments: { amount: 1 } },
    { tool: "payments.charge", server: "stripe", arguments: { amount: 2 } },
  ])("stops after tool-grant request mismatch: %j", async request => {
    dbMock.grant.findUnique.mockResolvedValue({
      id: "grant_t1", walletId: WID, agentId: AID, actionType: "tool.invoke", status: "active",
      resourceJson: { requestBinding: await sealToolRequest(WID, { tool: "payments.charge", server: "stripe", arguments: { amount: 1 } }) },
      sourceType: "authorization_request", sourceId: "req_t1", expiresAt: null,
    })
    const res = await authorizeTool(
      req("POST", "/api/v1/authorize/tool", { headers: agentH, body: { ...request, grant_id: "grant_t1" } }),
    )
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body).toMatchObject({ authorized: false, status: "denied", code: "GRANT_MISMATCH" })
    expect(body.remediation).toContain("tool, server, and argument values")
    expect(body.remediation).toMatch(/^Stop\..*Report this result to the user; do not retry or automatically request another approval\.$/)
    expect(body.remediation).not.toMatch(/amount|merchant|category/)
    expect(body).not.toHaveProperty("grant_id")
    expect(body).not.toHaveProperty("original_request_id")
    expect(body).not.toHaveProperty("rejected_grant_id")
    expect(dbMock.authorizationRequest.create).not.toHaveBeenCalled()
    expect(dbMock.authorizationRequest.update).not.toHaveBeenCalled()
    expect(dbMock.pendingApproval.create).not.toHaveBeenCalled()
    expect(dbMock.grant.updateMany).not.toHaveBeenCalled()
  })

  it.each([
    { grantStatus: null, code: "GRANT_NOT_FOUND", status: 404 },
    { grantStatus: "expired", code: "GRANT_NOT_FOUND", status: 404 },
    { grantStatus: "revoked", code: "GRANT_NOT_FOUND", status: 404 },
    { grantStatus: "active", code: "GRANT_EXPIRED", status: 403 },
  ])("stops after an unusable tool grant: $grantStatus", async ({ grantStatus, code, status }) => {
    dbMock.grant.findUnique.mockResolvedValue(grantStatus ? {
      id: "grant_t1", walletId: WID, agentId: AID, actionType: "tool.invoke", status: grantStatus,
      issuedBy: "wallet_owner", sourceType: "authorization_request", sourceId: "req_t1",
      expiresAt: new Date("2000-01-01T00:00:00Z"),
    } : null)
    const res = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: {
      tool: "payments.charge", grant_id: "grant_t1", require_approval: true,
    } }))
    expect(res.status).toBe(status)
    const body = await res.json()
    expect(body).toMatchObject({ authorized: false, status: "denied", code })
    expect(body.remediation).toMatch(/^Stop\..*Report this result to the user; do not retry or automatically request another approval\.$/)
    expect(body).not.toHaveProperty("grant_id")
    expect(body).not.toHaveProperty("original_request_id")
    expect(body).not.toHaveProperty("rejected_grant_id")
    expect(dbMock.authorizationRequest.create).not.toHaveBeenCalled()
    expect(dbMock.authorizationRequest.update).not.toHaveBeenCalled()
    expect(dbMock.pendingApproval.create).not.toHaveBeenCalled()
    if (grantStatus === "active") {
      expect(dbMock.grant.updateMany).toHaveBeenCalledExactlyOnceWith({
        where: { id: "grant_t1", status: "active" }, data: { status: "expired" },
      })
    } else {
      expect(dbMock.grant.updateMany).not.toHaveBeenCalled()
    }
  })

  it.each([true, false, undefined])("audits a consumed replay separately with require_approval=%s", async requireApproval => {
    const args = { token: "synthetic-secret-do-not-persist", ref: "abc" }
    dbMock.authorizationRequest.create.mockResolvedValue({ id: "req_replay_denied" })
    dbMock.grant.findUnique.mockResolvedValue({
      id: "grant_t1", walletId: WID, agentId: AID, actionType: "tool.invoke", status: "consumed", issuedBy: "wallet_owner",
      resourceJson: { kind: "tool", tool: "payments.charge", server: null },
      sourceType: "authorization_request", sourceId: "req_t1", expiresAt: null,
    })
    const res = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: {
      tool: "payments.charge", arguments: args, grant_id: "grant_t1", require_approval: requireApproval,
    } }))
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body).toMatchObject({ authorized: false, status: "denied", code: "GRANT_ALREADY_USED",
      request_id: "req_replay_denied", original_request_id: "req_t1", rejected_grant_id: "grant_t1",
      remediation: "Stop. This grant has already been consumed. Report this result to the user; do not retry or automatically request another approval.",
    })
    expect(body).not.toHaveProperty("grant_id")
    expect(dbMock.authorizationRequest.create).toHaveBeenCalledTimes(1)
    const denied = dbMock.authorizationRequest.create.mock.calls[0][0].data
    expect(denied).toMatchObject({ agentId: AID, kind: "tool", action: "invoke", amountUsd: 0,
      merchant: "payments.charge", status: "denied", decidedAt: expect.any(Date) })
    expect(decisionCode(denied.status, denied.decisionNote)).toBe("GRANT_ALREADY_USED")
    expect(denied.detailsJson).toMatchObject({ rejection: "grant_already_used", grant_id: "grant_t1",
      original_request_id: "req_t1", require_approval: requireApproval === true })
    expect(await openToolRequest(WID, denied.detailsJson)).toBe(canonicalToolRequest({ tool: "payments.charge", arguments: args }))
    expect(JSON.stringify(denied)).not.toContain(args.token)
    expect(denied.detailsJson).not.toHaveProperty("arguments")
    expect(dbMock.authorizationRequest.update).not.toHaveBeenCalled()
    expect(dbMock.pendingApproval.create).not.toHaveBeenCalled()
    expect(dbMock.grant.updateMany).not.toHaveBeenCalled()

    dbMock.authorizationRequest.findUnique.mockResolvedValue({ ...denied, id: body.request_id,
      agent: { name: AGENT.name, walletId: WID, wallet: { policy: POLICY } } })
    const polled = await authStatus(req("GET", `/api/v1/authorize/${body.request_id}`, { headers: agentH }),
      { params: Promise.resolve({ id: body.request_id }) })
    expect(await polled.json()).toMatchObject({ authorized: false, status: "denied", request_id: body.request_id,
      code: "GRANT_ALREADY_USED", remediation: body.remediation })
    expect(dbMock.grant.findFirst).not.toHaveBeenCalled()
  })

  it.each([{ walletId: "wallet_other" }, { agentId: "agent_other" }])("conceals consumed-grant linkage from another owner: %j", async owner => {
    dbMock.grant.findUnique.mockResolvedValue({
      id: "grant_private", walletId: WID, agentId: AID, ...owner, actionType: "tool.invoke", status: "consumed",
      sourceType: "authorization_request", sourceId: "req_private", expiresAt: null,
    })
    const res = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: {
      tool: "payments.charge", grant_id: "grant_private", require_approval: true,
    } }))
    expect(res.status).toBe(404)
    const body = await res.json()
    expect(body).toMatchObject({ authorized: false, code: "GRANT_NOT_FOUND" })
    expect(body.remediation).toBe("Stop. No usable grant is available for this request. Report this result to the user; do not retry or automatically request another approval.")
    expect(JSON.stringify(body)).not.toMatch(/grant_private|req_private|wallet_other|agent_other/)
    expect(body).not.toHaveProperty("grant_id")
    expect(body).not.toHaveProperty("original_request_id")
    expect(body).not.toHaveProperty("rejected_grant_id")
    expect(dbMock.authorizationRequest.create).not.toHaveBeenCalled()
    expect(dbMock.authorizationRequest.update).not.toHaveBeenCalled()
    expect(dbMock.pendingApproval.create).not.toHaveBeenCalled()
    expect(dbMock.grant.updateMany).not.toHaveBeenCalled()
  })

  it("audits the losing redemption only after confirming the grant was consumed", async () => {
    const grant = {
      id: "grant_race", walletId: WID, agentId: AID, actionType: "tool.invoke", status: "active",
      resourceJson: { requestBinding: await sealToolRequest(WID, { tool: "payments.charge" }) },
      sourceType: "authorization_request", sourceId: "req_original", expiresAt: null,
    }
    dbMock.grant.findUnique.mockResolvedValueOnce(grant).mockResolvedValueOnce({ ...grant, status: "consumed" })
    dbMock.grant.updateMany.mockResolvedValue({ count: 0 })
    dbMock.authorizationRequest.create.mockResolvedValue({ id: "req_race_denied" })
    const res = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: {
      tool: "payments.charge", grant_id: grant.id,
    } }))
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ authorized: false, code: "GRANT_ALREADY_USED",
      request_id: "req_race_denied", original_request_id: "req_original", rejected_grant_id: grant.id })
    expect(dbMock.grant.findUnique).toHaveBeenCalledTimes(2)
    expect(dbMock.grant.updateMany).toHaveBeenCalledTimes(1)
    expect(dbMock.authorizationRequest.create).toHaveBeenCalledTimes(1)
    expect(dbMock.authorizationRequest.create.mock.calls[0][0].data.detailsJson).toMatchObject({
      rejection: "grant_already_used", original_request_id: "req_original", grant_id: grant.id,
    })
    expect(dbMock.authorizationRequest.update).not.toHaveBeenCalled()
    expect(dbMock.pendingApproval.create).not.toHaveBeenCalled()
  })

  it.each([null, { status: "revoked" }, { status: "consumed", walletId: "wallet_other" },
    { status: "consumed", agentId: "agent_other" }])("does not attribute an unconfirmed losing redemption: %j", async latest => {
    const grant = {
      id: "grant_race", walletId: WID, agentId: AID, actionType: "tool.invoke", status: "active",
      resourceJson: { requestBinding: await sealToolRequest(WID, { tool: "payments.charge" }) },
      sourceType: "authorization_request", sourceId: "req_original", expiresAt: null,
    }
    dbMock.grant.findUnique.mockResolvedValueOnce(grant).mockResolvedValueOnce(latest ? { ...grant, ...latest } : null)
    dbMock.grant.updateMany.mockResolvedValue({ count: 0 })
    const res = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: {
      tool: "payments.charge", grant_id: grant.id,
    } }))
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.authorized).toBe(false)
    expect(body).not.toHaveProperty("original_request_id")
    expect(body).not.toHaveProperty("rejected_grant_id")
    expect(dbMock.grant.findUnique).toHaveBeenCalledTimes(2)
    expect(dbMock.authorizationRequest.create).not.toHaveBeenCalled()
    expect(dbMock.authorizationRequest.update).not.toHaveBeenCalled()
    expect(dbMock.pendingApproval.create).not.toHaveBeenCalled()
  })
})

describe("authorize/tool — explicit human approval", () => {
  beforeEach(() => {
    dbMock.authorizationRequest.findUnique.mockResolvedValue(null)
    dbMock.authorizationRequest.create.mockResolvedValue({ id: "req_explicit", createdAt: new Date("2026-09-30T12:00:00Z") })
    dbMock.pendingApproval.create.mockResolvedValue({ id: "pa_explicit" })
  })

  it.each([0, 15])("escalates in observe mode with a deny timeout when policy timeout is %i", async timeout => {
    dbMock.agent.findUnique.mockResolvedValue({ ...AGENT, wallet: { ...AGENT.wallet, policy: {
      ...POLICY, allowedTools: [], blockedTools: [], escalateTools: [], enforcementMode: "observe",
      escalationTimeoutMins: timeout, escalationTimeoutAction: "approve",
    } } })
    const args = { environment: "production", rollout: ["canary", "stable"], options: { percent: 10 } }
    const response = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: {
      tool: "deploy.prod", server: "release", arguments: args, require_approval: true,
      approval_reason: "  Review production rollout  ",
    } }))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ authorized: false, status: "escalated", code: "TOOL_ESCALATION_REQUIRED", request_id: "req_explicit" })
    const row = dbMock.authorizationRequest.create.mock.calls[0][0].data
    expect(row.detailsJson).toMatchObject({ require_approval: true, approval_timeout_mins: timeout || 60 })
    expect(row.detailsJson).not.toHaveProperty("observed")
    expect(row.decisionContextJson.ctx).toMatchObject({ requireApproval: true, approvalReason: "Review production rollout" })
    expect(replayEvidence(row.decisionContextJson)).toMatchObject({ matches: true, effect: "escalate", reason: row.decisionNote })
    expect(row.decisionNote).toContain("Review production rollout")
    const pending = dbMock.pendingApproval.create.mock.calls[0][0].data
    expect(pending).toMatchObject({ sourceId: "req_explicit", actionType: "tool.invoke",
      constraintsJson: { one_use: true, timeout_action: "deny", timeout_mins: timeout || 60 },
      expiresAt: new Date(new Date("2026-09-30T12:00:00Z").getTime() + (timeout || 60) * 60_000),
    })
    expect(await openToolRequest(WID, pending.resourceJson)).toBe(canonicalToolRequest({ tool: "deploy.prod", server: "release", arguments: args }))
  })

  it.each(["policy_timeout", undefined])("explicit approval rejects a matching grant without human provenance: %s", async issuedBy => {
    dbMock.authorizationRequest.create.mockResolvedValue({ id: "req_provenance_denied" })
    dbMock.grant.findUnique.mockResolvedValue({
      id: "grant_explicit", walletId: WID, agentId: AID, actionType: "tool.invoke", status: "active", issuedBy,
      resourceJson: { requestBinding: await sealToolRequest(WID, { tool: "deploy.prod", arguments: { ref: "abc" } }) },
      sourceType: "authorization_request", sourceId: "req_explicit", expiresAt: null,
    })
    const response = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: {
      tool: "deploy.prod", arguments: { ref: "abc" }, require_approval: true, grant_id: "grant_explicit",
    } }))
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ authorized: false, code: "GRANT_UNSUPPORTED", request_id: "req_provenance_denied",
      remediation: "This grant type is not consumable by this endpoint." })
    expect(dbMock.authorizationRequest.create).toHaveBeenCalledTimes(1)
    const denied = dbMock.authorizationRequest.create.mock.calls[0][0].data
    expect(denied).toMatchObject({ agentId: AID, kind: "tool", status: "denied", merchant: "deploy.prod", decidedAt: expect.any(Date), decisionNote: "This request requires a human-issued approval grant" })
    expect(decisionCode(denied.status, denied.decisionNote)).toBe("GRANT_UNSUPPORTED")
    expect(denied.detailsJson).toMatchObject({ rejection: "human_approval_required", grant_id: "grant_explicit" })
    expect(await openToolRequest(WID, denied.detailsJson)).toBe(canonicalToolRequest({ tool: "deploy.prod", arguments: { ref: "abc" } }))
    expect(denied.detailsJson).not.toHaveProperty("arguments")
    expect(dbMock.authorizationRequest.update).not.toHaveBeenCalled()
    expect(dbMock.pendingApproval.create).not.toHaveBeenCalled()
    expect(dbMock.grant.updateMany).not.toHaveBeenCalled()
  })

  it("redeems a human-issued explicit approval through the existing one-use path", async () => {
    dbMock.grant.findUnique.mockResolvedValue({
      id: "grant_explicit", walletId: WID, agentId: AID, actionType: "tool.invoke", status: "active", issuedBy: "wallet_owner",
      resourceJson: { requestBinding: await sealToolRequest(WID, { tool: "deploy.prod", arguments: { ref: "abc" } }) },
      sourceType: "authorization_request", sourceId: "req_explicit", expiresAt: null,
    })
    dbMock.grant.updateMany.mockResolvedValue({ count: 1 })
    dbMock.authorizationRequest.update.mockResolvedValue({ id: "req_explicit", status: "approved" })
    const response = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: {
      tool: "deploy.prod", arguments: { ref: "abc" }, require_approval: true, grant_id: "grant_explicit",
    } }))
    expect(await response.json()).toMatchObject({ authorized: true, status: "allowed", grant_status: "consumed", grant_id: "grant_explicit" })
    expect(dbMock.grant.updateMany).toHaveBeenCalledTimes(1)
    expect(dbMock.pendingApproval.create).not.toHaveBeenCalled()
  })

  it("false leaves an unlisted tool allowed without creating approval", async () => {
    const response = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: {
      tool: "web.search", require_approval: false,
    } }))
    expect(await response.json()).toMatchObject({ authorized: true, status: "allowed" })
    expect(dbMock.pendingApproval.create).not.toHaveBeenCalled()
  })

  it.each([
    { blockedTools: ["deploy.prod"], allowedTools: [], code: "TOOL_BLOCKED" },
    { blockedTools: [], allowedTools: ["web.search"], code: "TOOL_NOT_ALLOWED" },
  ])("hard denial wins over explicit approval in observe mode: $code", async ({ code, ...lists }) => {
    dbMock.agent.findUnique.mockResolvedValue({ ...AGENT, wallet: { ...AGENT.wallet, policy: { ...POLICY, ...lists, enforcementMode: "observe" } } })
    const response = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: { tool: "deploy.prod", require_approval: true } }))
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ authorized: false, status: "denied", code })
    expect(dbMock.pendingApproval.create).not.toHaveBeenCalled()
  })

  it("ancestor denial wins over explicit approval in an observing child", async () => {
    dbMock.agent.findUnique.mockResolvedValue({ ...AGENT, wallet: { ...AGENT.wallet, parentId: "wallet_parent", policy: {
      ...POLICY, blockedTools: [], allowedTools: [], escalateTools: [], enforcementMode: "observe",
    } } })
    dbMock.wallet.findUnique.mockResolvedValue({ id: "wallet_parent", parentId: null, policy: { ...POLICY, walletId: "wallet_parent", blockedTools: ["deploy.prod"] } })
    const response = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: { tool: "deploy.prod", require_approval: true } }))
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ authorized: false, status: "denied", code: "TOOL_BLOCKED" })
    expect(dbMock.pendingApproval.create).not.toHaveBeenCalled()
    expect(replayEvidence(dbMock.authorizationRequest.create.mock.calls[0][0].data.decisionContextJson)).toMatchObject({ matches: true, effect: "deny" })
  })

  it.each([
    { require_approval: "true" },
    { approval_reason: "   " },
    { approval_reason: "x".repeat(501) },
  ])("rejects malformed explicit approval fields: %j", async fields => {
    const response = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: { tool: "web.search", ...fields } }))
    expect(response.status).toBe(400)
    expect(dbMock.pendingApproval.create).not.toHaveBeenCalled()
  })
})

// ── /v1/tokens — LLM usage logging + daily token budget ─────────────────────

describe("tokens — usage logging under the daily token budget", () => {
  const USAGE = { model: "claude-sonnet-5", tokens_in: 1000, tokens_out: 500, cost_usd: 0.05 }
  let snapshot: {
    id: string; parentId: null; policyId: string | null; perTransactionMaxUsd: number
    subtreeDailyCapUsd: null; subtreeDailyTokenCapUsd: null; policyDaily: number | null; policyMonthly: null
    seatId: string; seatWalletId: string; seatActive: boolean; seatExpiresAt: null; seatDaily: number | null; seatMonthly: null
  }
  let occupiedUsd: number

  beforeEach(() => {
    snapshot = {
      id: WID, parentId: null, policyId: POLICY.id, perTransactionMaxUsd: POLICY.perTransactionMaxUsd,
      subtreeDailyCapUsd: null, subtreeDailyTokenCapUsd: null, policyDaily: POLICY.dailyTokenBudgetUsd, policyMonthly: null,
      seatId: AID, seatWalletId: WID, seatActive: true, seatExpiresAt: null, seatDaily: null, seatMonthly: null,
    }
    occupiedUsd = 0
    dbMock.$queryRaw.mockImplementation(async (query: Prisma.Sql | TemplateStringsArray) => {
      const sql = "sql" in query ? query.sql : query.join("?")
      if (sql.includes("WITH RECURSIVE ancestors AS")) return [{ ...snapshot }]
      if (sql.includes("WITH scopes AS")) return [{ scopeId: AID, kind: "agent", walletIds: [], incomplete: false, dailyLogs: occupiedUsd, monthlyLogs: occupiedUsd, holds: [] }]
      throw new Error(`Unexpected token budget SQL: ${sql}`)
    })
  })

  it("401 without an API key", async () => {
    expect((await logTokens(req("POST", "/api/v1/tokens", { body: USAGE }))).status).toBe(401)
  })

  it("400 on negative token counts", async () => {
    expect((await logTokens(req("POST", "/api/v1/tokens", { headers: agentH, body: { ...USAGE, tokens_in: -1 } }))).status).toBe(400)
  })

  it("logs when neither the wallet nor its ancestors impose a token cap", async () => {
    dbMock.agent.findUnique.mockResolvedValue({ ...AGENT, wallet: { ...AGENT.wallet, policy: null } })
    snapshot.policyId = null
    snapshot.policyDaily = null
    dbMock.tokenLog.create.mockResolvedValue({ id: "tl_1" })
    const res = await logTokens(req("POST", "/api/v1/tokens", { headers: agentH, body: USAGE }))
    expect(res.status).toBe(200)
    expect((await res.json()).recorded).toBe(true)
  })

  it("records usage under budget, serialized inside the per-agent lock", async () => {
    occupiedUsd = 1 // $1 of a $10 budget
    dbMock.tokenLog.create.mockResolvedValue({ id: "tl_2" })
    const res = await logTokens(req("POST", "/api/v1/tokens", { headers: agentH, body: USAGE }))
    expect(res.status).toBe(200)
    expect((await res.json())).toMatchObject({ id: "tl_2", recorded: true })
    expect(dbMock.$executeRaw).toHaveBeenCalled() // advisory lock taken
  })

  it("402s when the call would overshoot the daily token budget, and writes nothing", async () => {
    occupiedUsd = 9.99
    const res = await logTokens(req("POST", "/api/v1/tokens", { headers: agentH, body: USAGE })) // 9.99 + 0.05 > 10
    expect(res.status).toBe(402)
    expect((await res.json()).daily_limit_usd).toBe(10)
    expect(dbMock.tokenLog.create).not.toHaveBeenCalled()
  })

  it("lets a per-agent budget override win over the wallet policy", async () => {
    dbMock.agent.findUnique.mockResolvedValue({ ...AGENT, dailyTokenBudgetUsd: 1 }) // $0.01/day
    snapshot.seatDaily = 1
    const res = await logTokens(req("POST", "/api/v1/tokens", { headers: agentH, body: USAGE }))
    expect(res.status).toBe(402)
  })
})

// ── /v1/authorize/[id] — status polling ─────────────────────────────────────

describe("authorize/[id] — status polling stays inside the wallet", () => {
  const ROW = {
    id: "req_1",
    status: "approved",
    decisionNote: "Auto-approved",
    decidedAt: new Date(),
    amountUsd: 5,
    merchant: "Anthropic",
    agent: { name: "tenet", walletId: WID, wallet: { policy: POLICY } },
  }
  const params = { params: Promise.resolve({ id: "req_1" }) }

  it("404 for an unknown request id", async () => {
    dbMock.authorizationRequest.findUnique.mockResolvedValue(null)
    expect((await authStatus(req("GET", "/api/v1/authorize/req_1"), params)).status).toBe(404)
  })

  it("401 with no credentials at all", async () => {
    dbMock.authorizationRequest.findUnique.mockResolvedValue(ROW)
    dbMock.agent.findUnique.mockResolvedValue(null)
    dbMock.wallet.findUnique.mockResolvedValue(null)
    expect((await authStatus(req("GET", "/api/v1/authorize/req_1"), params)).status).toBe(401)
  })

  it("401 for an agent key from a different wallet", async () => {
    dbMock.authorizationRequest.findUnique.mockResolvedValue(ROW)
    dbMock.agent.findUnique.mockResolvedValue({ ...AGENT, walletId: "wallet_other" })
    dbMock.wallet.findUnique.mockResolvedValue(null)
    expect((await authStatus(req("GET", "/api/v1/authorize/req_1", { headers: agentH }), params)).status).toBe(401)
  })

  it("returns the decision (and grant receipt) to the requesting agent", async () => {
    dbMock.authorizationRequest.findUnique.mockResolvedValue(ROW)
    dbMock.grant.findFirst.mockResolvedValue({ id: "grant_1", status: "active", expiresAt: null, consumedAt: null })
    const res = await authStatus(req("GET", "/api/v1/authorize/req_1", { headers: agentH }), params)
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({ authorized: true, status: "approved", request_id: "req_1", grant_id: "grant_1", grant_status: "active" })
  })

  it.each([
    ["tool", "TOOL_ESCALATION_REQUIRED"],
    ["capability", "CAPABILITY_ESCALATION_REQUIRED"],
  ])("preserves %s pending codes without spend or polling guidance", async (kind, code) => {
    dbMock.authorizationRequest.findUnique.mockResolvedValue({ ...ROW, kind, status: "escalated", decisionNote: "Agent requested human approval", decidedAt: null })
    const body = await (await authStatus(req("GET", "/api/v1/authorize/req_1", { headers: agentH }), params)).json()
    expect(body).toMatchObject({ authorized: false, status: "escalated", code })
    expect(body.remediation).toContain("check the request status once")
    expect(body.remediation).not.toMatch(/threshold|poll/i)
  })

  it("preserves a conditional tool rule while pending, but not after human rejection", async () => {
    const evidence = { ladder: "tool", effect: "escalate", rule_id: "condition", code: "TOOL_CONDITION_ESCALATION_REQUIRED", reason: "Conditional approval", ctx: {} }
    dbMock.authorizationRequest.findUnique.mockResolvedValue({ ...ROW, kind: "tool", status: "escalated", decisionNote: evidence.reason, decisionContextJson: evidence })
    const pending = await (await authStatus(req("GET", "/api/v1/authorize/req_1", { headers: agentH }), params)).json()
    expect(pending.code).toBe(evidence.code)
    dbMock.authorizationRequest.findUnique.mockResolvedValue({ ...ROW, kind: "tool", status: "denied", decisionNote: "Rejected by owner", decisionContextJson: evidence })
    const denied = await (await authStatus(req("GET", "/api/v1/authorize/req_1", { headers: agentH }), params)).json()
    expect(denied).toMatchObject({ authorized: false, code: "ESCALATION_REJECTED", reason: "Rejected by owner" })
    expect(denied.remediation).toContain("human reviewer rejected")
  })

  it.each(["spend", "provision"])("keeps shared consumed-grant guidance for %s status", async kind => {
    dbMock.authorizationRequest.findUnique.mockResolvedValue({ ...ROW, kind, status: "denied", decisionNote: "Grant already consumed" })
    const body = await (await authStatus(req("GET", "/api/v1/authorize/req_1", { headers: agentH }), params)).json()
    expect(body).toMatchObject({ authorized: false, code: "GRANT_ALREADY_USED",
      remediation: "Stop. This grant has already been consumed. Do not retry or automatically request another approval.",
    })
    expect(dbMock.grant.findFirst).not.toHaveBeenCalled()
  })

  it("lets the wallet owner (management key) read it too", async () => {
    dbMock.authorizationRequest.findUnique.mockResolvedValue({ ...ROW, status: "escalated", decidedAt: null })
    dbMock.agent.findUnique.mockResolvedValue(null) // no agent key presented
    const res = await authStatus(req("GET", "/api/v1/authorize/req_1", { headers: mgmtH }), params)
    expect(res.status).toBe(200)
    expect((await res.json())).toMatchObject({ authorized: false, status: "escalated" })
  })
})

// ── /v1/wallets/policy — owner-only policy read/update ──────────────────────

describe("wallets/policy — owner-only, fail closed", () => {
  it("400 without wallet_id", async () => {
    expect((await getPolicy(req("GET", "/api/v1/wallets/policy"))).status).toBe(400)
  })

  it("401 with a wrong management key", async () => {
    const res = await getPolicy(req("GET", `/api/v1/wallets/policy?wallet_id=${WID}`, { headers: { "x-mgmt-key": "sk_wrong" } }))
    expect(res.status).toBe(401)
    expect(dbMock.policy.findUnique).not.toHaveBeenCalled() // nothing leaks before auth
  })

  it("returns the policy in dollars to the owner", async () => {
    dbMock.policy.findUnique.mockResolvedValue(POLICY)
    const res = await getPolicy(req("GET", `/api/v1/wallets/policy?wallet_id=${WID}`, { headers: mgmtH }))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.policy.per_transaction_max_usd).toBe(100) // 10_000 cents → dollars
    expect(body.policy.daily_token_budget_usd).toBe(10)
  })

  it("404 when no policy is configured", async () => {
    dbMock.policy.findUnique.mockResolvedValue(null)
    expect((await getPolicy(req("GET", `/api/v1/wallets/policy?wallet_id=${WID}`, { headers: mgmtH }))).status).toBe(404)
  })

  it("PATCH requires the management key before touching anything", async () => {
    const res = await patchPolicy(req("PATCH", "/api/v1/wallets/policy", { headers: { "x-mgmt-key": "sk_wrong" }, body: { wallet_id: WID, per_transaction_max_usd: 1 } }))
    expect(res.status).toBe(401)
    expect(applyPolicyUpdate).not.toHaveBeenCalled()
  })

  it("PATCH applies a partial update for the owner", async () => {
    vi.mocked(applyPolicyUpdate).mockResolvedValue({ ok: true, policy: { per_transaction_max_usd: 42 } } as never)
    const res = await patchPolicy(req("PATCH", "/api/v1/wallets/policy", { headers: mgmtH, body: { wallet_id: WID, per_transaction_max_usd: 42 } }))
    expect(res.status).toBe(200)
    expect(vi.mocked(applyPolicyUpdate).mock.calls[0][0]).toBe(WID)
  })

  it("PATCH surfaces validation failures as 400", async () => {
    vi.mocked(applyPolicyUpdate).mockResolvedValue({ ok: false, error: "escalate_over_usd must be below per_transaction_max_usd" } as never)
    const res = await patchPolicy(req("PATCH", "/api/v1/wallets/policy", { headers: mgmtH, body: { wallet_id: WID, escalate_over_usd: 1e9 } }))
    expect(res.status).toBe(400)
  })
})

// ── /v1/wallets/stats — membership-gated dashboard read ─────────────────────

describe("wallets/stats — membership required (owner or in-wallet agent)", () => {
  beforeEach(() => {
    dbMock.agent.findMany.mockResolvedValue([{ id: AID }])
    dbMock.tokenLog.aggregate.mockResolvedValue({ _sum: { costUsd: 1.5, tokensIn: 100, tokensOut: 50 } })
    dbMock.authorizationRequest.aggregate.mockResolvedValue({ _sum: { amountUsd: 20 } })
    dbMock.authorizationRequest.findMany.mockResolvedValue([])
    dbMock.tokenLog.findMany.mockResolvedValue([])
    dbMock.pendingApproval.count.mockResolvedValue(2)
  })

  it("400 without wallet_id", async () => {
    expect((await getStats(req("GET", "/api/v1/wallets/stats"))).status).toBe(400)
  })

  it("401 with no credentials — knowing the wallet_id alone reads nothing", async () => {
    dbMock.wallet.findUnique.mockResolvedValue(null)
    dbMock.agent.findUnique.mockResolvedValue(null)
    expect((await getStats(req("GET", `/api/v1/wallets/stats?wallet_id=${WID}`))).status).toBe(401)
  })

  it("401 for an agent key belonging to a different wallet", async () => {
    dbMock.wallet.findUnique.mockResolvedValue(null)
    dbMock.agent.findUnique.mockResolvedValue({ ...AGENT, walletId: "wallet_other" })
    expect((await getStats(req("GET", `/api/v1/wallets/stats?wallet_id=${WID}`, { headers: agentH }))).status).toBe(401)
  })

  it("serves the owner via the management key", async () => {
    const res = await getStats(req("GET", `/api/v1/wallets/stats?wallet_id=${WID}`, { headers: mgmtH }))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.today).toMatchObject({ token_cost_usd: 1.5, spend_usd: 20 })
    expect(body.pending_approvals).toBe(2)
    expect(body).not.toHaveProperty("agent_name")
  })

  it("serves an in-wallet agent via its API key", async () => {
    dbMock.wallet.findUnique.mockResolvedValue(null) // no mgmt key presented
    const res = await getStats(req("GET", `/api/v1/wallets/stats?wallet_id=${WID}`, { headers: agentH }))
    expect(res.status).toBe(200)
    expect((await res.json()).agent_name).toBe(AGENT.name)
  })

  it("derives the wallet from the agent key when wallet_id is omitted", async () => {
    const res = await getStats(req("GET", "/api/v1/wallets/stats", { headers: agentH }))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.agent_name).toBe(AGENT.name)
    // Scoped to the key's own wallet — same read the explicit wallet_id form gets.
    expect(body.today).toMatchObject({ token_cost_usd: 1.5, spend_usd: 20 })
    expect(body.scope).toBe("wallet")
  })
})

// ── INHERIT-1: policy inheritance through the tool route ─────────────────────
describe("authorize/tool — inheritance (a child may tighten, never loosen)", () => {
  const PARENT_WID = "wallet_parent"
  const parentPolicy = {
    ...POLICY,
    currentRevision: 5,
    walletId: PARENT_WID,
    blockedTools: ["payments.charge"],
    escalateTools: [],
  }
  const childAgent = {
    ...AGENT,
    wallet: {
      ...AGENT.wallet,
      parentId: PARENT_WID,
      // Child explicitly allows what the parent blocks — the parent must win.
      policy: { ...POLICY, blockedTools: [], escalateTools: [], allowedTools: ["payments.charge"] },
    },
  }

  it("an ancestor block denies through the route, with the trail in evidence", async () => {
    dbMock.agent.findUnique.mockResolvedValue(childAgent)
    dbMock.wallet.findUnique.mockResolvedValue({ id: PARENT_WID, parentId: null, policy: parentPolicy })
    dbMock.authorizationRequest.create.mockResolvedValue({ id: "req_inh1", createdAt: new Date() })

    const res = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: { tool: "payments.charge" } }))
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ authorized: false, status: "denied", code: "TOOL_BLOCKED" })

    expect(dbMock.authorizationRequest.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "denied",
          decisionContextJson: expect.objectContaining({
            ladder: "tool",
            effect: "deny",
            ctx: expect.objectContaining({
              inheritance: {
                decided_by: { wallet_id: PARENT_WID, revision: 5 },
                consulted: [
                  { wallet_id: PARENT_WID, revision: 5 },
                  { wallet_id: WID, revision: POLICY.currentRevision },
                ],
              },
            }),
          }),
        }),
      }),
    )
  })

  it("a tool neither layer objects to stays allowed", async () => {
    dbMock.agent.findUnique.mockResolvedValue({
      ...childAgent,
      wallet: { ...childAgent.wallet, policy: { ...POLICY, blockedTools: [], escalateTools: [], allowedTools: [] } },
    })
    dbMock.wallet.findUnique.mockResolvedValue({ id: PARENT_WID, parentId: null, policy: parentPolicy })
    const res = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: { tool: "web.search" } }))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ authorized: true, status: "allowed" })
  })
})

// ── COND-1: conditional rules through the tool route ─────────────────────────
describe("authorize/tool — conditional rules (COND-1)", () => {
  const conditionedAgent = {
    ...AGENT,
    wallet: {
      ...AGENT.wallet,
      policy: {
        ...POLICY,
        blockedTools: [],
        escalateTools: [],
        toolConditions: [{ pattern: "*", effect: "block", when: { after_model_calls_today: 5 } }],
      },
    },
  }

  it("blocks past the model-call threshold, with signals in evidence", async () => {
    dbMock.agent.findUnique.mockResolvedValue(conditionedAgent)
    dbMock.tokenLog.count.mockResolvedValue(7)
    dbMock.authorizationRequest.create.mockResolvedValue({ id: "req_cond1", createdAt: new Date() })

    const res = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: { tool: "web.search" } }))
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ authorized: false, status: "denied", code: "TOOL_CONDITION_BLOCKED" })
    expect(dbMock.authorizationRequest.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          decisionContextJson: expect.objectContaining({
            ctx: expect.objectContaining({
              modelCallsToday: 7,
              requestHourUtc: expect.any(Number),
              conditions: [{ pattern: "*", effect: "block", when: { after_model_calls_today: 5 } }],
            }),
          }),
        }),
      }),
    )
  })

  it("allows below the threshold — and only then queries the counter", async () => {
    dbMock.agent.findUnique.mockResolvedValue(conditionedAgent)
    dbMock.tokenLog.count.mockResolvedValue(3)
    const res = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: { tool: "web.search" } }))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ authorized: true, status: "allowed" })
    expect(dbMock.tokenLog.count).toHaveBeenCalledTimes(1)
  })

  it("skips the counter query entirely when no layer conditions on it", async () => {
    dbMock.agent.findUnique.mockResolvedValue(AGENT) // no conditions anywhere
    dbMock.tokenLog.count.mockClear()
    const res = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: { tool: "web.search" } }))
    expect(res.status).toBe(200)
    expect(dbMock.tokenLog.count).not.toHaveBeenCalled()
  })

  it("a PARENT's conditional rule binds the child (inheritance carries conditions)", async () => {
    dbMock.agent.findUnique.mockResolvedValue({
      ...AGENT,
      wallet: { ...AGENT.wallet, parentId: "wallet_parent", policy: { ...POLICY, blockedTools: [], escalateTools: [] } },
    })
    dbMock.wallet.findUnique.mockResolvedValue({
      id: "wallet_parent",
      parentId: null,
      policy: {
        ...POLICY,
        walletId: "wallet_parent",
        blockedTools: [],
        escalateTools: [],
        toolConditions: [{ pattern: "deploy.*", effect: "block", when: { after_model_calls_today: 1 } }],
      },
    })
    dbMock.tokenLog.count.mockResolvedValue(2)
    dbMock.authorizationRequest.create.mockResolvedValue({ id: "req_cond2", createdAt: new Date() })
    const res = await authorizeTool(req("POST", "/api/v1/authorize/tool", { headers: agentH, body: { tool: "deploy.prod" } }))
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ code: "TOOL_CONDITION_BLOCKED" })
  })
})
