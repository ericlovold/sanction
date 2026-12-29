import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { PrismaPg } from "@prisma/adapter-pg"
import { PrismaClient } from "@/lib/generated/prisma/client"
import { db } from "@/lib/db"
import { buildPeriodSummary } from "@/lib/reportingSummary"

describe.skipIf(process.env.RUN_DB_TESTS !== "1")("period summary UTC days (Postgres)", () => {
  const walletId = randomUUID()
  const agentId = randomUUID()
  const range = { start: new Date("2026-10-01T00:00:00.000Z"), end: new Date("2026-10-04T00:00:00.000Z") }
  let chicago: PrismaClient

  beforeAll(async () => {
    chicago = new PrismaClient({
      adapter: new PrismaPg({
        connectionString: process.env.DATABASE_URL!,
        options: "-c timezone=America/Chicago",
      }),
    })
    await db.wallet.create({
      data: {
        id: walletId, name: "UTC day fixture", ownerEmail: `${walletId}@example.test`,
        agents: { create: { id: agentId, name: "seat", apiKeyHash: randomUUID(), apiKeyPrefix: "pxy_test" } },
      },
    })
    await db.tokenLog.createMany({ data: [
      { agentId, createdAt: new Date("2026-10-01T23:59:59.999Z"), costUsd: 1, model: "m", tokensIn: 1, tokensOut: 0 },
      { agentId, createdAt: new Date("2026-10-02T00:00:00.000Z"), costUsd: 10, model: "m", tokensIn: 1, tokensOut: 0 },
      { agentId, createdAt: new Date("2026-10-02T23:59:59.999Z"), costUsd: 100, model: "m", tokensIn: 1, tokensOut: 0 },
      { agentId, createdAt: new Date("2026-10-03T00:00:00.000Z"), costUsd: 1000, model: "m", tokensIn: 1, tokensOut: 0 },
    ] })
    await db.authorizationRequest.createMany({ data: [
      { agentId, createdAt: new Date("2026-10-01T23:59:59.999Z"), decidedAt: new Date("2026-10-01T23:59:59.999Z"),
        amountUsd: 1, status: "approved", action: "purchase", category: "test", merchant: "fixture" },
      { agentId, createdAt: new Date("2026-10-02T00:00:00.000Z"), decidedAt: new Date("2026-10-02T00:00:00.000Z"),
        amountUsd: 10, status: "approved", action: "purchase", category: "test", merchant: "fixture" },
      { agentId, createdAt: new Date("2026-10-02T23:59:59.999Z"), decidedAt: new Date("2026-10-02T23:59:59.999Z"),
        amountUsd: 100, status: "approved", action: "purchase", category: "test", merchant: "fixture" },
      { agentId, createdAt: new Date("2026-10-03T00:00:00.000Z"), decidedAt: new Date("2026-10-03T00:00:00.000Z"),
        amountUsd: 1000, status: "approved", action: "purchase", category: "test", merchant: "fixture" },
    ] })
  })

  afterAll(async () => {
    await db.authorizationRequest.deleteMany({ where: { agentId } })
    await db.tokenLog.deleteMany({ where: { agentId } })
    await db.agent.deleteMany({ where: { id: agentId } })
    await db.wallet.deleteMany({ where: { id: walletId } })
    await chicago.$disconnect()
  })

  it("groups spend and token cost onto the UTC day at both midnight edges, including America/Chicago sessions", async () => {
    const tz = await chicago.$queryRaw<Array<{ tz: string }>>`SELECT current_setting('TimeZone') AS tz`
    expect(tz[0]?.tz).toBe("America/Chicago")
    const summary = await buildPeriodSummary(walletId, range, chicago)
    expect(summary.days).toEqual([
      { date: "2026-10-01", spend_usd: 1, approved: 1, denied: 0, escalated: 0, token_cost_usd: 1 },
      { date: "2026-10-02", spend_usd: 110, approved: 2, denied: 0, escalated: 0, token_cost_usd: 110 },
      { date: "2026-10-03", spend_usd: 1000, approved: 1, denied: 0, escalated: 0, token_cost_usd: 1000 },
    ])
    expect(summary.totals.spend_usd).toBe(1111)
    expect(summary.totals.token_cost_usd).toBe(1111)
  })
})
