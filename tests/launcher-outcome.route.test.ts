import { NextRequest } from "next/server"
import { beforeEach, expect, it, vi } from "vitest"
import { POST } from "@/app/api/v1/gateway/runs/[runId]/outcome/route"
import { hashApiKey } from "@/lib/apiKey"
import { bindInternalAgentIdentity } from "@/lib/internalAgentAuth"

const { findUnique, rateLimit, record } = vi.hoisted(() => ({
  findUnique: vi.fn(), rateLimit: vi.fn(), record: vi.fn(),
}))
vi.mock("@/lib/db", () => ({ db: { agent: { findUnique } } }))
vi.mock("@/lib/rateLimit", () => ({ rateLimit }))
vi.mock("@/lib/launcherOutcome", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/launcherOutcome")>(), recordLauncherOutcome: record,
}))

const key = "pxy_test_seat"
const seat = { id: "agent", walletId: "wallet", isActive: true, apiKeyHash: hashApiKey(key), lastUsedAt: new Date() }
const runId = "12345678-1234-4123-8123-123456789abc"
const report = { status: "completed", reason: "verified_steps" }
const json = JSON.stringify(report)

function request(body: BodyInit | null = json, headers: Record<string, string> = {}) {
  return new NextRequest(`https://example.test/api/v1/gateway/runs/${runId}/outcome`, {
    method: "POST", headers: { "content-type": "application/json; charset=utf-8", "x-api-key": key, ...headers }, body,
  })
}

async function post(req: NextRequest, id = runId) {
  const response = await POST(req, { params: Promise.resolve({ runId: id }) })
  expect(response.headers.get("cache-control")).toBe("no-store")
  return response
}

beforeEach(() => {
  vi.clearAllMocks()
  findUnique.mockResolvedValue(seat)
  rateLimit.mockResolvedValue({ ok: true })
  record.mockResolvedValue("saved")
})

it("uses only the active key's wallet, seat and hash, including on replay", async () => {
  for (let i = 0; i < 2; i++) {
    const response = await post(request(json, { "x-wallet-id": "spoof", "x-agent-id": "spoof" }))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ run_id: runId, ...report })
  }
  expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { apiKeyHash: seat.apiKeyHash } }))
  expect(record).toHaveBeenCalledTimes(2)
  expect(record).toHaveBeenCalledWith(seat.walletId, seat.id, runId, report, seat.apiKeyHash)
})

it.each([
  ["partial", "incomplete_steps"], ["failed", "process_failed"], ["unknown", "unverified"],
])("accepts a %s launcher report", async (status, reason) => {
  const response = await post(request(JSON.stringify({ status, reason })))
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ run_id: runId, status, reason })
})

it("rejects alternative credentials and bound MCP identities even with a key", async () => {
  const other = request(json, { authorization: `Bearer ${key}`, "x-mgmt-key": "sk_test", "x-sanction-key": key })
  other.headers.delete("x-api-key")
  expect((await post(other)).status).toBe(401)
  const internal = request()
  bindInternalAgentIdentity(internal, { agentId: "internal", walletId: "other" })
  expect((await post(internal)).status).toBe(401)
  expect(findUnique).not.toHaveBeenCalled()
  expect(record).not.toHaveBeenCalled()
})

it("returns the same error for unknown, inactive and expired seats", async () => {
  for (const agent of [null, { ...seat, isActive: false }, { ...seat, expiresAt: new Date(0) }]) {
    findUnique.mockResolvedValueOnce(agent)
    const response = await post(request())
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: "Unauthorized" })
  }
  expect(record).not.toHaveBeenCalled()
})

it("limits reports per seat before processing the body", async () => {
  rateLimit.mockResolvedValueOnce({ ok: false, retryAfter: 23 })
  const response = await post(request("malformed"))
  expect(rateLimit).toHaveBeenCalledWith("launcher_outcome", seat.id, 60, 60)
  expect(response.status).toBe(429)
  expect(response.headers.get("retry-after")).toBe("23")
  expect(record).not.toHaveBeenCalled()
})

it("rejects invalid run IDs, malformed JSON, mismatched pairs and extra fields without echoing input", async () => {
  expect((await post(request(), runId.toUpperCase())).status).toBe(400)
  for (const body of [
    null, "{", "[]", "{}", '{"status":"completed"}',
    JSON.stringify({ ...report, reason: "process_failed" }),
    JSON.stringify({ ...report, reason: key }),
    JSON.stringify({ ...report, wallet_id: key }),
    JSON.stringify({ ...report, agent_id: key }),
  ]) {
    const response = await post(request(body))
    expect(response.status).toBe(400)
    expect(await response.text()).not.toContain(key)
  }
  expect(record).not.toHaveBeenCalled()
})

it("requires uncompressed JSON and enforces the cap on declared and streamed bytes", async () => {
  expect((await post(request(json, { "content-type": "text/plain" }))).status).toBe(415)
  expect((await post(request(json, { "content-encoding": "gzip" }))).status).toBe(415)
  expect((await post(request(json, { "content-length": "1025" }))).status).toBe(413)
  const cancel = vi.fn()
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(json.padEnd(1024)))
      controller.enqueue(new TextEncoder().encode(" "))
    },
    cancel,
  })
  expect((await post(request(stream, { "content-length": "1" }))).status).toBe(413)
  expect(cancel).toHaveBeenCalledOnce()
  expect(record).not.toHaveBeenCalled()
  expect((await post(request(json.padEnd(1024)))).status).toBe(200)
})

it.each([["frozen", 403], ["missing", 404], ["conflict", 409], ["unavailable", 503]] as const)(
  "maps %s to HTTP %i", async (result, status) => {
    record.mockResolvedValueOnce(result)
    const response = await post(request())
    expect(response.status).toBe(status)
    expect(await response.json()).toEqual(result === "frozen"
      ? { error: "Wallet is frozen", code: "WALLET_FROZEN" }
      : { error: expect.any(String) })
  },
)

it("never exposes errors from authentication, rate limiting or storage", async () => {
  for (const operation of [findUnique, rateLimit, record]) {
    operation.mockRejectedValueOnce(new Error(key))
    const response = await post(request())
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: "Reporting unavailable" })
  }
})
