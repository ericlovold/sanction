"use server"

import { revalidatePath } from "next/cache"
import { withTenant } from "@/lib/rls"
import { requireSessionRole } from "@/lib/session"

// The full seat editor also replaces holder, expiry and purchase limits.
export async function saveModelLimit(_previous: string, form: FormData): Promise<string> {
  const wallet = await requireSessionRole("admin")
  const id = form.get("agent_id")
  if (!wallet || typeof id !== "string" || !id) return "Not authorized."

  const amount = form.get("daily_token_budget_usd")
  if (typeof amount !== "string" || (amount !== "" && !/^\d+(?:\.\d{1,2})?$/.test(amount))) {
    return "Enter a non-negative dollar amount with up to two decimal places."
  }
  const cents = amount === "" ? null : Math.round(Number(amount) * 100)
  if (cents !== null && cents > 2_147_483_647) return "That limit is too large."

  const result = await withTenant(wallet.id, tx => tx.agent.updateMany({
    where: { id, walletId: wallet.id },
    data: { dailyTokenBudgetUsd: cents },
  }))
  if (result.count !== 1) return "Not authorized."

  revalidatePath("/dashboard/agents")
  revalidatePath("/dashboard/team")
  revalidatePath("/dashboard/spend")
  revalidatePath(`/dashboard/spend/runs/${encodeURIComponent(id)}`)
  return cents === null ? "Using the wallet default." : `Saved $${(cents / 100).toFixed(2)} per day.`
}
