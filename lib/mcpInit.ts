/**
 * `npx sanction-mcp init` — set up the Sanction plugin for Claude Code.
 *
 * It runs three `claude plugin` commands: add the marketplace, install the
 * plugin, and hand the plugin a seat key. Every command is shown before it
 * runs. The key is read without echo, goes to Claude Code on stdin, and is
 * never placed in argv, printed, or written to a file by this code.
 *
 * `--gateway` also points Claude Code's model requests at the Sanction
 * gateway: the seat key goes into the macOS Keychain (on stdin again) and two
 * entries are set in Claude Code's user settings. Nothing is changed until the
 * gateway has answered that this seat can be paid for.
 *
 * All side effects go through `InitIo`, so the flow is tested without a
 * terminal, a browser, the network, the Keychain, or Claude Code.
 */

export type RunResult = { code: number; stdout: string; stderr: string }

export type InitIo = {
  /** Run a program with an argument array, never through a shell string. */
  run(command: string, args: string[], input?: string): Promise<RunResult>
  /** One visible line of input. */
  ask(question: string): Promise<string>
  /** One line of input that is not echoed. */
  askSecret(question: string): Promise<string>
  print(line: string): void
  /** Best-effort; false when no browser could be opened. */
  open(url: string): Promise<boolean>
  /** GET with the key in `x-api-key`; resolves to the HTTP status, or 0 when unreachable. */
  check(url: string, key: string): Promise<number>
  /** POST a body; resolves to the status and response text, status 0 when unreachable. */
  post(url: string, headers: Record<string, string>, body: string): Promise<{ status: number; body: string }>
  /** A file's text, or null when it does not exist. */
  readFile(path: string): Promise<string | null>
  writeFile(path: string, text: string): Promise<void>
  env: Record<string, string | undefined>
  nodeVersion: string
  interactive: boolean
  platform: string
  home: string
}

export const MARKETPLACE = "ericlovold/sanction"
export const PLUGIN = "sanction@sanction"
export const KEY_OPTION = "sanction_agent_key"
export const SEAT_PAGE = "https://getsanction.com/dashboard/connect/claude-code"
export const KEY_CHECK = "https://getsanction.com/api/v1/wallets/stats"
export const GATEWAY_URL = "https://getsanction.com/api/gateway/anthropic"
export const GATEWAY_PROBE = `${GATEWAY_URL}/v1/messages/count_tokens`
export const GATEWAY_DOCS = "https://github.com/ericlovold/sanction/blob/main/docs/GATEWAY.md#claude-code"
export const KEYCHAIN_SERVICE = "sanction-seat-key"
const KEYCHAIN_READ = ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"]
/** What Claude Code runs to fetch its credential. It prints the seat key. */
export const KEY_HELPER = `security ${KEYCHAIN_READ.join(" ")}`
const MIN_CLAUDE = [2, 1, 295]
const MIN_NODE = 20

/** The commands, as data, so what is printed is exactly what runs. */
export const STEPS: { label: string; args: string[] }[] = [
  // Sparse: the plugin needs two folders of the repository, not all of it.
  { label: "Add the Sanction marketplace", args: ["plugin", "marketplace", "add", MARKETPLACE, "--sparse", ".claude-plugin", "claude-plugin", "--json"] },
  { label: "Install the plugin", args: ["plugin", "install", PLUGIN, "--json"] },
]
const CONFIGURE_READ = ["plugin", "configure", PLUGIN, "--json"]
const CONFIGURE_WRITE = ["plugin", "configure", PLUGIN, "--values-stdin", "--json"]

const USAGE = [
  "Usage: npx sanction-mcp init [--gateway] [--yes] [--no-open]",
  "",
  "Sets up the Sanction plugin for Claude Code: adds the marketplace, installs",
  "the plugin, and stores a seat key in Claude Code's secure storage.",
  "",
  "  --gateway  Also send Claude Code's model requests through the Sanction",
  "             gateway, so the seat's budget is a hard stop (macOS only).",
  "             Usage is then paid by the wallet's stored Anthropic key at API",
  "             prices, not by your Claude login.",
  "  --yes      Run the commands without asking first.",
  "  --no-open  Print the seat page address instead of opening a browser.",
  "",
  "Set SANCTION_AGENT_KEY to supply the key without a prompt.",
].join("\n")

function atLeast(found: number[], wanted: number[]): boolean {
  for (let i = 0; i < wanted.length; i++) {
    if ((found[i] ?? 0) !== wanted[i]) return (found[i] ?? 0) > wanted[i]
  }
  return true
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value)

/** Claude Code prints one JSON object, sometimes after progress lines. */
function parseJson(stdout: string): Record<string, unknown> | null {
  const text = stdout.trim()
  for (const candidate of [text, text.slice(text.lastIndexOf("\n{") + 1), text.split("\n").at(-1) ?? ""]) {
    try {
      const value: unknown = JSON.parse(candidate)
      if (isObject(value)) return value
    } catch { /* try the next shape */ }
  }
  return null
}

/** Why a pasted value is not a seat key, or null when it looks like one. */
export function keyProblem(value: string): string | null {
  if (!value) return "No key entered."
  if (/\s/.test(value)) return "A key has no spaces or line breaks."
  if (value.startsWith("sk_")) return "That is a management key. Use the seat's pxy_ key; a management key must never be given to an agent."
  if (!/^pxy_[A-Za-z0-9_-]{16,200}$/.test(value)) return "A seat key starts with pxy_."
  return null
}

/**
 * Why the gateway cannot serve this seat, or null when it can.
 *
 * The probe is an empty token-count request: it generates nothing and costs
 * nothing. The gateway refuses it itself when the seat key is unknown, the
 * budget is spent, or the wallet has no Anthropic key. Otherwise it reaches
 * Anthropic, which checks the credential before the body, so Anthropic's
 * `invalid_request_error` is the one answer that proves the whole path.
 *
 * The whole body must be one JSON object. This answer is the only gate before
 * settings change, so a matching object after other text does not count.
 */
export function gatewayProblem(probe: { status: number; body: string }): string | null {
  let parsed: Record<string, unknown> | null = null
  try {
    const value: unknown = JSON.parse(probe.body)
    if (isObject(value)) parsed = value
  } catch { /* not JSON: no code, no upstream type */ }
  const code = typeof parsed?.code === "string" ? parsed.code : ""
  const upstream = parsed?.type === "error" && isObject(parsed.error) && typeof parsed.error.type === "string" ? parsed.error.type : ""
  if (probe.status === 400 && upstream === "invalid_request_error") return null
  if (probe.status === 0) return "Sanction could not be reached."
  if (code === "PROVIDER_NOT_CONNECTED") return "This wallet has no Anthropic key stored. A wallet admin adds one under Dashboard → Providers; then run this again."
  if (code === "PROVIDER_KEY_UNREADABLE" || upstream === "authentication_error" || upstream === "permission_error") {
    return "The wallet's stored Anthropic key did not work. A wallet admin reconnects Anthropic under Dashboard → Providers; then run this again."
  }
  if (probe.status === 402) return "This seat's budget is already used up, so Claude Code would stop on its first request."
  if (probe.status === 401) return "The gateway does not recognise that seat key."
  return `The gateway could not confirm this seat (HTTP ${probe.status}).`
}

type Settings = { path: string; value: Record<string, unknown>; text: string }

/** Claude Code's user settings, or a sentence saying why they cannot be edited. */
async function readSettings(io: InitIo): Promise<Settings | string> {
  const path = `${io.env.CLAUDE_CONFIG_DIR?.trim() || `${io.home}/.claude`}/settings.json`
  let text: string | null
  try { text = await io.readFile(path) } catch { return `Could not read ${path}.` }
  if (text === null || !text.trim()) return { path, value: {}, text: text ?? "" }
  let value: unknown
  try { value = JSON.parse(text) } catch { return `${path} is not valid JSON, so it was left alone.` }
  if (!isObject(value) || (value.env !== undefined && !isObject(value.env))) return `${path} is not in the expected shape, so it was left alone.`
  return { path, value, text }
}

/** Whether these settings already send Claude Code through the gateway with the Keychain's key. */
const gatewayOn = (value: Record<string, unknown>) =>
  value.apiKeyHelper === KEY_HELPER && isObject(value.env) && value.env.ANTHROPIC_BASE_URL === GATEWAY_URL

/** The free readiness request; see gatewayProblem. */
const probeGateway = (io: InitIo, key: string) =>
  io.post(GATEWAY_PROBE, { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": key }, "{}")

/** The seat key the gateway's Keychain item holds, or "" when there is none. */
async function keychainKey(io: InitIo): Promise<string> {
  const item = await io.run("security", KEYCHAIN_READ).catch(() => null)
  const value = item?.code === 0 ? item.stdout.trim() : ""
  return keyProblem(value) ? "" : value
}

/**
 * Say so when the gateway's Keychain item is for another seat than `key`.
 * Approvals would then go to one seat and model spend to another. It is only
 * detectable while this run holds the key: Claude Code never hands it back.
 */
async function warnOtherSeat(io: InitIo, key: string): Promise<void> {
  if (io.platform !== "darwin") return
  const other = await keychainKey(io)
  if (!other || other === key) return
  io.print(`The Keychain item ${KEYCHAIN_SERVICE} holds a different seat key. If the gateway is on, approvals now use this seat while model requests are still charged to the other one.`)
  io.print("To move the gateway to this seat, run `npx sanction-mcp init --gateway` and enter this key again when asked.")
}

/**
 * Put a seat key in the Keychain item and confirm it reads back. On stdin, so
 * the key is in no argument list; its alphabet (see keyProblem) and the
 * account's need no quoting.
 */
async function storeInKeychain(io: InitIo, key: string): Promise<boolean> {
  const account = /^[A-Za-z0-9._-]{1,64}$/.test(io.env.USER ?? "") ? io.env.USER : "sanction"
  const added = await io.run("security", ["-i"], `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${account} -w ${key}\n`)
  return added.code === 0 && (await keychainKey(io)) === key
}

const show = (args: string[]) => `claude ${args.filter(arg => arg !== "--json").join(" ")}`
const yes = (answer: string) => /^y(es)?$/i.test(answer.trim())

export async function runInit(argv: string[], io: InitIo): Promise<number> {
  const flags = new Set(argv)
  if (flags.has("--help") || flags.has("-h")) { io.print(USAGE); return 0 }
  for (const flag of flags) {
    if (flag !== "--yes" && flag !== "--no-open" && flag !== "--gateway") { io.print(`Unknown option: ${flag}\n\n${USAGE}`); return 2 }
  }
  const assumeYes = flags.has("--yes")
  const gateway = flags.has("--gateway")

  // 1. Preconditions. The plugin's hook runs on Node and needs a Claude Code
  // new enough to block the command when the hook fails.
  const node = Number(io.nodeVersion.replace(/^v/, "").split(".")[0])
  if (!(node >= MIN_NODE)) { io.print(`Node ${MIN_NODE} or newer is required; this is ${io.nodeVersion}.`); return 1 }
  const version = await io.run("claude", ["--version"]).catch(() => null)
  const found = version?.code === 0 ? version.stdout.match(/(\d+)\.(\d+)\.(\d+)/) : null
  if (!found) { io.print("Claude Code was not found on PATH. Install it from https://claude.com/claude-code, then run this again."); return 1 }
  if (!atLeast(found.slice(1, 4).map(Number), MIN_CLAUDE)) {
    io.print(`Claude Code ${MIN_CLAUDE.join(".")} or newer is required; this is ${found[0]}. Update it, then run this again.`)
    return 1
  }
  // The gateway's own preconditions also fail here, before anything changes.
  let settingsPath = ""
  let wasOn = false
  if (gateway) {
    if (io.platform !== "darwin") {
      io.print("--gateway keeps the seat key in the macOS Keychain and is not available on this system yet.")
      io.print(`Run init without it, then follow ${GATEWAY_DOCS}`)
      return 1
    }
    const settings = await readSettings(io)
    if (typeof settings === "string") { io.print(settings); return 1 }
    settingsPath = settings.path
    wasOn = gatewayOn(settings.value)
  }

  // 2. Say exactly what will run, and get a yes.
  io.print(`This sets up the Sanction plugin for Claude Code${gateway ? " and turns on the Sanction gateway" : ""}. It will run:`)
  for (const step of STEPS) io.print(`  ${show(step.args)}`)
  io.print(`  ${show(CONFIGURE_WRITE)}   (your seat key, on stdin)`)
  if (gateway) {
    io.print(`  security -i   (add-generic-password -s ${KEYCHAIN_SERVICE}, with your seat key, on stdin)`)
    io.print(`and set two entries in ${settingsPath}:`)
    io.print(`  env.ANTHROPIC_BASE_URL = ${GATEWAY_URL}`)
    io.print(`  apiKeyHelper = ${KEY_HELPER}`)
    io.print("After that, Claude Code's model usage is paid by your wallet's stored Anthropic key at API prices, not by your Claude login.")
  }
  io.print("")
  if (!assumeYes) {
    if (!io.interactive) { io.print("Not a terminal. Run it again with --yes to proceed without the question."); return 1 }
    if (!yes(await io.ask("Run these? [y/N] "))) { io.print("Nothing was changed."); return 0 }
  }

  // 3. Marketplace and plugin.
  for (const step of STEPS) {
    io.print(`${step.label}…`)
    const result = await io.run("claude", step.args)
    if (result.code !== 0 || parseJson(result.stdout)?.outcome !== "ok") {
      io.print(`That failed (${show(step.args)}).`)
      const detail = (result.stderr || result.stdout).trim().split("\n").slice(-3).join("\n")
      if (detail) io.print(detail)
      return 1
    }
  }

  // 4. The key. Leave an existing one alone unless the person says otherwise.
  const done = (key: string) => gateway ? finishWithGateway(io, key, assumeYes) : finish(io)
  const before = parseJson((await io.run("claude", CONFIGURE_READ)).stdout)
  const alreadySet = Array.isArray(before?.configured) && before.configured.includes(KEY_OPTION)
  let key = io.env.SANCTION_AGENT_KEY?.trim() ?? ""
  // The gateway needs the key itself, and Claude Code does not hand back the
  // one it stored. The Keychain may hold one, but it cannot be shown to be the
  // plugin's seat: the item is shared by every Claude Code configuration of
  // this user, and either store can have been changed since. So only a run
  // that is given the key turns the gateway on, or says that it is on.
  const alreadyOn = gateway && !key && wasOn && Boolean(await keychainKey(io))
  if (alreadySet && !key) {
    if (gateway && !alreadyOn) {
      io.print("A seat key is already stored, but the gateway needs it too and Claude Code does not hand it back.")
    } else {
      const question = gateway ? "A seat key is already stored, and the Keychain holds one for the gateway. Enter the key again to set both? [y/N] " : "A seat key is already stored. Replace it? [y/N] "
      const replace = !assumeYes && io.interactive && yes(await io.ask(question))
      if (!replace) {
        io.print("Kept the stored key.")
        const plugin = await finish(io)
        if (!gateway) return plugin
        // --gateway asked for a gateway known to be on this seat. Without the
        // key that cannot be said, so the run fails rather than pass in a script.
        io.print("")
        io.print("The gateway was not confirmed: this run was not given the seat key.")
        io.print(`The gateway settings in ${settingsPath} were already in place, and nothing of the gateway's was changed.`)
        io.print("Not checked: that the plugin and the gateway use the same seat. Claude Code does not hand back the plugin's key.")
        io.print("To set both from one key and confirm the gateway, run this again and enter the seat's key, or set SANCTION_AGENT_KEY.")
        return 1
      }
    }
  }
  if (key) {
    const problem = keyProblem(key)
    if (problem) { io.print(`SANCTION_AGENT_KEY: ${problem}`); return 1 }
  } else {
    if (!io.interactive) { io.print("No key to store. Set SANCTION_AGENT_KEY, or run this in a terminal."); return 1 }
    io.print("Create a seat for this machine and copy its key:")
    io.print(`  ${SEAT_PAGE}`)
    if (!flags.has("--no-open") && !(await io.open(SEAT_PAGE))) io.print("  (Could not open a browser; open that address yourself.)")
    for (let attempt = 0; attempt < 3 && !key; attempt++) {
      const entered = (await io.askSecret("Paste the seat key (it will not be shown): ")).trim()
      const problem = keyProblem(entered)
      if (problem) io.print(problem)
      else key = entered
    }
    if (!key) { io.print("No valid key entered. The plugin is installed; run this again when you have the key."); return 1 }
  }

  // 5. Check the key with Sanction before storing it. This endpoint answers
  // 200 to a live seat key and 400 to a key it does not recognise (no wallet
  // can be derived from it); 401 and 403 are refusals too. Anything else is an
  // outage or a rate limit, which must not block setup.
  const status = await io.check(KEY_CHECK, key)
  if (status === 400 || status === 401 || status === 403) { io.print("Sanction does not recognise that key. Check that the seat is active and the key is complete, then run this again."); return 1 }
  if (status !== 200) io.print(status === 0 ? "Could not reach Sanction to check the key. Storing it anyway." : `Sanction could not check the key just now (HTTP ${status}). Storing it anyway.`)

  // A seat change while the Keychain serves another seat: prove the new seat
  // first, so a refusal cannot leave approvals on one seat and model requests
  // on the other.
  if (gateway) {
    const current = await keychainKey(io)
    const problem = current && current !== key ? gatewayProblem(await probeGateway(io, key)) : null
    if (problem) {
      io.print(`The seat key was not changed. The Keychain item ${KEYCHAIN_SERVICE} is for another seat, and the gateway cannot serve this one: ${problem}`)
      return 1
    }
  }

  // 6. Store it. The key travels on stdin only.
  const saved = await io.run("claude", CONFIGURE_WRITE, JSON.stringify({ [KEY_OPTION]: key }))
  const savedKeys = parseJson(saved.stdout)?.saved
  if (saved.code !== 0 || !Array.isArray(savedKeys) || !savedKeys.includes(KEY_OPTION)) {
    io.print("Claude Code did not store the key. Open /plugin in Claude Code, select Sanction on the Installed tab, and choose Configure.")
    return 1
  }
  io.print("Key stored in Claude Code's secure storage.")
  // Without the flag the Keychain is only read: an earlier `--gateway` run may
  // have left it on another seat, and this is the one moment that shows.
  if (!gateway) await warnOtherSeat(io, key)
  return done(key)
}

async function finish(io: InitIo): Promise<number> {
  const after = parseJson((await io.run("claude", CONFIGURE_READ)).stdout)
  if (!Array.isArray(after?.unconfigured) || after.unconfigured.length > 0) {
    io.print("The plugin is installed but still has no key. Run this again, or set it under /plugin → Installed → Sanction → Configure.")
    return 1
  }
  io.print("")
  io.print("The plugin is set up. Start a new Claude Code session (or run /reload-plugins) and ask it to run:")
  io.print("  git push --dry-run")
  io.print("It is blocked until you approve that request in Sanction. Retry it in the same session and it runs once.")
  return 0
}

/** The plugin's result stands on its own; a gateway that was not turned on makes the run fail. */
async function finishWithGateway(io: InitIo, key: string, assumeYes: boolean): Promise<number> {
  const plugin = await finish(io)
  if (plugin !== 0) return plugin
  io.print("")
  return (await turnOnGateway(io, key, assumeYes)) ? 0 : 1
}

async function turnOnGateway(io: InitIo, key: string, assumeYes: boolean): Promise<boolean> {
  const unchanged = "Claude Code's settings and the Keychain were not changed."

  // 1. Ask the gateway before touching anything: settings that point Claude
  // Code at a gateway that cannot pay for it would stop Claude Code working.
  const problem = gatewayProblem(await probeGateway(io, key))
  // The plugin may just have been given this key while the Keychain keeps an older one.
  const stop = async (reason: string) => { io.print(reason); io.print(unchanged); await warnOtherSeat(io, key); return false }
  if (problem) return stop(`The gateway was not turned on. ${problem}`)

  // 2. Read the settings again: installing the plugin writes to this file.
  const settings = await readSettings(io)
  if (typeof settings === "string") return stop(`The gateway was not turned on. ${settings}`)
  const { path, value, text } = settings
  const env = isObject(value.env) ? value.env : {}
  const consent = async (question: string) => !assumeYes && io.interactive && yes(await io.ask(question))
  const clashes = [
    value.apiKeyHelper !== undefined && value.apiKeyHelper !== KEY_HELPER ? "apiKeyHelper" : "",
    env.ANTHROPIC_BASE_URL !== undefined && env.ANTHROPIC_BASE_URL !== GATEWAY_URL ? "env.ANTHROPIC_BASE_URL" : "",
  ].filter(Boolean)
  if (clashes.length > 0) {
    if (!(await consent(`${path} already sets ${clashes.join(" and ")} to something else. Replace? [y/N] `))) return stop(`The gateway was not turned on: ${path} already sets ${clashes.join(" and ")}, and it was left as it is.`)
  }

  // 3. The Keychain. The item is shared by every Claude Code configuration of
  // this user. If it holds another seat's key and these settings do not read
  // it yet, some other configuration may: replacing it would move that one's
  // model requests to this seat.
  const usesItem = value.apiKeyHelper === KEY_HELPER
  const previous = await keychainKey(io)
  if (previous && previous !== key && !usesItem
    && !(await consent(`The Keychain item ${KEYCHAIN_SERVICE} holds another seat's key, and ${path} does not use it yet. Another Claude Code configuration may. Replace it? [y/N] `))) {
    io.print(`The gateway was not turned on: the Keychain item ${KEYCHAIN_SERVICE} holds another seat's key, which another Claude Code configuration may be using.`)
    io.print(`If nothing else uses it, remove it with \`security delete-generic-password -s ${KEYCHAIN_SERVICE}\` and run this again.`)
    io.print(unchanged)
    return false
  }
  if (!(await storeInKeychain(io, key))) {
    io.print("The gateway was not turned on. The macOS Keychain did not store the key.")
    io.print("Claude Code's settings were not changed.")
    return false
  }

  // 4. The two settings, with everything else in the file kept. Nothing is
  // written when they are already there.
  if (!gatewayOn(value)) {
    let changed = false
    try {
      // The file may have changed since it was read (an editor, Claude Code
      // itself, a pause at a question above). That edit is never written over.
      changed = ((await io.readFile(path)) ?? "") !== text
      if (changed) throw new Error("settings changed")
      await io.writeFile(path, JSON.stringify({ ...value, env: { ...env, ANTHROPIC_BASE_URL: GATEWAY_URL }, apiKeyHelper: KEY_HELPER }, null, 2) + "\n")
    } catch {
      io.print(changed ? `The gateway was not turned on. ${path} changed while this was running, so it was not written. Run this again.` : `The gateway was not turned on. Could not write ${path}.`)
      // These settings already read the item: the new key stays, with the plugin's.
      if (usesItem) { io.print(`The Keychain item ${KEYCHAIN_SERVICE} holds this seat's key.`); return false }
      const undone = previous ? await storeInKeychain(io, previous) : (await io.run("security", ["delete-generic-password", "-s", KEYCHAIN_SERVICE]).catch(() => null))?.code === 0
      io.print(undone ? "The Keychain was put back as it was." : `The seat key is in the Keychain; remove it with: security delete-generic-password -s ${KEYCHAIN_SERVICE}`)
      return false
    }
  }

  io.print("The gateway is on. New Claude Code sessions send model requests through Sanction, paid by your wallet's stored Anthropic key at API prices.")
  io.print(`  Settings: ${path} (env.ANTHROPIC_BASE_URL and apiKeyHelper)`)
  io.print(`  Seat key: Keychain item ${KEYCHAIN_SERVICE}`)
  io.print("When the seat's budget cannot cover a request, Claude Code shows API Error 402. Each request reserves its largest possible cost first, so leave headroom.")
  // Claude Code ranks both above apiKeyHelper, wherever they are set, and would
  // send that credential to the gateway in place of the seat key.
  for (const name of ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"]) {
    const where = [io.env[name] ? "in this shell" : "", env[name] !== undefined ? `under env in ${path}` : ""].filter(Boolean).join(" and ")
    if (where) io.print(`${name} is set ${where}. Claude Code sends it instead of the seat key, and the gateway refuses it; remove it.`)
  }
  // Taking a variable out of a profile does not clear the shell that is already open.
  const inShell = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"].filter(name => io.env[name])
  if (inShell.length > 0) io.print(`In this shell, before starting Claude Code: unset ${inShell.join(" ")}`)
  io.print("To turn it off, remove those two settings and, if no other Claude Code configuration uses the item, run:")
  io.print(`  security delete-generic-password -s ${KEYCHAIN_SERVICE}`)
  return true
}
