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
  if (!previous) return "First recorded run for this agent."
  const baseline = runTime(previous)
  if (latest.costUsd === null || previous.costUsd === null ||
      ![latest, previous].every(r => r.complete && r.settled > 0 && !r.denied)) {
    return "Comparison needs two consecutive runs with complete accounting, settled calls and no budget denials."
  }
  if ([latest.costUsd, previous.costUsd].some(value => value > 0 && value < 0.000001)) {
    return "A recorded cost is below the comparison precision."
  }
  // Compare at the same precision as the displayed receipts.
  const delta = Math.round(latest.costUsd * 1e6) - Math.round(previous.costUsd * 1e6)
  const change = delta === 0 ? "Same recorded cost as" :
    `${runCost(Math.abs(delta) / 1e6)} ${delta > 0 ? "more" : "less"} than`
  return `${change} the previous run on ${baseline} (${runCost(previous.costUsd)}).`
}
