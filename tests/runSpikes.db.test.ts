import { randomUUID } from "node:crypto"
import { afterEach, describe, expect, it, vi } from "vitest"
import { db } from "@/lib/db"
import { withTenant } from "@/lib/rls"
import { getGatewayRuns } from "@/lib/gatewayRuns"
import { recentRunSpikes, scanRunSpikes } from "@/lib/runSpikes"
import { sendRunSpikeSlack } from "@/lib/webhooks"

vi.mock("@/lib/webhooks", () => ({ sendRunSpikeSlack: vi.fn(async () => true) }))

const walletId = randomUUID()
const agentId = randomUUID()
const now = new Date("2035-01-01T12:00:00Z")
const ago = (mins: number) => new Date(+now - mins * 60_000)

async function run(mins: number, costUsd: number, status = "settled", runId = randomUUID()) {
  const createdAt = ago(mins)
  await db.gatewayReservation.create({ data: {
    agentId, walletId, runId, status, createdAt, settledAt: status === "pending" ? null : createdAt,
    provider: "anthropic", model: "test", reservedUsd: 10, inputRateUsdPerMillion: 1, outputRateUsdPerMillion: 1,
    tokenLog: status === "settled" ? { create: { agentId, model: "test", tokensIn: 30, tokensOut: 5, costUsd } } : undefined,
  } })
  return runId
}

async function seed() {
  await db.wallet.create({ data: {
    id: walletId, name: "Alerts", ownerEmail: walletId + "@example.test",
    agents: { create: { id: agentId, name: "Brief", apiKeyHash: randomUUID(), apiKeyPrefix: "test" } },
  } })
  for (const minutes of [500, 400, 300]) await run(minutes, 1.25)
}

describe.skipIf(process.env.RUN_DB_TESTS !== "1")("gateway spike scanner", () => {
  afterEach(async () => {
    vi.clearAllMocks()
    await withTenant(walletId, tx => tx.usageAlert.deleteMany({ where: { walletId } }))
    await db.tokenLog.deleteMany({ where: { agentId } })
    await db.gatewayReservation.deleteMany({ where: { walletId } })
    await db.agent.deleteMany({ where: { walletId } })
    await db.wallet.deleteMany({ where: { id: walletId } })
  })

  it("claims once across overlapping polls and links to the original receipt", async () => {
    await seed()
    const runId = await run(30, 2.50)
    await run(10, 1)
    await Promise.all([scanRunSpikes(now), scanRunSpikes(now)])
    expect(sendRunSpikeSlack).toHaveBeenCalledTimes(1)
    const alerts = await recentRunSpikes(walletId, now)
    expect(alerts).toEqual([{ agentId, agentName: "Brief", costUsd: 2.5, count: 3, median: 1.25, runId, startedAt: ago(30) }])
    expect(await recentRunSpikes(randomUUID(), now)).toEqual([])
    expect(await recentRunSpikes(walletId, ago(-1440))).toEqual([])
    for (let i = 0; i < 30; i++) await run(-i, 1)
    const receipt = await getGatewayRuns(walletId, agentId, runId)
    expect(receipt.runs.map(r => r.costUsd)).toEqual([2.5, 1.25, 1.25, 1.25])
    expect((await getGatewayRuns(walletId, agentId, randomUUID())).runs).toEqual([])
  })

  it("waits for quiet and skips incomplete or below-threshold runs", async () => {
    await seed()
    await run(40, 2.49)
    await run(29, 0, "pending", await run(30, 12))
    await run(2, 1, "settled", await run(10, 12))
    await scanRunSpikes(now)
    expect(await recentRunSpikes(walletId, now)).toEqual([])
    expect(sendRunSpikeSlack).not.toHaveBeenCalled()
    vi.mocked(sendRunSpikeSlack).mockResolvedValueOnce(false)
    await scanRunSpikes(ago(-15))
    expect(await recentRunSpikes(walletId, ago(-15))).toHaveLength(1)
    expect(sendRunSpikeSlack).toHaveBeenCalledTimes(1)
  })
})
