import { NextRequest } from "next/server"
import { POST } from "@/app/api/v1/gateway/runs/[runId]/outcome/route"
import { getLauncherOutcomes, recordLauncherOutcome } from "@/lib/launcherOutcome"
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
const seat = generateApiKey()
const siblingSeat = generateApiKey()
const partial = { status: "partial", reason: "incomplete_steps" } as const
const failureReport = { status: "failed", reason: "process_failed" } as const
const scope = { walletId, agentId, runId }
const report = { ...scope, status: "completed" as const, actorUserId: "operator" }

describe.runIf(process.env.RUN_DB_TESTS === "1")("Gateway run outcomes (Postgres)", () => {
  beforeEach(async () => {
    await db.wallet.createMany({ data: [walletId, otherWallet].map(id => ({
      id, name: "Outcome test", ownerEmail: id + "@example.test",
    })) })
    await db.agent.createMany({ data: [agentId, sibling].map(id => {
      const key = id === agentId ? seat : siblingSeat
      return { id, walletId, name: "Job", apiKeyHash: key.hash, apiKeyPrefix: key.prefix }
    }) })
    await db.gatewayReservation.create({ data: {
      ...scope, provider: "anthropic", model: "test-model", reservedUsd: 1,
      inputRateUsdPerMillion: 1, outputRateUsdPerMillion: 1,
    } })
  })

  afterEach(async () => {
    const wallets = { in: [walletId, otherWallet] }
    await db.rateLimit.deleteMany({ where: { key: { in: [agentId, sibling].map(id => "launcher_outcome:" + id) } } })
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
    expect(await recordLauncherOutcome(walletId, agentId, denied, failureReport, seat.hash)).toBe("missing")
    await db.authorizationRequest.create({ data: denial })
    expect(await recordLauncherOutcome(walletId, agentId, denied, failureReport, seat.hash)).toBe("saved")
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

  it("accepts only the run's seat, deduplicates concurrent POSTs and preserves human corrections", async () => {
    const post = (key: string, payload: object) => POST(new NextRequest("https://example.test/", {
      method: "POST", headers: { "x-api-key": key, "content-type": "application/json" }, body: JSON.stringify(payload),
    }), { params: Promise.resolve({ runId }) })
    expect((await post(siblingSeat.raw, partial)).status).toBe(404)
    const results = await Promise.all([post(seat.raw, partial), post(seat.raw, partial)])
    for (const res of results) {
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ run_id: runId, ...partial })
    }
    const read = () => getLauncherOutcomes(walletId, agentId, [runId, "bad"])
    const first = await read()
    expect(first.get(runId)).toEqual({ ...partial, recordedAt: expect.any(Date) })
    expect(await getRunOutcomes(walletId, agentId, [runId])).toEqual(new Map())
    expect(await recordRunOutcome(report)).toBe(true)
    expect((await post(seat.raw, failureReport)).status).toBe(409)
    expect((await post(seat.raw, partial)).status).toBe(200)
    expect(await read()).toEqual(first)
    expect((await getRunOutcomes(walletId, agentId, [runId]))?.get(runId)?.status).toBe("completed")
    expect(await db.outcomeEvent.count({ where: { walletId } })).toBe(0)
  })

  it("keeps a single first result under conflicting writes, enforced by RLS and constraints", async () => {
    const results = await Promise.all([partial, failureReport].map(payload =>
      recordLauncherOutcome(walletId, agentId, runId, payload, seat.hash)))
    expect(results.sort()).toEqual(["conflict", "saved"])
    expect(await withTenant(walletId, tx => tx.gatewayLauncherOutcome.count({ where: scope }))).toBe(1)
    expect(await withTenant(otherWallet, tx => tx.gatewayLauncherOutcome.count({ where: scope }))).toBe(0)
    const data = { ...scope, ...partial, runId: randomUUID() }
    await expect(withTenant(otherWallet, tx => tx.gatewayLauncherOutcome.create({ data }))).rejects.toThrow(/row-level security/i)
    await expect(withTenant(walletId, tx => tx.gatewayLauncherOutcome.create({
      data: { ...data, status: "completed" },
    }))).rejects.toThrow(/check constraint/i)
    expect(await withTenant(walletId, tx => tx.gatewayLauncherOutcome.updateMany({
      where: scope, data: partial,
    }))).toEqual({ count: 0 })
    expect(await withTenant(walletId, tx => tx.gatewayLauncherOutcome.deleteMany({ where: scope }))).toEqual({ count: 0 })
  })

  it("blocks launcher reports while the wallet or its parent is frozen", async () => {
    const save = () => recordLauncherOutcome(walletId, agentId, runId, partial, seat.hash)
    await db.wallet.update({ where: { id: walletId }, data: { frozenAt: new Date() } })
    expect(await save()).toBe("frozen")
    await db.wallet.update({ where: { id: otherWallet }, data: { frozenAt: new Date() } })
    await db.wallet.update({ where: { id: walletId }, data: { frozenAt: null, parentId: otherWallet } })
    expect(await save()).toBe("frozen")
    expect(await getLauncherOutcomes(walletId, agentId, [runId])).toEqual(new Map())
  })

  it("rechecks the active seat, expiry, key and wallet at persistence time", async () => {
    const save = (wallet = walletId) => recordLauncherOutcome(wallet, agentId, runId, partial, seat.hash)
    expect(await recordLauncherOutcome(walletId, agentId, randomUUID(), partial, seat.hash)).toBe("missing")
    expect(await save(otherWallet)).toBe("missing")
    for (const data of [{ isActive: false }, { isActive: true, expiresAt: new Date(0) },
      { expiresAt: null, apiKeyHash: generateApiKey().hash }, { apiKeyHash: seat.hash, walletId: otherWallet }]) {
      await db.agent.update({ where: { id: agentId, walletId }, data })
      expect(await save()).toBe("missing")
    }
    expect(await save(otherWallet)).toBe("missing")
    expect(await getLauncherOutcomes(walletId, agentId, [runId])).toEqual(new Map())
  })
})
