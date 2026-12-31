#!/usr/bin/env node
// Post a production watch failure to Slack (docs/PRODUCTION-WATCH.md).
//
//   node scripts/watch/alert.mjs
//
// Environment:
//   WATCH_SLACK_WEBHOOK_URL   Slack incoming webhook; the URL is the secret
//   DEPLOY_RESULT, PROBE_RESULT     job results (success | failure | skipped | cancelled)
//   DEPLOY_SUMMARY, PROBE_SUMMARY   what failed, written by the two scripts
//   PROBE_MODE, WATCH_TRIGGER, WATCH_SHA, WATCH_RUN_URL, WATCH_FORCE_FAILURE
//
// Exits non-zero when the alert could not be delivered, so an undelivered
// alert is still a red run (and GitHub's own failure email).

import { realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

/** Build the Slack message. Pure, so the wording is tested. */
export function buildAlert(env) {
  const drill = env.WATCH_FORCE_FAILURE === "true"
  const lines = [drill ? "*Sanction production watch: alert drill*" : "*Sanction production watch FAILED*"]
  if (env.DEPLOY_RESULT === "failure") {
    lines.push(`• Deploy check: ${clip(env.DEPLOY_SUMMARY || "failed with no detail; open the run", 500)}`)
  }
  if (env.PROBE_RESULT === "failure") {
    const mode = env.PROBE_MODE ? ` (${env.PROBE_MODE})` : ""
    lines.push(`• Trust-path probe${mode}: ${clip(env.PROBE_SUMMARY || "failed with no detail; open the run", 900)}`)
  }
  if (lines.length === 1) lines.push("• A watch job failed with no detail; open the run")
  const context = [`trigger: ${env.WATCH_TRIGGER || "unknown"}`]
  if (env.WATCH_SHA) context.push(`commit ${env.WATCH_SHA.slice(0, 7)}`)
  if (env.WATCH_RUN_URL) context.push(`<${env.WATCH_RUN_URL}|open the run>`)
  lines.push(context.join(" · "))
  return lines.join("\n")
}

/** The webhook must be Slack's. Loopback is accepted so the test suite can stand in for it. */
export function isAllowedWebhook(value) {
  try {
    const url = new URL(value)
    if (url.protocol === "https:" && url.hostname === "hooks.slack.com") return true
    return url.protocol === "http:" && url.hostname === "127.0.0.1"
  } catch {
    return false
  }
}

async function main(env) {
  const webhook = env.WATCH_SLACK_WEBHOOK_URL
  const text = buildAlert(env)
  console.log(text)
  if (!webhook) {
    console.error("✗ WATCH_SLACK_WEBHOOK_URL is not set: this failure was NOT sent to Slack")
    return 1
  }
  if (!isAllowedWebhook(webhook)) {
    console.error("✗ WATCH_SLACK_WEBHOOK_URL is not a hooks.slack.com URL: this failure was NOT sent to Slack")
    return 1
  }
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(webhook, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(15_000),
      })
      if (res.ok) {
        console.log("✓ sent to Slack")
        return 0
      }
      console.error(`✗ Slack returned HTTP ${res.status} (attempt ${attempt})`)
    } catch (err) {
      // Name only: a transport error message can contain the webhook URL.
      console.error(`✗ Slack request failed: ${err instanceof Error ? err.name : "Error"} (attempt ${attempt})`)
    }
    if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 3000))
  }
  return 1
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.env).then(
    (code) => process.exit(code),
    () => process.exit(1),
  )
}
