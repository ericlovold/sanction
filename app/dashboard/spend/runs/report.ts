"use server"

import { revalidatePath } from "next/cache"
import { getSessionMember } from "@/lib/session"
import { hasRole } from "@/lib/roles"
import { isRunId } from "@/lib/runId"
import { isOutcomeStatus, recordRunOutcome } from "@/lib/runOutcome"

export async function reportOutcome(_previous: string, form: FormData): Promise<string> {
  const member = await getSessionMember()
  if (!member || !hasRole(member.role, "admin") || form.get("wallet_id") !== member.wallet.id) {
    return "Check your wallet and admin access before reporting."
  }
  const agentId = form.get("agent_id")
  const runId = form.get("run_id")
  const status = form.get("status")
  if (typeof agentId !== "string" || !agentId || typeof runId !== "string" || !isRunId(runId) || !isOutcomeStatus(status)) {
    return "Choose an outcome for a valid run."
  }
  let saved: boolean
  try {
    saved = await recordRunOutcome({
      walletId: member.wallet.id, agentId, runId, status,
      actorUserId: member.actor.type === "user" ? member.actor.userId : null,
    })
  } catch {
    return "Could not confirm the save. Reload this receipt before trying again."
  }
  if (!saved) return "Run unavailable. Reload this receipt and try again."
  revalidatePath("/dashboard/spend/runs/[agentId]", "page")
  revalidatePath("/dashboard/spend/alerts/[alertId]", "page")
  return "Outcome recorded."
}
