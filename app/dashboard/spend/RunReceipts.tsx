import { getLauncherOutcomes, type LauncherOutcome } from "@/lib/launcherOutcome"
import Link from "next/link"
import { getRunOutcomes, type RunOutcome } from "@/lib/runOutcome"
import { OutcomeForm } from "./OutcomeForm"
import { RunSignals } from "./RunSignals"
import { getGatewayTimeline } from "@/lib/gatewayTimeline"
import { ExecutionTimeline } from "./ExecutionTimeline"
import { recentAgentControls } from "@/lib/agentControl"
import type { WalletRole } from "@/lib/roles"
import { getGatewayRuns, type GatewayRun } from "@/lib/gatewayRuns"
import { hasRole } from "@/lib/roles"
import { RunControls } from "@/components/run-controls"
import { comparable, modelChanges, runBaseline, compareRuns, runCost, runTime } from "@/lib/runReceiptView"

function ModelCosts({ run, previous }: { run: GatewayRun; previous?: GatewayRun }) {
  if (!run.models.length) return null
  const compare = previous && comparable(previous) && comparable(run)
  const count = (n: number | null) => n === null ? "unavailable" : n.toLocaleString("en-US")
  return (
    <details className="basis-full text-sm" open={!!previous}>
      <summary className="cursor-pointer font-semibold">Model usage{compare && " · previous → this run"}</summary>
      {modelChanges(run, previous).map(({ current, before }) => {
        const model = current ?? before!
        const metric = (field: "calls" | "tokensIn" | "tokensOut" | "cacheReadTokens" | "cacheWriteTokens") =>
          before && current ? `${count(before[field])} → ${count(current[field])}` : count(model[field])
        return (
          <div key={JSON.stringify([model.provider, model.model])} className="my-3 rounded-xl bg-[var(--d-sunken)] p-3">
            <div className="flex flex-wrap justify-between gap-2 font-semibold">
              <span className="break-all">{model.provider} · {model.model}</span>
              <span>{compare && `${runCost(before?.costUsd ?? 0)} → `}{runCost(current?.costUsd ?? 0)}</span>
            </div>
            {!current ? <p>Only used in the previous run.</p> : (
              <>
                {compare && !before && <p>New in this run.</p>}
                <p className="mt-1">{metric("calls")} calls · Input {metric("tokensIn")} · Output {metric("tokensOut")}</p>
                <p className="pol-hint">Included in input · Cache reads {metric("cacheReadTokens")} · Cache writes {metric("cacheWriteTokens")}</p>
              </>
            )}
          </div>
        )
      })}
    </details>
  )
}

function Receipt({ run, comparison, previous, href, outcome, launcher, reportFor }: {
  run: GatewayRun
  comparison?: string
  previous?: GatewayRun
  href?: string
  outcome?: RunOutcome | null
  launcher?: LauncherOutcome
  reportFor?: { walletId: string; agentId: string }
}) {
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
        {comparison && <p className="my-2">{comparison}</p>}
        <code className="break-all text-xs">Run ID {run.runId}</code>
        {href && <Link prefetch={false} className="home-link mt-2 block" href={href}>View timeline</Link>}
      </div>
      <div className="sp-brk-amt max-sm:order-first">
        {runCost(run.costUsd)}
        <span>{run.complete ? "Recorded cost" : "Incomplete accounting"}</span>
      </div>
      <RunSignals run={run} outcome={outcome} launcher={launcher} />
      {reportFor && outcome !== null && (
        <OutcomeForm key={run.runId} {...reportFor} runId={run.runId} reported={!!outcome} />
      )}
      <ModelCosts run={run} previous={previous} />
    </li>
  )
}

function ControlHistory({ events }: { events: Awaited<ReturnType<typeof recentAgentControls>> }) {
  if (!events.length) return null
  const rows = events.map(event => {
    const time = event.recordedAt.toISOString()
    const by = event.actorUserId ? `Dashboard user ${event.actorUserId}`
      : event.source === "api_key" ? "API · management key" : "Dashboard · management key"
    return (
      <li key={event.id} className="sp-brk-row flex-wrap">
        <div className="min-w-0">
          <strong>{event.active ? "Resume applied" : "Pause applied"}</strong>
          {!event.active && <span> · {event.tokensRevoked} execution {event.tokensRevoked === 1 ? "token" : "tokens"} revoked</span>}
          <p className="sp-brk-sub break-all">{by}</p>
          <code className="break-all text-xs">Receipt {event.id}</code>
        </div>
        <time dateTime={time} className="text-sm tabular-nums">{time.replace("T", " ").replace("Z", " UTC")}</time>
      </li>
    )
  })
  return (
    <section className="home-section">
      <h2 className="home-h2 mb-3">Agent pause and resume history</h2>
      <p className="pol-hint mb-3">
        These commands apply to all runs. A pause blocks new gateway calls.
        Calls already admitted can still finish.
      </p>
      <ol className="g-panel">{rows[0]}</ol>
      {rows.length > 1 && (
        <details className="mt-3 text-sm">
          <summary className="cursor-pointer font-semibold">Earlier commands · {rows.length - 1} shown</summary>
          <ol className="g-panel mt-2">{rows.slice(1)}</ol>
        </details>
      )}
    </section>
  )
}

export async function renderRunReceipts({
  walletId, walletName, agentId, agentName, agent, requested, view, intent,
}: {
  walletId: string
  walletName: string
  agentId: string
  agentName: string
  agent: { name: string; isActive: boolean; dailyTokenBudgetUsd: number | null } | null
  intent?: "pause" | "budget"
  requested?: string | string[]
  view: { id: string; role: WalletRole }
}) {
  const { runs, hasMore } = await getGatewayRuns(walletId, agentId, typeof requested === "string" ? requested : undefined)
  const index = requested === undefined ? 0 : runs.findIndex(run => run.runId === requested)
  const selected = runs[index]
  const history = runs.slice(index + 1)
  const previous = history.find(comparable)
  const baseline = selected && runBaseline(selected, history)
  const manage = view.id === walletId && hasRole(view.role, "admin")
  const runIds = runs.map(run => run.runId)
  const [reports, launcherReports, events, timeline] = await Promise.all([
    selected ? getRunOutcomes(walletId, agentId, runIds) : null,
    selected ? getLauncherOutcomes(walletId, agentId, runIds) : null,
    agent && manage && (selected || requested === undefined) ? recentAgentControls(walletId, agentId) : [],
    selected ? getGatewayTimeline(walletId, agentId, selected.runId) : null,
  ])
  const outcomeFor = (run: GatewayRun) => reports === null ? null : reports.get(run.runId)
  const controls = agent && manage ? (
    <RunControls key={`${walletId}:${agentId}:${intent ?? ""}`} walletId={walletId} agentId={agentId} agentName={agent.name}
      dailyTokenBudgetUsd={agent.dailyTokenBudgetUsd} isActive={agent.isActive} intent={intent} />
  ) : intent ? (
    <p role="status" className="g-panel sp-review">
      {agent ? "Only a wallet owner or admin can change this agent." : "This agent is no longer in this wallet. Its receipt is read-only."}
    </p>
  ) : null
  return (
    <div className="home sp-page">
      <Link className="home-link" href="/dashboard/spend">← Spend &amp; budgets</Link>
      <header className="home-head mt-5">
        <div>
          <h1 className="home-title">Run receipts</h1>
          <p className="home-sub">{agentName} · {walletName}</p>
        </div>
        {agent && (
          <Link className="g-btn g-btn-quiet" href={`/dashboard/agents#seat-${encodeURIComponent(agentId)}`}>
            View agent
          </Link>
        )}
      </header>
      {agent && requested !== undefined && (
        <Link className="home-link" href={`/dashboard/spend/runs/${encodeURIComponent(agentId)}`}>View recent runs</Link>
      )}
      {selected ? (
        <>
          {intent && controls}
          <section className="home-section">
            <h2 className="home-h2 mb-3">{requested === undefined ? "Latest run" : "Selected run"}</h2>
            {baseline && (
              <p className="mb-3 text-sm">
                {baseline.unusual && <strong className="text-[var(--d-wait)]">Unusual cost · At least twice the median. </strong>}
                Agent median {runCost(baseline.median)} across {baseline.count} prior runs with settled calls, complete accounting and no budget denials.
              </p>
            )}
            <ul className="g-panel">
              <Receipt run={selected} previous={previous} comparison={compareRuns(selected, previous)}
                outcome={outcomeFor(selected)} launcher={launcherReports?.get(selected.runId)} reportFor={agent && manage ? { walletId, agentId } : undefined} />
            </ul>
            <p className="pol-hint mt-3">
              Times show the first gateway record for each run ID. Costs include recorded model usage only.
              More calls can arrive after settlement. Check the job output before reporting an outcome.
            </p>
          </section>
          {!intent && controls}
          {timeline && <ExecutionTimeline {...timeline} />}
          <ControlHistory events={events} />
          {history.length > 0 && (
            <section className="home-section">
              <h2 className="home-h2 mb-3">Earlier runs {hasMore && requested === undefined && <span>Showing the latest {runs.length} runs in total</span>}</h2>
              <ul className="g-panel">{history.map(run => (
                <Receipt key={run.runId} run={run} outcome={outcomeFor(run)} launcher={launcherReports?.get(run.runId)} href={agent
                  ? `/dashboard/spend/runs/${encodeURIComponent(agentId)}?run=${encodeURIComponent(run.runId)}`
                  : undefined} />
              ))}</ul>
            </section>
          )}
        </>
      ) : requested !== undefined ? (
        <section className="g-panel sp-review">
          <h2 className="home-h2">Run unavailable</h2>
          <p className="pol-hint">
            This run wasn’t found for this agent.

          </p>
        </section>
      ) : (
        <>
          <section className="g-panel sp-review">
            <h2 className="home-h2">No tagged gateway runs yet</h2>
            <p className="pol-hint">Set <code>x-sanction-run-id</code> to a new lowercase UUIDv4 for each job. Reuse it across that job’s gateway calls. Untagged usage stays in Spend.</p>
          </section>
          <ControlHistory events={events} />
        </>
      )}
    </div>
  )
}
