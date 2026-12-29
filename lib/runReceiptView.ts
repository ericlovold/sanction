import type { GatewayRun } from "./gatewayRuns"

const timestamp = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC", dateStyle: "medium", timeStyle: "medium",
})

export function runTime(run: GatewayRun) {
  return timestamp.format(run.startedAt) + " UTC"
}

export function runCost(value: number | null) {
  if (value === null) return "Unknown"
  if (value > 0 && value < 0.000001) return "<$0.000001"
  return "$" + value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 })
}

export function compareRuns(latest: GatewayRun, previous?: GatewayRun) {
  if (!previous) return "No comparable earlier run in this history."
  const baseline = runTime(previous)
  if (!comparable(latest) || !comparable(previous)) {
    return "Comparison needs two runs with complete accounting, settled calls and no budget denials."
  }
  if ([latest.costUsd, previous.costUsd].some(value => value > 0 && value < 0.000001)) {
    return "A recorded cost is below the comparison precision."
  }
  // Compare at the same precision as the displayed receipts.
  const delta = Math.round(latest.costUsd * 1e6) - Math.round(previous.costUsd * 1e6)
  const change = delta === 0 ? "Same recorded cost as" :
    `${runCost(Math.abs(delta) / 1e6)} ${delta > 0 ? "more" : "less"} than`
  return `${change} the previous comparable run on ${baseline} (${runCost(previous.costUsd)}).`
}

export function comparable(run: GatewayRun): run is GatewayRun & { costUsd: number } {
  return run.complete && run.costUsd !== null && run.settled > 0 && run.denied === 0
}

// An agent can serve several jobs. This is an agent comparison, never a job identity.
export function runBaseline(latest: GatewayRun, history: GatewayRun[]) {
  if (!comparable(latest)) return null
  const values = history.filter(comparable).slice(0, 7).map(r => r.costUsd).sort((a, b) => a - b)
  const count = values.length
  if (count < 3) return null
  const mid = Math.floor(count / 2)
  // Match the alert snapshot precision. Sum the middle two values so a
  // half-nanodollar median stays exact when computing the double threshold.
  const threshold = Math.round(values[mid] * 1e9) + Math.round(values[count - 1 - mid] * 1e9)
  return { count, median: threshold / 2e9, unusual: threshold > 0 && Math.round(latest.costUsd * 1e9) >= threshold }
}

export function modelChanges(run: GatewayRun, previous?: GatewayRun) {
  const compare = previous && comparable(previous) && comparable(run)
  const key = (m: GatewayRun["models"][number]) => JSON.stringify([m.provider, m.model])
  const prior = new Map((compare ? previous.models : []).map(m => [key(m), m]))
  const rows = run.models.map(current => {
    const before = prior.get(key(current))
    prior.delete(key(current))
    return { current, before }
  })
  return [...rows, ...Array.from(prior.values(), before => ({ current: undefined, before }))]
}
