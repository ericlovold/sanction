import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { getDailyUsage } from "@/app/dashboard/usage/cursor/daily-usage"
import { importBillingBatch } from "@/app/dashboard/usage/cursor/actions"
import { requireSessionRole } from "@/lib/session"
import { db } from "@/lib/db"

vi.mock("@/lib/session", () => ({ requireSessionRole: vi.fn() }))

describe.skipIf(process.env.RUN_DB_TESTS !== "1")("Cursor daily usage (Postgres)", () => {
  const walletId = randomUUID()
  const otherWalletId = randomUUID()

  beforeAll(async () => {
    await db.wallet.createMany({ data: [walletId, otherWalletId].map(id => ({
      id, name: "Cursor usage fixture", ownerEmail: `${id}@example.test`,
    })) })
    const item = {
      walletId, product: "cursor", usageType: "on_demand", chargeCategory: "usage",
      occurredAt: new Date("2026-10-01T19:00:00-05:00"), // Midnight UTC on October 2.
      model: "model-a", promptTokens: 10, completionTokens: 2, cachedPromptTokens: 5, cacheWriteTokens: 1,
    }
    await db.cursorBillingItem.createMany({ data: [
      { ...item, itemHash: "before", occurredAt: new Date("2026-10-01T23:59:59.999Z") },
      { ...item, itemHash: "midnight" },
      { ...item, itemHash: "missing-cache", cachedPromptTokens: null },
      { ...item, itemHash: "zero", model: "model-b", promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0, cacheWriteTokens: 0 },
      { ...item, itemHash: "missing", model: null, promptTokens: null, completionTokens: null, cachedPromptTokens: null, cacheWriteTokens: null },
      { ...item, itemHash: "midnight", walletId: otherWalletId, cachedPromptTokens: 999 },
    ] })
  })

  afterAll(async () => {
    await db.wallet.deleteMany({ where: { id: { in: [walletId, otherWalletId] } } })
  })

  it("deduplicates retries per wallet and product, including overlapping billing IDs", async () => {
    const row = { itemId: "same-billing-id", occurredAt: "2026-11-02T01:00:00Z", chargeCategory: "usage",
      usageType: "included", model: null, currency: "USD", contracted: "0", promptTokens: 2,
      completionTokens: null, cachedPromptTokens: 9, cacheWriteTokens: null }
    for (const id of [walletId, otherWalletId]) {
      vi.mocked(requireSessionRole).mockResolvedValue(await db.wallet.findUniqueOrThrow({ where: { id } }))
      for (const product of ["cursor", "grok-bot"] as const) {
        const rows = [{ ...row, product, promptTokens: product === "grok-bot" ? 400 : 2 }]
        const counts = await Promise.all([importBillingBatch(id, product, rows), importBillingBatch(id, product, rows)])
        expect(counts.sort()).toEqual([0, 1])
      }
      const window = { gte: new Date("2026-11-02"), lt: new Date("2026-11-03") }
      expect(await getDailyUsage(id, "grok-bot", window)).toMatchObject([{ items: BigInt(1), tokens: BigInt(409) }])
      expect(await getDailyUsage(id, "cursor", window)).toMatchObject([{ items: BigInt(1), tokens: BigInt(11) }])
    }
  })

  it("restricts a day detail to its UTC window and wallet", async () => {
    const days = await getDailyUsage(walletId, "cursor", { gte: new Date("2026-10-02"), lt: new Date("2026-10-03") })
    const priorDay = await getDailyUsage(walletId, "cursor", { gte: new Date("2026-10-01"), lt: new Date("2026-10-02") })
    expect(priorDay.map(day => day.day)).toEqual(["2026-10-01"])
    expect(days).toHaveLength(1)
    expect(days[0]).toMatchObject({ day: "2026-10-02", items: BigInt(4), cached: BigInt(5) })
  })

  it("keeps both edges of a UTC day on that UTC date", async () => {
    const id = randomUUID()
    await db.wallet.create({ data: { id, name: "UTC midnight fixture", ownerEmail: `${id}@example.test` } })
    const item = { walletId: id, product: "cursor" as const, usageType: "included", chargeCategory: "usage" }
    await db.cursorBillingItem.createMany({ data: [
      { ...item, itemHash: "pre", occurredAt: new Date("2026-10-01T23:59:59.999Z") },
      { ...item, itemHash: "start", occurredAt: new Date("2026-10-02T00:00:00.000Z") },
      { ...item, itemHash: "end", occurredAt: new Date("2026-10-02T23:59:59.999Z") },
      { ...item, itemHash: "next", occurredAt: new Date("2026-10-03T00:00:00.000Z") },
    ] })
    try {
      const oct2 = await getDailyUsage(id, "cursor", { gte: new Date("2026-10-02"), lt: new Date("2026-10-03") })
      const around = await getDailyUsage(id, "cursor", { gte: new Date("2026-10-01"), lt: new Date("2026-10-04") })
      expect(oct2).toMatchObject([{ day: "2026-10-02", items: BigInt(2) }])
      expect(around.map(day => [day.day, day.items])).toEqual([
        ["2026-10-03", BigInt(1)], ["2026-10-02", BigInt(2)], ["2026-10-01", BigInt(1)],
      ])
    } finally {
      await db.wallet.delete({ where: { id } })
    }
  })

  it("groups only the requested wallet by UTC date and model, preserving zero and missing counts", async () => {
    const days = await getDailyUsage(walletId, "cursor", { gte: new Date("2026-10-01"), lt: new Date("2026-10-03") })
    const one = BigInt(1)
    const zero = BigInt(0)
    const before = {
      day: "2026-10-01", items: one, tokens: BigInt(18), cached: BigInt(5), cachedPartial: false, partial: false,
    }
    expect(days).toEqual([
      {
        day: "2026-10-02", items: BigInt(4), tokens: BigInt(31), cached: BigInt(5), partial: true, cachedPartial: true,
        models: [
          { day: "2026-10-02", model: "model-a", items: BigInt(2), tokens: BigInt(31), cached: BigInt(5), partial: true, cachedPartial: true },
          { day: "2026-10-02", model: "model-b", items: one, tokens: zero, cached: zero, partial: false, cachedPartial: false },
          { day: "2026-10-02", model: null, items: one, tokens: null, cached: null, partial: true, cachedPartial: true },
        ],
      },
      { ...before, models: [{ ...before, model: "model-a" }] },
    ])
  })
})
