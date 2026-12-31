import type { GatewayRun } from "@/lib/gatewayRuns"
import type { OutcomeStatus, RunOutcome } from "@/lib/runOutcome"

const outcomes: Record<OutcomeStatus, string> = {
  completed: "Completed", partial: "Partially completed", failed: "Failed", unknown: "Unknown",
}

const tone = {
  neutral: "text-[var(--d-ink-2)]", good: "text-[var(--d-action)]",
  attention: "text-[var(--d-wait)]", error: "text-[var(--d-deny)]",
}

function Signal({ title, value, detail, color }: {
  title: string; value: string; detail?: string; color: keyof typeof tone
}) {
  return (
    <div className="min-w-0">
      <dt className="text-xs font-medium text-[var(--d-ink-2)]">{title}</dt>
      <dd className={`mt-1 font-semibold tabular-nums ${tone[color]}`}>{value}</dd>
      {detail && <dd className="mt-0.5 text-xs text-[var(--d-ink-2)]">{detail}</dd>}
    </div>
  )
}

// Each reservation represents one gateway admission, including holds later released.
// Execution evidence covers the entire run, independent of the timeline page size.
export function RunSignals({ run, outcome }: { run: GatewayRun; outcome?: RunOutcome | null }) {
  const admitted = run.settled + run.released + run.pending + run.uncertain
  const authorization = [admitted && `${admitted} admitted`, run.denied && `${run.denied} denied`].filter(Boolean)
  const e = run.execution
  const responses = e ? [e.ok && `${e.ok} HTTP 2xx`, e.errors && `${e.errors} non-2xx`].filter(Boolean) : []
  const evidence = e ? [
    e.lastError && `Latest non-2xx · HTTP ${e.lastError}`,
    e.failed && `${e.failed} without headers`,
    e.attempted && `${e.attempted} attempted only`,
    e.unknown && `${e.unknown} unobserved`,
  ].filter(Boolean) : []
  return (
    <dl className="grid basis-full gap-3 rounded-xl bg-[var(--d-sunken)] px-4 py-3 text-sm sm:grid-cols-3">
      <Signal title="Authorization" value={authorization.join(" · ") || "Unknown"}
        detail={run.denied ? "Budget limit reached" : "Gateway budget check"}
        color={run.denied ? admitted ? "attention" : "error" : "neutral"} />
      <Signal title="Execution" value={responses.join(" · ") || (admitted ? "Response unconfirmed" : "No calls admitted")}
        detail={evidence.join(" · ") || (responses.length ? "Provider response headers" : undefined)}
        color={e?.errors ? "error" : e?.failed ? "attention" : "neutral"} />
      <Signal title="Outcome" value={outcome ? outcomes[outcome.status] : outcome === null ? "Unavailable" : "Unreported"}
        detail={outcome ? `Wallet report · ${outcome.recordedAt.toISOString().slice(0, 16).replace("T", " ")} UTC`
          : outcome === null ? undefined : "No job result reported"}
        color={outcome?.status === "failed" ? "error" : outcome?.status === "partial" ? "attention"
          : outcome?.status === "completed" ? "good" : "neutral"} />
    </dl>
  )
}
