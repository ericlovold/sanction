#!/usr/bin/env node
// Production watch probe (docs/PRODUCTION-WATCH.md): proves the trust path
// answers correctly, from outside, on a schedule.
//
//   node scripts/watch/probe.mjs run [--mode core|full]   # the checks
//   node scripts/watch/probe.mjs setup                    # once: create the probe wallet
//
// Environment:
//   WATCH_BASE_URL       target origin, no default (https://getsanction.com in the workflow)
//   WATCH_PROBE_JSON     {"walletId","mgmtKey","agentKey"}; falls back to the key file
//   WATCH_KEYS_FILE      key file path (default scripts/watch/.keys.json, gitignored)
//   WATCH_OWNER_EMAIL    setup only: owner address of the probe wallet
//   WATCH_FORCE_FAILURE  "true" fails before any request (the alert drill)
//   WATCH_RUN_LABEL      stamped on every row this run writes
//   WATCH_SUMMARY_FILE   where failures are written for the alert message
//
// Plain Node, no dependencies: the scheduled job holds production keys, so it
// runs nothing it had to install. Every request goes through the public API,
// the path a customer's agent takes. Keys are never printed, and transport
// errors are reported by name only because their messages can carry headers.
//
// Exit codes: 0 all checks passed · 1 a check failed (worth one retry) ·
// 2 not configured or forced failure (a retry cannot help).

import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

// The probe wallet's policy and the amounts that land on each side of it.
// Cents-scale on purpose: these are real ledger rows in production.
//   $0.01 <= auto-approve floor            -> approved
//   $0.25 >  escalate line, <= hard cap    -> escalated
//   $5.00 >  per-transaction hard cap      -> denied
export const PROBE_POLICY = {
  per_transaction_max_usd: 0.5,
  auto_approve_under_usd: 0.05,
  escalate_over_usd: 0.1,
  daily_spend_budget_usd: 20,
  daily_token_budget_usd: 1,
  allowed_categories: ["synthetic"],
  blocked_categories: [],
  // A stray escalation (probe died between escalate and approve) settles itself.
  escalation_timeout_mins: 15,
  escalation_timeout_action: "deny",
}
export const AMOUNTS = { allow: 0.01, escalate: 0.25, deny: 5 }

// Admin metrics count wallets named "Demo — …" as the demo fleet, not as real
// signups (app/api/admin/metrics/route.ts). The probe is synthetic too.
export const PROBE_WALLET_NAME = "Demo — Production watch probe"
const PROBE_AGENT_NAME = "production-watch-probe"
const MERCHANT = "sanction-production-watch"
const REQUEST_TIMEOUT_MS = 20_000

const DEFAULT_KEYS_FILE = join(dirname(fileURLToPath(import.meta.url)), ".keys.json")

/** @typedef {{ walletId: string, mgmtKey: string, agentKey: string }} ProbeKeys */
/** @typedef {{ label: string, ok: boolean, expected: string, actual: string, ms: number }} CheckResult */
/** @typedef {{ status: number, json: Record<string, any>, error?: string, ms: number }} Reply */

/** Parse and validate the probe keys. Throws a message that names the problem, never a value. */
export function parseProbeKeys(raw) {
  let keys
  try {
    keys = JSON.parse(raw)
  } catch {
    throw new Error("probe keys are not valid JSON")
  }
  if (!keys || typeof keys.walletId !== "string" || !keys.walletId) throw new Error("probe keys: walletId is missing")
  if (typeof keys.mgmtKey !== "string" || !keys.mgmtKey.startsWith("sk_")) throw new Error("probe keys: mgmtKey is missing or is not an sk_ key")
  if (typeof keys.agentKey !== "string" || !keys.agentKey.startsWith("pxy_")) throw new Error("probe keys: agentKey is missing or is not a pxy_ key")
  return /** @type {ProbeKeys} */ ({ walletId: keys.walletId, mgmtKey: keys.mgmtKey, agentKey: keys.agentKey })
}

export function normalizeBaseUrl(value) {
  if (!value) throw new Error("WATCH_BASE_URL is required (for production: https://getsanction.com)")
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error("WATCH_BASE_URL is not a URL")
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1"
  if (url.protocol !== "https:" && !loopback) throw new Error("WATCH_BASE_URL must be https (http is accepted for localhost only)")
  return url.origin
}

/** @returns {Promise<Reply>} */
async function send(fetchImpl, url, { method = "POST", headers = {}, body } = {}) {
  const started = Date.now()
  try {
    const res = await fetchImpl(url, {
      method,
      headers: { "content-type": "application/json", "user-agent": "sanction-production-watch", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    const json = await res.json().catch(() => ({}))
    return { status: res.status, json: json && typeof json === "object" ? json : {}, ms: Date.now() - started }
  } catch (err) {
    // Name or system code only (TimeoutError, ECONNREFUSED): never the message.
    const code = err instanceof Error && err.cause && typeof err.cause === "object" ? /** @type {{ code?: unknown }} */ (err.cause).code : undefined
    const name = typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : err instanceof Error ? err.name : "Error"
    return { status: 0, json: {}, error: name, ms: Date.now() - started }
  }
}

/** What a reply looked like, in words safe to log and to post to Slack. */
function describe(reply) {
  if (reply.error) return `no response (${reply.error})`
  // Response fields end up in the job output and in Slack: keep them to the
  // short machine words they should be.
  const word = (value) => (typeof value === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(value) ? value : null)
  return [`HTTP ${reply.status}`, word(reply.json.status), word(reply.json.code)].filter(Boolean).join(" ")
}

/**
 * Run the checks. `core` reads the decision engine three ways and the gateway
 * once; `full` adds the escalate -> approve -> redeem round trip, which emails
 * the probe wallet's owner once per run (every escalation does).
 *
 * @param {{ baseUrl: string, keys: ProbeKeys, mode: "core" | "full", runLabel?: string, fetchImpl?: typeof fetch, log?: (line: string) => void }} opts
 * @returns {Promise<CheckResult[]>}
 */
export async function runProbe({ baseUrl, keys, mode, runLabel = "local", fetchImpl = fetch, log = console.log }) {
  /** @type {CheckResult[]} */
  const results = []
  const record = (label, expected, reply, ok) => {
    const actual = describe(reply)
    results.push({ label, ok, expected, actual, ms: reply.ms })
    log(`  ${ok ? "✓" : "✗"} ${label} → ${actual}${ok ? "" : ` (expected ${expected})`}  ${reply.ms}ms`)
    return ok
  }
  const api = `${baseUrl}/api/v1`
  const agent = { "x-api-key": keys.agentKey }
  const owner = { "x-mgmt-key": keys.mgmtKey }
  const spend = (amount) => ({
    action: "purchase",
    amount_usd: amount,
    merchant: MERCHANT,
    category: "synthetic",
    description: `Synthetic production watch probe (${runLabel})`,
    tags: { synthetic: "production-watch" },
  })

  // 1. An unknown key is refused. No row is written.
  const refused = await send(fetchImpl, `${api}/authorize`, { headers: { "x-api-key": "pxy_production_watch_not_a_key" }, body: spend(AMOUNTS.allow) })
  record("unknown agent key is refused", "HTTP 401", refused, refused.status === 401)

  // 2. A spend under the auto-approve floor is allowed.
  const allowed = await send(fetchImpl, `${api}/authorize`, { headers: agent, body: spend(AMOUNTS.allow) })
  record("small spend is approved", "HTTP 200 approved", allowed, allowed.status === 200 && allowed.json.status === "approved" && allowed.json.authorized === true)

  // 3. A spend over the per-transaction cap is denied, with the stable code agents replan on.
  const denied = await send(fetchImpl, `${api}/authorize`, { headers: agent, body: spend(AMOUNTS.deny) })
  record(
    "spend over the hard cap is denied",
    "denied PER_TXN_LIMIT",
    denied,
    denied.json.status === "denied" && denied.json.code === "PER_TXN_LIMIT" && denied.json.authorized === false,
  )

  // 4. The gateway authenticates the seat, then fails closed before any
  // provider call: the probe wallet has no provider key and sends none.
  const gateway = await send(fetchImpl, `${baseUrl}/api/gateway/anthropic/v1/messages`, {
    headers: { "x-sanction-key": keys.agentKey },
    body: { model: "claude-haiku-4-5", max_tokens: 1, messages: [{ role: "user", content: "production watch" }] },
  })
  record(
    "gateway fails closed with no provider key",
    "HTTP 401 PROVIDER_NOT_CONNECTED",
    gateway,
    gateway.status === 401 && gateway.json.code === "PROVIDER_NOT_CONNECTED",
  )

  if (mode !== "full") return results

  // 5. Over the escalate line: a human is required.
  const body = spend(AMOUNTS.escalate)
  const escalated = await send(fetchImpl, `${api}/authorize`, { headers: agent, body })
  const requestId = typeof escalated.json.request_id === "string" ? escalated.json.request_id : ""
  if (!record("mid-size spend escalates", "escalated ESCALATION_REQUIRED", escalated, escalated.json.status === "escalated" && escalated.json.code === "ESCALATION_REQUIRED" && requestId !== "")) {
    return results
  }

  // 6. The owner approves; approval mints a grant.
  const approval = await send(fetchImpl, `${api}/approvals`, {
    headers: owner,
    body: { wallet_id: keys.walletId, request_id: requestId, decision: "approve", note: `Synthetic production watch: approved by the probe (${runLabel})` },
  })
  const grantId = typeof approval.json.grant_id === "string" ? approval.json.grant_id : ""
  if (!record("owner approval mints a grant", "HTTP 200 approved", approval, approval.status === 200 && approval.json.status === "approved" && grantId !== "")) {
    return results
  }

  // 7. The agent redeems the grant on retry.
  const redeemed = await send(fetchImpl, `${api}/authorize`, { headers: agent, body: { ...body, grant_id: grantId } })
  const ok = record(
    "agent redeems the grant",
    "HTTP 200 approved",
    redeemed,
    redeemed.status === 200 && redeemed.json.status === "approved" && redeemed.json.grant_status === "consumed",
  )
  if (!ok) return results

  // 8. A grant is single-use: the same redemption again is refused.
  const replayed = await send(fetchImpl, `${api}/authorize`, { headers: agent, body: { ...body, grant_id: grantId } })
  record("a used grant cannot be replayed", "HTTP 409 denied GRANT_ALREADY_USED", replayed, replayed.status === 409 && replayed.json.code === "GRANT_ALREADY_USED")

  return results
}

/** One line per failure, for the Slack message. */
export function failureSummary(results) {
  const failed = results.filter((r) => !r.ok)
  // Production down fails everything the same way; say it once.
  if (failed.length > 1 && failed.length === results.length && failed.every((r) => r.actual === failed[0].actual)) {
    return [`all ${failed.length} checks: got ${failed[0].actual}`]
  }
  return failed.map((r) => `${r.label}: got ${r.actual}, expected ${r.expected}`)
}

/**
 * Create the probe wallet, its agent, and its policy through the public API.
 * Resumable: each key is saved as soon as it exists, and a second run only
 * re-applies the policy.
 *
 * @param {{ baseUrl: string, ownerEmail: string, keysFile: string, fetchImpl?: typeof fetch, log?: (line: string) => void }} opts
 */
export async function setupProbe({ baseUrl, ownerEmail, keysFile, fetchImpl = fetch, log = console.log }) {
  const api = `${baseUrl}/api/v1`
  /** @type {Partial<ProbeKeys>} */
  const keys = existsSync(keysFile) ? JSON.parse(readFileSync(keysFile, "utf8")) : {}
  const save = () => {
    writeFileSync(keysFile, JSON.stringify(keys, null, 2), { mode: 0o600 })
    chmodSync(keysFile, 0o600)
  }

  if (!keys.walletId || !keys.mgmtKey) {
    if (!ownerEmail) throw new Error("WATCH_OWNER_EMAIL is required to create the probe wallet")
    const wallet = await send(fetchImpl, `${api}/wallets`, { body: { name: PROBE_WALLET_NAME, owner_email: ownerEmail } })
    if (wallet.status !== 201 || !wallet.json.id || !wallet.json.management_key) throw new Error(`create wallet failed: ${describe(wallet)}${wallet.json.error ? ` — ${wallet.json.error}` : ""}`)
    keys.walletId = wallet.json.id
    keys.mgmtKey = wallet.json.management_key
    save()
    log(`  + wallet "${PROBE_WALLET_NAME}"`)
  }
  const owner = { "x-mgmt-key": keys.mgmtKey }

  if (!keys.agentKey) {
    const created = await send(fetchImpl, `${api}/agents`, {
      headers: owner,
      body: { wallet_id: keys.walletId, name: PROBE_AGENT_NAME, holder: "GitHub Actions: Production Watch" },
    })
    if ((created.status !== 201 && created.status !== 200) || !created.json.api_key) throw new Error(`create agent failed: ${describe(created)}`)
    keys.agentKey = created.json.api_key
    save()
    log(`  + agent ${PROBE_AGENT_NAME}`)
  }

  const policy = await send(fetchImpl, `${api}/wallets/policy`, { method: "PATCH", headers: owner, body: { wallet_id: keys.walletId, ...PROBE_POLICY } })
  if (policy.status !== 200) throw new Error(`set policy failed: ${describe(policy)}`)
  log("  ✓ policy set")
}

async function main(argv, env) {
  const [command, ...flags] = argv
  const keysFile = env.WATCH_KEYS_FILE || DEFAULT_KEYS_FILE

  if (command === "setup") {
    const baseUrl = normalizeBaseUrl(env.WATCH_BASE_URL)
    console.log(`Setting up the production watch probe on ${baseUrl}`)
    await setupProbe({ baseUrl, ownerEmail: env.WATCH_OWNER_EMAIL ?? "", keysFile })
    console.log(`\nKeys are in ${keysFile} (gitignored). Store them, then delete the file:\n  gh secret set WATCH_PROBE_JSON < ${keysFile}`)
    return 0
  }

  if (command !== "run") {
    console.error("usage: probe.mjs run [--mode core|full] | probe.mjs setup")
    return 2
  }

  const summaryFile = env.WATCH_SUMMARY_FILE
  const writeSummary = (lines) => {
    if (summaryFile) writeFileSync(summaryFile, lines.join("; "))
  }

  // The alert drill: fail the way a real failure does, without touching
  // production and without needing the probe keys.
  if (env.WATCH_FORCE_FAILURE === "true") {
    console.error("✗ forced failure (alert drill): no request was sent")
    writeSummary(["Forced failure (alert drill). No request was sent to production."])
    return 2
  }

  const modeAt = flags.indexOf("--mode")
  const mode = modeAt >= 0 ? flags[modeAt + 1] : "full"
  let baseUrl, keys
  try {
    if (mode !== "core" && mode !== "full") throw new Error("--mode must be core or full")
    baseUrl = normalizeBaseUrl(env.WATCH_BASE_URL)
    const raw = env.WATCH_PROBE_JSON || (existsSync(keysFile) ? readFileSync(keysFile, "utf8") : "")
    if (!raw) throw new Error("WATCH_PROBE_JSON is not set")
    keys = parseProbeKeys(raw)
  } catch (err) {
    const message = `The probe is not configured: ${err instanceof Error ? err.message : "unknown error"}`
    console.error(`✗ ${message}`)
    writeSummary([message])
    return 2
  }

  const started = Date.now()
  console.log(`Production watch (${mode}) → ${baseUrl}`)
  const results = await runProbe({ baseUrl, keys, mode, runLabel: env.WATCH_RUN_LABEL || "local" })
  const passed = results.filter((r) => r.ok).length
  console.log(`\n${passed}/${results.length} checks passed in ${Date.now() - started}ms`)
  writeSummary(failureSummary(results))
  return passed === results.length ? 0 : 1
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2), process.env).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`✗ ${err instanceof Error ? err.message : "unexpected error"}`)
      process.exit(2)
    },
  )
}
