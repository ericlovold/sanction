import { randomUUID } from "node:crypto"
import { afterEach, describe, expect, it } from "vitest"
import { generateApiKey } from "@/lib/apiKey"
import { db } from "@/lib/db"
import { getGatewayRuns } from "@/lib/gatewayRuns"

const walletId = randomUUID()
const model = "test-model"

async function fixture() {
  const { agents } = await db.wallet.create({
    data: {
      id: walletId, name: "Run receipts", ownerEmail: `${walletId}@example.test`,
      agents: { create: ["first", "second"].map(name => {
        const key = generateApiKey()
        return { name, apiKeyHash: key.hash, apiKeyPrefix: key.prefix }
      }) },
    },
    include: { agents: true },
  })
  const agentId = agents[0].id
  const reservation = {
    walletId, agentId, provider: "anthropic", model, reservedUsd: 1,
    inputRateUsdPerMillion: 1, outputRateUsdPerMillion: 1,
  }
  const denial = {
    agentId, status: "denied", category: "gateway", kind: "tool", action: "invoke",
    merchant: "anthropic", amountUsd: 0,
    detailsJson: { code: "GATEWAY_BUDGET_EXCEEDED", wallet_id: walletId },
  }
  return { agentId, sibling: agents[1].id, reservation, denial }
}

describe.skipIf(process.env.RUN_DB_TESTS !== "1")("gateway run receipts", () => {
  afterEach(async () => {
    await db.tokenLog.deleteMany({ where: { agent: { walletId } } })
    await db.gatewayReservation.deleteMany({ where: { walletId } })
    await db.authorizationRequest.deleteMany({ where: { agent: { walletId } } })
    await db.agent.deleteMany({ where: { walletId } })
    await db.wallet.deleteMany({ where: { id: walletId } })
  })

  it("counts only scoped gateway records and keeps partial recorded cost", async () => {
    const { agentId, sibling, reservation, denial } = await fixture()
    const runId = randomUUID()
    const startedAt = new Date("2026-01-01")
    await db.authorizationRequest.createMany({ data: [
      { ...denial, runId, createdAt: startedAt }, { ...denial, runId },
      { ...denial, runId, agentId: sibling },
      { ...denial, runId, detailsJson: { ...denial.detailsJson, wallet_id: randomUUID() } },
      { ...denial, runId, detailsJson: { ...denial.detailsJson, code: "OTHER" } },
      { ...denial, runId, kind: "spend" }, denial,
    ] })
    const settled = await db.gatewayReservation.create({ data: { ...reservation, runId, status: "settled" } })
    const usage = { agentId, model, tokensIn: 1, tokensOut: 1, costUsd: 0.25 }
    await db.tokenLog.createMany({ data: [usage, { ...usage, gatewayReservationId: settled.id }] })
    await db.gatewayReservation.createMany({ data: [
      ...["pending", "released", "uncertain"].map(status => ({ ...reservation, runId, status })),
      { ...reservation, runId, agentId: sibling }, reservation,
    ] })

    expect(await getGatewayRuns(walletId, agentId)).toEqual({
      runs: [{ runId, startedAt, denied: 2, pending: 1, released: 1, uncertain: 1, settled: 1,
        complete: false, costUsd: 0.25,
        models: [{ provider: reservation.provider, model, calls: 1, tokensIn: 1, tokensOut: 1,
          cacheReadTokens: null, cacheWriteTokens: null, costUsd: 0.25 }] }],
      hasMore: false,
    })
    expect(await getGatewayRuns(randomUUID(), agentId)).toEqual({ runs: [], hasMore: false })
  })

  it("groups linked calls by provider and model, preserving unknown cache totals", async () => {
    const { agentId, sibling, reservation } = await fixture()
    const runId = randomUUID()
    const call = { ...reservation, runId, status: "settled" }
    const rows = await db.gatewayReservation.createManyAndReturn({ data: [
      call, call, { ...call, provider: "other" }, { ...call, model: "small" },
      { ...call, agentId: sibling },
    ] })
    const usage = { tokensIn: 5, tokensOut: 2, costUsd: 0.25, cacheReadTokens: 0, cacheWriteTokens: 3 }
    const legacyId = rows.find(r => r.agentId === agentId && r.provider === call.provider && r.model === model)!.id
    await db.tokenLog.createMany({ data: rows.map(r => ({
      ...usage, agentId: r.agentId, model: r.model, gatewayReservationId: r.id,
      cacheReadTokens: r.id === legacyId ? null : 0,
    })) })

    const { runs } = await getGatewayRuns(walletId, agentId)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ settled: 4, costUsd: 1, complete: true })
    expect(runs[0].models).toEqual([
      { provider: call.provider, model, calls: 2, tokensIn: 10, tokensOut: 4,
        cacheReadTokens: null, cacheWriteTokens: 6, costUsd: 0.5 },
      { ...usage, provider: call.provider, model: "small", calls: 1 },
      { ...usage, provider: "other", model, calls: 1 },
    ])
  })

  it("distinguishes missing usage from a complete zero-cost receipt", async () => {
    const { agentId, reservation, denial } = await fixture()
    const missing = randomUUID()
    const released = randomUUID()
    const denied = randomUUID()
    await db.gatewayReservation.createMany({ data: [
      { ...reservation, runId: missing, status: "settled" },
      { ...reservation, runId: released, status: "released" },
    ] })
    await db.authorizationRequest.create({ data: { ...denial, runId: denied } })
    const { runs } = await getGatewayRuns(walletId, agentId)
    expect(runs).toHaveLength(3)
    expect(runs.map(run => run.models)).toEqual([[], [], []])
    expect(runs).toEqual(expect.arrayContaining([
      expect.objectContaining({ runId: missing, settled: 1, complete: false, costUsd: null }),
      expect.objectContaining({ runId: released, released: 1, complete: true, costUsd: 0 }),
      expect.objectContaining({ runId: denied, denied: 1, complete: true, costUsd: 0 }),
    ]))
  })

  it("pages distinct runs by newest start and breaks ties by UUID", async () => {
    const { agentId, denial, reservation } = await fixture()
    const ids = Array.from({ length: 30 }, () => randomUUID()).sort()
    const createdAt = new Date("2026-01-01")
    await db.authorizationRequest.createMany({ data: ids.map(runId => ({ ...denial, runId, createdAt })) })
    expect((await getGatewayRuns(walletId, agentId)).hasMore).toBe(false)
    const newest = randomUUID()
    await db.gatewayReservation.createMany({ data: [
      { ...reservation, runId: newest }, { ...reservation, runId: ids[29] },
    ] })
    const { runs, hasMore } = await getGatewayRuns(walletId, agentId)
    expect(hasMore).toBe(true)
    expect(runs.map(r => r.runId)).toEqual([newest, ...ids.slice(0, 29)])
  })
})
