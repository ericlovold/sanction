import type { GatewayCall } from "@/lib/gatewayTimeline"

function Stage({ at, label }: { at: Date; label: string }) {
  const iso = at.toISOString()
  return (
    <li className="relative flex flex-col items-baseline justify-between gap-x-4 sm:flex-row sm:flex-wrap border-l border-[var(--d-line)] pb-2 pl-4 last:border-transparent last:pb-0">
      <span className="absolute -left-1 top-1.5 size-2 rounded-full bg-current" aria-hidden="true" />
      <span>{label}</span>
      <time className="font-mono text-xs tabular-nums" dateTime={iso}>{iso.slice(0, -1).replace("T", " ")}</time>
    </li>
  )
}

function ProviderReports({ call }: { call: GatewayCall }) {
  const reports = call.acknowledgements
  if (!reports?.length) return null
  const terminal = new Set(reports.map(r => r.kind).filter(k => k !== "accepted"))
  const note = terminal.size > 1
    ? "Conflicting outcomes. The final result is unknown."
    : call.moreReports ? "Earlier reports are hidden. The final result is unconfirmed."
    : !terminal.size ? "Acceptance alone leaves the final result unknown." : null
  return (
    <section className="mt-4 border-t border-[var(--d-line)] pt-3">
      <h3 className="font-semibold">Provider reports · Synthetic test</h3>
      <p className="mt-1 break-all font-mono text-xs">{reports[0].source} · Reference {reports[0].externalRef}</p>
      <p className="pol-hint mt-2">
        {call.moreReports && `Latest ${reports.length} reports. `}Most recently observed first. The clocks may differ.
      </p>
      {note && <p className="mt-2 font-medium">{note}</p>}
      <ol className="divide-y divide-current/10">
        {reports.map(report => (
          <li key={report.eventId} className="py-3 last:pb-0">
            <strong className="capitalize">{report.kind}</strong>
            <p className="mb-2 break-all font-mono text-xs">Event {report.eventId}</p>
            <ul className="ml-1">
              <Stage at={report.sourceAt} label="Provider time" />
              <Stage at={report.observedAt} label="Observed by Sanction" />
            </ul>
          </li>
        ))}
      </ol>
    </section>
  )
}

function Call({ call, expand }: { call: GatewayCall; expand: boolean }) {
  const denied = call.status === "denied"
  const released = call.status === "released"
  const accounted = released || call.status === "settled"
  const label = denied ? "Budget denied" : released ? "Hold released" : call.status === "settled"
    ? "Usage settled" : call.failedAt ? "Response unavailable" : call.status === "uncertain" ? "Partial usage" : "Pending"
  return (
    <details open={expand} className="px-5 py-4 text-sm">
      <summary className="cursor-pointer font-semibold">
        <span className="wrap-anywhere">{call.provider} · {call.model}</span>
        <span className="ml-2 font-normal">— {label}</span>
      </summary>
      <p className="mt-1 break-all font-mono text-xs">{denied ? "Decision" : "Call"} {call.id}</p>
      <ol className="mt-4 ml-1">
        <Stage at={call.createdAt} label={denied ? "Budget denied before dispatch" : "Budget reserved"} />
        {call.attemptedAt && <Stage at={call.attemptedAt} label="Dispatch attempted" />}
        {call.responseAt && <Stage at={call.responseAt} label={`Response headers received · HTTP ${call.httpStatus}`} />}
        {call.failedAt && <Stage at={call.failedAt} label="No response headers received" />}
        {accounted && call.settledAt && <Stage at={call.settledAt} label={label} />}
      </ol>
      {!denied && !call.attemptedAt && <p className="pol-hint mt-2">Dispatch timing unavailable for this call.</p>}
      {call.failedAt && <p className="pol-hint mt-2">{call.acknowledgements?.length
        ? "The gateway received no headers. The provider reported separately."
        : "The provider may have received the request. Its outcome is unknown."}</p>}
      {!denied && !accounted && !call.failedAt && (
        <p className="pol-hint mt-2">Final usage is unconfirmed. The reservation may still count against the budget.</p>
      )}
      <ProviderReports call={call} />
    </details>
  )
}

export function ExecutionTimeline({ calls, hasMore }: { calls: GatewayCall[]; hasMore: boolean }) {
  if (!calls.length) return null
  return (
    <section className="home-section">
      <h2 className="home-h2 mb-2">Execution timeline</h2>
      <p className="pol-hint mb-3">
        {hasMore ? `Latest ${calls.length} calls and decisions. ` : ""}Newest first. Times in UTC.
        A provider response alone doesn’t confirm the job finished.
      </p>
      <div className="g-panel divide-y divide-current/10">
        {calls.map((call, index) => <Call key={call.id} call={call} expand={index === 0} />)}
      </div>
    </section>
  )
}
