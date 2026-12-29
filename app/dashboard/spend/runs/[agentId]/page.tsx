import { notFound } from "next/navigation"
import { db } from "@/lib/db"
import { getViewWallet } from "@/lib/session"
import { subtreeWalletIds } from "@/lib/walletSubtree"
import { renderRunReceipts } from "../../RunReceipts"

export const metadata = { title: "Gateway run receipts — Sanction" }

export default async function RunReceipts({ params, searchParams }: {
  params: Promise<{ agentId: string }>
  searchParams: Promise<{ run?: string | string[] }>
}) {
  const view = await getViewWallet()
  if (!view?.isSession) notFound()
  const { agentId } = await params
  const { ids } = await subtreeWalletIds(view.id)
  const agent = await db.agent.findFirst({
    where: { id: agentId, walletId: { in: ids } },
    select: { isActive: true, dailyTokenBudgetUsd: true, name: true, walletId: true, wallet: { select: { name: true } } },
  })
  if (!agent) notFound()
  const { run: requested } = await searchParams
  return renderRunReceipts({
    agentId, agent, requested, view,
    walletId: agent.walletId, walletName: agent.wallet.name, agentName: agent.name,
  })
}
