import { expect, it } from "vitest"
import { compareRuns, runCost } from "@/lib/runReceiptView"

const run = {
  runId: "example", startedAt: new Date("2026-12-15T00:00:00Z"),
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
