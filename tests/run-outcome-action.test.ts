import { beforeEach, expect, it, vi } from "vitest"
import { reportOutcome } from "@/app/dashboard/spend/runs/report"

const { member, add, refresh } = vi.hoisted(() => ({ member: vi.fn(), add: vi.fn(), refresh: vi.fn() }))
vi.mock("@/lib/session", () => ({ getSessionMember: member }))
vi.mock("@/lib/runOutcome", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/runOutcome")>(), recordRunOutcome: add,
}))
vi.mock("next/cache", () => ({ revalidatePath: refresh }))

const runId = "12345678-1234-4123-8123-123456789abc"
function report(overrides: Record<string, string> = {}) {
  const data = new FormData()
  const fields = { wallet_id: "w", agent_id: "a", run_id: runId, status: "partial", actorUserId: "spoof", ...overrides }
  for (const [name, value] of Object.entries(fields)) data.set(name, value)
  return reportOutcome("", data)
}

beforeEach(() => {
  vi.clearAllMocks()
  member.mockResolvedValue({ role: "admin", actor: { type: "user", userId: "owner" }, wallet: { id: "w" } })
  add.mockResolvedValue(true)
})

it("reports only for the authenticated actor and refreshes both receipt paths", async () => {
  expect(await report()).toBe("Outcome recorded.")
  expect(add).toHaveBeenCalledWith({ walletId: "w", agentId: "a", runId, status: "partial", actorUserId: "owner" })
  expect(refresh).toHaveBeenCalledTimes(2)
  member.mockResolvedValueOnce({ role: "owner", actor: { type: "key" }, wallet: { id: "w" } })
  await report({ status: "unknown" })
  expect(add).toHaveBeenLastCalledWith(expect.objectContaining({ actorUserId: null, status: "unknown" }))
})

it("rejects signed-out, viewer, stale-wallet and malformed writes", async () => {
  member.mockResolvedValueOnce(null)
  await report()
  member.mockResolvedValueOnce({ role: "viewer", wallet: { id: "w" } })
  await report()
  await report({ wallet_id: "other" })
  await report({ agent_id: "" })
  await report({ run_id: "bad" })
  await report({ status: "settled" })
  expect(add).not.toHaveBeenCalled()
  expect(refresh).not.toHaveBeenCalled()
})

it("does not claim success if the run cannot be recorded", async () => {
  add.mockResolvedValueOnce(false)
  expect(await report()).toMatch(/unavailable/)
  expect(refresh).not.toHaveBeenCalled()
})

it("keeps a failed save inline without leaking the database error or claiming success", async () => {
  add.mockRejectedValueOnce(new Error("sensitive database detail"))
  expect(await report()).toBe("Could not confirm the save. Reload this receipt before trying again.")
  expect(refresh).not.toHaveBeenCalled()
})
