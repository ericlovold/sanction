"use server"

import { revalidatePath } from "next/cache"
import { withTenant } from "@/lib/rls"
import { requireSessionRole } from "@/lib/session"
import { originalModelLimit, limitConflict } from "@/lib/modelLimit"

type SaveState = { message: string; modelLimitCents: number | null }

// The full seat editor also replaces holder, expiry and purchase limits.
export async function saveModelLimit(previous: SaveState, form: FormData): Promise<SaveState> {
  const fail = (message: string) => ({ message, modelLimitCents: previous.modelLimitCents })
  const wallet = await requireSessionRole("admin")
  const id = form.get("agent_id")
  if (!wallet || typeof id !== "string" || !id) return fail("Not authorized.")

  if (form.get("wallet_id") !== wallet.id) return fail("Wallet changed. Reload the receipt before editing.")

  const expected = originalModelLimit(form)
  if (expected === undefined) return fail(limitConflict)
  const amount = form.get("daily_token_budget_usd")
  if (typeof amount !== "string" || (amount !== "" && !/^\d+(?:\.\d{1,2})?$/.test(amount))) {
    return fail("Enter a non-negative dollar amount with up to two decimal places.")
  }
  const cents = amount === "" ? null : Math.round(Number(amount) * 100)
  if (cents !== null && cents > 2_147_483_647) return fail("That limit is too large.")

  const result = await withTenant(wallet.id, tx => tx.agent.updateMany({
    where: { id, walletId: wallet.id, dailyTokenBudgetUsd: expected },
    data: { dailyTokenBudgetUsd: cents },
  }))
  if (result.count !== 1) return fail(limitConflict)

  revalidatePath("/dashboard/agents")
  revalidatePath("/dashboard/team")
  revalidatePath("/dashboard/spend")
  revalidatePath(`/dashboard/spend/runs/${encodeURIComponent(id)}`)
  const message = cents === null ? "Using the wallet default." : `Saved $${(cents / 100).toFixed(2)} per day.`
  return { message, modelLimitCents: cents }
}
