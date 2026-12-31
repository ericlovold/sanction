import { afterEach, expect, it, vi } from "vitest"
import { getLauncherOutcomes, parseLauncherOutcome, recordLauncherOutcome } from "@/lib/launcherOutcome"

const query = vi.hoisted(() => vi.fn())
vi.mock("@/lib/rls", () => ({
  withTenant: (_wallet: string, fn: (tx: unknown) => unknown) => fn({ $queryRaw: query }),
}))

const runId = "12345678-1234-4123-8123-123456789abc"
const report = { status: "unknown", reason: "unverified" } as const
afterEach(() => { vi.unstubAllEnvs() })

it("accepts exact pairs only", () => {
  for (const pair of [report, { status: "partial", reason: "incomplete_steps" },
    { status: "failed", reason: "process_failed" }, { status: "completed", reason: "verified_steps" }]) {
    expect(parseLauncherOutcome(pair)).toEqual(pair)
  }
  for (const invalid of [true, null, {}, ["completed", "verified_steps"], { ...report, notes: "private" },
    { ...report, status: "failed" }, { ...report, reason: ["unverified"] }, { ...report, status: "constructor" }]) {
    expect(parseLauncherOutcome(invalid)).toBeNull()
  }
})

it("leaves existing receipts usable in previews before the migration", async () => {
  vi.stubEnv("VERCEL_ENV", "preview")
  query.mockResolvedValue([{ ready: false }])
  expect(await getLauncherOutcomes("w", "a", [runId])).toEqual(new Map())
  expect(await recordLauncherOutcome("w", "a", runId, report, "hash")).toBe("unavailable")
  expect(query).toHaveBeenCalledTimes(2)
})
