import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { db } from "@/lib/db"
import { foldCategorySpend } from "@/lib/spendView"

function request(agentId: string, category: string, amountUsd: number) {
  return {
    agentId, category, amountUsd, status: "approved",
    action: "purchase", merchant: "fixture", createdAt: new Date("2026-12-07T12:00:00Z"),
  }
}

describe.skipIf(process.env.RUN_DB_TESTS !== "1")("spend-by-category grouping (Postgres)", () => {
  const walletId = randomUUID()
  const agentId = randomUUID()
  const otherAgent = randomUUID()

  beforeAll(async () => {
    await db.wallet.create({ data: {
      id: walletId, name: "category fold test", ownerEmail: `${walletId}@example.test`,
      agents: { create: [
        { id: agentId, name: "seat", apiKeyHash: randomUUID(), apiKeyPrefix: "pxy_test" },
        { id: otherAgent, name: "other", apiKeyHash: randomUUID(), apiKeyPrefix: "pxy_test" },
      ] },
    } })
    await db.authorizationRequest.createMany({ data: [
      request(agentId, "Compute", 10),
      request(agentId, "  compute  ", 5),
      request(agentId, "compute", 7),
      request(agentId, "Software", 20),
      request(otherAgent, "Compute", 100),
    ] })
  })

  afterAll(async () => {
    await db.$transaction([
      db.authorizationRequest.deleteMany({ where: { agent: { walletId } } }),
      db.agent.deleteMany({ where: { walletId } }),
      db.wallet.deleteMany({ where: { id: walletId } }),
    ])
  })

  it("folds legacy mixed-case and padded rows with normalised ones, scoped to the requested agents", async () => {
    const raw = await db.authorizationRequest.groupBy({
      by: ["category"],
      where: { agentId: { in: [agentId] }, status: "approved" },
      _sum: { amountUsd: true },
      _count: true,
      orderBy: { _sum: { amountUsd: "desc" } },
    })
    expect(raw.map((r) => r.category).sort()).toEqual(["  compute  ", "Compute", "Software", "compute"])
    expect(foldCategorySpend(raw)).toEqual([
      { category: "compute", _sum: { amountUsd: 22 }, _count: 3 },
      { category: "software", _sum: { amountUsd: 20 }, _count: 1 },
    ])
  })
})
