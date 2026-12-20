import { beforeEach, expect, it, vi } from "vitest"
import { saveModelLimit } from "@/app/dashboard/spend/runs/actions"

const { role, updateMany } = vi.hoisted(() => ({ role: vi.fn(), updateMany: vi.fn() }))
vi.mock("@/lib/session", () => ({ requireSessionRole: role }))
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }))
vi.mock("@/lib/rls", () => ({
  withTenant: (walletId: string, fn: (tx: unknown) => unknown) => {
    expect(walletId).toBe("wallet")
    return fn({ agent: { updateMany } })
  },
}))

beforeEach(() => {
  vi.clearAllMocks()
  role.mockResolvedValue({ id: "wallet" })
  updateMany.mockResolvedValue({ count: 1 })
})

function save(amount?: string) {
  const form = new FormData()
  form.set("agent_id", "seat")
  form.set("holder", "ignored")
  if (amount !== undefined) form.set("daily_token_budget_usd", amount)
  return saveModelLimit("", form)
}

it.each([["10.99", 1099], ["0", 0], ["", null]] as const)("changes only the model limit for %s", async (amount, cents) => {
  await save(amount)
  expect(role).toHaveBeenCalledWith("admin")
  expect(updateMany).toHaveBeenCalledWith({
    where: { id: "seat", walletId: "wallet" },
    data: { dailyTokenBudgetUsd: cents },
  })
})

it("rejects non-admin sessions and agents outside this wallet", async () => {
  role.mockResolvedValueOnce(null)
  expect(await save("1")).toBe("Not authorized.")
  expect(updateMany).not.toHaveBeenCalled()
  updateMany.mockResolvedValueOnce({ count: 0 })
  expect(await save("1")).toBe("Not authorized.")
})

it.each([undefined, "-1", "1.001", "abc", "21474836.48"])("rejects invalid limit %s without clearing the cap", async amount => {
  await save(amount)
  expect(updateMany).not.toHaveBeenCalled()
})
