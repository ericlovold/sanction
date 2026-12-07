import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

// The signed-out demo renders a real wallet. A human-resolved decision note
// names the person ("Approved by <email>"); the demo shows a role label.
const { dbMock } = vi.hoisted(() => ({
  dbMock: {
    wallet: { findMany: vi.fn() },
    agent: { findMany: vi.fn() },
    authorizationRequest: { findMany: vi.fn() },
  },
}))
vi.mock("@/lib/db", () => ({ db: dbMock }))
vi.mock("@/lib/walletSubtree", () => ({ subtreeWalletIds: vi.fn(async () => ({ ids: ["w1"], truncated: false })) }))
vi.mock("@/components/enforcement-toggle", () => ({ EnforcementToggle: () => null }))

import { EnforcementSection } from "../components/enforcement-section"

const PERSON = "owner.person@example.com"

beforeEach(() => {
  vi.clearAllMocks()
  dbMock.wallet.findMany.mockResolvedValue([{ id: "w1", name: "Demo", policy: { enforcementMode: "observe" } }])
  dbMock.agent.findMany.mockResolvedValue([{ id: "a1", name: "ci-agent", walletId: "w1" }])
  dbMock.authorizationRequest.findMany.mockResolvedValue([
    { id: "r1", agentId: "a1", kind: "spend", action: "purchase", amountUsd: 12, merchant: "acme", category: "software", status: "approved", decisionNote: `Approved by ${PERSON}`, createdAt: new Date("2026-12-01T10:00:00Z") },
    { id: "r2", agentId: "a1", kind: "spend", action: "purchase", amountUsd: 30, merchant: "acme", category: "software", status: "denied", decisionNote: `Rejected by ${PERSON}`, createdAt: new Date("2026-12-01T11:00:00Z") },
  ])
})

describe("enforcement section — observed decision notes", () => {
  it("public (demo) view names no one: addresses become a role label", async () => {
    const html = renderToStaticMarkup(await EnforcementSection({ rootWalletId: "w1", editable: false, publicView: true }))
    expect(html).not.toContain(PERSON)
    expect(html).not.toMatch(/[^\s"<>]+@[^\s"<>]+\.[a-z]{2,}/i)
    expect(html).toContain("Approved by a reviewer")
    expect(html).toContain("Rejected by a reviewer")
  })

  it("signed-in view is unchanged", async () => {
    const html = renderToStaticMarkup(await EnforcementSection({ rootWalletId: "w1", editable: true }))
    expect(html).toContain(`Approved by ${PERSON}`)
    expect(html).toContain(`Rejected by ${PERSON}`)
  })
})
