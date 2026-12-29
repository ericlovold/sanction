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

function save(amount?: string, expected: string | null = "inherit", wallet: string | null = "wallet") {
  const form = new FormData()
  form.set("agent_id", "seat")
  if (wallet !== null) form.set("wallet_id", wallet)
  if (expected !== null) form.set("original_model_limit_cents", expected)
  form.set("holder", "ignored")
  if (amount !== undefined) form.set("daily_token_budget_usd", amount)
  return saveModelLimit({ message: "", modelLimitCents: null }, form)
}

it.each([["10.99", 1099], ["0", 0], ["", null]] as const)("changes only the model limit for %s", async (amount, cents) => {
  expect((await save(amount)).modelLimitCents).toBe(cents)
  expect(role).toHaveBeenCalledWith("admin")
  expect(updateMany).toHaveBeenCalledWith({
    where: { id: "seat", walletId: "wallet", dailyTokenBudgetUsd: null },
    data: { dailyTokenBudgetUsd: cents },
  })
})

it("rejects non-admin sessions and agents outside this wallet", async () => {
  role.mockResolvedValueOnce(null)
  expect((await save("1")).message).toBe("Not authorized.")
  expect(updateMany).not.toHaveBeenCalled()
  updateMany.mockResolvedValueOnce({ count: 0 })
  expect((await save("1")).message).toMatch(/unavailable/i)
})

it.each([undefined, "-1", "1.001", "abc", "21474836.48"])("rejects invalid limit %s without clearing the cap", async amount => {
  await save(amount)
  expect(updateMany).not.toHaveBeenCalled()
})

it("reports a conflict when another editor changes the saved limit before a second edit", async () => {
  const first = await save("4.20")
  updateMany.mockResolvedValueOnce({ count: 0 })
  const stale = await save("9", String(first.modelLimitCents))
  expect(updateMany).toHaveBeenLastCalledWith({
    where: { id: "seat", walletId: "wallet", dailyTokenBudgetUsd: 420 },
    data: { dailyTokenBudgetUsd: 900 },
  })
  expect(stale.message).toMatch(/changed.*reload/i)
})

it.each([null, "", "-1", "1.5", "2147483648", "none"])("rejects invalid original cents %s", async raw => {
  await save("10", raw)
  expect(updateMany).not.toHaveBeenCalled()
})

it.each(["previous-wallet", null])("rejects stale or missing receipt wallet %s before saving", async wallet => {
  expect((await save("1", "inherit", wallet)).message).toMatch(/wallet/i)
  expect(updateMany).not.toHaveBeenCalled()
})
