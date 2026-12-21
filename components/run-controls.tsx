"use client"

import { useActionState } from "react"
import { setAgentActiveAction } from "@/app/dashboard/keys/actions"
import { saveModelLimit } from "@/app/dashboard/spend/runs/actions"

type Props = {
  walletId: string
  agentId: string
  agentName: string
  dailyTokenBudgetUsd: number | null
  isActive: boolean
  intent?: "pause" | "budget"
}

export function RunControls({ walletId, agentId, agentName, dailyTokenBudgetUsd, isActive, intent }: Props) {
  // A background refresh must not update the comparison behind an open edit.
  const [{ message, modelLimitCents }, save, saving] = useActionState(saveModelLimit, {
    message: "", modelLimitCents: dailyTokenBudgetUsd,
  })
  const [error, disable, stopping] = useActionState(async (_prev: string, form: FormData) => {
    if (intent !== "pause" && !window.confirm("Turn off this agent for all runs? This disables its key and revokes active execution tokens.")) return ""
    await setAgentActiveAction(form)
    // The refreshed page replaces the button when the agent is off.
    return "Could not turn off this agent. Check your access and try again."
  }, "")

  if (intent === "pause" && !isActive) {
    return <p className="g-panel sp-review" role="status">{agentName} is paused. You can turn it back on in Agents.</p>
  }

  return (
    <section className="g-panel sp-review">
      <h2 className="home-h2">
        {intent === "pause" ? `Pause ${agentName}?` : intent === "budget" ? `Adjust budget for ${agentName}` : "Agent controls"}
      </h2>
      <p className="pol-hint">
        {intent === "pause"
          ? "This disables the agent’s key and revokes active execution tokens for all runs. Calls already in progress may still finish."
          : "This daily limit applies to all model calls through the gateway for this agent. Leave it blank to use the wallet default."}
      </p>
      <div className="mt-3 flex flex-wrap items-end gap-3">
        {intent !== "pause" && <form action={save} className="flex flex-wrap items-end gap-2">
          <input type="hidden" name="wallet_id" value={walletId} />
          <input type="hidden" name="agent_id" value={agentId} />
          <input type="hidden" name="original_model_limit_cents" value={modelLimitCents ?? "inherit"} />
          <label className="grid gap-1 text-sm">
            Daily model limit (USD)
            <input className="g-input" name="daily_token_budget_usd" type="number" min="0" step="0.01"
              placeholder="Wallet default" disabled={saving}
              defaultValue={modelLimitCents === null ? "" : (modelLimitCents / 100).toFixed(2)} />
          </label>
          <button className="g-btn g-btn-primary g-btn-sm" disabled={saving || stopping}>
            {saving ? "Saving…" : "Save limit"}
          </button>
        </form>}
        {intent !== "budget" && (isActive ? (
          <form action={disable}>
            <input type="hidden" name="wallet_id" value={walletId} />
            <input type="hidden" name="agent_id" value={agentId} />
            <input type="hidden" name="active" value="false" />
            <button className="g-btn g-btn-quiet g-btn-sm seat-danger" disabled={saving || stopping}>
              {stopping ? "Pausing…" : intent === "pause" ? "Confirm pause" : "Turn off agent"}
            </button>
          </form>
        ) : <span role="status">Agent is off</span>)}
      </div>
      <p className="pol-hint" role="status">{isActive && error ? error : message}</p>
    </section>
  )
}
