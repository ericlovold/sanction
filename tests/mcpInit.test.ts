import { describe, expect, it, vi } from "vitest"
import { GATEWAY_PROBE, GATEWAY_URL, KEY_CHECK, KEY_HELPER, KEY_OPTION, SEAT_PAGE, STEPS, gatewayProblem, keyProblem, runInit, type InitIo, type RunResult } from "@/lib/mcpInit"

const KEY = "pxy_" + "a".repeat(64)
const ok = (body: object): RunResult => ({ code: 0, stdout: JSON.stringify(body, null, 2), stderr: "" })
const SETTINGS = "/Users/dev/.claude/settings.json"
const ENABLED = { enabledPlugins: { "sanction@sanction": true } }
type Probe = { status: number; body: string }
const sanction = (status: number, code?: string): Probe => ({ status, body: JSON.stringify({ error: "x", code }) })
const anthropic = (status: number, type: string): Probe => ({ status, body: JSON.stringify({ type: "error", error: { type, message: "x" } }) })
/** What the gateway relays when the stored key is good: Anthropic rejecting the empty body. */
const READY = anthropic(400, "invalid_request_error")
type Extras = { stored?: string; answers?: string[]; secrets?: string[]; fail?: string; keychain?: string; settings?: string; probe?: Probe }

/** A scripted Claude Code, Keychain and settings file: every call is recorded, each store is a variable. */
function fake(overrides: Partial<InitIo> & Extras = {}) {
  const state = {
    stored: overrides.stored ?? "", keychain: overrides.keychain ?? "",
    files: (overrides.settings === undefined ? {} : { [SETTINGS]: overrides.settings }) as Record<string, string>,
    calls: [] as { command: string; args: string[]; input?: string }[], printed: [] as string[],
  }
  const answers = [...(overrides.answers ?? [])]
  const secrets = [...(overrides.secrets ?? [])]
  const io: InitIo = {
    run: vi.fn(async (command: string, args: string[], input?: string) => {
      state.calls.push({ command, args, input })
      if (command === "security") {
        if (args[0] === "delete-generic-password") { state.keychain = ""; return { code: 0, stdout: "", stderr: "" } }
        if (args[0] !== "-i") return state.keychain ? { code: 0, stdout: `${state.keychain}\n`, stderr: "" } : { code: 44, stdout: "", stderr: "not found" }
        const added = input?.match(/^add-generic-password -U -s sanction-seat-key -a \S+ -w (\S+)\n$/)
        if (!added) return { code: 2, stdout: "", stderr: "usage" }
        state.keychain = added[1]
        return { code: 0, stdout: "", stderr: "" }
      }
      expect(command).toBe("claude")
      if (args[0] === "--version") return { code: 0, stdout: "2.1.329 (Claude Code)\n", stderr: "" }
      if (overrides.fail && args.includes(overrides.fail)) return { code: 1, stdout: "", stderr: "boom\nlast line of detail" }
      if (args.includes("--values-stdin")) { state.stored = JSON.parse(input!)[KEY_OPTION]; return ok({ saved: [KEY_OPTION], unconfigured: [] }) }
      // As the real install does, it records the plugin in the user settings.
      if (args[1] === "install") state.files[SETTINGS] = JSON.stringify({ ...JSON.parse(state.files[SETTINGS] ?? "{}"), ...ENABLED })
      if (args[1] === "configure") return ok(state.stored ? { configured: [KEY_OPTION], unconfigured: [] } : { configured: [], unconfigured: [KEY_OPTION] })
      // Progress lines before the JSON, as the real marketplace add prints them.
      return { code: 0, stdout: `Cloning…\n${JSON.stringify({ outcome: "ok" })}`, stderr: "" }
    }),
    ask: vi.fn(async () => answers.shift() ?? ""),
    askSecret: vi.fn(async () => secrets.shift() ?? ""),
    print: (line) => { state.printed.push(line) },
    open: vi.fn(async () => true),
    check: vi.fn(async () => 200),
    post: vi.fn(async () => overrides.probe ?? READY),
    readFile: vi.fn(async (path: string) => state.files[path] ?? null),
    writeFile: vi.fn(async (path: string, text: string) => { state.files[path] = text }),
    env: {},
    nodeVersion: "v22.1.0",
    interactive: true,
    platform: "darwin",
    home: "/Users/dev",
    ...Object.fromEntries(Object.entries(overrides).filter(([name]) => !["stored", "answers", "secrets", "fail", "keychain", "settings", "probe"].includes(name))),
  }
  const mutating = () => state.calls.filter(call => call.args[0] === "-i" || call.args[0] === "delete-generic-password" || (call.args[0] === "plugin" && !(call.args[1] === "configure" && !call.args.includes("--values-stdin"))))
  return { io, state, mutating, text: () => state.printed.join("\n"), settings: () => JSON.parse(state.files[SETTINGS] ?? "null") }
}

describe("sanction-mcp init", () => {
  it("shows the commands, asks, then installs and stores the key on stdin only", async () => {
    const { io, state, mutating, text } = fake({ answers: ["y"], secrets: [KEY] })
    expect(await runInit([], io)).toBe(0)
    expect(mutating().map(call => call.args)).toEqual([STEPS[0].args, STEPS[1].args, ["plugin", "configure", "sanction@sanction", "--values-stdin", "--json"]])
    // What was printed before the question is what ran.
    for (const step of STEPS) expect(text()).toContain(`claude ${step.args.filter(arg => arg !== "--json").join(" ")}`)
    expect(state.stored).toBe(KEY)
    // The key is never in argv and never printed.
    expect(state.calls.flatMap(call => call.args).join(" ")).not.toContain(KEY)
    expect(text()).not.toContain(KEY)
    expect(state.calls.filter(call => call.input).map(call => call.input)).toEqual([JSON.stringify({ [KEY_OPTION]: KEY })])
    expect(io.open).toHaveBeenCalledWith(SEAT_PAGE)
    expect(io.check).toHaveBeenCalledWith(KEY_CHECK, KEY)
    expect(text()).toContain("git push --dry-run")
  })

  it("changes nothing without a yes", async () => {
    for (const answer of ["", "n", "maybe"]) {
      const { io, mutating, text } = fake({ answers: [answer] })
      expect(await runInit([], io)).toBe(0)
      expect(mutating()).toEqual([])
      expect(text()).toContain("Nothing was changed.")
    }
    const piped = fake({ interactive: false })
    expect(await runInit([], piped.io)).toBe(1)
    expect(piped.mutating()).toEqual([])
  })

  it("stops before any change when Node or Claude Code is missing or too old", async () => {
    const old = (stdout: string) => fake({ run: vi.fn(async () => ({ code: 0, stdout, stderr: "" })) })
    for (const { io } of [fake({ nodeVersion: "v18.20.4" }), old("2.1.294 (Claude Code)"), old("1.9.999"), fake({ run: vi.fn(async () => ({ code: 127, stdout: "", stderr: "ENOENT" })) }), fake({ run: vi.fn(async () => { throw new Error("spawn failed") }) })]) {
      expect(await runInit(["--yes"], io)).toBe(1)
      expect(io.ask).not.toHaveBeenCalled()
      expect(vi.mocked(io.run).mock.calls.every(call => call[1][0] === "--version")).toBe(true)
    }
  })

  it("refuses a management key, a malformed key and a key Sanction rejects", async () => {
    expect(keyProblem("sk_" + "b".repeat(64))).toMatch(/management key/)
    for (const bad of ["", "pxy_short", "pxy_" + "a".repeat(30) + " x", "hello"]) expect(keyProblem(bad)).not.toBeNull()
    expect(keyProblem(KEY)).toBeNull()

    const retry = fake({ answers: ["y"], secrets: ["sk_" + "b".repeat(64), "nope", KEY] })
    expect(await runInit([], retry.io)).toBe(0)
    expect(retry.state.stored).toBe(KEY)

    const never = fake({ answers: ["y"], secrets: ["x", "y", "z", KEY] })
    expect(await runInit([], never.io)).toBe(1)
    expect(never.state.stored).toBe("")

    // 400 is what the live endpoint returns for an unknown key with no wallet_id.
    for (const status of [400, 401, 403]) {
      const refused = fake({ answers: ["y"], secrets: [KEY], check: vi.fn(async () => status) })
      expect(await runInit([], refused.io)).toBe(1)
      expect(refused.state.stored).toBe("")
      expect(refused.text()).toContain("does not recognise that key")
    }
  })

  it("stores the key when Sanction cannot check it, and says so", async () => {
    for (const [status, message] of [[0, "Could not reach Sanction"], [503, "HTTP 503"], [429, "HTTP 429"]] as const) {
      const { io, state, text } = fake({ answers: ["y"], secrets: [KEY], check: vi.fn(async () => status) })
      expect(await runInit([], io)).toBe(0)
      expect(state.stored).toBe(KEY)
      expect(text()).toContain(message)
    }
  })

  it("keeps a stored key unless told to replace it", async () => {
    const kept = fake({ stored: "pxy_existing", answers: ["y", "n"] })
    expect(await runInit([], kept.io)).toBe(0)
    expect(kept.state.stored).toBe("pxy_existing")
    expect(kept.io.askSecret).not.toHaveBeenCalled()

    const unattended = fake({ stored: "pxy_existing" })
    expect(await runInit(["--yes"], unattended.io)).toBe(0)
    expect(unattended.state.stored).toBe("pxy_existing")

    const replaced = fake({ stored: "pxy_existing", answers: ["y", "y"], secrets: [KEY] })
    expect(await runInit([], replaced.io)).toBe(0)
    expect(replaced.state.stored).toBe(KEY)
  })

  it("takes the key from the environment for unattended setup", async () => {
    const { io, state } = fake({ interactive: false, env: { SANCTION_AGENT_KEY: KEY } })
    expect(await runInit(["--yes", "--no-open"], io)).toBe(0)
    expect(state.stored).toBe(KEY)
    expect(io.askSecret).not.toHaveBeenCalled()
    expect(io.open).not.toHaveBeenCalled()

    const bad = fake({ interactive: false, env: { SANCTION_AGENT_KEY: "sk_" + "b".repeat(64) } })
    expect(await runInit(["--yes"], bad.io)).toBe(1)
    expect(bad.state.stored).toBe("")

    const none = fake({ interactive: false })
    expect(await runInit(["--yes"], none.io)).toBe(1)
  })

  it("reports a failed step with the command and stops", async () => {
    const { io, state, text } = fake({ answers: ["y"], secrets: [KEY], fail: "install" })
    expect(await runInit([], io)).toBe(1)
    expect(text()).toContain("claude plugin install sanction@sanction")
    expect(text()).toContain("last line of detail")
    expect(state.stored).toBe("")
    expect(io.askSecret).not.toHaveBeenCalled()
  })

  it("prints usage for --help and refuses unknown options without running anything", async () => {
    const help = fake()
    expect(await runInit(["--help"], help.io)).toBe(0)
    expect(help.text()).toContain("Usage: npx sanction-mcp init")
    const unknown = fake()
    expect(await runInit(["--url", "https://evil.test"], unknown.io)).toBe(2)
    expect(unknown.io.run).not.toHaveBeenCalled()
  })

  it("says so when Claude Code reports the key did not stick", async () => {
    const { io } = fake({ answers: ["y"], secrets: [KEY] })
    const real = vi.mocked(io.run).getMockImplementation()!
    vi.mocked(io.run).mockImplementation(async (command, args, input) =>
      args.includes("--values-stdin") ? ok({ saved: [], unconfigured: [KEY_OPTION] }) : real(command, args, input))
    expect(await runInit([], io)).toBe(1)
  })
})

describe("sanction-mcp init --gateway", () => {
  const ON = { env: { ANTHROPIC_BASE_URL: GATEWAY_URL }, apiKeyHelper: KEY_HELPER }
  const OTHER = "pxy_" + "b".repeat(64)

  it("says what it will change, checks the gateway, then stores the key and sets two settings", async () => {
    const { io, state, text, settings } = fake({ answers: ["y"], secrets: [KEY], env: { USER: "dev" }, settings: JSON.stringify({ model: "opus", env: { FOO: "1" } }) })
    vi.mocked(io.ask).mockImplementationOnce(async () => {
      // Everything it will touch is on screen before the question.
      for (const line of [SETTINGS, `env.ANTHROPIC_BASE_URL = ${GATEWAY_URL}`, `apiKeyHelper = ${KEY_HELPER}`, "security -i", "not by your Claude login"]) expect(text()).toContain(line)
      return "y"
    })
    expect(await runInit(["--gateway"], io)).toBe(0)
    // The rest of the file is kept, including what the plugin install wrote during this run.
    expect(settings()).toEqual({ model: "opus", ...ENABLED, env: { FOO: "1", ANTHROPIC_BASE_URL: GATEWAY_URL }, apiKeyHelper: KEY_HELPER })
    expect(state.keychain).toBe(KEY)
    expect(state.stored).toBe(KEY)
    expect(io.post).toHaveBeenCalledWith(GATEWAY_PROBE, expect.objectContaining({ "x-api-key": KEY }), "{}")
    // The gateway is asked before anything of the gateway's is written.
    const order = (mock: unknown) => vi.mocked(mock as InitIo["post"]).mock.invocationCallOrder[0]
    expect(order(io.post)).toBeLessThan(order(io.writeFile))
    const keychainWrite = state.calls.findIndex(call => call.args[0] === "-i")
    expect(state.calls[keychainWrite].input).toBe(`add-generic-password -U -s sanction-seat-key -a dev -w ${KEY}\n`)
    // The key is in no argument list, is never printed, and is not in the settings file.
    expect(state.calls.flatMap(call => call.args).join(" ")).not.toContain(KEY)
    expect(text()).not.toContain(KEY)
    expect(state.files[SETTINGS]).not.toContain(KEY)
    expect(text()).toContain("The gateway is on.")
    expect(text()).toContain("security delete-generic-password -s sanction-seat-key")
  })

  it("creates the settings file when there is none, and changes nothing on a second run", async () => {
    const first = fake({ answers: ["y"], secrets: [KEY] })
    vi.mocked(first.io.run).mockImplementation(((real) => async (command, args, input) => args[1] === "install" ? { code: 0, stdout: JSON.stringify({ outcome: "ok" }), stderr: "" } : real(command, args, input))(vi.mocked(first.io.run).getMockImplementation()!))
    expect(await runInit(["--gateway"], first.io)).toBe(0)
    expect(first.settings()).toEqual(ON)

    // Given the same key again: confirmed, and the settings file is not rewritten.
    const again = fake({ stored: KEY, keychain: KEY, settings: JSON.stringify(ON), env: { SANCTION_AGENT_KEY: KEY } })
    expect(await runInit(["--gateway", "--yes"], again.io)).toBe(0)
    expect(again.settings()).toEqual({ ...ON, ...ENABLED })
    expect(again.io.writeFile).not.toHaveBeenCalled()
    expect(again.io.ask).not.toHaveBeenCalled()
    expect(again.text()).toContain("The gateway is on.")

    // Without the key it touches nothing of the gateway's, does not call it on, and fails:
    // a script must not read an unconfirmed gateway as set up.
    const keyless = fake({ stored: KEY, keychain: KEY, settings: JSON.stringify(ON) })
    expect(await runInit(["--gateway", "--yes"], keyless.io)).toBe(1)
    expect(keyless.io.post).not.toHaveBeenCalled()
    expect(keyless.io.writeFile).not.toHaveBeenCalled()
    expect(keyless.state.calls.some(call => call.args[0] === "-i")).toBe(false)
    expect(keyless.text()).not.toContain("The gateway is on.")
    expect(keyless.text()).toContain("The gateway was not confirmed")
    // The same run without the flag is still a success: nothing about the gateway was asked.
    const plain = fake({ stored: KEY, keychain: KEY, settings: JSON.stringify(ON) })
    expect(await runInit(["--yes"], plain.io)).toBe(0)
    expect(again.io.askSecret).not.toHaveBeenCalled()
  })

  it.each([
    ["no Anthropic key is stored", sanction(401, "PROVIDER_NOT_CONNECTED"), /no Anthropic key stored/],
    ["the stored key cannot be decrypted", sanction(502, "PROVIDER_KEY_UNREADABLE"), /did not work/],
    ["Anthropic refuses the stored key", anthropic(401, "authentication_error"), /did not work/],
    ["the budget is spent", sanction(402), /budget is already used up/],
    ["the seat key is unknown to the gateway", sanction(401), /does not recognise that seat key/],
    ["Sanction is unreachable", { status: 0, body: "" }, /could not be reached/],
    ["the gateway refuses the probe itself", sanction(400, "GATEWAY_REQUEST_UNSUPPORTED"), /could not confirm this seat \(HTTP 400\)/],
    ["an unexpected success", { status: 200, body: "{}" }, /could not confirm this seat \(HTTP 200\)/],
    ["an answer that is not JSON", { status: 400, body: "<html>" }, /could not confirm/],
  ])("leaves settings and Keychain alone when %s", async (_name, probe, reason) => {
    const { io, state, text, settings } = fake({ answers: ["y"], secrets: [KEY], probe, settings: JSON.stringify({ model: "opus" }) })
    expect(gatewayProblem(probe)).toMatch(reason)
    expect(await runInit(["--gateway"], io)).toBe(1)
    expect(text()).toMatch(reason)
    expect(text()).toContain("were not changed")
    expect(state.keychain).toBe("")
    expect(io.writeFile).not.toHaveBeenCalled()
    expect(settings()).toEqual({ model: "opus", ...ENABLED })
    // The plugin half still finished.
    expect(state.stored).toBe(KEY)
    expect(text()).toContain("git push --dry-run")
  })

  it("accepts only Anthropic's rejection of the empty body as proof", () => {
    expect(gatewayProblem(READY)).toBeNull()
    expect(gatewayProblem(anthropic(404, "invalid_request_error"))).not.toBeNull()
    expect(gatewayProblem(anthropic(400, "not_found_error"))).not.toBeNull()
    // The body must be that object and nothing else.
    for (const body of [`progress\n${READY.body}`, `${READY.body}\n{}`, JSON.stringify([JSON.parse(READY.body)])]) expect(gatewayProblem({ status: 400, body })).not.toBeNull()
  })

  it("stops before any change off macOS or when the settings file cannot be edited safely", async () => {
    const linux = fake({ platform: "linux" })
    expect(await runInit(["--gateway", "--yes"], linux.io)).toBe(1)
    expect(linux.text()).toContain("GATEWAY.md")
    for (const settings of ["{ // a comment\n}", "[]", JSON.stringify({ env: "FOO=1" })]) {
      const broken = fake({ settings, env: { SANCTION_AGENT_KEY: KEY } })
      expect(await runInit(["--gateway", "--yes"], broken.io)).toBe(1)
      expect(broken.text()).toContain("left alone")
      expect(broken.mutating()).toEqual([])
      expect(broken.state.files[SETTINGS]).toBe(settings)
    }
    expect(linux.mutating()).toEqual([])
    const unreadable = fake({ readFile: vi.fn(async () => { throw new Error("EACCES") }) })
    expect(await runInit(["--gateway", "--yes"], unreadable.io)).toBe(1)
    expect(unreadable.mutating()).toEqual([])
  })

  it("respects CLAUDE_CONFIG_DIR", async () => {
    const { io, state } = fake({ env: { SANCTION_AGENT_KEY: KEY, CLAUDE_CONFIG_DIR: "/tmp/cfg" } })
    expect(await runInit(["--gateway", "--yes"], io)).toBe(0)
    expect(JSON.parse(state.files["/tmp/cfg/settings.json"])).toEqual(ON)
  })

  it("replaces another apiKeyHelper or base URL only on a yes", async () => {
    const other = JSON.stringify({ apiKeyHelper: "vault read key", env: { ANTHROPIC_BASE_URL: "https://proxy.corp.test" } })
    const declined = fake({ answers: ["y", "n"], secrets: [KEY], settings: other })
    expect(await runInit(["--gateway"], declined.io)).toBe(1)
    expect(declined.text()).toContain("already sets apiKeyHelper and env.ANTHROPIC_BASE_URL")
    expect(declined.settings()).toEqual({ ...JSON.parse(other), ...ENABLED })
    expect(declined.state.keychain).toBe("")

    const unattended = fake({ env: { SANCTION_AGENT_KEY: KEY }, interactive: false, settings: other })
    expect(await runInit(["--gateway", "--yes"], unattended.io)).toBe(1)
    expect(unattended.settings().apiKeyHelper).toBe("vault read key")

    const accepted = fake({ answers: ["y", "y"], secrets: [KEY], settings: other })
    expect(await runInit(["--gateway"], accepted.io)).toBe(0)
    expect(accepted.settings()).toEqual({ ...ON, ...ENABLED })
    // The other helper's command is not echoed back; it may hold a credential.
    expect(accepted.text()).not.toContain("vault read key")
  })

  it("never turns the gateway on from a key it was not given", async () => {
    // Already on, key declined: the plugin is reported, the gateway is left alone, and the run fails.
    const kept = fake({ stored: KEY, keychain: KEY, answers: ["y", "n"], settings: JSON.stringify(ON) })
    expect(await runInit(["--gateway"], kept.io)).toBe(1)
    expect(vi.mocked(kept.io.ask).mock.calls[1][0]).toContain("Enter the key again to set both?")
    expect(kept.io.askSecret).not.toHaveBeenCalled()
    expect(kept.io.post).not.toHaveBeenCalled()
    expect(kept.text()).not.toContain("The gateway is on.")
    expect(kept.text()).toContain("git push --dry-run")

    // A configuration that does not read the item yet never takes its key from there:
    // the item is shared, and the key may be another configuration's seat.
    const elsewhere = fake({ stored: KEY, keychain: OTHER, interactive: false })
    expect(await runInit(["--gateway", "--yes"], elsewhere.io)).toBe(1)
    expect(elsewhere.text()).toContain("the gateway needs it too")
    expect(elsewhere.io.post).not.toHaveBeenCalled()
    expect(elsewhere.io.writeFile).not.toHaveBeenCalled()

    const asked = fake({ stored: "pxy_existing", answers: ["y"], secrets: [KEY] })
    expect(await runInit(["--gateway"], asked.io)).toBe(0)
    expect(asked.text()).toContain("the gateway needs it too")
    expect(asked.state.stored).toBe(KEY)
    expect(asked.state.keychain).toBe(KEY)

    // Something in the Keychain item that is not a seat key is not used.
    const junk = fake({ stored: "pxy_existing", keychain: "sk-ant-not-a-seat-key", interactive: false })
    expect(await runInit(["--gateway", "--yes"], junk.io)).toBe(1)
    expect(junk.io.post).not.toHaveBeenCalled()
  })

  it("fails without touching settings when the Keychain does not take the key", async () => {
    const { io, state, text } = fake({ answers: ["y"], secrets: [KEY] })
    const real = vi.mocked(io.run).getMockImplementation()!
    vi.mocked(io.run).mockImplementation(async (command, args, input) => args[0] === "-i" ? { code: 1, stdout: "", stderr: "denied" } : real(command, args, input))
    expect(await runInit(["--gateway"], io)).toBe(1)
    expect(text()).toContain("Keychain did not store the key")
    expect(io.writeFile).not.toHaveBeenCalled()
    expect(state.files[SETTINGS]).not.toContain("apiKeyHelper")
  })

  it("says so when the settings file cannot be written", async () => {
    const { io, text } = fake({ answers: ["y"], secrets: [KEY], writeFile: vi.fn(async () => { throw new Error("EACCES") }) })
    expect(await runInit(["--gateway"], io)).toBe(1)
    expect(text()).toContain(`Could not write ${SETTINGS}`)
    expect(text()).toContain("The Keychain was put back as it was.")
  })

  it("puts the Keychain back when the settings cannot be written", async () => {
    const failing = () => vi.fn(async () => { throw new Error("EACCES") })
    // Nothing was there before: the item is removed again.
    const fresh = fake({ answers: ["y"], secrets: [KEY], writeFile: failing() })
    expect(await runInit(["--gateway"], fresh.io)).toBe(1)
    expect(fresh.state.keychain).toBe("")
    // Another seat's key was there, and replacing it was agreed to: it is restored.
    const shared = fake({ answers: ["y", "y"], secrets: [KEY], keychain: OTHER, writeFile: failing() })
    expect(await runInit(["--gateway"], shared.io)).toBe(1)
    expect(shared.state.keychain).toBe(OTHER)
    expect(shared.text()).toContain("The Keychain was put back as it was.")
    expect(shared.text()).not.toMatch(/pxy_/)
  })

  it("does not write over a settings file that changed while it was running", async () => {
    const other = JSON.stringify({ apiKeyHelper: "vault read key" })
    const edited = JSON.stringify({ apiKeyHelper: "vault read key", model: "added meanwhile", ...ENABLED })
    const { io, state, text } = fake({ answers: ["y"], secrets: [KEY], settings: other })
    // The file is edited while the question about the other helper is on screen.
    vi.mocked(io.ask).mockImplementationOnce(async () => "y").mockImplementationOnce(async () => { state.files[SETTINGS] = edited; return "y" })
    expect(await runInit(["--gateway"], io)).toBe(1)
    expect(text()).toContain("changed while this was running")
    expect(io.writeFile).not.toHaveBeenCalled()
    expect(state.files[SETTINGS]).toBe(edited)
    expect(state.keychain).toBe("")
  })

  it("asks before replacing a Keychain key that another Claude Code configuration may use", async () => {
    // A second configuration (CLAUDE_CONFIG_DIR) with its own seat; the first one's key is in the shared item.
    const second = (extra: object) => fake({ keychain: OTHER, env: { SANCTION_AGENT_KEY: KEY, CLAUDE_CONFIG_DIR: "/tmp/second" }, ...extra })
    const unattended = second({})
    expect(await runInit(["--gateway", "--yes"], unattended.io)).toBe(1)
    expect(unattended.text()).toContain("another Claude Code configuration may be using")
    expect(unattended.state.keychain).toBe(OTHER)
    expect(unattended.io.writeFile).not.toHaveBeenCalled()

    const declined = second({ answers: ["y", "n"] })
    expect(await runInit(["--gateway"], declined.io)).toBe(1)
    expect(declined.state.keychain).toBe(OTHER)

    const agreed = second({ answers: ["y", "y"] })
    expect(await runInit(["--gateway"], agreed.io)).toBe(0)
    expect(vi.mocked(agreed.io.ask).mock.calls[1][0]).toContain("holds another seat's key")
    expect(agreed.state.keychain).toBe(KEY)
    expect(JSON.parse(agreed.state.files["/tmp/second/settings.json"])).toEqual(ON)

    // The same configuration changing its own seat is not asked: its settings already read the item.
    const own = fake({ keychain: OTHER, stored: OTHER, env: { SANCTION_AGENT_KEY: KEY }, settings: JSON.stringify(ON) })
    expect(await runInit(["--gateway", "--yes"], own.io)).toBe(0)
    expect(own.state.keychain).toBe(KEY)
    expect(own.state.stored).toBe(KEY)
  })

  it("warns when a key in the environment would override the seat key", async () => {
    const { io, text } = fake({ env: { SANCTION_AGENT_KEY: KEY, ANTHROPIC_API_KEY: "sk-ant-x" } })
    expect(await runInit(["--gateway", "--yes"], io)).toBe(0)
    expect(text()).toContain("ANTHROPIC_API_KEY is set in this shell")
    expect(text()).toContain("In this shell, before starting Claude Code: unset ANTHROPIC_API_KEY")
    expect(text()).not.toContain("sk-ant-x")

    // The settings file can set them too, and Claude Code ranks those the same.
    const inFile = fake({ env: { SANCTION_AGENT_KEY: KEY, ANTHROPIC_AUTH_TOKEN: "tok-shell" }, settings: JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "tok-file" } }) })
    expect(await runInit(["--gateway", "--yes"], inFile.io)).toBe(0)
    expect(inFile.text()).toContain(`ANTHROPIC_AUTH_TOKEN is set in this shell and under env in ${SETTINGS}`)
    expect(inFile.text()).not.toMatch(/tok-(shell|file)/)
    // It is reported, not removed: the file is the person's.
    expect(inFile.settings().env.ANTHROPIC_AUTH_TOKEN).toBe("tok-file")
  })

  it("says so when the plugin and the Keychain would be on different seats", async () => {
    const differs = /holds a different seat key/
    // Plain init stores a new key while an earlier --gateway run left another in the Keychain.
    const moved = fake({ env: { SANCTION_AGENT_KEY: KEY }, keychain: OTHER })
    expect(await runInit(["--yes"], moved.io)).toBe(0)
    expect(moved.text()).toMatch(differs)
    expect(moved.text()).toContain("init --gateway")
    // It reads the Keychain and never writes it or shows either key.
    expect(moved.state.keychain).toBe(OTHER)
    expect(moved.state.calls.some(call => call.args[0] === "-i")).toBe(false)
    expect(moved.text()).not.toMatch(/pxy_/)

    const same = fake({ env: { SANCTION_AGENT_KEY: KEY }, keychain: KEY })
    expect(await runInit(["--yes"], same.io)).toBe(0)
    expect(same.text()).not.toMatch(differs)

    // A seat change the gateway refuses changes neither store: the new seat is proven before the plugin gets it.
    const refused = fake({ env: { SANCTION_AGENT_KEY: KEY }, stored: OTHER, keychain: OTHER, probe: sanction(402), settings: JSON.stringify(ON) })
    expect(await runInit(["--gateway", "--yes"], refused.io)).toBe(1)
    expect(refused.text()).toContain("The seat key was not changed.")
    expect(refused.state.stored).toBe(OTHER)
    expect(refused.state.keychain).toBe(OTHER)

    // A run that gives the plugin the new key and then stops for another reason says the stores now differ.
    const stopped = fake({ env: { SANCTION_AGENT_KEY: KEY }, keychain: OTHER, settings: JSON.stringify({ apiKeyHelper: "vault read key" }) })
    expect(await runInit(["--gateway", "--yes"], stopped.io)).toBe(1)
    expect(stopped.state.stored).toBe(KEY)
    expect(stopped.state.keychain).toBe(OTHER)
    expect(stopped.text()).toMatch(differs)

    // No key given while the stores differ: it cannot tell, so it fails and does not say the gateway is on.
    const reused = fake({ stored: OTHER, keychain: KEY, settings: JSON.stringify(ON) })
    expect(await runInit(["--gateway", "--yes"], reused.io)).toBe(1)
    expect(reused.text()).toContain("Not checked: that the plugin and the gateway use the same seat")
    expect(reused.text()).not.toContain("The gateway is on.")
    expect(reused.state.stored).toBe(OTHER)
    expect(reused.state.keychain).toBe(KEY)

    // Entering the key again sets both.
    const both = fake({ stored: OTHER, keychain: OTHER, answers: ["y", "y"], secrets: [KEY], settings: JSON.stringify(ON) })
    expect(await runInit(["--gateway"], both.io)).toBe(0)
    expect(vi.mocked(both.io.ask).mock.calls[1][0]).toContain("Enter the key again to set both?")
    expect(both.state.stored).toBe(KEY)
    expect(both.state.keychain).toBe(KEY)
  })

  it("does none of it without the flag", async () => {
    const { io, state } = fake({ answers: ["y"], secrets: [KEY] })
    expect(await runInit([], io)).toBe(0)
    expect(io.post).not.toHaveBeenCalled()
    expect(io.writeFile).not.toHaveBeenCalled()
    // On macOS it reads the gateway's Keychain item once, to compare seats, and writes nothing.
    expect(state.calls.filter(call => call.command === "security").map(call => call.args)).toEqual([["find-generic-password", "-s", "sanction-seat-key", "-w"]])

    const linux = fake({ answers: ["y"], secrets: [KEY], platform: "linux" })
    expect(await runInit([], linux.io)).toBe(0)
    expect(linux.state.calls.some(call => call.command === "security")).toBe(false)
  })
})
