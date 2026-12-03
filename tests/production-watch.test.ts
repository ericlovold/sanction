import { afterEach, describe, expect, it, vi } from "vitest"
import { createServer } from "node:http"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  AMOUNTS,
  PROBE_POLICY,
  PROBE_WALLET_NAME,
  failureSummary,
  normalizeBaseUrl,
  parseProbeKeys,
  runProbe,
  setupProbe,
} from "../scripts/watch/probe.mjs"
import { checkDeploy } from "../scripts/watch/deploy-check.mjs"
import { buildAlert, isAllowedWebhook } from "../scripts/watch/alert.mjs"

const run = promisify(execFile)
const keys = { walletId: "wallet-1", mgmtKey: "sk_test_owner", agentKey: "pxy_test_agent" }
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
// Child processes get PATH and what the test names, nothing inherited.
const childEnv = (extra: Record<string, string>): NodeJS.ProcessEnv => ({ NODE_ENV: "test", PATH: process.env.PATH, ...extra })

type Call = { url: string; headers: Record<string, string>; body: Record<string, unknown> }

/** A stand-in for the API that answers the way the engine must. `overrides` breaks one answer. */
function fakeApi(overrides: Partial<Record<string, () => Response>> = {}) {
  const calls: Call[] = []
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const headers = (init?.headers ?? {}) as Record<string, string>
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    calls.push({ url, headers, body })
    const answer = (name: string, fallback: () => Response) => (overrides[name] ?? fallback)()

    if (url.endsWith("/api/gateway/anthropic/v1/messages")) {
      return answer("gateway", () => json({ error: "No anthropic credential", code: "PROVIDER_NOT_CONNECTED" }, 401))
    }
    if (url.endsWith("/api/v1/approvals")) {
      return answer("approve", () => json({ status: "approved", grant_id: "grant-1", request_id: body.request_id }))
    }
    if (headers["x-api-key"] !== keys.agentKey) return answer("refuse", () => json({ error: "Invalid API key" }, 401))
    if (body.grant_id) {
      const redemptions = calls.filter((c) => c.body.grant_id).length
      return redemptions === 1
        ? answer("redeem", () => json({ authorized: true, status: "approved", grant_status: "consumed" }))
        : answer("replay", () => json({ authorized: false, status: "denied", code: "GRANT_ALREADY_USED" }, 409))
    }
    if (body.amount_usd === AMOUNTS.allow) return answer("allow", () => json({ authorized: true, status: "approved" }))
    if (body.amount_usd === AMOUNTS.deny) return answer("deny", () => json({ authorized: false, status: "denied", code: "PER_TXN_LIMIT" }, 403))
    return answer("escalate", () => json({ authorized: false, status: "escalated", code: "ESCALATION_REQUIRED", request_id: "req-1" }))
  })
  return { calls, fetchImpl: fetchImpl as unknown as typeof fetch }
}

const probe = (mode: "core" | "full", api: ReturnType<typeof fakeApi>, log: (line: string) => void = () => {}) =>
  runProbe({ baseUrl: "https://sanction.test", keys, mode, runLabel: "test-run", fetchImpl: api.fetchImpl, log })

afterEach(() => vi.unstubAllGlobals())

describe("production watch probe", () => {
  it("amounts land on the intended side of the probe policy", () => {
    expect(AMOUNTS.allow).toBeLessThanOrEqual(PROBE_POLICY.auto_approve_under_usd)
    expect(AMOUNTS.escalate).toBeGreaterThan(PROBE_POLICY.escalate_over_usd)
    expect(AMOUNTS.escalate).toBeLessThanOrEqual(PROBE_POLICY.per_transaction_max_usd)
    expect(AMOUNTS.deny).toBeGreaterThan(PROBE_POLICY.per_transaction_max_usd)
    // admin metrics exclude wallets with this prefix from "real" counts
    expect(PROBE_WALLET_NAME.startsWith("Demo —")).toBe(true)
  })

  it("core mode runs four checks and never escalates", async () => {
    const api = fakeApi()
    const results = await probe("core", api)
    expect(results.map((r) => r.ok)).toEqual([true, true, true, true])
    expect(api.calls.some((c) => c.body.amount_usd === AMOUNTS.escalate)).toBe(false)
    expect(api.calls.some((c) => c.url.endsWith("/approvals"))).toBe(false)
  })

  it("full mode escalates, approves as the owner, redeems, and proves the grant is single-use", async () => {
    const api = fakeApi()
    const results = await probe("full", api)
    expect(results).toHaveLength(8)
    expect(failureSummary(results)).toEqual([])

    const approval = api.calls.find((c) => c.url.endsWith("/approvals"))!
    expect(approval.headers["x-mgmt-key"]).toBe(keys.mgmtKey)
    expect(approval.body).toMatchObject({ wallet_id: keys.walletId, request_id: "req-1", decision: "approve" })

    // The redemption repeats the escalated request exactly, plus the grant.
    const escalated = api.calls.find((c) => c.body.amount_usd === AMOUNTS.escalate && !c.body.grant_id)!
    const redeemed = api.calls.find((c) => c.body.grant_id)!
    expect(redeemed.body).toEqual({ ...escalated.body, grant_id: "grant-1" })
  })

  it("labels every row it writes as synthetic", async () => {
    const api = fakeApi()
    await probe("full", api)
    for (const call of api.calls.filter((c) => c.url.endsWith("/api/v1/authorize"))) {
      expect(call.body).toMatchObject({ merchant: "sanction-production-watch", category: "synthetic", tags: { synthetic: "production-watch" } })
      expect(call.body.description).toContain("test-run")
    }
  })

  it("the gateway check sends the seat key and no provider credential", async () => {
    const api = fakeApi()
    await probe("core", api)
    const gateway = api.calls.find((c) => c.url.includes("/api/gateway/"))!
    expect(gateway.headers["x-sanction-key"]).toBe(keys.agentKey)
    expect(Object.keys(gateway.headers).map((h) => h.toLowerCase())).not.toEqual(expect.arrayContaining(["authorization"]))
    expect(gateway.headers["x-api-key"]).toBeUndefined()
  })

  it.each([
    ["refuse", () => json({ authorized: true, status: "approved" }), "unknown agent key is refused"],
    ["allow", () => json({ error: "boom" }, 500), "small spend is approved"],
    ["allow", () => json({ authorized: false, status: "denied", code: "DAILY_BUDGET_EXCEEDED" }, 403), "small spend is approved"],
    ["deny", () => json({ authorized: true, status: "approved" }), "spend over the hard cap is denied"],
    ["deny", () => json({ authorized: false, status: "denied", code: "POLICY_DENIED" }, 403), "spend over the hard cap is denied"],
    ["gateway", () => json({ error: "Missing or invalid x-sanction-key" }, 401), "gateway fails closed with no provider key"],
    ["gateway", () => json({ id: "msg_1" }), "gateway fails closed with no provider key"],
    ["escalate", () => json({ authorized: true, status: "approved" }), "mid-size spend escalates"],
    ["approve", () => json({ error: "Unauthorized" }, 401), "owner approval mints a grant"],
    ["approve", () => json({ status: "approved" }), "owner approval mints a grant"],
    ["redeem", () => json({ authorized: false, status: "denied", code: "GRANT_MISMATCH" }, 409), "agent redeems the grant"],
    ["replay", () => json({ authorized: true, status: "approved", grant_status: "consumed" }), "a used grant cannot be replayed"],
  ] as const)("a wrong answer for %s fails its check", async (name, response, label) => {
    const results = await probe("full", fakeApi({ [name]: response }))
    const failed = results.filter((r) => !r.ok).map((r) => r.label)
    expect(failed).toEqual([label])
  })

  it("stops the round trip when the escalation did not happen", async () => {
    const api = fakeApi({ escalate: () => json({ error: "boom" }, 500) })
    const results = await probe("full", api)
    expect(results).toHaveLength(5)
    expect(api.calls.some((c) => c.url.endsWith("/approvals"))).toBe(false)
  })

  it("reports a transport error by name and never prints a key", async () => {
    const lines: string[] = []
    const fetchImpl = vi.fn().mockRejectedValue(new Error(`connect failed with header x-api-key: ${keys.agentKey}`)) as unknown as typeof fetch
    const results = await runProbe({ baseUrl: "https://sanction.test", keys, mode: "full", fetchImpl, log: (line) => lines.push(line) })
    expect(results.every((r) => !r.ok)).toBe(true)
    expect(results[0].actual).toBe("no response (Error)")
    expect(failureSummary(results)).toEqual(["all 5 checks: got no response (Error)"])
    const printed = [...lines, ...failureSummary(results)].join("\n")
    expect(printed).not.toContain(keys.agentKey)
    expect(printed).not.toContain(keys.mgmtKey)
  })

  it("reports a refused connection by its system code", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:443"), { code: "ECONNREFUSED" }) })) as unknown as typeof fetch
    const results = await runProbe({ baseUrl: "https://sanction.test", keys, mode: "core", fetchImpl, log: () => {} })
    expect(failureSummary(results)).toEqual(["all 4 checks: got no response (ECONNREFUSED)"])
  })

  it("keeps response fields that are not short machine words out of the summary", async () => {
    const results = await probe("core", fakeApi({ allow: () => json({ status: "approved\nsummary=injected", code: "<script>" }, 500) }))
    expect(failureSummary(results)).toEqual(["small spend is approved: got HTTP 500, expected HTTP 200 approved"])
  })

  it("validates keys without echoing them", () => {
    expect(parseProbeKeys(JSON.stringify(keys))).toEqual(keys)
    for (const bad of ["not json", "{}", JSON.stringify({ ...keys, mgmtKey: "pxy_wrong_plane" }), JSON.stringify({ ...keys, agentKey: "sk_wrong_plane" })]) {
      expect(() => parseProbeKeys(bad)).toThrow(/probe keys/)
    }
    expect(() => parseProbeKeys(JSON.stringify({ ...keys, agentKey: "sk_wrong_plane" }))).not.toThrow(/sk_wrong_plane/)
  })

  it("accepts https targets and localhost only", () => {
    expect(normalizeBaseUrl("https://getsanction.com/")).toBe("https://getsanction.com")
    expect(normalizeBaseUrl("http://localhost:3147")).toBe("http://localhost:3147")
    expect(() => normalizeBaseUrl("http://getsanction.com")).toThrow(/https/)
    expect(() => normalizeBaseUrl("")).toThrow(/required/)
  })

  it("the drill fails before any request and without keys", async () => {
    const requests: string[] = []
    const server = createServer((req, res) => {
      requests.push(req.url ?? "")
      res.end("{}")
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const dir = await mkdtemp(join(tmpdir(), "sanction-watch-test-"))
    const summary = join(dir, "summary.txt")
    try {
      const address = server.address() as { port: number }
      const outcome = await run(process.execPath, ["scripts/watch/probe.mjs", "run", "--mode", "full"], {
        env: childEnv({ WATCH_BASE_URL: `http://127.0.0.1:${address.port}`, WATCH_FORCE_FAILURE: "true", WATCH_SUMMARY_FILE: summary, WATCH_KEYS_FILE: join(dir, "none.json") }),
      }).catch((err: { code: number }) => err)
      expect((outcome as { code: number }).code).toBe(2)
      expect(requests).toEqual([])
      expect(await readFile(summary, "utf8")).toContain("Forced failure (alert drill)")
    } finally {
      await new Promise((resolve) => server.close(resolve))
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("an unconfigured probe exits 2 and says what is missing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sanction-watch-test-"))
    const summary = join(dir, "summary.txt")
    try {
      const outcome = await run(process.execPath, ["scripts/watch/probe.mjs", "run"], {
        env: childEnv({ WATCH_BASE_URL: "http://127.0.0.1:9", WATCH_SUMMARY_FILE: summary, WATCH_KEYS_FILE: join(dir, "none.json") }),
      }).catch((err: { code: number }) => err)
      expect((outcome as { code: number }).code).toBe(2)
      expect(await readFile(summary, "utf8")).toBe("The probe is not configured: WATCH_PROBE_JSON is not set")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("production watch setup", () => {
  it("creates the wallet, the agent and the policy, and saves keys owner-only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sanction-watch-test-"))
    const keysFile = join(dir, "keys.json")
    const calls: Call[] = []
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string>, body: JSON.parse(String(init?.body)) })
      if (url.endsWith("/wallets")) return json({ id: "wallet-9", management_key: "sk_new" }, 201)
      if (url.endsWith("/agents")) return json({ id: "agent-9", api_key: "pxy_new" }, 201)
      return json({ ok: true })
    }) as unknown as typeof fetch
    try {
      await setupProbe({ baseUrl: "https://sanction.test", ownerEmail: "owner@example.com", keysFile, fetchImpl, log: () => {} })
      expect(JSON.parse(await readFile(keysFile, "utf8"))).toEqual({ walletId: "wallet-9", mgmtKey: "sk_new", agentKey: "pxy_new" })
      expect((await stat(keysFile)).mode & 0o777).toBe(0o600)
      expect(calls[0].body).toEqual({ name: PROBE_WALLET_NAME, owner_email: "owner@example.com" })
      expect(calls[2].body).toEqual({ wallet_id: "wallet-9", ...PROBE_POLICY })

      // A second run re-applies the policy only.
      calls.length = 0
      await setupProbe({ baseUrl: "https://sanction.test", ownerEmail: "", keysFile, fetchImpl, log: () => {} })
      expect(calls.map((c) => c.url)).toEqual(["https://sanction.test/api/v1/wallets/policy"])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("deploy check", () => {
  const sha = "ec16e6b42cda7e3d7f244638f36df5eb153df4f9"
  /** GitHub, as a list of answers per poll: each poll is the deployments list, then one statuses list each. */
  function github(polls: { deployments: { id: number }[]; statuses?: Record<number, { state: string }[]> }[]) {
    let poll = -1
    const urls: string[] = []
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      urls.push(url)
      if (url.includes("/deployments?")) {
        poll = Math.min(poll + 1, polls.length - 1)
        return json(polls[poll].deployments)
      }
      const id = Number(url.match(/deployments\/(\d+)\/statuses/)![1])
      return json(polls[poll].statuses?.[id] ?? [])
    }) as unknown as typeof fetch
    return { fetchImpl, urls }
  }
  const clock = () => {
    let t = 0
    return { now: () => t, sleep: async (ms: number) => void (t += ms) }
  }
  const check = (gh: ReturnType<typeof github>, extra: Record<string, unknown> = {}) =>
    checkDeploy({ repo: "ericlovold/sanction", sha, fetchImpl: gh.fetchImpl, log: () => {}, timeoutMs: 60_000, intervalMs: 20_000, ...clock(), ...extra })

  it("passes on a success status and asks GitHub for this commit's Production deployments", async () => {
    const gh = github([{ deployments: [{ id: 1 }], statuses: { 1: [{ state: "success" }] } }])
    expect(await check(gh, { token: "t0ken" })).toEqual({ ok: true, detail: "Production deployment of ec16e6b succeeded" })
    expect(gh.urls[0]).toBe(`https://api.github.com/repos/ericlovold/sanction/deployments?sha=${sha}&environment=Production&per_page=10`)
    expect(gh.fetchImpl).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ headers: expect.objectContaining({ authorization: "Bearer t0ken" }) }))
  })

  it("waits through no deployment and a pending build", async () => {
    const gh = github([
      { deployments: [] },
      { deployments: [{ id: 1 }], statuses: { 1: [{ state: "pending" }] } },
      { deployments: [{ id: 1 }], statuses: { 1: [{ state: "success" }, { state: "pending" }] } },
    ])
    expect((await check(gh)).ok).toBe(true)
  })

  it("treats a deployment later marked inactive as deployed", async () => {
    const gh = github([{ deployments: [{ id: 1 }], statuses: { 1: [{ state: "inactive" }, { state: "success" }] } }])
    expect((await check(gh)).ok).toBe(true)
  })

  it("fails at once when the build failed", async () => {
    const gh = github([{ deployments: [{ id: 1 }], statuses: { 1: [{ state: "failure" }, { state: "pending" }] } }])
    const result = await check(gh)
    expect(result.ok).toBe(false)
    expect(result.detail).toContain("failed (failure)")
    expect(gh.urls).toHaveLength(2)
  })

  it("fails after the window when no deployment was ever created (the #259 case)", async () => {
    const result = await check(github([{ deployments: [] }]))
    expect(result).toEqual({ ok: false, detail: "No successful Production deployment of ec16e6b after 60 seconds (no deployment was created). Production may be behind main." })
  })

  it("does not read a GitHub outage as a failed deploy, and says so at the deadline", async () => {
    const fetchImpl = vi.fn(async () => json({ message: "unavailable" }, 503)) as unknown as typeof fetch
    const result = await checkDeploy({ repo: "ericlovold/sanction", sha, fetchImpl, log: () => {}, timeoutMs: 60_000, intervalMs: 20_000, ...clock() })
    expect(result.ok).toBe(false)
    expect(result.detail).toContain("GitHub API returned HTTP 503")
  })
})

describe("slack alert", () => {
  const base = { WATCH_TRIGGER: "schedule", WATCH_SHA: "ec16e6b42cda7e3d7f244638f36df5eb153df4f9", WATCH_RUN_URL: "https://github.com/ericlovold/sanction/actions/runs/1" }

  it("names the failing probe checks and links the run", () => {
    const text = buildAlert({ ...base, DEPLOY_RESULT: "skipped", PROBE_RESULT: "failure", PROBE_MODE: "core", PROBE_SUMMARY: "small spend is approved: got HTTP 500, expected HTTP 200 approved" })
    expect(text).toBe(
      [
        "*Sanction production watch FAILED*",
        "• Trust-path probe (core): small spend is approved: got HTTP 500, expected HTTP 200 approved",
        "trigger: schedule · commit ec16e6b · <https://github.com/ericlovold/sanction/actions/runs/1|open the run>",
      ].join("\n"),
    )
  })

  it("reports a failed deploy on its own line and leaves the skipped probe out", () => {
    const text = buildAlert({ ...base, WATCH_TRIGGER: "push", DEPLOY_RESULT: "failure", DEPLOY_SUMMARY: "No successful Production deployment", PROBE_RESULT: "skipped" })
    expect(text).toContain("• Deploy check: No successful Production deployment")
    expect(text).not.toContain("Trust-path probe")
  })

  it("marks the drill as a drill", () => {
    const text = buildAlert({ ...base, WATCH_FORCE_FAILURE: "true", PROBE_RESULT: "failure", PROBE_SUMMARY: "Forced failure (alert drill). No request was sent to production." })
    expect(text.split("\n")[0]).toBe("*Sanction production watch: alert drill*")
  })

  it("still says something when a job failed without a summary", () => {
    expect(buildAlert({ ...base, PROBE_RESULT: "failure" })).toContain("failed with no detail; open the run")
    expect(buildAlert(base)).toContain("A watch job failed with no detail")
  })

  it("only posts to Slack's webhook host", () => {
    expect(isAllowedWebhook("https://hooks.slack.com/services/T0/B0/x")).toBe(true)
    expect(isAllowedWebhook("http://127.0.0.1:4000/hook")).toBe(true)
    for (const bad of ["https://hooks.slack.com.evil.example/x", "http://hooks.slack.com/x", "https://example.com/hook", "not a url", ""]) {
      expect(isAllowedWebhook(bad)).toBe(false)
    }
  })

  it("the CLI posts the message as JSON and exits 0; with no webhook it exits 1", async () => {
    const received: { contentType?: string; body: string }[] = []
    const server = createServer((req, res) => {
      let body = ""
      req.on("data", (chunk) => (body += chunk))
      req.on("end", () => {
        received.push({ contentType: req.headers["content-type"], body })
        res.end("ok")
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const dir = await mkdtemp(join(tmpdir(), "sanction-watch-test-"))
    try {
      const address = server.address() as { port: number }
      const env = { ...base, PROBE_RESULT: "failure", PROBE_SUMMARY: 'quote " and newline-free' }
      await run(process.execPath, ["scripts/watch/alert.mjs"], { env: childEnv({ ...env, WATCH_SLACK_WEBHOOK_URL: `http://127.0.0.1:${address.port}/hook` }) })
      expect(received).toHaveLength(1)
      expect(received[0].contentType).toBe("application/json")
      expect(JSON.parse(received[0].body).text).toContain('quote " and newline-free')

      const missing = await run(process.execPath, ["scripts/watch/alert.mjs"], { env: childEnv(env) }).catch((err: { code: number; stderr: string }) => err)
      expect((missing as { code: number }).code).toBe(1)
      expect((missing as { stderr: string }).stderr).toContain("NOT sent to Slack")
    } finally {
      await new Promise((resolve) => server.close(resolve))
      await rm(dir, { recursive: true, force: true })
    }
  })
})
