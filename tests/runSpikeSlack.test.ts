import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { findMany, findFirst, updateMany, decrypt, post } = vi.hoisted(() => ({
  findMany: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn(), decrypt: vi.fn(), post: vi.fn(),
}))
vi.mock("@/lib/db", () => ({ db: {} }))
vi.mock("@/lib/credentialCrypto", () => ({ decryptCredentialEnvelope: decrypt }))
vi.mock("@/lib/rls", () => ({
  withTenant: vi.fn((_walletId: string, fn: (tx: unknown) => unknown) => fn({ slackInstall: { findMany, findFirst, updateMany } })),
}))

import { slackDecisionFromPayload } from "@/lib/slack"
import { withTenant } from "@/lib/rls"
import { sendRunSpikeSlack } from "@/lib/webhooks"

const install = {
  id: "i1", teamId: "T1", channelId: "C1", installedAt: new Date("2026-08-01T00:00:00Z"),
  keyId: "k1", botTokenEnc: "enc", events: ["budget.threshold"],
}
const alert = {
  alertId: "alert/a|>", agentName: "Agent <!channel>\n& <@U1>", runId: "r&x=1|>",
  costUsd: 0.0123, median: 0.005, count: 4, startedAt: new Date("2026-09-01T00:00:00Z"),
}

describe("sendRunSpikeSlack", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal("fetch", post)
    findMany.mockResolvedValue([install])
    findFirst.mockResolvedValue({ id: install.id })
    decrypt.mockResolvedValue("bot-token")
    updateMany.mockResolvedValue({ count: 1 })
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it("selects only active installs in this wallet and respects opt-outs", async () => {
    findMany.mockResolvedValue([{ ...install, events: ["approval.created"] }])
    expect(await sendRunSpikeSlack("w", alert)).toBe(false)
    expect(withTenant).toHaveBeenCalledWith("w", expect.any(Function))
    expect(findMany).toHaveBeenCalledWith({ where: { walletId: "w", revokedAt: null } })
    expect(decrypt).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()
  })

  it("skips runs already underway when the channel was connected or reconnected", async () => {
    findMany.mockResolvedValue([{ ...install, installedAt: new Date(alert.startedAt.getTime() + 1) }])
    expect(await sendRunSpikeSlack("w", alert)).toBe(false)
    expect(decrypt).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()
  })

  it("skips delivery if the exact active subscription changed during decryption", async () => {
    findFirst.mockResolvedValue(null)
    expect(await sendRunSpikeSlack("w", alert)).toBe(false)
    expect(decrypt).toHaveBeenCalledBefore(findFirst)
    expect(withTenant).toHaveBeenLastCalledWith("w", expect.any(Function))
    expect(findFirst).toHaveBeenCalledWith({
      where: { ...install, walletId: "w", revokedAt: null, events: { hasSome: ["budget.threshold", "*"] } },
      select: { id: true },
    })
    expect(post).not.toHaveBeenCalled()
  })

  it("logs lookup failures without exception details and fails closed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      findMany.mockRejectedValueOnce(new Error("secret"))
      expect(await sendRunSpikeSlack("w", alert)).toBe(false)
      findFirst.mockRejectedValueOnce(new Error("secret"))
      expect(await sendRunSpikeSlack("w", alert)).toBe(false)
      expect(warn.mock.calls).toEqual([
        ["[slack] Active install lookup failed"],
        ["[slack] Pre-send install lookup failed"],
      ])
      expect(post).not.toHaveBeenCalled()
      expect(updateMany).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it("sends dashboard links and confines escaped agent text to plain text", async () => {
    post.mockResolvedValue(Response.json({ ok: true }))
    expect(await sendRunSpikeSlack("w", alert)).toBe(true)
    expect(decrypt).toHaveBeenCalledWith({ walletId: "w", label: "slack:bot:T1", keyId: "k1", encryptedValue: "enc" })
    expect(post).toHaveBeenCalledTimes(1)
    const [endpoint, request] = post.mock.calls[0]
    expect(endpoint).toBe("https://slack.com/api/chat.postMessage")
    const payload = JSON.parse(request.body)
    expect(payload).toMatchObject({ channel: "C1", unfurl_links: false, unfurl_media: false })
    expect(payload.text).not.toContain("@U1")
    expect(payload.text).toContain("/dashboard/spend/alerts/alert%2Fa%7C%3E")
    expect(request.body).not.toContain(alert.runId)
    expect(payload.blocks).toHaveLength(3)
    expect(payload.blocks[0].text.type).toBe("plain_text")
    expect(payload.blocks[0].text.text).toContain("Agent &lt;!channel&gt; &amp; &lt;@U1&gt;")
    expect(payload.blocks[0].text.text).toContain("$0.0123 vs. a median of $0.005")
    expect(payload.blocks[0].text.text).toContain(alert.startedAt.toISOString())
    const url = "https://getsanction.com/dashboard/spend/alerts/alert%2Fa%7C%3E"
    expect(payload.blocks[1].text.text).toContain(`<${url}|Inspect run>`)
    expect(payload.blocks[1].text.text).toContain("A Sanction admin must confirm changes")
    expect(payload.blocks[2]).toEqual({
      type: "actions",
      elements: [
        { type: "button", text: { type: "plain_text", text: "Pause agent" }, action_id: "run_spike_pause", url: `${url}?action=pause` },
        { type: "button", text: { type: "plain_text", text: "Adjust budget" }, action_id: "run_spike_budget", url: `${url}?action=budget` },
      ],
    })
    for (const button of payload.blocks[2].elements) {
      // Even with a value present, navigation IDs must never map to approval decisions.
      expect(slackDecisionFromPayload({
        type: "block_actions", team: { id: install.teamId }, channel: { id: install.channelId },
        actions: [{ ...button, value: "token" }],
      })).toBeNull()
    }
  })

  it("counts a wildcard delivery even if another install cannot decrypt", async () => {
    findMany.mockResolvedValue([install, { ...install, events: ["*"], teamId: "T2", channelId: "C2" }])
    decrypt.mockRejectedValueOnce(new Error("unable to decrypt"))
    post.mockResolvedValue(Response.json({ ok: true }))
    expect(await sendRunSpikeSlack("w", alert)).toBe(true)
    expect(JSON.parse(post.mock.calls[0][1].body).channel).toBe("C2")
  })

  it("reconciles revoked tokens without counting delivery", async () => {
    post.mockResolvedValue(Response.json({ ok: false, error: "token_revoked" }))
    expect(await sendRunSpikeSlack("w", alert)).toBe(false)
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ walletId: "w", id: "i1", revokedAt: null, botTokenEnc: "enc" }),
    }))
  })

  it("does not count transient failures or revoke the install", async () => {
    post.mockRejectedValueOnce(new Error("offline"))
    expect(await sendRunSpikeSlack("w", alert)).toBe(false)
    expect(updateMany).not.toHaveBeenCalled()
  })
})
