#!/usr/bin/env node
// Did this commit reach production? (docs/PRODUCTION-WATCH.md)
//
//   node scripts/watch/deploy-check.mjs <sha>
//
// Environment:
//   GITHUB_REPOSITORY    owner/name
//   GITHUB_TOKEN         optional; a public repository reads without one
//   WATCH_DEPLOY_ENVIRONMENT   deployment environment name (default "Production")
//   WATCH_DEPLOY_TIMEOUT_SECONDS   how long to wait (default 900)
//   WATCH_SUMMARY_FILE   where the failure is written for the alert message
//
// A merge to main is not a deploy (AGENTS.md, 2026-08-23: a merged PR produced
// no Vercel build and production sat a merge behind for two hours). Vercel
// writes a GitHub deployment for the commit when its build finishes, in the
// environment "Production", with a status of success. This waits for that.

import { realpathSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const FAILED_STATES = new Set(["failure", "error"])

/**
 * @param {{ repo: string, sha: string, token?: string, environment?: string, timeoutMs?: number, intervalMs?: number,
 *   fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void>, now?: () => number, log?: (line: string) => void }} opts
 * @returns {Promise<{ ok: boolean, detail: string }>}
 */
export async function checkDeploy({
  repo,
  sha,
  token,
  environment = "Production",
  timeoutMs = 900_000,
  intervalMs = 20_000,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  log = console.log,
}) {
  const short = sha.slice(0, 7)
  const headers = { accept: "application/vnd.github+json", "user-agent": "sanction-production-watch", ...(token ? { authorization: `Bearer ${token}` } : {}) }
  const get = async (url) => {
    const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(20_000) })
    if (!res.ok) throw new Error(`GitHub API returned HTTP ${res.status}`)
    return res.json()
  }
  const waited = timeoutMs >= 120_000 ? `${Math.round(timeoutMs / 60_000)} minutes` : `${Math.round(timeoutMs / 1000)} seconds`
  const deadline = now() + timeoutMs
  let seen = "no deployment was created"

  for (;;) {
    try {
      const query = new URLSearchParams({ sha, environment, per_page: "10" })
      const deployments = await get(`https://api.github.com/repos/${repo}/deployments?${query}`)
      const latest = []
      for (const deployment of deployments) {
        const statuses = await get(`https://api.github.com/repos/${repo}/deployments/${deployment.id}/statuses?per_page=30`)
        // A later deployment can mark this one inactive; it still succeeded.
        if (statuses.some((status) => status.state === "success")) {
          return { ok: true, detail: `${environment} deployment of ${short} succeeded` }
        }
        latest.push(statuses[0]?.state ?? "no status yet")
      }
      if (latest.length && latest.every((state) => FAILED_STATES.has(state))) {
        return { ok: false, detail: `The ${environment} deployment of ${short} failed (${latest.join(", ")}). Production is still on the previous commit.` }
      }
      seen = latest.length ? `the deployment is still ${latest.join(", ")}` : "no deployment was created"
    } catch (err) {
      // GitHub being briefly unavailable is not evidence about the deploy.
      seen = err instanceof Error && err.message.startsWith("GitHub API") ? err.message : "the GitHub API could not be reached"
    }
    if (now() + intervalMs > deadline) {
      return { ok: false, detail: `No successful ${environment} deployment of ${short} after ${waited} (${seen}). Production may be behind main.` }
    }
    log(`  waiting for the ${environment} deployment of ${short}: ${seen}`)
    await sleep(intervalMs)
  }
}

async function main(argv, env) {
  const sha = argv[0]
  const repo = env.GITHUB_REPOSITORY
  if (!sha || !repo) {
    console.error("usage: GITHUB_REPOSITORY=owner/name deploy-check.mjs <sha>")
    return 2
  }
  const seconds = Number(env.WATCH_DEPLOY_TIMEOUT_SECONDS || 900)
  const result = await checkDeploy({
    repo,
    sha,
    token: env.GITHUB_TOKEN || undefined,
    environment: env.WATCH_DEPLOY_ENVIRONMENT || "Production",
    timeoutMs: (Number.isFinite(seconds) && seconds > 0 ? seconds : 900) * 1000,
  })
  console.log(`${result.ok ? "✓" : "✗"} ${result.detail}`)
  if (!result.ok && env.WATCH_SUMMARY_FILE) writeFileSync(env.WATCH_SUMMARY_FILE, result.detail)
  return result.ok ? 0 : 1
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
