import Link from "next/link"
import { notFound } from "next/navigation"
import { db } from "@/lib/db"
import { getGatewayRuns, type GatewayRun } from "@/lib/gatewayRuns"
import { hasRole } from "@/lib/roles"
import { compareRuns, runCost, runTime } from "@/lib/runReceiptView"
import { getViewWallet } from "@/lib/session"
import { subtreeWalletIds } from "@/lib/walletSubtree"

export const metadata = { title: "Gateway run receipts — Sanction" }

function Receipt({ run, comparison }: { run: GatewayRun; comparison?: string }) {
  return (
    <li className="sp-brk-row flex-wrap">
      <div className="sp-brk-main" style={{ minWidth: "min(100%, 300px)" }}>
        <h3 className="sp-brk-name">{runTime(run)}</h3>
        <p className="sp-brk-sub">
          {run.settled} settled
          {run.pending > 0 && ` · ${run.pending} pending`}
          {run.uncertain > 0 && ` · ${run.uncertain} uncertain`}
          {run.released > 0 && ` · ${run.released} released`}
        </p>
        {run.denied > 0 && <strong>{run.denied} budget {run.denied === 1 ? "denial" : "denials"}</strong>}
        {comparison && <p className="my-2">{comparison}</p>}
        <code className="break-all text-xs">Run ID {run.runId}</code>
      </div>
      <div className="sp-brk-amt max-sm:order-first">
        {runCost(run.costUsd)}
        <span>{run.complete ? "Recorded cost" : "Incomplete accounting"}</span>
      </div>
    </li>
  )
}

export default async function RunReceipts({ params }: { params: Promise<{ agentId: string }> }) {
  const view = await getViewWallet()
  if (!view?.isSession) notFound()
  const { agentId } = await params
  const { ids } = await subtreeWalletIds(view.id)
  const agent = await db.agent.findFirst({
    where: { id: agentId, walletId: { in: ids } },
    select: { name: true, walletId: true, wallet: { select: { name: true } } },
  })
  if (!agent) notFound()
  const { runs, hasMore } = await getGatewayRuns(agent.walletId, agentId)
  const [latest, ...history] = runs
  return (
    <div className="home sp-page">
      <Link className="home-link" href="/dashboard/spend">← Spend &amp; budgets</Link>
      <header className="home-head mt-5">
        <div>
          <h1 className="home-title">Run receipts</h1>
          <p className="home-sub">{agent.name} · {agent.wallet.name}</p>
        </div>
        <Link className="g-btn g-btn-quiet" href={`/dashboard/agents#seat-${encodeURIComponent(agentId)}`}>
          {hasRole(view.role, "admin") ? "Review agent limits" : "View agent"}
        </Link>
      </header>
      {latest ? (
        <>
          <section className="home-section">
            <h2 className="home-h2 mb-3">Latest run</h2>
            <ul className="g-panel"><Receipt run={latest} comparison={compareRuns(latest, history[0])} /></ul>
            <p className="pol-hint mt-3">
              Times show the first gateway record for each run ID. Costs include recorded model usage only.
              More calls can arrive even after all existing calls settle. Job completion is tracked by the launcher.
            </p>
          </section>
          {history.length > 0 && (
            <section className="home-section">
              <h2 className="home-h2 mb-3">Earlier runs {hasMore && <span>Showing the latest {runs.length} runs in total</span>}</h2>
              <ul className="g-panel">{history.map(run => <Receipt key={run.runId} run={run} />)}</ul>
            </section>
          )}
        </>
      ) : (
        <section className="g-panel sp-review">
          <h2 className="home-h2">No tagged gateway runs yet</h2>
          <p className="pol-hint">Set <code>x-sanction-run-id</code> to a new lowercase UUIDv4 for each job. Reuse it across that job’s gateway calls. Untagged usage stays in Spend.</p>
        </section>
      )}
    </div>
  )
}
