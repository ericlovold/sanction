import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

// The signed-out demo view renders a real wallet to anyone who opens the page.
// It must show roles, never the addresses of the people who hold them.
const { dbMock, viewMock } = vi.hoisted(() => ({
  dbMock: { wallet: { findUnique: vi.fn() }, walletMember: { findMany: vi.fn() } },
  viewMock: vi.fn(),
}))
vi.mock("@/lib/db", () => ({ db: dbMock }))
vi.mock("@/lib/session", () => ({ getViewWallet: viewMock }))
vi.mock("../app/dashboard/team/actions", () => ({ changeRoleAction: vi.fn(), revokeMemberAction: vi.fn() }))
vi.mock("@/components/team-invite-form", () => ({ TeamInviteForm: () => null }))
// Renders the prefix it is given, so a leak shows up in the markup.
vi.mock("@/components/management-key-card", () => ({ ManagementKeyCard: ({ prefix }: { prefix: string | null }) => `mgmt-card:${prefix}` }))
vi.mock("@/components/wallet-id-field", () => ({ WalletIdField: () => null }))

import TeamPage from "../app/dashboard/team/page"

const OWNER = "owner.person@example.com"
const ADMIN = "admin.person@example.com"
const INVITED = "invited.person@example.com"

beforeEach(() => {
  vi.clearAllMocks()
  dbMock.wallet.findUnique.mockResolvedValue({ ownerEmail: OWNER, mgmtKeyPrefix: "sk_demo" })
  dbMock.walletMember.findMany.mockResolvedValue([
    { id: "m1", email: ADMIN, role: "admin", status: "active" },
    { id: "m2", email: INVITED, role: "viewer", status: "pending" },
  ])
})

describe("team page — signed-out demo view", () => {
  beforeEach(() => viewMock.mockResolvedValue({ id: "demo-wallet", name: "Demo", isSession: false, role: "viewer" }))

  it("shows no email address, for the owner or any member", async () => {
    const html = renderToStaticMarkup(await TeamPage())
    for (const address of [OWNER, ADMIN, INVITED]) expect(html).not.toContain(address)
    expect(html).not.toMatch(/[^\s"<>]+@[^\s"<>]+\.[a-z]{2,}/i) // nothing address-shaped at all
  })

  it("still shows who holds which role, under neutral names", async () => {
    const html = renderToStaticMarkup(await TeamPage())
    expect(html).toContain("Workspace owner")
    expect(html).toContain("Team member 1")
    expect(html).toContain("Team member 2")
    expect(html).toContain("Admin")
    expect(html).toContain("Invited — waiting to accept")
  })

  it("shows no management key card or prefix, and does not read the prefix", async () => {
    const html = renderToStaticMarkup(await TeamPage())
    expect(html).not.toContain("mgmt-card")
    expect(html).not.toContain("sk_demo")
    expect(dbMock.wallet.findUnique).toHaveBeenCalledWith(expect.objectContaining({ select: { ownerEmail: true, mgmtKeyPrefix: false } }))
  })

  it("offers no way to change roles or revoke", async () => {
    const html = renderToStaticMarkup(await TeamPage())
    expect(html).not.toContain("Revoke")
    expect(html).not.toContain("Invite someone")
  })
})

describe("team page — signed-in wallet", () => {
  it.each(["owner", "admin", "viewer"] as const)("a signed-in %s still sees the real addresses", async (role) => {
    viewMock.mockResolvedValue({ id: "wallet_1", name: "Acme", isSession: true, role })
    const html = renderToStaticMarkup(await TeamPage())
    for (const address of [OWNER, ADMIN, INVITED]) expect(html).toContain(address)
    expect(html).not.toContain("Workspace owner")
    expect(html).not.toContain("Team member 1")
  })

  it("a signed-in owner still sees the management key card with its prefix", async () => {
    viewMock.mockResolvedValue({ id: "wallet_1", name: "Acme", isSession: true, role: "owner" })
    const html = renderToStaticMarkup(await TeamPage())
    expect(html).toContain("mgmt-card:sk_demo")
    expect(dbMock.wallet.findUnique).toHaveBeenCalledWith(expect.objectContaining({ select: { ownerEmail: true, mgmtKeyPrefix: true } }))
  })
})
