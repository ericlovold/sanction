"use server"

import { revalidatePath } from "next/cache"
import { db } from "@/lib/db"
import { withTenant } from "@/lib/rls"
import { generateApiKey, generateManagementKey } from "@/lib/apiKey"
import { hasRole } from "@/lib/roles"
import { recordAgentControl } from "@/lib/agentControl"
import { getSessionMember, requireSessionRole, setSession } from "@/lib/session"
import { revokeActiveExecutionTokens } from "@/lib/executionTokens"
import { originalModelLimit, limitConflict } from "@/lib/modelLimit"
import { parseEndOfDay } from "@/lib/dateInput"

// Resolve an agent only if it belongs to the logged-in wallet. Session-gated —
// same management-plane trust model as the REST endpoints (x-mgmt-key).
async function ownedAgent(agentId: string) {
  const wallet = await requireSessionRole("admin")
  if (!wallet) return null
  const agent = await db.agent.findUnique({ where: { id: agentId } })
  if (!agent || agent.walletId !== wallet.id) return null
  return { wallet, agent }
}

export type RotateState = { ok: boolean; error: string; agentId?: string; newKey?: string }

// Rotate an agent's API key: mints a fresh pxy_ key, overwrites the stored hash
// (the old key stops working immediately), and returns the new key once.
export async function rotateKeyAction(_prev: RotateState, form: FormData): Promise<RotateState> {
  const agentId = String(form.get("agent_id") ?? "")
  const owned = await ownedAgent(agentId)
  if (!owned) return { ok: false, error: "Not authorized." }
  const holderRaw = String(form.get("holder") ?? "").trim()
  const changeHolder = String(form.get("change_holder") ?? "") === "true"

  const key = generateApiKey()
  // Ownership is part of the write: an agent moved out of this wallet since the
  // check above matches nothing, and the new key is never shown.
  const rotated = await withTenant(owned.wallet.id, async (tx) => {
    const res = await tx.agent.updateMany({
      where: { id: agentId, walletId: owned.wallet.id },
      data: {
        apiKeyHash: key.hash,
        apiKeyPrefix: key.prefix,
        ...(changeHolder ? { holder: holderRaw ? holderRaw.slice(0, 120) : null } : {}),
      },
    })
    if (res.count !== 1) return false
    await revokeActiveExecutionTokens({ agentId }, tx)
    return true
  })
  if (!rotated) return { ok: false, error: "Not authorized." }
  revalidatePath("/dashboard/agents")
  revalidatePath("/dashboard/team")
  return { ok: true, error: "", agentId, newKey: key.raw }
}

export type MgmtKeyState = { ok: boolean; error: string; newKey?: string }

// Reset the wallet's MASTER management key (sk_ — the admin key that gates agent
// creation, policy, vault, and the whole management plane). Session-gated: the
// logged-in owner is proven by the session, so no old key is required — this is
// exactly the "I lost my admin key" recovery a user must be able to self-serve.
// The old key stops working the instant the new hash is stored; we re-set the
// session to the new key so the current login survives the rotation. Shown once.
// Owner-only: an sk_ session resolves to role "owner", so letting an admin mint
// one would be an admin→owner escalation.
export async function resetManagementKeyAction(_prev: MgmtKeyState, _form: FormData): Promise<MgmtKeyState> {
  const wallet = await requireSessionRole("owner")
  if (!wallet) return { ok: false, error: "Only the wallet owner can reset the management key." }

  const key = generateManagementKey()
  await db.wallet.update({
    where: { id: wallet.id },
    data: { mgmtKeyHash: key.hash, mgmtKeyPrefix: key.prefix },
  })
  // Keep this browser logged in after the rotation (the legacy session cookie
  // holds the raw key; Better Auth sessions are unaffected but this is harmless).
  await setSession(key.raw)

  revalidatePath("/dashboard/team")
  return { ok: true, error: "", newKey: key.raw }
}

// Revoke (active=false) or reactivate (active=true) an agent's key. Form-action
// shaped (reads agent_id + active from the form) so it binds directly to a form.
export async function setAgentActiveAction(form: FormData): Promise<void> {
  const agentId = String(form.get("agent_id") ?? "")
  const value = form.get("active")
  if (!agentId || (value !== "true" && value !== "false")) return
  const active = value === "true"
  const member = await getSessionMember()
  if (!member || !hasRole(member.role, "admin") || form.get("wallet_id") !== member.wallet.id) return
  const { wallet, actor } = member
  await withTenant(wallet.id, async (tx) => {
    const res = await tx.agent.updateMany({ where: { id: agentId, walletId: wallet.id }, data: { isActive: active } })
    if (res.count !== 1) return
    await recordAgentControl(tx, wallet.id, agentId, active, actor.type === "user"
      ? { source: "dashboard_user", actorUserId: actor.userId }
      : { source: "dashboard_key" })
  })
  revalidatePath("/dashboard/spend/runs/[agentId]", "page")
  revalidatePath("/dashboard/spend/alerts/[alertId]", "page")
  revalidatePath("/dashboard/agents")
  revalidatePath("/dashboard/team")
}

// Empty string = inherit the wallet policy (null); a number = a per-agent
// override in dollars, stored as cents. Anything else is malformed (undefined)
// — never read as "inherit", which would silently remove the cap.
function toCentsOrNull(v: FormDataEntryValue | null): number | null | undefined {
  const s = String(v ?? "").trim()
  if (s === "") return null
  const n = Number(s)
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : undefined
}

export type LimitsState = { ok: boolean; error: string; modelLimitCents: number | null }

// Set per-agent budget overrides + clearance level from the inline editor.
export async function updateLimitsAction(_prev: LimitsState, form: FormData): Promise<LimitsState> {
  const agentId = String(form.get("agent_id") ?? "")
  const wallet = await requireSessionRole("admin")
  const fail = (error: string) => ({ ok: false, error, modelLimitCents: _prev.modelLimitCents })
  if (!wallet) return fail("Not authorized.")
  const expected = originalModelLimit(form)
  if (expected === undefined || !form.has("daily_token_budget_usd")) return fail(limitConflict)

  // Seat fields: empty string clears (holder removed / no auto-expiry).
  const holderRaw = String(form.get("holder") ?? "").trim()
  const expiresAt = parseEndOfDay(String(form.get("expires_at") ?? "").trim())
  if (expiresAt === undefined) return fail("Expiry must be a valid date (YYYY-MM-DD).")

  const budgets = {
    dailyTokenBudgetUsd: toCentsOrNull(form.get("daily_token_budget_usd")),
    dailySpendBudgetUsd: toCentsOrNull(form.get("daily_spend_budget_usd")),
    perTransactionMaxUsd: toCentsOrNull(form.get("per_transaction_max_usd")),
    escalateOverUsd: toCentsOrNull(form.get("escalate_over_usd")),
  }
  if (budgets.dailyTokenBudgetUsd === undefined || Object.values(budgets).some((v) => v === undefined)) {
    return fail("Budgets must be blank (inherit) or a non-negative dollar amount.")
  }

  // Guard the entire edit, including the clearance write, with one comparison.
  const saved = await withTenant(wallet.id, async tx => {
    const result = await tx.agent.updateMany({
      where: { id: agentId, walletId: wallet.id, dailyTokenBudgetUsd: expected },
      data: {
        ...budgets,
        holder: holderRaw ? holderRaw.slice(0, 120) : null,
        expiresAt,
      },
    })
    if (result.count !== 1) return false

    const clearance = Number(form.get("clearance") ?? "")
    if (Number.isInteger(clearance) && clearance >= 1 && clearance <= 5) {
      await tx.agentClearance.upsert({
        where: { agentId },
        update: { level: clearance },
        create: { walletId: wallet.id, agentId, level: clearance },
      })
    }
    return true
  })
  if (!saved) return fail(limitConflict)

  revalidatePath("/dashboard/agents")
  revalidatePath("/dashboard/team")
  revalidatePath("/dashboard/spend")
  revalidatePath(`/dashboard/spend/runs/${encodeURIComponent(agentId)}`)
  return { ok: true, error: "", modelLimitCents: budgets.dailyTokenBudgetUsd }
}
