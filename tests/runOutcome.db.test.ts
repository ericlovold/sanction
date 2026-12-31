import { randomUUID } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { generateApiKey } from "@/lib/apiKey"
import { db } from "@/lib/db"
import { withTenant } from "@/lib/rls"
import { getRunOutcomes, recordRunOutcome, type OutcomeStatus } from "@/lib/runOutcome"

const walletId = randomUUID()
const otherWallet = randomUUID()
const agentId = randomUUID()
const sibling = randomUUID()
const runId = randomUUID()
const scope = { walletId, agentId, runId }
const report = { ...scope, status: "completed" as const, actorUserId: "operator" }

describe.runIf(process.env.RUN_DB_TESTS === "1")("Gateway run outcomes (Postgres)", () => {
  beforeEach(async () => {
    await db.wallet.createMany({ data: [walletId, otherWallet].map(id => ({
      id, name: "Outcome test", ownerEmail: id + "@example.test",
    })) })
    await db.agent.createMany({ data: [agentId, sibling].map(id => {
      const key = generateApiKey()
      return { id, walletId, name: "Job", apiKeyHash: key.hash, apiKeyPrefix: key.prefix }
    }) })
    await db.gatewayReservation.create({ data: {
      ...scope, provider: "anthropic", model: "test-model", reservedUsd: 1,
      inputRateUsdPerMillion: 1, outputRateUsdPerMillion: 1,
    } })
  })

  afterEach(async () => {
    const wallets = { in: [walletId, otherWallet] }
    await db.gatewayReservation.deleteMany({ where: { walletId } })
    await db.authorizationRequest.deleteMany({ where: { agent: { walletId: wallets } } })
    await db.agent.deleteMany({ where: { walletId: wallets } })
    await db.wallet.deleteMany({ where: { id: wallets } })
  })

  it("distinguishes unknown from unreported and appends corrections without affecting KPIs", async () => {
    const read = () => getRunOutcomes(walletId, agentId, [runId])
    expect(await read()).toEqual(new Map())
    expect(await recordRunOutcome({ ...report, status: "unknown", actorUserId: null })).toBe(true)
    expect((await read())?.get(runId)).toEqual({ status: "unknown", recordedAt: expect.any(Date) })
    expect(await recordRunOutcome(report)).toBe(true)
    expect((await read())?.get(runId)).toEqual({ status: "completed", recordedAt: expect.any(Date) })
    expect(await getRunOutcomes(walletId, agentId, [randomUUID()])).toEqual(new Map())
    const rows = await withTenant(walletId, tx => tx.gatewayRunOutcome.findMany({
      where: scope, orderBy: { ordinal: "asc" }, select: { status: true, actorUserId: true },
    }))
    expect(rows).toEqual([{ status: "unknown", actorUserId: null }, { status: "completed", actorUserId: "operator" }])
    expect(await db.outcomeEvent.count({ where: { walletId } })).toBe(0)
  })

  it("accepts denial-only runs only for a matching gateway budget denial", async () => {
    const denied = randomUUID()
    const detailsJson = { code: "GATEWAY_BUDGET_EXCEEDED", wallet_id: walletId }
    const denial = {
      runId: denied, agentId, status: "denied", category: "gateway", kind: "tool", action: "invoke",
      merchant: "anthropic", amountUsd: 0, detailsJson,
    }
    await db.authorizationRequest.createMany({ data: [
      { ...denial, agentId: sibling }, { ...denial, kind: "spend" },
      { ...denial, detailsJson: { ...detailsJson, wallet_id: otherWallet } },
      { ...denial, detailsJson: { ...detailsJson, code: "OTHER" } },
    ] })
    const failure = { ...report, runId: denied, status: "failed" as const }
    expect(await recordRunOutcome(failure)).toBe(false)
    await db.authorizationRequest.create({ data: denial })
    expect(await recordRunOutcome(failure)).toBe(true)
    expect(await recordRunOutcome({ ...report, status: "partial" })).toBe(true)
    const outcomes = await getRunOutcomes(walletId, agentId, [runId, denied])
    expect(outcomes?.get(denied)?.status).toBe("failed")
    expect(outcomes?.get(runId)?.status).toBe("partial")
  })

  it("rejects invalid, missing and out-of-scope runs, including after an agent moves", async () => {
    expect(await recordRunOutcome({ ...report, status: "invalid" as OutcomeStatus })).toBe(false)
    expect(await recordRunOutcome({ ...report, runId: "invalid" })).toBe(false)
    expect(await recordRunOutcome({ ...report, runId: randomUUID() })).toBe(false)
    expect(await recordRunOutcome({ ...report, agentId: sibling })).toBe(false)
    expect(await recordRunOutcome(report)).toBe(true)
    await db.agent.update({ where: { id: agentId, walletId }, data: { walletId: otherWallet } })
    expect(await recordRunOutcome(report)).toBe(false)
    expect(await recordRunOutcome({ ...report, walletId: otherWallet })).toBe(false)
    expect(await getRunOutcomes(otherWallet, agentId, [runId])).toEqual(new Map())
    expect(await getRunOutcomes(walletId, sibling, [runId])).toEqual(new Map())
  })

  it("enforces tenant isolation and append-only access at the database boundary", async () => {
    expect(await recordRunOutcome(report)).toBe(true)
    expect(await withTenant(otherWallet, tx => tx.gatewayRunOutcome.count({ where: scope }))).toBe(0)
    await expect(withTenant(otherWallet, tx => tx.gatewayRunOutcome.create({ data: report })))
      .rejects.toThrow(/row-level security/i)
    await expect(withTenant(walletId, tx => tx.gatewayRunOutcome.create({ data: { ...report, status: "invalid" } })))
      .rejects.toThrow(/check constraint/i)
    expect(await withTenant(walletId, tx => tx.gatewayRunOutcome.updateMany({
      where: scope, data: { status: "partial" },
    }))).toEqual({ count: 0 })
    expect(await withTenant(walletId, tx => tx.gatewayRunOutcome.deleteMany({ where: scope }))).toEqual({ count: 0 })
  })
})
