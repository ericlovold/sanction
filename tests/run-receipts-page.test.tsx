import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, expect, it, vi } from "vitest"
import AlertReceipt from "@/app/dashboard/spend/alerts/[alertId]/page"
import RunReceipts from "@/app/dashboard/spend/runs/[agentId]/page"

const launcher = vi.hoisted(() => vi.fn())
vi.mock("@/lib/launcherOutcome", () => ({ getLauncherOutcomes: launcher }))
const reports = vi.hoisted(() => vi.fn())
vi.mock("@/lib/runOutcome", () => ({ getRunOutcomes: reports }))
const { session, findAlert, findAgent, getRuns, getControls, timeline, runId } = vi.hoisted(() => ({
  session: vi.fn(), findAlert: vi.fn(), findAgent: vi.fn(), getRuns: vi.fn(), getControls: vi.fn(), timeline: vi.fn(),
  runId: "12345678-1234-4123-8123-123456789abc",
}))
vi.mock("@/lib/session", () => ({ getViewWallet: session }))
vi.mock("@/lib/walletSubtree", () => ({ subtreeWalletIds: async () => ({ ids: ["w"] }) }))
vi.mock("@/lib/db", () => ({ db: { agent: { findFirst: findAgent } } }))
vi.mock("@/lib/rls", () => ({
  withTenant: (id: string, fn: (tx: unknown) => unknown) => {
    expect(id).toBe("w")
    return fn({ $queryRaw: async () => [{ ready: false }], agentControlReceipt: { findMany: getControls }, usageAlert: { findFirst: findAlert } })
  },
}))
vi.mock("@/components/run-controls", () => ({ RunControls: ({ intent }: { intent?: string }) => <div>Manage agent {intent}</div> }))
vi.mock("@/lib/gatewayTimeline", () => ({ getGatewayTimeline: timeline }))
vi.mock("@/lib/gatewayRuns", () => ({ getGatewayRuns: getRuns }))

beforeEach(() => {
  vi.clearAllMocks()
  reports.mockResolvedValue(new Map())
  launcher.mockResolvedValue(new Map())
  getControls.mockResolvedValue([])
  timeline.mockResolvedValue({ calls: [], hasMore: false })
  session.mockResolvedValue({ id: "w", name: "Team", isSession: true, role: "admin" })
  findAgent.mockResolvedValue({ name: "Indexer", walletId: "w", wallet: { name: "Team" } })
  findAlert.mockResolvedValue({ subjectKey: "a", evidence: { runId, agentName: "Original", count: 3 } })
  getRuns.mockImplementation(async (_wallet, _agent, requested) => ({
    hasMore: true,
    runs: [100, 10, 3, 2, 1].map((costUsd, i) => ({
      runId: requested === runId && i === 1 ? runId : "run-" + i, startedAt: new Date(Date.UTC(2026, 1, 10 - i)), costUsd, models: [],
      settled: 1, denied: 0, pending: 0, uncertain: 0, released: 0, complete: true,
    })),
  }))
})

async function render(run?: string | string[]) {
  return renderToStaticMarkup(await RunReceipts({
    params: Promise.resolve({ agentId: "a" }), searchParams: Promise.resolve({ run }),
  }))
}

it("compares a selected run only with its predecessors and keeps admin controls", async () => {
  const html = await render("run-1")
  expect(html).toContain("Selected run")
  expect(html).toContain("Run ID run-1")
  expect(html).not.toContain("Run ID run-0")
  expect(html).toContain("Agent median $2.00 across 3 prior runs")
  expect(html).toContain("$7.00 more than the previous comparable run")
  expect(html).toContain("Manage agent")
  expect(html).toContain('href="/dashboard/spend/runs/a"')
})

it("shows the latest run and all recent history without a selection", async () => {
  const html = await render()
  expect(html).toContain("Latest run")
  expect(html).toContain("Run ID run-0")
  expect(html).toContain("Run ID run-4")
  expect(html).toContain("Manage agent")
})

it("never silently substitutes the latest run for stale or ambiguous links", async () => {
  for (const requested of ["missing", "", ["run-0", "run-1"]]) {
    const html = await render(requested)
    expect(html).toContain("Run unavailable")
    expect(html).toContain("This run wasn’t found for this agent")
    expect(html).not.toContain("Run ID")
    expect(timeline).not.toHaveBeenCalled()
  }
})

async function renderAlert(action?: string | string[]) {
  return renderToStaticMarkup(await AlertReceipt({ params: Promise.resolve({ alertId: "alert" }), searchParams: Promise.resolve({ action }) }))
}

it("keeps the receipt in the alert wallet after the agent moves", async () => {
  findAgent.mockResolvedValueOnce(null)
  const html = await renderAlert("pause")
  expect(findAlert).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: "alert", walletId: "w", rule: "gateway_run_spike" },
  }))
  expect(findAgent).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "a", walletId: "w" } }))
  expect(getRuns).toHaveBeenCalledWith("w", "a", runId)
  expect(html).toContain("Original · Team")
  expect(html).toContain("Run ID " + runId)
  expect(html).not.toContain("View agent")
  expect(html).not.toContain("View recent runs")
  expect(html).not.toContain("Manage agent")
})

it.each(["pause", "budget"])("shows the %s alert receipt without controls for a viewer", async intent => {
  session.mockResolvedValueOnce({ id: "w", name: "Team", isSession: true, role: "viewer" })
  const html = await renderAlert(intent)
  expect(html).toContain("Only a wallet owner or admin can change this agent.")
  expect(html).toContain("Run ID " + runId)
  expect(html).toContain("View agent")
  expect(html).not.toContain("Manage agent")
})

it("rejects unknown or malformed alerts before reading agent history", async () => {
  for (const alert of [null, { subjectKey: "a", evidence: { runId: "invalid", agentName: "X", count: 3 } }]) {
    findAlert.mockResolvedValueOnce(alert)
    await expect(renderAlert()).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404")
  }
  expect(findAgent).not.toHaveBeenCalled()
  expect(getRuns).not.toHaveBeenCalled()
})

it("never reads alerts for a demo session", async () => {
  session.mockResolvedValueOnce({ id: "w", isSession: false })
  await expect(renderAlert("pause")).rejects.toMatchObject({
    digest: expect.stringContaining("/login?next=%2Fdashboard%2Fspend%2Falerts%2Falert%3Faction%3Dpause"),
  })
  expect(findAlert).not.toHaveBeenCalled()
})

it("keeps latest and selected receipts read-only for viewers", async () => {
  session.mockResolvedValue({ id: "w", name: "Team", isSession: true, role: "viewer" })
  for (const requested of [undefined, "run-1"]) {
    const html = await render(requested)
    expect(html).toContain("Run ID " + (requested ?? "run-0"))
    expect(html).not.toContain("Manage agent")
    expect(getControls).not.toHaveBeenCalled()
  }
})

it.each(["budget", "pause"])("prioritizes only the requested %s control for an admin", async intent => {
  const html = await renderAlert(intent)
  expect(html).toContain("Manage agent " + intent)
  expect(html.indexOf("Manage agent")).toBeLessThan(html.indexOf("Selected run"))
  expect(html.match(/Manage agent/g)).toHaveLength(1)
})

it("does not select a form for ambiguous or unknown Slack links", async () => {
  for (const action of [["pause", "budget"], "resume"]) {
    const html = await renderAlert(action)
    expect(html.indexOf("Manage agent")).toBeGreaterThan(html.indexOf("Selected run"))
  }
})

it("keeps pause history agent-wide on the Slack alert and on agents without tagged runs", async () => {
  const recordedAt = new Date("2026-12-10T10:21:00.042Z")
  getControls.mockResolvedValue([
    { id: "r2", recordedAt, active: true, actorUserId: "user-2", source: "dashboard_user", tokensRevoked: 0 },
    { id: "r1", recordedAt, active: false, source: "api_key", tokensRevoked: 1 },
  ])
  const html = await renderAlert("pause")
  expect(getControls).toHaveBeenCalledWith(expect.objectContaining({
    where: { walletId: "w", agentId: "a" }, orderBy: { ordinal: "desc" }, take: 10,
  }))
  expect(html).toContain("Dashboard user user-2")
  expect(html).toContain("API · management key")
  expect(html).toContain("1 execution token revoked")
  expect(html).toContain("2026-12-10 10:21:00.042 UTC")
  expect(html).toContain("Calls already admitted can still finish")
  expect(html.indexOf("Resume applied")).toBeLessThan(html.indexOf("Pause applied"))
  getRuns.mockResolvedValueOnce({ runs: [], hasMore: false })
  expect(await render()).toContain("Receipt r1")
})

it("does not load another wallet's control history from a parent view", async () => {
  findAgent.mockResolvedValueOnce({ name: "Seat", walletId: "child", wallet: { name: "Child" } })
  await render()
  expect(getControls).not.toHaveBeenCalled()
})

it("still renders a preview receipt before the control table is deployed", async () => {
  vi.stubEnv("VERCEL_ENV", "preview")
  try {
    expect(await render()).toContain("Latest run")
    expect(getControls).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllEnvs()
  }
})

it("separates all admissions and HTTP responses from wallet reports across the history", async () => {
  const at = new Date("2026-12-30T10:12:00Z")
  const base = { startedAt: at, costUsd: 2, models: [], pending: 0, uncertain: 0, complete: true }
  const observed = { ok: 21, errors: 0, lastError: null, failed: 0, attempted: 0, unknown: 0 }
  getRuns.mockResolvedValueOnce({ hasMore: false, runs: [
    { ...base, runId, settled: 21, released: 0, denied: 0, execution: observed },
    { ...base, runId: "older", settled: 0, released: 1, denied: 0, execution: { ...observed, ok: 0, errors: 1, lastError: 401 } },
    { ...base, runId: "denial", settled: 0, released: 0, denied: 1 },
    { ...base, runId: "mixed", settled: 2, released: 0, denied: 1 },
  ] })
  reports.mockResolvedValueOnce(new Map([[runId, { status: "partial", recordedAt: at }]]))
  const html = await render(runId)
  expect(reports).toHaveBeenCalledWith("w", "a", [runId, "older", "denial", "mixed"])
  for (const title of ["Authorization", "Execution", "Outcome"]) {
    expect(html.split('>' + title + '</dt>')).toHaveLength(5)
  }
  expect(html).toContain("21 admitted")
  expect(html).toContain("21 HTTP 2xx")
  expect(html).toContain("Partially completed")
  expect(html).toContain("Wallet report · 2026-12-30 10:12 UTC")
  expect(html).toContain("Update outcome")
  expect(html).toContain("HTTP 401")
  expect(html).toContain("No calls admitted")
  expect(html).toContain("2 admitted · 1 denied")
  expect(html).toContain("Response unconfirmed")
  expect(html.match(/Unreported/g)).toHaveLength(3)
  expect(html.match(/name="run_id"/g)).toHaveLength(1)
})

it("only offers reporting in the active wallet to administrators with an available store", async () => {
  expect(await render()).toContain("Report outcome")
  reports.mockResolvedValueOnce(null)
  const preview = await render()
  expect(preview).not.toContain("Report outcome")
  expect(preview).toContain(">Unavailable</dd>")
  expect(preview).not.toContain(">Unreported</dd>")
  findAgent.mockResolvedValueOnce({ name: "Seat", walletId: "child", wallet: { name: "Child" } })
  expect(await render()).not.toContain("Report outcome")
  session.mockResolvedValueOnce({ id: "w", name: "Team", isSession: true, role: "viewer" })
  expect(await render()).not.toContain("Report outcome")
})

it("shows evidence for the selected run, including the difference between a response and settlement", async () => {
  const at = new Date("2026-12-29T10:04:03.101Z")
  const base = { createdAt: at, provider: "anthropic", model: "test" }
  timeline.mockResolvedValueOnce({ hasMore: true, calls: [
    { ...base, id: "refused", status: "denied" },
    { ...base, id: "lost", status: "pending", attemptedAt: at, failedAt: at },
    { ...base, id: "partial", status: "uncertain", attemptedAt: at, responseAt: at, httpStatus: 200 },
    { ...base, id: "legacy", status: "settled", settledAt: at },
  ] })
  const html = await renderAlert("pause")
  expect(timeline).toHaveBeenCalledWith("w", "a", runId)
  expect(html).toContain("Latest 4 calls and decisions")
  expect(html).toContain("Budget denied before dispatch")
  expect(html).toContain("Its outcome is unknown")
  expect(html).toContain("Response headers received")
  expect(html).toContain("Final usage is unconfirmed")
  expect(html).toContain("Dispatch timing unavailable")
  expect(html.match(/Dispatch attempted/g)).toHaveLength(2)
  expect(html).toContain('href="/dashboard/spend/runs/a?run=run-2"')
})

it("shows launcher evidence across history and preserves an explicit wallet assessment", async () => {
  const recordedAt = new Date("2026-12-30T10:12:13Z")
  launcher.mockResolvedValueOnce(new Map([
    [runId, { status: "completed", reason: "verified_steps", recordedAt }],
    ["run-2", { status: "partial", reason: "incomplete_steps", recordedAt }],
  ]))
  reports.mockResolvedValueOnce(new Map([[runId, { status: "unknown", recordedAt }]]))
  const html = await render(runId)
  expect(launcher).toHaveBeenCalledTimes(1)
  expect(html).toContain(">Unknown</dd>")
  expect(html).toContain("Wallet report · 2026-12-30 10:12 UTC")
  expect(html).toContain("Launcher report · Completed · 2026-12-30 10:12 UTC")
  expect(html).toContain("Required checks passed")
  expect(html).toContain(">Partially completed</dd>")
  expect(html).toContain("Some required steps were incomplete")
})

it("allows an admin to assess a run independently after an automatic report", async () => {
  launcher.mockResolvedValueOnce(new Map([[runId, { status: "failed", reason: "process_failed", recordedAt: new Date() }]]))
  const html = await render(runId)
  expect(html).toContain("Process failed")
  expect(html).toContain("Report outcome")
  expect(html).not.toContain("Update outcome")
})
