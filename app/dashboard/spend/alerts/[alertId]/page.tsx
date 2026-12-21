import { notFound } from "next/navigation"
import { db } from "@/lib/db"
import { withTenant } from "@/lib/rls"
import { isRunId } from "@/lib/runId"
import { getViewWallet } from "@/lib/session"
import { renderRunReceipts } from "../../RunReceipts"

export const metadata = { title: "Gateway run alert — Sanction" }

export default async function AlertReceipt({ params }: { params: Promise<{ alertId: string }> }) {
  const view = await getViewWallet()
  if (!view?.isSession) notFound()
  const { alertId } = await params
  const alert = await withTenant(view.id, tx => tx.usageAlert.findFirst({
    where: { walletId: view.id, id: alertId, rule: "gateway_run_spike" },
    select: { subjectKey: true, evidence: true },
  }))
  const data = alert?.evidence
  if (!alert || !data || typeof data !== "object" || Array.isArray(data) ||
      typeof data.runId !== "string" || !isRunId(data.runId) ||
      typeof data.agentName !== "string" || typeof data.count !== "number") notFound()

  // The alert fixes the receipt's wallet. Current ownership only gates agent actions.
  const agentId = alert.subjectKey
  const agent = await db.agent.findFirst({
    where: { id: agentId, walletId: view.id },
    select: { isActive: true, dailyTokenBudgetUsd: true },
  })
  return renderRunReceipts({
    view, agentId, agent, walletId: view.id, walletName: view.name,
    agentName: data.agentName, requested: data.runId,
  })
}
