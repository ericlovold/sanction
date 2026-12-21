import { renderToStaticMarkup } from "react-dom/server"
import { expect, it, vi } from "vitest"
import RunReceipts from "@/app/dashboard/spend/runs/[agentId]/page"

vi.mock("@/lib/session", () => ({ getViewWallet: async () => ({ id: "w", isSession: true, role: "admin" }) }))
vi.mock("@/lib/walletSubtree", () => ({ subtreeWalletIds: async () => ({ ids: ["w"] }) }))
vi.mock("@/lib/db", () => ({ db: {
  agent: { findFirst: async () => ({ name: "Indexer", walletId: "w", wallet: { name: "Team" } }) },
} }))
vi.mock("@/components/run-controls", () => ({ RunControls: () => <div>Manage agent</div> }))
vi.mock("@/lib/gatewayRuns", () => ({
  getGatewayRuns: async () => ({
    hasMore: true,
    runs: [100, 10, 3, 2, 1].map((costUsd, i) => ({
      runId: "run-" + i, startedAt: new Date(Date.UTC(2026, 1, 10 - i)), costUsd, models: [],
      settled: 1, denied: 0, pending: 0, uncertain: 0, released: 0, complete: true,
    })),
  }),
}))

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
  }
})
