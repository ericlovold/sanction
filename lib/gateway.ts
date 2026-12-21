import { db } from "./db"
import { inheritedTokenDefaults, walletAncestorChain, type TokenDefaults, type WalletBudgetNode } from "./cascadeBudget"
import { walletSubtreeIds } from "./poolAccess"

// LLM gateway: agents point their provider client at /api/gateway/<provider>/…
// and authenticate with their Sanction agent key (x-sanction-key header). We
// forward the request to the real provider, read token usage off the response,
// and meter it — no per-call instrumentation by the agent.

// tokensIn is the full prompt size. The cache fields are the subset of it that
// bills at a cache rate instead of the base input rate.
export type GatewayUsage = {
  model: string
  tokensIn: number
  tokensOut: number
  cacheWriteTokens?: number
  cacheWrite1hTokens?: number
  cacheReadTokens?: number
}

type CacheUsage = Pick<GatewayUsage, "cacheWriteTokens" | "cacheWrite1hTokens" | "cacheReadTokens">

type AnthropicUsage = {
  input_tokens?: number
  output_tokens?: number
  cache_creation_input_tokens?: number
  cache_read_input_tokens?: number
  cache_creation?: { ephemeral_1h_input_tokens?: number }
}

// Anthropic's input_tokens excludes cache writes and reads; both are billed
// (writes at a premium), so the prompt total is the sum of all three.
function anthropicInput(u: AnthropicUsage): { tokensIn: number } & CacheUsage {
  const write = u.cache_creation_input_tokens ?? 0
  const write1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0
  const read = u.cache_read_input_tokens ?? 0
  return {
    tokensIn: (u.input_tokens ?? 0) + write + read,
    ...(u.cache_creation_input_tokens != null ? { cacheWriteTokens: write } : {}),
    ...(write1h ? { cacheWrite1hTokens: write1h } : {}),
    ...(u.cache_read_input_tokens != null ? { cacheReadTokens: read } : {}),
  }
}

type GeminiUsageMetadata = { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number; totalTokenCount?: number; toolUsePromptTokenCount?: number }

const validTokenCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0

// Google defines totalTokenCount as prompt + tool prompts + thoughts + candidates.
// Omitted candidate counts are safe only when a total accounts for them. Never
// infer zero visible output just because the provider omitted its counter.
function geminiCandidateTokens(u: GeminiUsageMetadata): number | undefined {
  if (u.candidatesTokenCount != null) return u.candidatesTokenCount
  if (validTokenCount(u.totalTokenCount) && validTokenCount(u.promptTokenCount) &&
      validTokenCount(u.thoughtsTokenCount ?? 0) && (u.toolUsePromptTokenCount ?? 0) === 0) {
    const candidates = u.totalTokenCount - u.promptTokenCount - (u.thoughtsTokenCount ?? 0)
    if (validTokenCount(candidates)) return candidates
  }
}

export function hasCompleteGeminiUsage(u: GeminiUsageMetadata | undefined): boolean {
  if (!u || !validTokenCount(u.promptTokenCount) || !validTokenCount(u.thoughtsTokenCount ?? 0) ||
      (u.toolUsePromptTokenCount ?? 0) !== 0) return false
  const candidates = geminiCandidateTokens(u)
  if (!validTokenCount(candidates)) return false
  const total = u.promptTokenCount + candidates + (u.thoughtsTokenCount ?? 0)
  return Number.isSafeInteger(total) && (u.totalTokenCount == null ||
    validTokenCount(u.totalTokenCount) && u.totalTokenCount === total)
}

// Thinking tokens bill at the output rate but are reported outside
// candidatesTokenCount.
function geminiTokens(u: GeminiUsageMetadata): { tokensIn: number; tokensOut: number } {
  return { tokensIn: u.promptTokenCount ?? 0, tokensOut: (geminiCandidateTokens(u) ?? 0) + (u.thoughtsTokenCount ?? 0) }
}

export const GATEWAY_PROVIDERS: Record<
  string,
  { baseUrl: string; extract: (body: unknown, path: string) => GatewayUsage | null }
> = {
  anthropic: {
    baseUrl: "https://api.anthropic.com",
    extract: (body) => {
      const b = body as { model?: string; usage?: AnthropicUsage }
      if (!b?.usage) return null
      return { model: b.model ?? "claude", ...anthropicInput(b.usage), tokensOut: b.usage.output_tokens ?? 0 }
    },
  },
  openai: {
    baseUrl: "https://api.openai.com",
    // Handles both Chat Completions (prompt/completion_tokens) and the Responses
    // API (input/output_tokens) — the AI SDK's native OpenAI provider uses the
    // latter by default, so we must meter both or those calls record zero.
    // Cached input (prompt_tokens_details.cached_tokens) is already inside
    // prompt_tokens/input_tokens and reasoning tokens inside the output count,
    // so neither is added again. Cached input meters at the full input rate.
    extract: (body) => {
      const b = body as { model?: string; usage?: { prompt_tokens?: number; completion_tokens?: number; input_tokens?: number; output_tokens?: number } }
      const u = b?.usage
      if (!u) return null
      const tokensIn = u.prompt_tokens ?? u.input_tokens ?? 0
      const tokensOut = u.completion_tokens ?? u.output_tokens ?? 0
      if (!tokensIn && !tokensOut) return null
      return { model: b.model ?? "gpt", tokensIn, tokensOut }
    },
  },
  perplexity: {
    // OpenAI-compatible Chat Completions shape; usage arrives on the response
    // body (and in-stream on the final chunks, no opt-in flag needed).
    baseUrl: "https://api.perplexity.ai",
    extract: (body) => {
      const b = body as { model?: string; usage?: { prompt_tokens?: number; completion_tokens?: number } }
      const u = b?.usage
      if (!u) return null
      const tokensIn = u.prompt_tokens ?? 0
      const tokensOut = u.completion_tokens ?? 0
      if (!tokensIn && !tokensOut) return null
      return { model: b.model ?? "sonar", tokensIn, tokensOut }
    },
  },
  gemini: {
    baseUrl: "https://generativelanguage.googleapis.com",
    extract: (body, path) => {
      type GeminiBody = { modelVersion?: string; usageMetadata?: GeminiUsageMetadata }
      // streamGenerateContent without alt=sse answers with a JSON array of
      // chunks; usage is cumulative, so the last chunk carrying it is the total.
      const b = Array.isArray(body)
        ? (body as GeminiBody[]).findLast((c) => c?.usageMetadata)
        : (body as GeminiBody)
      if (!b?.usageMetadata) return null
      const model = b.modelVersion ?? path.match(/models\/([^:/]+)/)?.[1] ?? "gemini"
      return { model, ...geminiTokens(b.usageMetadata) }
    },
  },
}

// Endpoints the wallet's STORED provider key may be injected into: POST calls
// whose responses carry usage the gateway meters. Anything else (batches,
// files, fine-tuning, assistants…) cannot reserve its cost, so POST requests
// to those endpoints are refused with either stored or caller-owned keys.
// Paths are relative to the provider base URL, without the query string.
export const METERED_PATHS: Record<string, RegExp[]> = {
  anthropic: [/^v1\/messages$/, /^v1\/messages\/count_tokens$/],
  openai: [/^v1\/chat\/completions$/, /^v1\/responses$/, /^v1\/embeddings$/, /^v1\/completions$/],
  perplexity: [/^(v1\/)?chat\/completions$/],
  gemini: [/^v1(alpha|beta)?\/models\/[^/:]+:(generateContent|streamGenerateContent)$/],
}

export function isMeteredPath(provider: string, method: string, path: string): boolean {
  if (method !== "POST" || !Object.hasOwn(METERED_PATHS, provider)) return false
  return METERED_PATHS[provider].some((re) => re.test(path))
}

// Approximate USD per 1M tokens [input, output]. Longest prefix match wins.
// These are estimates for cost tracking; tune as provider pricing changes.
// Per-MTok [input, output] USD. Verified against the Claude pricing reference
// 2026-08-01: Opus 5/4.8/4.7/4.6 are $5/$25 (the old $15/$75 metered Opus at
// 3x actual). Sonnet 5 lists $3/$15 — its $2/$10 introductory rate ends
// 2026-08-31, so we meter at list and never under-enforce. Fable/Mythos 5
// are the $10/$50 tier.
const PRICING: Array<[string, number, number]> = [
  ["claude-fable", 10, 50],
  ["claude-mythos", 10, 50],
  ["claude-opus", 5, 25],
  ["claude-sonnet", 3, 15],
  ["claude-haiku", 1, 5],
  ["gpt-4o-mini", 0.15, 0.6],
  ["gpt-4o", 2.5, 10],
  ["gpt-4.1", 2, 8],
  // o1-pro / o3-pro: provider list price. Without their own keys o1-pro
  // matched the shorter "o1" (a tenth of list).
  ["o1-pro", 150, 600],
  ["o3-pro", 20, 80],
  ["o1", 15, 60],
  ["sonar-deep-research", 2, 8],
  ["sonar-reasoning-pro", 2, 8],
  ["sonar-reasoning", 1, 5],
  ["sonar-pro", 3, 15],
  ["sonar", 1, 1],
  ["gemini-2.5-pro", 1.25, 10],
  ["gemini-3-pro", 2, 12],
  ["gemini-pro", 1.25, 5],
  ["gemini-flash-lite", 0.0375, 0.15],
  ["gemini-flash", 0.075, 0.3],
  ["gemini", 0.075, 0.3],
]

// An unpriced model must never meter as free — this sits on a hard-enforcement
// path, and `return 0` here made every model outside the table invisible to
// budgets and pooled caps (fail-open, against the atomic-authorization
// principle). Unknown models meter at the highest rate in the table instead:
// over-charging a budget is recoverable; a bypassed cap is not.
// OpenAI's "-pro" reasoning tiers (o1-pro, o3-pro, …) are an order of
// magnitude above everything else and are excluded, so one ultra tier does
// not make every unpriced model bill at 10x.
const ULTRA_TIER = /^o\d+-pro$/
const FALLBACK_RATE: [number, number] = PRICING.filter(([k]) => !ULTRA_TIER.test(k)).reduce(
  (max, [, tin, tout]) => (tin + tout > max[0] + max[1] ? [tin, tout] : max),
  [0, 0] as [number, number],
)

const warnedUnpricedModels = new Set<string>()

// Anthropic prompt-cache multipliers on the base input rate: 5-minute writes
// 1.25x, 1-hour writes 2x, reads 0.1x.
const CACHE_WRITE_MULT = 1.25
const CACHE_WRITE_1H_MULT = 2
const CACHE_READ_MULT = 0.1

export function costUsd(model: string, tokensIn: number, tokensOut: number, cache: CacheUsage = {}): number {
  const m = model.toLowerCase()
  const hit = PRICING.filter(([k]) => m.includes(k)).sort((a, b) => b[0].length - a[0].length)[0]
  const [rateIn, rateOut] = hit ? [hit[1], hit[2]] : FALLBACK_RATE
  if (!hit && !warnedUnpricedModels.has(m)) {
    warnedUnpricedModels.add(m)
    console.warn(
      `[gateway] no pricing entry for model "${model}" — metering at the conservative fallback rate ($${rateIn}/$${rateOut} per MTok). Add it to PRICING in lib/gateway.ts.`,
    )
  }
  const write = cache.cacheWriteTokens ?? 0
  const write1h = Math.min(cache.cacheWrite1hTokens ?? 0, write)
  const read = cache.cacheReadTokens ?? 0
  const inputUnits =
    tokensIn - write - read + (write - write1h) * CACHE_WRITE_MULT + write1h * CACHE_WRITE_1H_MULT + read * CACHE_READ_MULT
  return Number((((inputUnits * rateIn) + (tokensOut * rateOut)) / 1e6).toFixed(6))
}

export function dayStart(): Date {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  return d
}

type GatewayAgent = {
  id: string
  walletId: string
  isActive: boolean
  dailyTokenBudgetUsd: number | null
  monthlyTokenBudgetUsd?: number | null
  wallet: { policy: { dailyTokenBudgetUsd: number; monthlyTokenBudgetUsd?: number | null } | null }
}

export type TokenBudgetVerdict = {
  exhausted: boolean
  spent: number
  budget: number | null
  /** Which line tripped (present when exhausted; daily when legacy callers omit it). */
  horizon?: "daily" | "monthly" | "subtree-daily"
  /** The pool whose subtree cap tripped (subtree-daily only). */
  capWalletId?: string
}

function monthStart(d = new Date()): Date {
  const out = new Date(d)
  out.setDate(1)
  out.setHours(0, 0, 0, 0)
  return out
}

/** Effective daily token budget in dollars: the agent's own limit, else its
 *  wallet's policy, else `inherited` (the nearest policy above a wallet that
 *  has none). Null only when no wallet up the tree has a policy. */
export function tokenBudgetUsd(agent: GatewayAgent, inherited: TokenDefaults | null = null): number | null {
  const cents = agent.dailyTokenBudgetUsd ?? (agent.wallet.policy ?? inherited)?.dailyTokenBudgetUsd
  return cents == null ? null : cents / 100
}

/** Effective monthly token budget in dollars — opt-in, so null unless set. */
export function monthlyTokenBudgetUsd(agent: GatewayAgent, inherited: TokenDefaults | null = null): number | null {
  const cents = agent.monthlyTokenBudgetUsd ?? (agent.wallet.policy ?? inherited)?.monthlyTokenBudgetUsd
  return cents == null ? null : cents / 100
}

async function agentSpentSince(agentId: string, since: Date): Promise<number> {
  const agg = await db.tokenLog.aggregate({ where: { agentId, createdAt: { gte: since } }, _sum: { costUsd: true } })
  return agg._sum.costUsd ?? 0
}

/** Pre-call token budget wall, three horizons checked cheapest-first:
 *  1. the seat's daily budget (agent override ?? wallet policy default)
 *  2. the seat's monthly budget (opt-in, agent override ?? wallet policy)
 *  3. pooled subtree daily caps up the wallet tree — today's token cost summed
 *     across every seat under any ancestor that sets subtreeDailyTokenCapUsd.
 *     This is the department-level hard stop: individual seats can all be
 *     under their own limits and the channel still cannot exceed its pool.
 *  A wallet with no policy of its own takes the per-agent defaults from the
 *  nearest wallet above it, so the ancestor walk runs first in that case. */
export async function isBudgetExhausted(agent: GatewayAgent): Promise<TokenBudgetVerdict> {
  // The walk is only needed up front when the wallet has no policy; otherwise
  // it waits until the per-agent lines have passed, as before.
  let chain: WalletBudgetNode[] | null = agent.wallet.policy ? null : await walletAncestorChain(db, agent.walletId)
  const inherited = chain ? inheritedTokenDefaults(chain) : null
  const daily = tokenBudgetUsd(agent, inherited)
  let spentToday = 0
  if (daily != null) {
    spentToday = await agentSpentSince(agent.id, dayStart())
    if (spentToday >= daily) return { exhausted: true, spent: spentToday, budget: daily, horizon: "daily" }
  }

  const monthly = monthlyTokenBudgetUsd(agent, inherited)
  if (monthly != null) {
    const spentMonth = await agentSpentSince(agent.id, monthStart())
    if (spentMonth >= monthly) return { exhausted: true, spent: spentMonth, budget: monthly, horizon: "monthly" }
  }

  // Pooled subtree caps: walk the ancestor chain; for each pool with a token
  // cap, sum today's token cost across every seat in that pool's subtree.
  chain ??= await walletAncestorChain(db, agent.walletId)
  for (const node of chain) {
    const capCents = node.policy?.subtreeDailyTokenCapUsd
    if (capCents == null) continue
    const cap = capCents / 100
    const subtree = await walletSubtreeIds(db, node.id)
    const agg = await db.tokenLog.aggregate({
      where: { agent: { walletId: { in: subtree } }, createdAt: { gte: dayStart() } },
      _sum: { costUsd: true },
    })
    const subtreeSpent = agg._sum.costUsd ?? 0
    if (subtreeSpent >= cap) {
      return { exhausted: true, spent: subtreeSpent, budget: cap, horizon: "subtree-daily", capWalletId: node.id }
    }
  }

  return { exhausted: false, spent: spentToday, budget: daily }
}

type StreamData = {
  type?: string
  model?: string
  modelVersion?: string
  message?: { model?: string; usage?: AnthropicUsage }
  usage?: AnthropicUsage & { prompt_tokens?: number; completion_tokens?: number }
  usageMetadata?: GeminiUsageMetadata
  // OpenAI Responses API streaming nests usage on the terminal event.
  response?: { model?: string; usage?: { input_tokens?: number; output_tokens?: number } }
}

/**
 * Accumulates token usage from a provider's SSE stream. Anthropic and Gemini
 * emit usage in-stream by default; OpenAI only when the client sets
 * stream_options.include_usage. feed() each parsed `data:` JSON; result() at end.
 */
/**
 * Metering must never be optional for the party being governed.
 *
 * OpenAI-compatible providers only emit usage in a stream when the CALLER sets
 * `stream_options.include_usage`. An agent that streams without it produced no
 * usage block, so nothing was metered and no budget moved — an unbounded spend
 * hole opened by the governed party. We set the flag on the way out so the
 * choice is ours, not the caller's. Anthropic and Gemini stream usage by
 * default and are left untouched.
 *
 * Returns the (possibly rewritten) body. Any parse failure returns the original
 * bytes unchanged — a proxy must not corrupt a request it does not understand.
 * Safe because the route strips `content-length` before forwarding.
 */
export function forceStreamUsage(provider: string, body: ArrayBuffer | undefined, path?: string): ArrayBuffer | undefined {
  // Responses reports usage in its terminal event and rejects this Chat-only option.
  if (provider === "openai" && path === "v1/responses") return body
  if (!body || body.byteLength === 0) return body
  if (provider !== "openai" && provider !== "perplexity") return body
  try {
    const parsed = JSON.parse(new TextDecoder().decode(body))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return body
    const o = parsed as Record<string, unknown>
    if (o.stream !== true) return body
    const existing = (typeof o.stream_options === "object" && o.stream_options !== null ? o.stream_options : {}) as Record<string, unknown>
    if (existing.include_usage === true) return body
    o.stream_options = { ...existing, include_usage: true }
    return new TextEncoder().encode(JSON.stringify(o)).buffer as ArrayBuffer
  } catch {
    return body
  }
}

/**
 * OpenAI Responses background mode (`background: true`) answers queued with no
 * usage and settles via GET retrieval, which is not metered — so a stored key
 * must not fund it. Unparseable bodies return false: the provider can't parse
 * them either, so they can't enable background mode.
 */
export function isUnmeteredBackgroundRequest(provider: string, path: string, body: ArrayBuffer | undefined): boolean {
  if (provider !== "openai" || path !== "v1/responses" || !body || body.byteLength === 0) return false
  try {
    const parsed = JSON.parse(new TextDecoder().decode(body))
    return !!parsed && typeof parsed === "object" && !Array.isArray(parsed) && (parsed as Record<string, unknown>).background === true
  } catch {
    return false
  }
}

export function makeStreamMeter(provider: string) {
  const acc: GatewayUsage = { model: "", tokensIn: 0, tokensOut: 0 }
  let inputSeen = false
  let outputSeen = false
  const valid = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
  return {
    feed(d: StreamData) {
      if (provider === "anthropic") {
        if (d.type === "message_start" && d.message) {
          acc.model = d.message.model ?? acc.model
          if (d.message.usage) {
            Object.assign(acc, anthropicInput(d.message.usage))
            inputSeen = valid(d.message.usage.input_tokens)
          }
          acc.tokensOut = d.message.usage?.output_tokens ?? acc.tokensOut
        } else if (d.type === "message_delta" && d.usage) {
          // message_delta usage is cumulative; newer responses repeat the input
          // side here too, so take it when present.
          if (d.usage.input_tokens != null) {
            Object.assign(acc, anthropicInput(d.usage))
            inputSeen = valid(d.usage.input_tokens)
          }
          acc.tokensOut = d.usage.output_tokens ?? acc.tokensOut
          outputSeen = valid(d.usage.output_tokens)
        }
      } else if (provider === "openai" || provider === "perplexity") {
        if (d.model) acc.model = d.model
        if (d.usage) {
          inputSeen = valid(d.usage.prompt_tokens ?? d.usage.input_tokens)
          outputSeen = valid(d.usage.completion_tokens ?? d.usage.output_tokens)
          acc.tokensIn = d.usage.prompt_tokens ?? d.usage.input_tokens ?? acc.tokensIn
          acc.tokensOut = d.usage.completion_tokens ?? d.usage.output_tokens ?? acc.tokensOut
        }
        // Responses API: usage arrives nested on the terminal event.
        if (d.response?.usage) {
          inputSeen = valid(d.response.usage.input_tokens)
          outputSeen = valid(d.response.usage.output_tokens)
          acc.model = d.response.model ?? acc.model
          acc.tokensIn = d.response.usage.input_tokens ?? acc.tokensIn
          acc.tokensOut = d.response.usage.output_tokens ?? acc.tokensOut
        }
      } else if (provider === "gemini") {
        if (d.modelVersion) acc.model = d.modelVersion
        if (d.usageMetadata) {
          Object.assign(acc, geminiTokens(d.usageMetadata))
          inputSeen = valid(d.usageMetadata.promptTokenCount)
          outputSeen = hasCompleteGeminiUsage(d.usageMetadata)
        }
      }
    },
    result: () => acc,
    hasCompleteUsage: () => inputSeen && outputSeen,
  }
}

/** Record metered usage from a proxied call. */
export async function meterUsage(agentId: string, provider: string, usage: GatewayUsage): Promise<number> {
  const cost = costUsd(usage.model, usage.tokensIn, usage.tokensOut, usage)
  await db.tokenLog.create({
    select: { id: true },
    data: {
      agentId,
      model: usage.model,
      tokensIn: usage.tokensIn,
      tokensOut: usage.tokensOut,
      costUsd: cost,
      taskLabel: `gateway:${provider}`,
    },
  })
  return cost
}
