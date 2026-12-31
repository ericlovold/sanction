"use client"

import { useActionState } from "react"
import { reportOutcome } from "./runs/report"

type Props = { walletId: string; agentId: string; runId: string; reported: boolean }

export function OutcomeForm({ walletId, agentId, runId, reported }: Props) {
  const [message, submit, saving] = useActionState(reportOutcome, "")
  return (
    <details className="basis-full text-sm">
      <summary className="home-link cursor-pointer">{reported ? "Update outcome" : "Report outcome"}</summary>
      <form action={submit} className="mt-3 flex flex-wrap items-end gap-3">
        <input type="hidden" name="wallet_id" value={walletId} />
        <input type="hidden" name="agent_id" value={agentId} />
        <input type="hidden" name="run_id" value={runId} />
        <label className="grid gap-1">
          Did the job accomplish its goal?
          <select className="g-input" name="status" required defaultValue="" disabled={saving}>
            <option value="" disabled>Choose a result</option>
            <option value="completed">Completed</option>
            <option value="partial">Partially completed</option>
            <option value="failed">Failed</option>
            <option value="unknown">Unknown</option>
          </select>
        </label>
        <button className="g-btn g-btn-primary g-btn-sm" disabled={saving}>{saving ? "Saving…" : "Save outcome"}</button>
        <p role="status">{message}</p>
      </form>
      <p className="pol-hint mt-2">Your latest wallet report takes precedence. Earlier reports and the launcher result are retained. Reporting leaves spend and policy unchanged.</p>
    </details>
  )
}
