import { expect, it } from "vitest"
import { comparable, compareRuns, runCost, runBaseline, modelChanges } from "@/lib/runReceiptView"

const run = {
  models: [], runId: "example", startedAt: new Date("2026-12-15T00:00:00Z"),
  settled: 14, pending: 0, released: 0, denied: 0, uncertain: 0, costUsd: 1.815505, complete: true,
}

it("dates the previous receipt even across a missed day", () => {
  const change = compareRuns({ ...run, startedAt: new Date("2026-12-17T13:30:00Z"), costUsd: 1.835095 }, run)
  expect(change).toContain("$0.01959 more")
  expect(change).toContain("Dec 15, 2026")
  expect(change).toContain("$1.815505")
})

it("never compares incomplete, denied or released-only receipts", () => {
  for (const overrides of [{ complete: false }, { denied: 1 }, { settled: 0, released: 1 }, { costUsd: null }]) {
    expect(compareRuns(run, { ...run, ...overrides })).toContain("Comparison needs")
    expect(compareRuns({ ...run, ...overrides }, run)).toContain("Comparison needs")
  }
})

it("distinguishes zero, unknown and very small charges", () => {
  expect(runCost(null)).toBe("Unknown")
  expect(runCost(0)).toBe("$0.00")
  expect(runCost(0.0000001)).toBe("<$0.000001")
})

it("flags twice the median of the last 3–7 comparable agent runs", () => {
  const past = [1, 1, 5, 3].map(costUsd => ({ ...run, costUsd }))
  const high = { ...run, costUsd: 4 }
  expect(runBaseline(high, past.slice(0, 2))).toBeNull()
  expect(runBaseline(high, [{ ...run, denied: 1 }, ...past])).toEqual({ count: 4, median: 2, unusual: true })
  expect(runBaseline(run, past)?.unusual).toBe(false)
  expect(runBaseline({ ...high, complete: false }, past)).toBeNull()
  expect(runBaseline(high, [...past, ...past])?.count).toBe(7)
  expect(runBaseline(high, past.map(r => ({ ...r, costUsd: 0 })))?.unusual).toBe(false)
})

it("keeps removed models and separates providers, suppressing incomplete comparisons", () => {
  const m = { provider: "a", model: "x", costUsd: 1, tokensIn: 1, tokensOut: 1, cacheReadTokens: null, cacheWriteTokens: null, calls: 1 }
  const old = { ...m, provider: "b" }
  const latest = { ...run, models: [m] }
  const previous = { ...run, models: [old] }
  expect(modelChanges(latest, previous)).toEqual([{ current: m }, { before: old }])
  expect(modelChanges(latest, { ...previous, complete: false })).toEqual([{ current: m }])
})

it("skips denied and incomplete receipts without removing them from the history", () => {
  const history = [{ ...run, denied: 1 }, { ...run, complete: false }, run]
  const prior = history.find(comparable)
  expect(prior).toBe(run)
  expect(compareRuns({ ...run, costUsd: 2 }, prior)).toContain("previous comparable run")
  expect(history).toHaveLength(3)
})

it("includes the exact decimal threshold without rounding a lower cost up to it", () => {
  const history = [0.05, 0.10, 0.20, 0.25].map(costUsd => ({ ...run, costUsd }))
  expect(runBaseline({ ...run, costUsd: 0.30 }, history)).toEqual({ count: 4, median: 0.15, unusual: true })
  expect(runBaseline({ ...run, costUsd: 0.299999999 }, history)?.unusual).toBe(false)
})
