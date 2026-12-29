import { randomUUID } from "node:crypto"
import { afterEach, describe, expect, it } from "vitest"
import { generateApiKey } from "@/lib/apiKey"
import { withTenant } from "@/lib/rls"
import { db } from "@/lib/db"
import { getGatewayRuns } from "@/lib/gatewayRuns"
import { getGatewayTimeline } from "@/lib/gatewayTimeline"
import { bindSyntheticCall, recordSyntheticAcknowledgement } from "@/lib/providerAcknowledgements"

const walletId = randomUUID()
const otherWalletId = randomUUID()
const runId = randomUUID()
const externalRef = randomUUID()
const event = {
  externalRef, eventId: randomUUID(), kind: "completed", sourceAt: "2026-01-01T00:00:05.123Z",
} as const

async function fixture(id = walletId) {
  const { agents } = await db.wallet.create({
    data: {
      id, name: "Provider evidence", ownerEmail: `${id}@example.test`,
      agents: { create: ["first", "second"].map(name => {
        const key = generateApiKey()
        return { name, apiKeyHash: key.hash, apiKeyPrefix: key.prefix }
      }) },
    },
    include: { agents: true },
  })
  const scope = { walletId: id, agentId: agents[0].id, runId }
  async function call(provider = "synthetic", attemptedAt: Date | null = new Date("2026-01-01")) {
    const reservation = await db.gatewayReservation.create({ data: {
      ...scope, provider, attemptedAt, createdAt: new Date("2026-01-01"), model: "test-model", reservedUsd: 1,
      inputRateUsdPerMillion: 1, outputRateUsdPerMillion: 1,
    } })
    return { ...scope, reservationId: reservation.id }
  }
  return { scope: await call(), call, sibling: agents[1].id }
}

async function timeline(scope: { walletId: string; agentId: string; runId: string }) {
  return (await getGatewayTimeline(scope.walletId, scope.agentId, scope.runId)).calls
}

describe.skipIf(process.env.RUN_DB_TESTS !== "1")("synthetic provider acknowledgements", () => {
  afterEach(async () => {
    for (const id of [walletId, otherWalletId]) {
      await db.tokenLog.deleteMany({ where: { agent: { walletId: id } } })
      await db.gatewayReservation.deleteMany({ where: { walletId: id } })
      await db.agent.deleteMany({ where: { walletId: id } })
      await db.wallet.deleteMany({ where: { id } })
    }
  })

  it("requires an attempted synthetic call and the exact wallet, agent, run and binding", async () => {
    const { scope, call, sibling } = await fixture()
    const wrongScopes = [
      { ...scope, walletId: otherWalletId }, { ...scope, agentId: sibling },
      { ...scope, runId: randomUUID() }, await call("anthropic"), await call("synthetic", null),
    ]
    for (const wrong of wrongScopes) expect(await bindSyntheticCall(wrong, externalRef)).toBe("unmatched")
    expect(await recordSyntheticAcknowledgement(scope, event)).toBe("unmatched")
    expect(await bindSyntheticCall(scope, externalRef)).toBe("bound")
    for (const wrong of wrongScopes) expect(await recordSyntheticAcknowledgement(wrong, event)).toBe("unmatched")
    expect(await recordSyntheticAcknowledgement(scope, { ...event, externalRef: randomUUID() })).toBe("unmatched")
    expect(await withTenant(walletId, tx => tx.providerAcknowledgement.count({ where: { walletId } }))).toBe(0)
  })

  it("keeps identical provider IDs and run labels independent across wallets", async () => {
    const { scope: first } = await fixture()
    const { scope: second } = await fixture(otherWalletId)
    expect(await bindSyntheticCall(first, externalRef)).toBe("bound")
    expect(await recordSyntheticAcknowledgement(first, event)).toBe("recorded")
    expect(await recordSyntheticAcknowledgement(second, event)).toBe("unmatched")
    expect(await bindSyntheticCall(second, externalRef)).toBe("bound")
    expect(await recordSyntheticAcknowledgement(second, { ...event, kind: "failed" })).toBe("recorded")
    expect(await timeline(first)).toMatchObject([{ acknowledgements: [{ kind: "completed" }] }])
    expect(await timeline(second)).toMatchObject([{ acknowledgements: [{ kind: "failed" }] }])
    expect(await timeline({ ...first, walletId: otherWalletId })).toEqual([])
  })

  it("prevents reassignment in either direction and event ID reuse on another call", async () => {
    const { scope: first, call } = await fixture()
    const second = await call()
    const otherRef = randomUUID()
    expect(await bindSyntheticCall(first, externalRef)).toBe("bound")
    expect(await bindSyntheticCall(first, externalRef)).toBe("replay")
    expect(await bindSyntheticCall(first, otherRef)).toBe("conflict")
    expect(await bindSyntheticCall(second, externalRef)).toBe("conflict")
    expect(await bindSyntheticCall(second, otherRef)).toBe("bound")
    expect(await recordSyntheticAcknowledgement(second, event)).toBe("unmatched")
    expect(await recordSyntheticAcknowledgement(first, event)).toBe("recorded")
    expect(await recordSyntheticAcknowledgement(second, { ...event, externalRef: otherRef })).toBe("conflict")
    const calls = await timeline(first)
    expect(calls).toHaveLength(2)
    expect(calls.find(c => c.id === first.reservationId)?.acknowledgements).toHaveLength(1)
    expect(calls.find(c => c.id === second.reservationId)?.acknowledgements ?? []).toEqual([])
  })

  it("records concurrent duplicates once and preserves the first observation on retries and conflicts", async () => {
    const { scope } = await fixture()
    expect(await bindSyntheticCall(scope, externalRef)).toBe("bound")
    const record = () => recordSyntheticAcknowledgement(scope, event)
    expect((await Promise.all([record(), record(), record()])).sort()).toEqual(["recorded", "replay", "replay"])
    const original = (await timeline(scope))[0].acknowledgements
    expect(original).toEqual([{
      ...event, source: "synthetic-v1", sourceAt: new Date(event.sourceAt), observedAt: expect.any(Date),
    }])
    expect(original?.[0].observedAt).not.toEqual(new Date(event.sourceAt))
    expect(await Promise.all([record(), record()])).toEqual(["replay", "replay"])
    expect(await recordSyntheticAcknowledgement(scope, { ...event, kind: "cancelled" })).toBe("conflict")
    expect(await recordSyntheticAcknowledgement(scope, { ...event, sourceAt: "2026-01-01T00:00:05.124Z" })).toBe("conflict")
    expect((await timeline(scope))[0].acknowledgements).toEqual(original)
  })

  it("retains late, out-of-order reports without changing a failed fetch or its released budget", async () => {
    const { scope } = await fixture()
    const failedAt = new Date("2026-01-01T00:00:02Z")
    const where = { walletId, id: scope.reservationId }
    const released = await db.gatewayReservation.update({
      where, data: { failedAt, status: "released", settledAt: failedAt },
    })
    expect(await bindSyntheticCall(scope, externalRef)).toBe("bound")
    expect((await timeline(scope))[0].acknowledgements ?? []).toEqual([])
    const accepted = { ...event, eventId: randomUUID(), kind: "accepted", sourceAt: "2026-01-01T00:00:01.000Z" } as const
    expect(await recordSyntheticAcknowledgement(scope, event)).toBe("recorded")
    expect(await recordSyntheticAcknowledgement(scope, accepted)).toBe("recorded")
    const [call] = await timeline(scope)
    expect(call).toMatchObject({ status: "released", failedAt, responseAt: null, settledAt: failedAt })
    expect(call.acknowledgements).toHaveLength(2)
    for (const report of [event, accepted]) {
      expect(call.acknowledgements).toContainEqual({
        ...report, source: "synthetic-v1", sourceAt: new Date(report.sourceAt), observedAt: expect.any(Date),
      })
    }
    expect(await db.gatewayReservation.findUnique({ where })).toEqual(released)
    expect(await db.tokenLog.count({ where: { agent: { walletId } } })).toBe(0)
    expect((await getGatewayRuns(walletId, scope.agentId)).runs).toMatchObject([{ released: 1, settled: 0, costUsd: 0 }])
  })

  it("keeps report history scoped and append-only under the restricted runtime role", async () => {
    const { scope } = await fixture()
    await bindSyntheticCall(scope, externalRef)
    await recordSyntheticAcknowledgement(scope, event)
    const where = { walletId, externalRef }
    await withTenant(otherWalletId, async tx => {
      expect(await tx.providerCallLink.count({ where })).toBe(0)
      expect(await tx.providerAcknowledgement.count({ where })).toBe(0)
    })
    await withTenant(walletId, async tx => {
      expect(await tx.providerAcknowledgement.count({ where })).toBe(1)
      expect((await tx.providerAcknowledgement.updateMany({ where, data: { kind: "failed" } })).count).toBe(0)
      expect((await tx.providerCallLink.deleteMany({ where })).count).toBe(0)
    })
  })

  it("bounds reports per call and signals incomplete history", async () => {
    const { scope } = await fixture()
    await bindSyntheticCall(scope, externalRef)
    for (let i = 0; i < 11; i++) {
      expect(await recordSyntheticAcknowledgement(scope, { ...event, eventId: randomUUID() })).toBe("recorded")
    }
    const [call] = await timeline(scope)
    expect(call.moreReports).toBe(true)
    expect(call.acknowledgements).toHaveLength(10)
  })
})
