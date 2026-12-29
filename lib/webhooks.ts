import { createHmac, randomBytes } from "crypto"
import { decryptCredentialEnvelope } from "./credentialCrypto"
import { db } from "./db"
import { runCost } from "./runReceiptView"
import { withTenant } from "./rls"
import { issueSlackActionToken, postSlackChat, isSlackArchiveUrl, slackInteractivePayload, slackApprovalReview, slackInstallGeneration, type SlackInstallIdentity } from "./slack"
import { slackOAuthLabel, reconcileSlackDelivery } from "./slackOAuth"

// Owner-registered webhooks notified on events. Each delivery is signed with
// HMAC-SHA256 over the exact request body so the receiver can verify it's us.

export const APPROVE_URL = "https://getsanction.com/dashboard/approvals"

// The human-in-the-loop moment lives or dies on this link: every escalation
// notification deep-links to ITS decision (?review=<request id>), so the
// owner lands on the thing they were asked to decide — not a generic inbox.
export function approveUrlFor(requestId: string | null | undefined): string {
  return requestId ? `${APPROVE_URL}?review=${encodeURIComponent(requestId)}` : APPROVE_URL
}

// The event catalog — one source of truth for the API route, the dashboard
// form, and the docs. "*" subscribes to everything, present and future.
export const KNOWN_EVENTS = [
  "approval.created",
  "approval.resolved",
  "escalation.created",
  "escalation.resolved",
  "budget.exhausted",
  "budget.threshold",
  "report.weekly_digest",
  "*",
] as const
export const DEFAULT_EVENTS = [
  "approval.created",
  "approval.resolved",
  "escalation.created",
  "escalation.resolved",
  "budget.threshold",
]

export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(24).toString("hex")}`
}

// Reject loopback / private / metadata hosts — the server fetches this URL, so
// an unguarded one is an SSRF vector.
export function isPublicHttpsUrl(raw: string): boolean {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  if (u.protocol !== "https:") return false
  const h = u.hostname.toLowerCase()
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return false
  if (/^127\.|^10\.|^192\.168\.|^169\.254\.|^172\.(1[6-9]|2\d|3[01])\./.test(h)) return false
  if (h === "0.0.0.0" || h === "::1" || h === "[::1]") return false
  return true
}

export function signBody(secret: string, body: string): string {
  return "sha256=" + createHmac("sha256", secret).update(body).digest("hex")
}

async function post(url: string, secret: string | null, event: string, body: string) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 5000)
  try {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "user-agent": "Sanction-Webhook/1",
      "x-sanction-event": event,
    }
    // Slack deliveries carry no HMAC — the webhook URL is Slack's own secret.
    if (secret !== null) headers["x-sanction-signature"] = signBody(secret, body)
    // The URL was validated as public https at registration; a redirect could
    // point the delivery at loopback or metadata afterwards. Never follow one.
    await fetch(url, {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal: ctrl.signal,
    })
  } catch {
    // best-effort delivery — never throw into the caller's request
  } finally {
    clearTimeout(timer)
  }
}

// ── Slack (approvals that find you) ─────────────────────────────────────────
// A Slack incoming-webhook URL registered as a Sanction webhook gets a
// human-readable Block Kit message instead of the raw signed JSON — the same
// events, formatted for the place the human actually is. The Slack URL itself
// is the shared secret (Slack's model), so these deliveries skip the HMAC
// header; machine consumers keep the signed raw payload.
export function isSlackWebhookUrl(raw: string): boolean {
  try {
    return new URL(raw).hostname === "hooks.slack.com"
  } catch {
    return false
  }
}

function slackText(event: string, data: Record<string, unknown>): string {
  const s = (k: string) => (typeof data[k] === "string" && (data[k] as string).trim() ? (data[k] as string) : null)
  const n = (k: string) => (typeof data[k] === "number" && Number.isFinite(data[k] as number) ? (data[k] as number) : null)
  const money = (v: number | null) => (v === null ? null : `$${v.toFixed(2)}`)

  switch (event) {
    case "approval.created":
    case "escalation.created": {
      const agent = s("agent") ?? "An agent"
      const amount = money(n("amount_usd"))
      const what = s("merchant") ?? s("line_item") ?? s("tool") ?? "an action"
      return `:hourglass_flowing_sand: *${agent}* needs approval${amount ? ` for *${amount}*` : ""} — ${what}${s("reason") ? `\n_${s("reason")}_` : ""}`
    }
    case "approval.resolved":
    case "escalation.resolved": {
      const status = s("status") ?? "resolved"
      const icon = status === "approved" ? ":white_check_mark:" : ":no_entry:"
      return `${icon} Approval *${status}* for *${s("agent") ?? "agent"}*${s("note") ? ` — ${s("note")}` : ""}`
    }
    case "budget.threshold": {
      const pct = n("pct_used")
      const scope = s("scope") ?? "budget"
      const who = s("agent") ?? s("pool") ?? "wallet"
      return `:warning: *${who}* has used *${pct !== null ? Math.round(pct) : "80+"}%* of its ${scope.replace(/_/g, " ")} (${money(n("spent_usd")) ?? "?"} of ${money(n("cap_usd")) ?? "?"})`
    }
    case "budget.exhausted":
      return `:octagonal_sign: *${s("agent") ?? "An agent"}* exhausted its ${(s("scope") ?? "daily spend").replace(/_/g, " ")} budget — further requests deny.`
    case "report.weekly_digest": {
      const spend = n("spend_usd") ?? 0
      const prev = n("prev_spend_usd")
      let delta = ""
      if (prev !== null && prev > 0) {
        const pct = Math.round(((spend - prev) / prev) * 100)
        if (pct !== 0) delta = ` (${pct > 0 ? "▲" : "▼"}${Math.abs(pct)}% wk/wk)`
      }
      const top = s("top_agent")
      const topUsd = money(n("top_agent_usd"))
      return (
        `:calendar: *Your week with Sanction* (${s("period_start") ?? "?"} – ${s("period_end") ?? "?"})\n` +
        `Spend *${money(spend)}*${delta} · tokens *${money(n("token_cost_usd") ?? 0)}* · ` +
        `${n("approved") ?? 0} approved / ${n("denied") ?? 0} denied / ${n("escalated") ?? 0} escalated · ` +
        `${n("secret_accesses") ?? 0} secret accesses` +
        (top ? `\nBusiest agent: *${top}*${topUsd ? ` (${topUsd})` : ""}` : "")
      )
    }
    case "ping":
      return ":white_check_mark: Sanction connected. Escalations and budget alerts will land here."
    default:
      return `Sanction event: ${event}`
  }
}

export function slackPayload(event: string, data: Record<string, unknown>): string {
  const text = slackText(event, data)
  const blocks: unknown[] = [{ type: "section", text: { type: "mrkdwn", text } }]
  if (event === "approval.created" || event === "escalation.created") {
    const review = slackApprovalReview(data)
    blocks.push({
      type: "actions",
      elements: [
        // Deep-link the button to the specific decision when the event carries it.
        { type: "button", style: "primary", text: { type: "plain_text", text: review.label }, url: typeof data.approve_url === "string" ? data.approve_url : APPROVE_URL },
      ],
    })
    blocks.push(...review.context)
  }
  return JSON.stringify({ text: text.replace(/\*/g, ""), blocks })
}

async function listSlackInstalls(walletId: string) {
  try {
    return await withTenant(walletId, (tx) =>
      tx.slackInstall.findMany({ where: { walletId, revokedAt: null } }),
    )
  } catch {
    console.warn("[slack] Active install lookup failed")
    return []
  }
}

// approval.* and escalation.* fire in PAIRS for the same moment (every
// escalation site delivers both). An install subscribed to both — which is
// the model default — must receive ONE card per moment, not two: the
// escalation.* member yields to its approval.* twin whenever the install
// would receive that twin anyway. An install subscribed only to
// escalation.* still gets its card.
const EVENT_ALIAS: Record<string, string> = {
  "escalation.created": "approval.created",
  "escalation.resolved": "approval.resolved",
}

function installReceives(events: string[], event: string): boolean {
  return events.includes(event) || events.includes("*")
}

async function sendSlackInstall(
  walletId: string,
  row: SlackInstallIdentity & { keyId: string | null },
  payload: string,
  recheckEvent?: string,
) {
  const token = await decryptCredentialEnvelope({
    encryptedValue: row.botTokenEnc,
    walletId,
    label: slackOAuthLabel(row.teamId),
    keyId: row.keyId,
  })
  // A reconnect, revocation or opt-out can race token decryption.
  if (recheckEvent) {
    try {
      const current = await withTenant(walletId, tx => tx.slackInstall.findFirst({
        where: {
          walletId, id: row.id, teamId: row.teamId, channelId: row.channelId,
          installedAt: row.installedAt, botTokenEnc: row.botTokenEnc, keyId: row.keyId,
          revokedAt: null, events: { hasSome: [recheckEvent, "*"] },
        },
        select: { id: true },
      }))
      if (!current) return false
    } catch {
      console.warn("[slack] Pre-send install lookup failed")
      return false
    }
  }
  const result = await postSlackChat(row.channelId, payload, token)
  await reconcileSlackDelivery(walletId, row, result)
  return result.ok
}

// Reuse the budget alert subscription without publishing a budget.threshold
// webhook. A spike is informational and has no approval action.
export async function sendRunSpikeSlack(walletId: string, alert: {
  alertId: string
  agentName: string
  costUsd: number
  median: number
  count: number
  startedAt: Date
}): Promise<boolean> {
  const event = "budget.threshold"
  const installs = (await listSlackInstalls(walletId)).filter(row =>
    row.installedAt <= alert.startedAt && installReceives(row.events, event),
  )
  if (!installs.length) return false

  const url = `https://getsanction.com/dashboard/spend/alerts/${encodeURIComponent(alert.alertId)}`
  const summary = `Run cost spike — ${runCost(alert.costUsd)} vs. a median of ${runCost(alert.median)} across this agent’s previous ${alert.count} comparable runs.`
  // Keep user text out of both Slack's mrkdwn link and the notification fallback.
  const name = alert.agentName.replace(/\s+/g, " ").trim().slice(0, 200)
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  const payload = JSON.stringify({
    text: `${summary} ${url}`,
    blocks: [
      { type: "section", text: { type: "plain_text", text: `${summary}\nAgent: ${name}\nStarted: ${alert.startedAt.toISOString()}` } },
      { type: "section", text: { type: "mrkdwn", verbatim: true, text: `<${url}|Inspect run> · A Sanction admin must confirm changes in the dashboard.` } },
      {
        type: "actions",
        elements: [
          { type: "button", text: { type: "plain_text", text: "Pause agent" }, action_id: "run_spike_pause", url: `${url}?action=pause` },
          { type: "button", text: { type: "plain_text", text: "Adjust budget" }, action_id: "run_spike_budget", url: `${url}?action=budget` },
        ],
      },
    ],
  })
  const deliveries = await Promise.allSettled(installs.map(row => sendSlackInstall(walletId, row, payload, event)))
  return deliveries.some(result => result.status === "fulfilled" && result.value === true)
}

async function deliverSlackInstalls(
  walletId: string,
  event: string,
  data: Record<string, unknown>,
  installs: Array<SlackInstallIdentity & {
    keyId: string | null
    events: string[]
  }>,
) {
  await Promise.allSettled(
    installs
      .filter((row) => {
        if (!installReceives(row.events, event)) return false
        const primary = EVENT_ALIAS[event]
        return !(primary && installReceives(row.events, primary))
      })
      .map(async (row) => {
        const approvalId = typeof data.approval_id === "string" ? data.approval_id : undefined
        const actionToken = approvalId && (event === "approval.created" || event === "escalation.created")
          ? await issueSlackActionToken({ walletId, approvalId, teamId: row.teamId, channelId: row.channelId, ...slackInstallGeneration(row) })
          : undefined
        const payload = slackInteractivePayload(event, data, slackText(event, data), actionToken)
        return sendSlackInstall(walletId, row, payload)
      }),
  )
}

/** Deliver an event to every active webhook on the wallet subscribed to it. */
export async function deliverEvent(walletId: string, event: string, data: Record<string, unknown>) {
  const [hooks, installs] = await Promise.all([
    db.webhook.findMany({ where: { walletId, isActive: true } }),
    listSlackInstalls(walletId),
  ])
  const targets = hooks.filter((h) => h.events.includes(event) || h.events.includes("*"))
  if (targets.length === 0 && installs.length === 0) return
  const body = JSON.stringify({ event, created_at: new Date().toISOString(), wallet_id: walletId, ...data })
  await Promise.allSettled([
    ...targets.map((h) => {
      // Legacy archive targets stay stored but cannot use a shared token or
      // fall through to a generic HTTP delivery. Reconnect with Add to Slack.
      if (isSlackArchiveUrl(h.url)) return Promise.resolve()
      return isSlackWebhookUrl(h.url)
        ? post(h.url, null, event, slackPayload(event, data))
        : post(h.url, h.secret, event, body)
    }),
    deliverSlackInstalls(walletId, event, data, installs),
  ])
}

/** Send a one-off test ping to a single endpoint (used when a webhook is created). */
export async function deliverPing(url: string, secret: string) {
  if (isSlackArchiveUrl(url)) return
  if (isSlackWebhookUrl(url)) {
    await post(url, null, "ping", slackPayload("ping", {}))
    return
  }
  const body = JSON.stringify({ event: "ping", created_at: new Date().toISOString(), message: "Sanction webhook connected." })
  await post(url, secret, "ping", body)
}
