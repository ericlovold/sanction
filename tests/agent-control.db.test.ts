import { randomUUID } from "node:crypto"
import { describe, expect, it, vi } from "vitest"
import { db } from "@/lib/db"
import { generateApiKey } from "@/lib/apiKey"
import { withTenant } from "@/lib/rls"
import { recentAgentControls } from "@/lib/agentControl"
import { setAgentActiveAction } from "@/app/dashboard/keys/actions"

const member = vi.hoisted(() => vi.fn())
vi.mock("@/lib/session", () => ({ getSessionMember: member }))
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }))

describe.runIf(process.env.RUN_DB_TESTS === "1")("Agent control receipts (Postgres)", () => {
  it("rolls back on missing attribution, preserves repeats and isolates history", async () => {
    const walletId = randomUUID()
    const agentId = randomUUID()
    const id = randomUUID()
    const key = generateApiKey()
    await db.wallet.create({ data: {
      id: walletId, ownerEmail: walletId + "@example.test", name: "Control test",
      agents: { create: { id: agentId, name: "Job", apiKeyHash: key.hash, apiKeyPrefix: key.prefix } },
    } })
    const form = new FormData()
    form.set("wallet_id", walletId)
    form.set("agent_id", agentId)
    form.set("active", "false")
    const readToken = () => withTenant(walletId, tx => tx.executionToken.findUniqueOrThrow({ where: { id } }))
    const session = { wallet: { id: walletId }, role: "admin" }
    try {
      await withTenant(walletId, tx => tx.executionToken.create({
        data: { id, walletId, agentId, scope: [], budgetUsd: 1, expiresAt: new Date(Date.now() + 60_000) },
      }))
      // Fail the receipt CHECK after both mutations have executed.
      member.mockResolvedValueOnce({ ...session, actor: { type: "user", userId: null } })
      await expect(setAgentActiveAction(form)).rejects.toThrow(/check constraint/i)
      expect((await db.agent.findUniqueOrThrow({ where: { id: agentId, walletId } })).isActive).toBe(true)
      expect((await readToken()).status).toBe("active")
      expect(await recentAgentControls(walletId, agentId)).toEqual([])

      member.mockResolvedValue({ ...session, actor: { type: "user", userId: "operator" } })
      // Compare against database epoch time, independent of the session timezone.
      const dbTime = async () => (await db.$queryRaw<{ ms: number }[]>`
        SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::float8 AS ms
      `)[0].ms
      const start = await dbTime()
      await setAgentActiveAction(form)
      const end = await dbTime()
      await setAgentActiveAction(form)
      form.set("active", "true")
      await setAgentActiveAction(form)
      const rows = await recentAgentControls(walletId, agentId)
      expect(rows.map(row => [row.active, row.tokensRevoked])).toEqual([[true, 0], [false, 0], [false, 1]])
      expect(rows[2].recordedAt.getTime()).toBeGreaterThanOrEqual(Math.floor(start))
      expect(rows[2].recordedAt.getTime()).toBeLessThanOrEqual(Math.ceil(end))
      expect(rows[2]).toMatchObject({ source: "dashboard_user", actorUserId: "operator", recordedAt: expect.any(Date) })
      expect((await readToken()).status).toBe("revoked")

      const where = { id: rows[2].id }
      expect(await withTenant(randomUUID(), tx => tx.agentControlReceipt.findUnique({ where }))).toBeNull()
      expect(await withTenant(walletId, tx => tx.agentControlReceipt.updateMany({ where, data: { active: false } }))).toEqual({ count: 0 })
      expect(await withTenant(walletId, tx => tx.agentControlReceipt.deleteMany({ where }))).toEqual({ count: 0 })
      await expect(withTenant(randomUUID(), tx => tx.agentControlReceipt.create({
        data: { walletId, agentId, active: true, source: "api_key", tokensRevoked: 0 },
      }))).rejects.toThrow(/row-level security/i)
    } finally {
      await withTenant(walletId, tx => tx.executionToken.deleteMany({ where: { walletId } }))
      await db.agent.deleteMany({ where: { walletId } })
      await db.wallet.delete({ where: { id: walletId } })
    }
  })
})
