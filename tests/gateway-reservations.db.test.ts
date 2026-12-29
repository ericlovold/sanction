import { randomUUID } from "node:crypto"
import { Client } from "pg"
import { afterEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { db } from "@/lib/db"
import { generateApiKey, generateManagementKey } from "@/lib/apiKey"
import { reserveGatewayBudget, resolveGatewayBudget, releaseGatewayBudget, GATEWAY_HOLD_LIFETIME_MS } from "@/lib/gatewayBudget"

const background = vi.hoisted(() => [] as Promise<void>[])
vi.mock("next/server", async (importOriginal) => {
  const original = await importOriginal<typeof import("next/server")>()
  return { ...original, after: (task: () => Promise<void>) => { background.push(task()) } }
})
vi.mock("@/lib/thresholds", () => ({ notifyTokenBudgetThreshold: vi.fn() }))

// Real PostgreSQL and real budget transactions; only provider IO and notification
// delivery are stubbed. RUN_DB_TESTS=1 requires a DISPOSABLE database, never prod.
const run = process.env.RUN_DB_TESTS === "1"
const wallets: string[] = []
const model = "claude-haiku-4-5"
const dollarUsage = { model, tokensIn: 1_000_000, tokensOut: 0 }

type WalletOptions = {
  parentId?: string
  daily?: number
  monthly?: number
  pool?: number
  seatDaily?: number
  seatMonthly?: number
}

async function makeWallet(options: WalletOptions = {}) {
  const id = randomUUID()
  const key = generateApiKey()
  const wallet = await db.wallet.create({
    data: {
      id,
      name: "gateway reservation test",
      ownerEmail: `${id}@example.test`,
      parentId: options.parentId,
      policy: { create: {
        dailyTokenBudgetUsd: options.daily ?? 100_000,
        monthlyTokenBudgetUsd: options.monthly,
        subtreeDailyTokenCapUsd: options.pool,
      } },
      agents: { create: {
        name: "reservation seat",
        apiKeyHash: key.hash,
        apiKeyPrefix: key.prefix,
        dailyTokenBudgetUsd: options.seatDaily,
        monthlyTokenBudgetUsd: options.seatMonthly,
      } },
    },
    include: { agents: true },
  })
  wallets.push(wallet.id)
  const agent = await db.agent.findFirstOrThrow({
    where: { id: wallet.agents[0].id, walletId: wallet.id },
    include: { wallet: { include: { policy: true } } },
  })
  return { id: wallet.id, agent, key: key.raw }
}

type TestWallet = Awaited<ReturnType<typeof makeWallet>>
function reserve(wallet: TestWallet, reservedUsd = 1) {
  return reserveGatewayBudget(wallet.agent, { provider: "anthropic", model, reservedUsd })
}

async function admitted(wallet: TestWallet, amount = 1) {
  const result = await reserve(wallet, amount)
  expect(result.exhausted).toBe(false)
  expect(result.reservationId).toEqual(expect.any(String))
  return result.reservationId!
}

async function logTokens(wallet: TestWallet, cost = 1) {
  const { POST } = await import("@/app/api/v1/tokens/route")
  return POST(new NextRequest("https://test.local/api/v1/tokens", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": wallet.key },
    body: JSON.stringify({ model, tokens_in: 1, tokens_out: 0, cost_usd: cost }),
  }))
}

const gatewayBody = { model: "claude-sonnet-5", max_tokens: 1000, messages: [{ role: "user", content: "hi" }] }

async function gatewayRequest(wallet: Pick<TestWallet, "key">, stream = false, runId?: string) {
  const { POST } = await import("@/app/api/gateway/[provider]/[...path]/route")
  const response = await POST(new NextRequest("https://test.local/api/gateway/anthropic/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json", "x-sanction-key": wallet.key,
      ...(runId ? { "x-sanction-run-id": runId } : {}),
      "x-api-key": "test-provider-key", "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({ ...gatewayBody, ...(stream ? { stream: true } : {}) }),
  }), { params: Promise.resolve({ provider: "anthropic", path: ["v1", "messages"] }) })
  await Promise.all(background.splice(0))
  return response
}

async function gatewayReservationSize(stream = false) {
  const { prepareGatewayRequest } = await import("@/lib/gatewayRequestBudget")
  return prepareGatewayRequest("anthropic", "v1/messages", new TextEncoder().encode(
    JSON.stringify({ ...gatewayBody, ...(stream ? { stream: true } : {}) }),
  ).buffer).reservedUsd
}

async function reservations(walletIds: string[]) {
  return db.gatewayReservation.findMany({ where: { walletId: { in: walletIds } } })
}

async function logs(walletIds: string[]) {
  return db.tokenLog.findMany({ where: { agent: { walletId: { in: walletIds } } } })
}

// Promise.all rejects before other fixture/transaction writes finish. Drain the
// entire batch before propagating its original error so teardown cannot race it.
async function settleAll<T>(operations: Promise<T>[]): Promise<T[]> {
  const outcomes = await Promise.allSettled(operations)
  return outcomes.map((outcome) => {
    if (outcome.status === "rejected") throw outcome.reason
    return outcome.value
  })
}

type Observed<T> = { promise: Promise<T>; throwIfRejected: () => void }

// Attach the handler when background work starts, before any polling or other
// awaits. The original promise remains awaitable, with its original error.
function observe<T>(promise: Promise<T>): Observed<T> {
  let failure: { reason: unknown } | undefined
  void promise.catch((reason) => { failure = { reason } })
  return { promise, throwIfRejected: () => { if (failure) throw failure.reason } }
}

async function waitUntil(check: () => Promise<boolean>, operations: Observed<unknown>[] = []) {
  const deadline = Date.now() + 4_000
  while (true) {
    operations.forEach((operation) => operation.throwIfRejected())
    const reached = await check()
    operations.forEach((operation) => operation.throwIfRejected())
    if (reached) return
    if (Date.now() > deadline) throw new Error("Timed out waiting for the PostgreSQL concurrency barrier")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function advisoryWaiters(client: Client, key: string, blockerPid: number): Promise<number[]> {
  const { rows } = await client.query<{ pid: number }>(`SELECT pid FROM pg_locks
    WHERE locktype = 'advisory' AND NOT granted
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND classid::bigint = CASE WHEN hashtext($1) < 0 THEN 4294967295 ELSE 0 END
      AND objid::bigint = (hashtext($1)::bigint & 4294967295) AND objsubid = 1
      AND $2::int = ANY(pg_blocking_pids(pid))`, [key, blockerPid])
  return rows.map((row) => row.pid)
}

describe.skipIf(!run)("gateway reservations (Postgres)", () => {
  afterEach(async () => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    if (!wallets.length) return
    const scope = { in: wallets }
    // Delete linked logs first, then reservations, then their owners.
    await db.tokenLog.deleteMany({ where: { agent: { walletId: scope } } })
    await db.gatewayReservation.deleteMany({ where: { walletId: scope } })
    await db.authorizationRequest.deleteMany({ where: { agent: { walletId: scope } } })
    await db.agent.deleteMany({ where: { walletId: scope } })
    await db.policy.deleteMany({ where: { walletId: scope } })
    for (const id of [...wallets].reverse()) await db.wallet.delete({ where: { id } })
    wallets.length = 0
  })

  it("attributes a metered call and a subsequent budget refusal to the same run", async () => {
    const { GET } = await import("@/app/api/v1/gateway/runs/[runId]/route")
    const { getGatewayTimeline } = await import("@/lib/gatewayTimeline")
    const wallet = await makeWallet()
    const runId = randomUUID()
    const provider = vi.fn(async () => Response.json({
      model: gatewayBody.model, usage: { input_tokens: 100, output_tokens: 20 },
    }))
    vi.stubGlobal("fetch", provider)
    expect((await gatewayRequest(wallet, false, runId)).status).toBe(200)
    await db.agent.update({ where: { id: wallet.agent.id, walletId: wallet.id }, data: { dailyTokenBudgetUsd: 0 } })
    const refused = await gatewayRequest(wallet, false, runId)
    expect(refused.status).toBe(402)
    expect(provider).toHaveBeenCalledTimes(1)
    const receipt = await GET(new NextRequest(`https://test.local/api/v1/gateway/runs/${runId}`, {
      headers: { "x-api-key": wallet.key },
    }), { params: Promise.resolve({ runId }) })
    const [log] = await logs([wallet.id])
    expect(log.costUsd).toBeGreaterThan(0)
    expect(await receipt.json()).toMatchObject({ run_id: runId, recorded_cost_usd: log.costUsd,
      accounting_complete: true, reservations: { settled: 1 }, budget_denials: 1 })
    const { calls } = await getGatewayTimeline(wallet.id, wallet.agent.id, runId)
    expect(calls).toHaveLength(2)
    expect(calls).toContainEqual(expect.objectContaining({ id: log.gatewayReservationId, status: "settled" }))
    expect(calls).toContainEqual(expect.objectContaining({
      id: (await refused.json()).request_id, status: "denied", attemptedAt: null,
      responseAt: null, httpStatus: null, failedAt: null, settledAt: null,
    }))
    expect((await getGatewayTimeline(randomUUID(), wallet.agent.id, runId)).calls).toEqual([])
  })

  it("bounds the timeline, breaks ties by ID and leaves historical timing unknown", async () => {
    const { getGatewayTimeline } = await import("@/lib/gatewayTimeline")
    const wallet = await makeWallet()
    const runId = randomUUID()
    const createdAt = new Date()
    const data = Array.from({ length: 21 }, () => ({
      id: randomUUID(), agentId: wallet.agent.id, walletId: wallet.id, runId, model,
      provider: "anthropic", reservedUsd: 1, inputRateUsdPerMillion: 1, outputRateUsdPerMillion: 2, createdAt,
    }))
    await db.gatewayReservation.createMany({ data })
    const { calls, hasMore } = await getGatewayTimeline(wallet.id, wallet.agent.id, runId)
    expect(hasMore).toBe(true)
    expect(calls.map(call => call.id)).toEqual(data.map(row => row.id).sort().reverse().slice(0, 20))
    expect(calls.every(call => call.attemptedAt === null && call.responseAt === null)).toBe(true)
    expect(await getGatewayTimeline(wallet.id, wallet.agent.id, "invalid")).toEqual({ calls: [], hasMore: false })
  })

  it("scopes a provider rejection to its wallet, seat and run, excluding untagged calls", async () => {
    const { getGatewayTimeline } = await import("@/lib/gatewayTimeline")
    const wallet = await makeWallet()
    const other = await makeWallet()
    const runId = randomUUID()
    const key = generateApiKey()
    const sibling = await db.agent.create({ data: {
      walletId: wallet.id, name: "sibling", apiKeyHash: key.hash, apiKeyPrefix: key.prefix,
    } })
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "rate limited" }, { status: 429 })))
    expect((await gatewayRequest(wallet, false, runId)).status).toBe(429)
    const [released] = await reservations([wallet.id])
    expect((await gatewayRequest(wallet)).status).toBe(429)
    expect((await gatewayRequest(wallet, false, randomUUID())).status).toBe(429)
    expect((await gatewayRequest({ key: key.raw }, false, runId)).status).toBe(429)
    expect((await gatewayRequest(other, false, runId)).status).toBe(429)

    expect((await reservations([wallet.id])).filter(row => row.runId === null)).toEqual([expect.objectContaining({
      status: "released", attemptedAt: null, responseAt: null, httpStatus: null, failedAt: null,
    })])
    const timeline = await getGatewayTimeline(wallet.id, wallet.agent.id, runId)
    expect(timeline.hasMore).toBe(false)
    expect(timeline.calls).toEqual([expect.objectContaining({
      id: released.id, status: "released", attemptedAt: expect.any(Date), responseAt: expect.any(Date),
      httpStatus: 429, failedAt: null, settledAt: expect.any(Date),
    })])
    expect((await getGatewayTimeline(other.id, wallet.agent.id, runId)).calls).toEqual([])
    const siblingCalls = (await getGatewayTimeline(wallet.id, sibling.id, runId)).calls
    expect(siblingCalls).toHaveLength(1)
    expect(siblingCalls[0].id).not.toBe(released.id)
    await releaseGatewayBudget(released.id)
    expect(await getGatewayTimeline(wallet.id, wallet.agent.id, runId)).toEqual(timeline)
    expect(await logs([wallet.id, other.id])).toHaveLength(0)
  })

  it("returns only gateway evidence for the authenticated agent and requested run", async () => {
    const { GET } = await import("@/app/api/v1/gateway/runs/[runId]/route")
    const wallet = await makeWallet({ daily: 1_000 })
    const runId = randomUUID()
    const otherId = randomUUID()
    const siblingKey = generateApiKey()
    await db.agent.create({ data: {
      walletId: wallet.id, name: "sibling", apiKeyHash: siblingKey.hash, apiKeyPrefix: siblingKey.prefix,
    } })
    const read = (key: string, id: string = runId) => GET(new NextRequest(`https://test.local/api/v1/gateway/runs/${id}`, {
      headers: { "x-api-key": key },
    }), { params: Promise.resolve({ runId: id }) })
    const reserveRun = (reservedUsd: number, id = runId) =>
      reserveGatewayBudget(wallet.agent, { provider: "anthropic", model, reservedUsd, runId: id })
    expect((await read("")).status).toBe(401)
    expect((await read(wallet.key, "invalid")).status).toBe(400)
    expect((await read(wallet.key)).status).toBe(404)

    const settled = await reserveRun(2)
    expect(await (await read(wallet.key)).json()).toMatchObject({
      recorded_cost_usd: null, accounting_complete: false, reservations: { pending: 1 },
    })
    await resolveGatewayBudget(settled.reservationId!, dollarUsage, true)
    const partial = await reserveRun(3)
    await resolveGatewayBudget(partial.reservationId!, dollarUsage, false)
    const released = await reserveRun(1)
    await releaseGatewayBudget(released.reservationId!)
    expect((await reserveRun(20)).decisionId).toBeTruthy()

    // Self-reports, distinct runs, and generic policy denials have no bearing on this receipt.
    expect((await logTokens(wallet, 1)).ok).toBe(true)
    await reserveRun(1, otherId)
    await db.authorizationRequest.create({ data: {
      runId, agentId: wallet.agent.id, kind: "tool", action: "invoke", amountUsd: 0,
      merchant: "fixture", category: "gateway", status: "denied",
    } })
    const mixed = await read(wallet.key)
    expect(mixed.headers.get("cache-control")).toBe("no-store")
    expect(await mixed.json()).toEqual({
      run_id: runId, recorded_cost_usd: 2, accounting_complete: false,
      reservations: { settled: 1, pending: 0, uncertain: 1, released: 1 }, budget_denials: 1,
    })
    expect(await (await read(siblingKey.raw)).json()).toMatchObject({ code: "GATEWAY_RUN_NOT_FOUND" })
    await resolveGatewayBudget(partial.reservationId!, dollarUsage, true)
    expect(await (await read(wallet.key)).json()).toMatchObject({ recorded_cost_usd: 2, accounting_complete: true })

    const denialOnly = randomUUID()
    expect((await reserveRun(20, denialOnly)).decisionId).toBeTruthy()
    expect(await (await read(wallet.key, denialOnly)).json()).toEqual({
      run_id: denialOnly, recorded_cost_usd: 0, accounting_complete: true,
      reservations: { settled: 0, pending: 0, uncertain: 0, released: 0 }, budget_denials: 1,
    })
  })

  it("drains concurrent fixture writes before surfacing an earlier rejection", async () => {
    const failure = new Error("fixture batch failed")
    let unblock!: () => void
    const gate = new Promise<void>((resolve) => { unblock = resolve })
    let drained = false
    const batch = observe(settleAll([
      Promise.reject<TestWallet>(failure),
      gate.then(() => makeWallet()),
    ]).finally(() => { drained = true }))
    try {
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(drained).toBe(false)
    } finally {
      unblock()
      await Promise.allSettled([batch.promise])
    }
    await expect(batch.promise).rejects.toBe(failure)
    expect(drained).toBe(true)
    expect(await db.wallet.count({ where: { id: { in: wallets } } })).toBe(1)
  })

  it("surfaces a background rejection instead of masking it as a barrier timeout", async () => {
    const failure = new Error("background database operation failed")
    const operation = observe(Promise.reject(failure))
    await expect(waitUntil(async () => false, [operation])).rejects.toBe(failure)
  })

  it("admits exactly five of ten sibling $1 reservations under a $5 parent", async () => {
    const parent = await makeWallet({ pool: 500 })
    const children = await settleAll([
      makeWallet({ parentId: parent.id }), makeWallet({ parentId: parent.id }),
    ])
    const results = await settleAll(Array.from({ length: 10 }, (_, i) => reserve(children[i % 2])))
    const accepted = results.filter((r) => !r.exhausted)
    const denied = results.filter((r) => r.exhausted)
    expect(accepted).toHaveLength(5)
    expect(denied).toHaveLength(5)
    expect(denied).toEqual(Array.from({ length: 5 }, () => expect.objectContaining({
      horizon: "subtree-daily", capWalletId: parent.id, spent: 5, budget: 5,
    })))
    const decisionIds = denied.map((result) => result.decisionId)
    expect(decisionIds).toEqual(Array(5).fill(expect.any(String)))
    expect(new Set(decisionIds).size).toBe(5)
    const receipts = await db.authorizationRequest.findMany({
      where: { agent: { walletId: { in: children.map((child) => child.id) } } },
    })
    expect(receipts.map((receipt) => receipt.id).sort()).toEqual([...decisionIds].sort())
    expect(receipts).toEqual(Array.from({ length: 5 }, () => expect.objectContaining({
      kind: "tool", action: "invoke", status: "denied", amountUsd: 0, decidedAt: expect.any(Date),
      detailsJson: expect.objectContaining({
        source: "gateway", provider: "anthropic", model, horizon: "subtree-daily",
        code: "GATEWAY_BUDGET_EXCEEDED", cap_wallet_id: parent.id,
        limit_usd: 5, occupied_usd: 5, requested_reservation_usd: 1,
      }),
    })))
    expect(await db.pendingApproval.count({ where: {
      walletId: { in: children.map((child) => child.id) },
      sourceType: "authorization_request", sourceId: { in: receipts.map((receipt) => receipt.id) },
    } })).toBe(0)
    const rows = await reservations(children.map((child) => child.id))
    expect(rows).toHaveLength(5)
    expect(rows.reduce((total, row) => total + row.reservedUsd, 0)).toBe(5)
    expect(await logs(children.map((child) => child.id))).toHaveLength(0)

    // A failed attempt must not leave another debit behind: releasing one
    // admitted request opens exactly one slot, even after five failed attempts.
    await releaseGatewayBudget(accepted[0].reservationId!)
    const retries = await settleAll([reserve(children[0]), reserve(children[1])])
    expect(retries.filter((r) => !r.exhausted)).toHaveLength(1)
    expect(retries.filter((r) => r.exhausted)).toHaveLength(1)
  })

  it("enforces the seat daily override across simultaneous requests", async () => {
    const wallet = await makeWallet({ daily: 10_000, seatDaily: 100 })
    const results = await settleAll(Array.from({ length: 6 }, () => reserve(wallet, 0.25)))
    expect(results.filter((r) => !r.exhausted)).toHaveLength(4)
    expect(results.filter((r) => r.exhausted)).toEqual([
      expect.objectContaining({ horizon: "daily", spent: 1, budget: 1 }),
      expect.objectContaining({ horizon: "daily", spent: 1, budget: 1 }),
    ])
    expect(await reservations([wallet.id])).toHaveLength(4)
  })

  it("holds a group with no policy to the per-agent defaults of the nearest wallet above it", async () => {
    // Org: $2.00 a day per agent, $3.00 a month. The department between has no
    // policy either, so the team's agent inherits across two levels.
    const org = await makeWallet({ daily: 200, monthly: 300 })
    const dept = await makeWallet({ parentId: org.id })
    const team = await makeWallet({ parentId: dept.id })
    await db.policy.deleteMany({ where: { walletId: { in: [dept.id, team.id] } } })
    const agent = await db.agent.findFirstOrThrow({
      where: { id: team.agent.id }, include: { wallet: { include: { policy: true } } },
    })
    expect(agent.wallet.policy).toBeNull()
    const unruled = { ...team, agent }

    // Ten simultaneous $1.00 requests: exactly two fit under the inherited $2.00.
    const results = await Promise.all(Array.from({ length: 10 }, () => reserve(unruled)))
    expect(results.filter((result) => !result.exhausted)).toHaveLength(2)
    expect(results.find((result) => result.exhausted)).toMatchObject({ horizon: "daily", budget: 2 })

    // The org's own agent has its own $2.00: limits are per agent, not shared.
    await admitted(org)

    // The inherited monthly line holds too: $1.50 a month admits one $1.00 call.
    const monthlyOrg = await makeWallet({ monthly: 150 })
    const monthlyTeam = await makeWallet({ parentId: monthlyOrg.id })
    await db.policy.deleteMany({ where: { walletId: monthlyTeam.id } })
    const monthlyAgent = await db.agent.findFirstOrThrow({
      where: { id: monthlyTeam.agent.id }, include: { wallet: { include: { policy: true } } },
    })
    await admitted({ ...monthlyTeam, agent: monthlyAgent })
    expect(await reserve({ ...monthlyTeam, agent: monthlyAgent })).toMatchObject({ exhausted: true, horizon: "monthly", budget: 1.5 })
  })

  it("admits a complete 499-wallet pool and refuses the 500th member without undercounting", async () => {
    const parent = await makeWallet({ pool: 500 })
    const child = await makeWallet({ parentId: parent.id })
    const ids = Array.from({ length: 498 }, () => randomUUID())
    const data = ids.map((id) => ({ id, parentId: parent.id, name: "bounded pool fixture", ownerEmail: `${id}@example.test` }))
    await db.wallet.createMany({ data: data.slice(0, 497) })
    wallets.push(...ids.slice(0, 497))
    await admitted(child)
    await db.wallet.create({ data: data[497] })
    wallets.push(ids[497])
    await expect(reserve(child)).rejects.toThrow("traversal limit")
    expect(await reservations([child.id])).toHaveLength(1)
  })

  it("detects descendants omitted beyond the subtree depth bound", async () => {
    const root = await makeWallet({ pool: 500 })
    const ids = Array.from({ length: 33 }, () => randomUUID())
    const data = ids.map((id, i) => ({ id, parentId: i === 0 ? root.id : ids[i - 1], name: "deep pool fixture", ownerEmail: `${id}@example.test` }))
    await db.wallet.createMany({ data: data.slice(0, 32) })
    wallets.push(...ids.slice(0, 32))
    await admitted(root)
    await db.wallet.create({ data: data[32] })
    wallets.push(ids[32])
    await expect(reserve(root)).rejects.toThrow("Incomplete token pool")
    expect(await reservations([root.id])).toHaveLength(1)
  })

  it("refuses truncated and cyclic ancestry rather than trusting a partial cap chain", async () => {
    const chain = [await makeWallet()]
    for (let i = 1; i < 16; i++) chain.push(await makeWallet({ parentId: chain[i - 1].id }))
    await admitted(chain[15])
    const tooDeep = await makeWallet({ parentId: chain[15].id })
    await expect(reserve(tooDeep)).rejects.toThrow("Incomplete wallet ancestry")
    expect(await reservations([tooDeep.id])).toHaveLength(0)
    try {
      await db.wallet.update({ where: { id: chain[0].id }, data: { parentId: chain[1].id } })
      await expect(reserve(chain[1])).rejects.toThrow("Incomplete wallet ancestry")
      expect(await reservations([chain[1].id])).toHaveLength(0)
    } finally {
      await db.wallet.update({ where: { id: chain[0].id }, data: { parentId: null } })
    }
  })

  it.each([
    ["gateway", "daily"], ["tokens", "daily"],
    ["gateway", "monthly"], ["tokens", "monthly"],
    ["gateway", "subtree-daily"], ["tokens", "subtree-daily"],
  ] as const)("admits three exact $0.10 %s charges under a $0.30 %s cap", async (writer, horizon) => {
    const wallet = await makeWallet(horizon === "daily" ? { daily: 30 }
      : horizon === "monthly" ? { monthly: 30 } : { pool: 30 })
    const results = await settleAll(Array.from({ length: 3 }, async () =>
      writer === "gateway" ? !(await reserve(wallet, 0.1)).exhausted : (await logTokens(wallet, 0.1)).status === 200))
    expect(results).toEqual([true, true, true])
    const next = await reserve(wallet, 0.000001)
    expect(next).toMatchObject({ exhausted: true, horizon, budget: 0.3 })
    expect(next.spent).toBeCloseTo(0.3, 6)
    expect((await logTokens(wallet, 0.000001)).status).toBe(402)
    expect(writer === "gateway" ? await reservations([wallet.id]) : await logs([wallet.id])).toHaveLength(3)
  })

  it("combines prior monthly spend and active holds under the seat monthly override", async () => {
    const wallet = await makeWallet({ monthly: 10_000, seatMonthly: 150 })
    const month = new Date()
    month.setDate(1)
    month.setHours(0, 0, 0, 0)
    await db.tokenLog.create({ data: {
      agentId: wallet.agent.id, model, tokensIn: 1_250_000, tokensOut: 0,
      costUsd: 1.25, createdAt: month,
    } })
    const results = await settleAll(Array.from({ length: 3 }, () => reserve(wallet, 0.25)))
    expect(results.filter((r) => !r.exhausted)).toHaveLength(1)
    expect(results.filter((r) => r.exhausted)).toEqual([
      expect.objectContaining({ horizon: "monthly", spent: 1.5, budget: 1.5 }),
      expect.objectContaining({ horizon: "monthly", spent: 1.5, budget: 1.5 }),
    ])
    expect(await reservations([wallet.id])).toHaveLength(1)
  })

  it("counts only today's logs daily and this month's logs monthly at a fixed midmonth date", async () => {
    const wallet = await makeWallet({ daily: 200, monthly: 500 })
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date(2026, 10, 15, 12))
    try {
      await db.tokenLog.createMany({ data: [
        { createdAt: new Date(2026, 9, 31, 12), costUsd: 100 },
        { createdAt: new Date(2026, 10, 14, 12), costUsd: 3.5 },
        { createdAt: new Date(2026, 10, 15, 9), costUsd: 1.25 },
      ].map((entry) => ({ agentId: wallet.agent.id, model, tokensIn: 1, tokensOut: 0, ...entry })) })
      expect(await reserve(wallet, 0.25)).toMatchObject({ exhausted: false, spent: 1.25, budget: 2 })
      expect(await reserve(wallet, 0.01)).toMatchObject({ exhausted: true, horizon: "monthly", spent: 5, budget: 5 })
      expect(await reserve(wallet, 0.51)).toMatchObject({ exhausted: true, horizon: "daily", spent: 1.5, budget: 2 })
    } finally {
      vi.useRealTimers()
    }
  })

  it("honors every nested pool without charging the parent for inner-pool denials", async () => {
    const root = await makeWallet({ pool: 500 })
    const inner = await makeWallet({ parentId: root.id, pool: 200 })
    const leaf = await makeWallet({ parentId: inner.id })
    const sibling = await makeWallet({ parentId: root.id })
    const innerResults = await settleAll(Array.from({ length: 6 }, () => reserve(leaf)))
    expect(innerResults.filter((r) => !r.exhausted)).toHaveLength(2)
    expect(innerResults.filter((r) => r.exhausted)).toEqual(Array.from({ length: 4 }, () =>
      expect.objectContaining({ horizon: "subtree-daily", capWalletId: inner.id })))
    const outerResults = await settleAll(Array.from({ length: 6 }, () => reserve(sibling)))
    expect(outerResults.filter((r) => !r.exhausted)).toHaveLength(3)
    expect(outerResults.filter((r) => r.exhausted)).toEqual(Array.from({ length: 3 }, () =>
      expect.objectContaining({ horizon: "subtree-daily", capWalletId: root.id })))
    expect(await reservations([root.id, inner.id, leaf.id, sibling.id])).toHaveLength(5)
  })

  it("settles concurrent retries into one TokenLog and refunds only the unused reservation", async () => {
    const wallet = await makeWallet({ daily: 100 })
    const id = await admitted(wallet)
    const usage = { ...dollarUsage, tokensIn: 250_000 }
    const costs = await settleAll(Array.from({ length: 10 }, () => resolveGatewayBudget(id, usage, true)))
    expect(costs).toEqual(Array(10).fill(0.25))
    expect(await logs([wallet.id])).toEqual([expect.objectContaining({
      gatewayReservationId: id, costUsd: 0.25, tokensIn: 250_000,
    })])
    expect(await reservations([wallet.id])).toEqual([expect.objectContaining({ status: "settled", observedUsd: 0.25 })])
    await admitted(wallet, 0.75)
    expect(await reserve(wallet, 0.01)).toMatchObject({ exhausted: true, horizon: "daily", spent: 1 })
    // A delayed release cannot erase confirmed spend.
    await releaseGatewayBudget(id)
    expect(await reserve(wallet, 0.01)).toMatchObject({ exhausted: true, spent: 1 })
    expect(await logs([wallet.id])).toHaveLength(1)
  })

  it("records actual usage above its estimate and blocks further admissions", async () => {
    const wallet = await makeWallet({ daily: 100 })
    const id = await admitted(wallet)
    expect(await resolveGatewayBudget(id, { ...dollarUsage, tokensIn: 2_000_000 }, true)).toBe(2)
    expect(await reservations([wallet.id])).toEqual([
      expect.objectContaining({ status: "settled", reservedUsd: 1, observedUsd: 2 }),
    ])
    expect(await logs([wallet.id])).toEqual([
      expect.objectContaining({ gatewayReservationId: id, costUsd: 2, tokensIn: 2_000_000 }),
    ])
    expect(await reserve(wallet, 0.000001)).toMatchObject({ exhausted: true, horizon: "daily", spent: 2, budget: 1 })
    expect((await logTokens(wallet, 0.000001)).status).toBe(402)
  })

  it("keeps settled spend in the reservation's original pool after a seat moves", async () => {
    const original = await makeWallet({ pool: 500 })
    const destination = await makeWallet({ pool: 500 })
    const originalSibling = await makeWallet({ parentId: original.id })
    const id = await admitted(original, 5)
    await db.agent.update({
      where: { id: original.agent.id, walletId: original.id },
      data: { walletId: destination.id },
    })
    await admitted(destination, 3)
    expect(await resolveGatewayBudget(id, { ...dollarUsage, tokensIn: 5_000_000 }, true)).toBe(5)
    expect(await reserve(originalSibling, 0.01)).toMatchObject({
      exhausted: true, horizon: "subtree-daily", spent: 5, capWalletId: original.id,
    })
    // The destination still has its original $2 of headroom: the old call was
    // funded by the original pool even though the seat now belongs here.
    await admitted(destination, 2)
    expect(await reserve(destination, 0.01)).toMatchObject({
      exhausted: true, horizon: "subtree-daily", spent: 5, capWalletId: destination.id,
    })
    expect(await db.gatewayReservation.findFirst({ where: { id, walletId: original.id } })).toMatchObject({
      status: "settled", observedUsd: 5,
    })
  })

  it("admits a moved seat through the gateway without charging its destination for an earlier settled call", async () => {
    const original = await makeWallet({ pool: 500 })
    const destination = await makeWallet({ pool: 500 })
    const originalSibling = await makeWallet({ parentId: original.id })
    const id = await admitted(original, 5)
    await resolveGatewayBudget(id, { ...dollarUsage, tokensIn: 5_000_000 }, true)
    await db.agent.update({
      where: { id: original.agent.id, walletId: original.id },
      data: { walletId: destination.id },
    })
    const fetchMock = vi.fn(async () => Response.json({
      model: gatewayBody.model, usage: { input_tokens: 1, output_tokens: 1 },
    }))
    vi.stubGlobal("fetch", fetchMock)

    // Authentication reloads the moved seat from PostgreSQL. Its new pool has
    // room even though the old settled TokenLog still belongs to the same seat.
    expect((await gatewayRequest(original)).status).toBe(200)
    const denied = await gatewayRequest(originalSibling)
    expect(denied.status).toBe(402)
    expect(await denied.json()).toMatchObject({ horizon: "subtree-daily", cap_wallet_id: original.id, spent_usd: 5 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await reservations([destination.id])).toEqual([
      expect.objectContaining({ agentId: original.agent.id, status: "settled", observedUsd: 0.000018 }),
    ])
    expect(await db.gatewayReservation.findFirst({ where: { id, walletId: original.id } })).toMatchObject({
      status: "settled", observedUsd: 5,
    })
  })

  it("keeps incomplete and missing usage charged until confirmed settlement", async () => {
    const parent = await makeWallet({ pool: 200 })
    const first = await makeWallet({ parentId: parent.id })
    const second = await makeWallet({ parentId: parent.id })
    const partial = await admitted(first)
    const missing = await admitted(second)
    await resolveGatewayBudget(partial, { ...dollarUsage, tokensIn: 250_000 }, false)
    await resolveGatewayBudget(missing, { model, tokensIn: 0, tokensOut: 0 }, false)
    await releaseGatewayBudget(partial)
    await releaseGatewayBudget(missing)
    expect(await reserve(first, 0.01)).toMatchObject({
      exhausted: true, horizon: "subtree-daily", spent: 2, capWalletId: parent.id,
    })
    expect(await reservations([first.id, second.id])).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: partial, status: "uncertain", observedUsd: 0.25 }),
      expect.objectContaining({ id: missing, status: "uncertain", observedUsd: 0 }),
    ]))
    await resolveGatewayBudget(partial, { ...dollarUsage, tokensIn: 500_000 }, true)
    await admitted(first, 0.5)
    expect(await reserve(second, 0.01)).toMatchObject({ exhausted: true, spent: 2 })
    const partialLogs = (await logs([first.id])).filter((row) => row.gatewayReservationId === partial)
    expect(partialLogs).toEqual([expect.objectContaining({ costUsd: 0.5, tokensIn: 500_000 })])
  })

  it("makes /tokens and gateway reservations contend for the same parent capacity", async () => {
    const parent = await makeWallet({ pool: 500 })
    const gateway = await makeWallet({ parentId: parent.id })
    const direct = await makeWallet({ parentId: parent.id })
    await admitted(gateway)
    expect((await logTokens(direct)).status).toBe(200)
    const outcomes = await settleAll(Array.from({ length: 8 }, async (_, i) => {
      if (i % 2 === 0) return !(await reserve(gateway)).exhausted
      const response = await logTokens(direct)
      expect([200, 402]).toContain(response.status)
      return response.status === 200
    }))
    expect(outcomes.filter(Boolean)).toHaveLength(3)
    expect(outcomes.filter((accepted) => !accepted)).toHaveLength(5)
    const held = (await reservations([gateway.id])).reduce((sum, row) => sum + row.reservedUsd, 0)
    const charged = (await logs([direct.id])).reduce((sum, row) => sum + row.costUsd, 0)
    expect(held + charged).toBe(5)
    expect((await logTokens(direct, 0.01)).status).toBe(402)
    expect(await reserve(gateway, 0.01)).toMatchObject({ exhausted: true, spent: 5 })
  })

  it("keeps a live hold across day and month rollover, then frees it when its lifetime ends", async () => {
    const parent = await makeWallet({ pool: 100 })
    const daily = await makeWallet({ parentId: parent.id, daily: 100 })
    const sibling = await makeWallet({ parentId: parent.id })
    const monthly = await makeWallet({ monthly: 100 })
    const ids = [await admitted(daily), await admitted(monthly)]
    // Admitted five minutes before the next local month begins: one day and
    // one month boundary separate admission from the checks below.
    const real = new Date()
    const boundary = new Date(real.getFullYear(), real.getMonth() + 1, 1)
    const admittedAt = new Date(boundary.getTime() - 5 * 60_000)
    await db.gatewayReservation.updateMany({
      where: { id: { in: ids }, walletId: { in: [daily.id, monthly.id] } },
      data: { createdAt: admittedAt },
    })
    // Fake only Date: sockets and PostgreSQL keep real timers.
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date(boundary.getTime() + 2 * 60_000))
    expect(await reserve(daily, 0.01)).toMatchObject({ exhausted: true, horizon: "daily", spent: 1 })
    expect(await reserve(sibling, 0.01)).toMatchObject({ exhausted: true, horizon: "subtree-daily", spent: 1 })
    expect(await reserve(monthly, 0.01)).toMatchObject({ exhausted: true, horizon: "monthly", spent: 1 })
    expect((await logTokens(sibling, 0.01)).status).toBe(402)

    // Unresolved past its lifetime: the covered call has ended, so the hold
    // is spend dated at admission, before both boundaries. The new day and
    // month start with that seat, monthly and pool capacity free.
    vi.setSystemTime(new Date(admittedAt.getTime() + GATEWAY_HOLD_LIFETIME_MS + 1_000))
    expect(await reserve(daily, 0.01)).toMatchObject({ exhausted: false, spent: 0 })
    expect(await reserve(sibling, 0.01)).toMatchObject({ exhausted: false })
    expect(await reserve(monthly, 0.01)).toMatchObject({ exhausted: false, spent: 0 })
    expect((await logTokens(sibling, 0.01)).status).toBe(200)
  })

  it("charges a lapsed hold its full estimate in the day and month it was admitted", async () => {
    const real = new Date()
    // Fake only Date. Midmonth noon keeps "yesterday" in this month and every
    // lapsed hold on the same side of midnight, whenever the suite runs.
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date(real.getFullYear(), real.getMonth(), 15, 12))
    const parent = await makeWallet({ pool: 200 })
    const today = await makeWallet({ parentId: parent.id, daily: 100 })
    const yesterday = await makeWallet({ parentId: parent.id, daily: 100, monthly: 150 })
    const sibling = await makeWallet({ parentId: parent.id })
    const lapsedToday = await admitted(today)
    const lapsedYesterday = await admitted(yesterday)
    // Observed usage below the estimate: GREATEST charges the estimate, and the
    // partial log is not added on top of it.
    await resolveGatewayBudget(lapsedToday, { ...dollarUsage, tokensIn: 250_000 }, false)
    const now = Date.now()
    await db.gatewayReservation.updateMany({
      where: { id: lapsedToday, walletId: today.id },
      data: { createdAt: new Date(now - GATEWAY_HOLD_LIFETIME_MS - 60_000) },
    })
    await db.gatewayReservation.updateMany({
      where: { id: lapsedYesterday, walletId: yesterday.id },
      data: { createdAt: new Date(now - 24 * 60 * 60_000) },
    })

    // Lapsed today: still today's spend, at the full $1 estimate (not $1.25).
    expect(await reserve(today, 0.01)).toMatchObject({ exhausted: true, horizon: "daily", spent: 1 })
    // Lapsed yesterday: out of today's seat window, still in this month's.
    expect(await reserve(yesterday, 0.6)).toMatchObject({ exhausted: true, horizon: "monthly", spent: 1 })
    expect(await reserve(yesterday, 0.4)).toMatchObject({ exhausted: false, spent: 0 })
    // Pool today: $1 lapsed today + the new $0.40 hold; yesterday's $1 is gone.
    expect(await reserve(sibling, 0.7)).toMatchObject({
      exhausted: true, horizon: "subtree-daily", spent: 1.4, capWalletId: parent.id,
    })
    expect(await reserve(sibling, 0.6)).toMatchObject({ exhausted: false })

    // Expiry changes accounting only: the lapsed rows are not rewritten.
    expect(await reservations([today.id, yesterday.id])).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: lapsedToday, status: "uncertain", observedUsd: 0.25 }),
      expect.objectContaining({ id: lapsedYesterday, status: "pending", observedUsd: 0 }),
    ]))
  })

  it("replaces a lapsed hold's estimate with a late settlement, counted once", async () => {
    const real = new Date()
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date(real.getFullYear(), real.getMonth(), 15, 12))
    const parent = await makeWallet({ pool: 100 })
    const wallet = await makeWallet({ parentId: parent.id, daily: 100 })
    const sibling = await makeWallet({ parentId: parent.id })
    const id = await admitted(wallet)
    await resolveGatewayBudget(id, { ...dollarUsage, tokensIn: 250_000 }, false)
    await db.gatewayReservation.updateMany({
      where: { id, walletId: wallet.id },
      data: { createdAt: new Date(Date.now() - GATEWAY_HOLD_LIFETIME_MS - 60_000) },
    })
    expect(await reserve(wallet, 0.01)).toMatchObject({ exhausted: true, horizon: "daily", spent: 1 })

    expect(await resolveGatewayBudget(id, { ...dollarUsage, tokensIn: 500_000 }, true)).toBe(0.5)
    expect(await reserve(wallet, 0.6)).toMatchObject({ exhausted: true, horizon: "daily", spent: 0.5 })
    expect(await reserve(wallet, 0.5)).toMatchObject({ exhausted: false, spent: 0.5 })
    // Seat and pool each see the settled $0.50 once, plus the new $0.50 hold.
    expect(await reserve(wallet, 0.01)).toMatchObject({ exhausted: true, horizon: "daily", spent: 1 })
    expect(await reserve(sibling, 0.01)).toMatchObject({ exhausted: true, horizon: "subtree-daily", spent: 1 })
    expect((await logs([wallet.id])).filter((row) => row.gatewayReservationId === id))
      .toEqual([expect.objectContaining({ costUsd: 0.5, tokensIn: 500_000 })])
    expect(await reservations([wallet.id])).toEqual(expect.arrayContaining([
      expect.objectContaining({ id, status: "settled", observedUsd: 0.5 }),
    ]))
  })

  it.each(["settlement", "tokens"] as const)("dates %s spend after its budget lock crosses a period boundary", async (writer) => {
    const wallet = await makeWallet({ daily: 100, monthly: 100 })
    const id = writer === "settlement" ? await admitted(wallet) : undefined
    const lockKey = `token-budget:wallet:${wallet.id}`
    const blocker = new Client({ connectionString: process.env.DATABASE_ADMIN_URL ?? process.env.DATABASE_URL })
    await blocker.connect()
    let writing: Observed<unknown> | undefined
    try {
      const { rows: [{ pid: blockerPid }] } = await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
      await blocker.query("BEGIN")
      await blocker.query("SELECT pg_advisory_xact_lock(hashtext($1)::int8)", [lockKey])
      // Start the real transaction in this period, then hold it at its wallet
      // lock. PostgreSQL CURRENT_TIMESTAMP remains the transaction start even
      // when the budget operation resumes in a later accounting period.
      writing = observe<unknown>(writer === "settlement" ? resolveGatewayBudget(id!, dollarUsage, true) : logTokens(wallet))
      await waitUntil(async () => {
        const waiting = await advisoryWaiters(blocker, lockKey, blockerPid)
        expect(waiting.length).toBeLessThanOrEqual(1)
        return waiting.length === 1
      }, [writing])
      const before = new Date()
      const nextPeriod = new Date(before.getFullYear(), before.getMonth() + 1, 1, 1)
      // Fake only Date: sockets, PostgreSQL timeouts, and the lock barrier keep
      // using real timers. This advances the app's accounting boundary without
      // having to alter the disposable database server's wall clock.
      vi.useFakeTimers({ toFake: ["Date"] })
      vi.setSystemTime(nextPeriod)
      await blocker.query("COMMIT")
      const outcome = await writing.promise
      if (writer === "settlement") expect(outcome).toBe(1)
      else expect((outcome as Response).status).toBe(200)
      expect(await logs([wallet.id])).toEqual([
        expect.objectContaining({ createdAt: nextPeriod, costUsd: 1 }),
      ])
      expect(await reserve(wallet, 0.01)).toMatchObject({ exhausted: true, horizon: "daily", spent: 1 })
    } finally {
      await blocker.query("ROLLBACK").catch(() => {})
      await blocker.end()
      await Promise.allSettled(writing ? [writing.promise] : [])
      vi.useRealTimers()
    }
  }, 15_000)

  it("commits five holds before blocked provider fetches and denies five sibling requests", async () => {
    const perRequest = await gatewayReservationSize()
    const capCents = Math.ceil(perRequest * 5 * 100)
    expect(perRequest * 5).toBeLessThanOrEqual(capCents / 100)
    expect(perRequest * 6).toBeGreaterThan(capCents / 100)
    const parent = await makeWallet({ pool: capCents })
    const children = await settleAll([
      makeWallet({ parentId: parent.id }), makeWallet({ parentId: parent.id }),
    ])
    let unblock!: () => void
    const gate = new Promise<void>((resolve) => { unblock = resolve })
    let started = 0
    let returned = 0
    const fetchMock = vi.fn(async () => {
      started++
      await gate
      return Response.json({ model: gatewayBody.model, usage: { input_tokens: 1, output_tokens: 1 } })
    })
    vi.stubGlobal("fetch", fetchMock)
    const calls = Array.from({ length: 10 }, (_, i) => observe(gatewayRequest(children[i % 2]).then((response) => {
      returned++
      return response
    })))
    try {
      await waitUntil(async () => started + returned === 10, calls)
      expect(started).toBe(5)
      expect(returned).toBe(5)
      expect(fetchMock).toHaveBeenCalledTimes(5)
      const pending = await reservations(children.map((child) => child.id))
      expect(pending).toHaveLength(5)
      expect(pending.every((row) => row.status === "pending")).toBe(true)
      expect(pending.reduce((total, row) => total + row.reservedUsd, 0)).toBeCloseTo(perRequest * 5, 6)
      expect(await logs(children.map((child) => child.id))).toHaveLength(0)
    } finally {
      unblock()
      await Promise.allSettled(calls.map((call) => call.promise))
    }
    const results = await settleAll(calls.map((call) => call.promise))
    expect(results.filter((response) => response.status === 200)).toHaveLength(5)
    expect(results.filter((response) => response.status === 402)).toHaveLength(5)
    expect(await logs(children.map((child) => child.id))).toHaveLength(5)
    expect((await reservations(children.map((child) => child.id))).every((row) => row.status === "settled")).toBe(true)
  }, 15_000)

  it.each(["before", "after"])("settles an admitted call paused %s dispatch and blocks new calls until resume", async (pause) => {
    const { PATCH } = await import("@/app/api/v1/agents/route")
    const { getGatewayTimeline } = await import("@/lib/gatewayTimeline")
    const wallet = await makeWallet()
    const runId = randomUUID()
    const timeline = () => getGatewayTimeline(wallet.id, wallet.agent.id, runId)
    const owner = generateManagementKey()
    await db.wallet.update({
      where: { id: wallet.id },
      data: { mgmtKeyHash: owner.hash, mgmtKeyPrefix: owner.prefix },
    })
    const setActive = async (active: boolean) => {
      const response = await PATCH(new NextRequest("https://test.local/api/v1/agents", {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-mgmt-key": owner.raw },
        body: JSON.stringify({ wallet_id: wallet.id, agent_id: wallet.agent.id, active }),
      }))
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ id: wallet.agent.id, active })
    }

    let unblock!: () => void
    const gate = new Promise<void>((resolve) => { unblock = resolve })
    const reply = () => Response.json({ model: gatewayBody.model, usage: { input_tokens: 100, output_tokens: 20 } })
    const provider = vi.fn(async () => reply())
    if (pause === "before") {
      // Hold the committed result at the route boundary. The real reservation
      // transaction must have finished before the owner can pause this seat.
      const budget = await import("@/lib/gatewayBudget")
      const reserve = budget.reserveGatewayBudget
      vi.spyOn(budget, "reserveGatewayBudget").mockImplementationOnce(async (...args) => {
        const held = await reserve(...args)
        await gate
        return held
      })
    } else {
      provider.mockImplementationOnce(async () => {
        await gate
        return reply()
      })
    }
    vi.stubGlobal("fetch", provider)
    const first = observe(gatewayRequest(wallet, false, runId))
    let reservationId: string
    try {
      await waitUntil(async () => {
        const [call] = (await timeline()).calls
        return pause === "before" ? !!call : provider.mock.calls.length === 1 && !!call?.attemptedAt
      }, [first])
      const pending = await reservations([wallet.id])
      expect(pending).toEqual([expect.objectContaining({ agentId: wallet.agent.id, status: "pending" })])
      reservationId = pending[0].id
      const inFlight = await timeline()
      expect(inFlight.calls).toEqual([expect.objectContaining({
        id: reservationId, status: "pending", attemptedAt: pause === "before" ? null : expect.any(Date),
        responseAt: null, httpStatus: null, failedAt: null, settledAt: null,
      })])

      await setActive(false)
      expect((await gatewayRequest(wallet, false, runId)).status).toBe(401)
      expect(provider).toHaveBeenCalledTimes(pause === "before" ? 0 : 1)
      expect(await timeline()).toEqual(inFlight)
      expect(await reservations([wallet.id])).toEqual(pending)
      expect(await logs([wallet.id])).toHaveLength(0)
    } finally {
      unblock()
      await Promise.allSettled([first.promise])
    }

    expect((await first.promise).status).toBe(200)
    expect(provider).toHaveBeenCalledTimes(1)
    const settled = await timeline()
    expect(settled.calls).toEqual([expect.objectContaining({
      id: reservationId, status: "settled", attemptedAt: expect.any(Date), responseAt: expect.any(Date),
      httpStatus: 200, failedAt: null, settledAt: expect.any(Date),
    })])
    await resolveGatewayBudget(reservationId, { model: gatewayBody.model, tokensIn: 100, tokensOut: 20 }, true)
    expect(await timeline()).toEqual(settled)
    expect(await reservations([wallet.id])).toEqual([
      expect.objectContaining({ id: reservationId, status: "settled" }),
    ])
    expect(await logs([wallet.id])).toEqual([
      expect.objectContaining({ gatewayReservationId: reservationId, tokensIn: 100, tokensOut: 20 }),
    ])

    await setActive(true)
    expect((await gatewayRequest(wallet, false, runId)).status).toBe(200)
    expect(provider).toHaveBeenCalledTimes(2)
    expect((await timeline()).calls).toHaveLength(2)
    expect(await logs([wallet.id])).toHaveLength(2)
  }, 15_000)

  it("retains the full committed hold after a provider network failure", async () => {
    const { getGatewayTimeline } = await import("@/lib/gatewayTimeline")
    const runId = randomUUID()
    const perRequest = await gatewayReservationSize()
    const wallet = await makeWallet({ daily: Math.ceil(perRequest * 100) })
    const fetchMock = vi.fn().mockRejectedValue(new Error("connection lost after request dispatch"))
    vi.stubGlobal("fetch", fetchMock)
    expect((await gatewayRequest(wallet, false, runId)).status).toBe(502)
    expect((await gatewayRequest(wallet)).status).toBe(402)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await reservations([wallet.id])).toEqual([
      expect.objectContaining({ status: "pending", reservedUsd: perRequest, observedUsd: 0 }),
    ])
    expect((await getGatewayTimeline(wallet.id, wallet.agent.id, runId)).calls).toEqual([expect.objectContaining({
      status: "pending", attemptedAt: expect.any(Date), failedAt: expect.any(Date),
      responseAt: null, httpStatus: null, settledAt: null,
    })])
    expect(await logs([wallet.id])).toHaveLength(0)
  })

  it("retains unused capacity after cancellation of a partially metered provider stream", async () => {
    const { getGatewayTimeline } = await import("@/lib/gatewayTimeline")
    const runId = randomUUID()
    const perRequest = await gatewayReservationSize(true)
    const wallet = await makeWallet({ daily: Math.ceil(perRequest * 100) })
    const cancelled = vi.fn()
    const fetchMock = vi.fn(async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({
          type: "message_start",
          message: { model: gatewayBody.model, usage: { input_tokens: 1, output_tokens: 0 } },
        })}\n\n`))
      },
      cancel: cancelled,
    }), { headers: { "content-type": "text/event-stream" } }))
    vi.stubGlobal("fetch", fetchMock)
    const response = await gatewayRequest(wallet, true, runId)
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    expect((await reader.read()).done).toBe(false)
    await reader.cancel("client disconnected")
    expect(cancelled).toHaveBeenCalledTimes(1)
    expect((await gatewayRequest(wallet, true)).status).toBe(402)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(await reservations([wallet.id])).toEqual([
      expect.objectContaining({ status: "uncertain", reservedUsd: perRequest, observedUsd: 0.000003 }),
    ])
    expect((await getGatewayTimeline(wallet.id, wallet.agent.id, runId)).calls).toEqual([expect.objectContaining({
      status: "uncertain", attemptedAt: expect.any(Date), responseAt: expect.any(Date),
      httpStatus: 200, failedAt: null, settledAt: null,
    })])
    expect(await logs([wallet.id])).toEqual([
      expect.objectContaining({ costUsd: 0.000003, tokensIn: 1, tokensOut: 0 }),
    ])
  })

  it("admits a Claude tool loop with adaptive thinking and replayed reasoning, forwarding it unchanged", async () => {
    const wallet = await makeWallet({ daily: 100 })
    const loop = {
      model: gatewayBody.model, max_tokens: 4000, thinking: { type: "adaptive" }, output_config: { effort: "medium" },
      tools: [{ name: "lookup", input_schema: { type: "object", properties: { q: { type: "string" } } } }],
      messages: [
        { role: "user", content: "Find the report" },
        { role: "assistant", content: [
          { type: "thinking", thinking: "", signature: "c2lnbmVkLWZ1bGwtcmVhc29uaW5n".repeat(40) },
          { type: "tool_use", id: "call-1", name: "lookup", input: { q: "report" } },
        ] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "call-1", content: "report.pdf" }] },
      ],
    }
    let forwarded: unknown
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      forwarded = JSON.parse(new TextDecoder().decode(init.body as ArrayBuffer))
      return Response.json({ model: gatewayBody.model, usage: { input_tokens: 900, output_tokens: 120 } })
    }))
    const { POST } = await import("@/app/api/gateway/[provider]/[...path]/route")
    const response = await POST(new NextRequest("https://test.local/api/gateway/anthropic/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json", "x-sanction-key": wallet.key,
        "x-api-key": "test-provider-key", "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(loop),
    }), { params: Promise.resolve({ provider: "anthropic", path: ["v1", "messages"] }) })
    expect(response.status).toBe(200)
    expect(forwarded).toEqual(loop)
    expect(await reservations([wallet.id])).toEqual([expect.objectContaining({ status: "settled" })])
    expect(await logs([wallet.id])).toEqual([expect.objectContaining({ tokensIn: 900, tokensOut: 120 })])
  })

  it("never exposes a hold-to-spend gap and allows independent-wallet progress during settlement", async () => {
    const parent = await makeWallet({ pool: 100 })
    const first = await makeWallet({ parentId: parent.id })
    const sibling = await makeWallet({ parentId: parent.id })
    const independent = await makeWallet({ daily: 100 })
    const id = await admitted(first)
    const blocker = new Client({ connectionString: process.env.DATABASE_ADMIN_URL ?? process.env.DATABASE_URL })
    await blocker.connect()
    let settling: Observed<number> | undefined
    let competing: Observed<Awaited<ReturnType<typeof reserve>>> | undefined
    try {
      const { rows: [{ pid: blockerPid }] } = await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
      await blocker.query("BEGIN")
      // Block only the durable spend insertion, after settlement has started.
      // Reads and reservation inserts remain available to independent wallets.
      await blocker.query('LOCK TABLE "TokenLog" IN SHARE MODE')
      settling = observe(resolveGatewayBudget(id, dollarUsage, true))
      const parentLockKey = `token-budget:wallet:${parent.id}`
      let settlementPid: number | undefined
      await waitUntil(async () => {
        // Identify our settlement backend by the unique parent lock it holds,
        // its blocked TokenLog write, and this connection actually blocking it.
        const { rows } = await blocker.query<{ pid: number }>(`SELECT waiting.pid
          FROM pg_locks waiting JOIN pg_locks parent ON parent.pid = waiting.pid
          WHERE waiting.database = (SELECT oid FROM pg_database WHERE datname = current_database())
            AND waiting.relation = '"TokenLog"'::regclass
            AND waiting.mode = 'RowExclusiveLock' AND NOT waiting.granted
            AND parent.locktype = 'advisory' AND parent.granted
            AND parent.classid::bigint = CASE WHEN hashtext($1) < 0 THEN 4294967295 ELSE 0 END
            AND parent.objid::bigint = (hashtext($1)::bigint & 4294967295) AND parent.objsubid = 1
            AND $2::int = ANY(pg_blocking_pids(waiting.pid))`, [parentLockKey, blockerPid])
        expect(rows.length).toBeLessThanOrEqual(1)
        settlementPid = rows[0]?.pid
        return settlementPid !== undefined
      }, [settling])
      competing = observe(reserve(sibling))
      let siblingPid: number | undefined
      await waitUntil(async () => {
        const waiting = await advisoryWaiters(blocker, parentLockKey, settlementPid!)
        expect(waiting.length).toBeLessThanOrEqual(1)
        siblingPid = waiting[0]
        return siblingPid !== undefined
      }, [settling, competing])
      await admitted(independent)
      // Independent progress happens while the sibling is demonstrably waiting
      // on this settlement's parent lock, not merely while its promise is idle.
      expect(await advisoryWaiters(blocker, parentLockKey, settlementPid!)).toEqual([siblingPid])
      expect(await reservations([first.id])).toEqual([expect.objectContaining({ id, status: "pending" })])
      expect(await logs([first.id])).toHaveLength(0)
      await blocker.query("COMMIT")
      expect(await settling.promise).toBe(1)
      expect(await competing.promise).toMatchObject({ exhausted: true, spent: 1, capWalletId: parent.id })
      expect(await logs([first.id])).toEqual([expect.objectContaining({ gatewayReservationId: id, costUsd: 1 })])
    } finally {
      await blocker.query("ROLLBACK").catch(() => {})
      await blocker.end()
      await Promise.allSettled([settling?.promise, competing?.promise].filter((promise) => promise !== undefined))
    }
  }, 15_000)
})
