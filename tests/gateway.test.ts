import { describe, it, expect } from "vitest"
import { costUsd, GATEWAY_PROVIDERS, isMeteredPath, makeStreamMeter, METERED_PATHS, tokenBudgetUsd, forceStreamUsage } from "../lib/gateway"

describe("costUsd — longest-prefix pricing match", () => {
  it("prices 1M in / 1M out for a known model", () => {
    // gpt-4o-mini = [0.15, 0.6] per 1M
    expect(costUsd("gpt-4o-mini", 1_000_000, 1_000_000)).toBe(0.75)
  })

  it("most-specific prefix wins over a shorter one", () => {
    // 'gpt-4o-mini' must NOT fall back to 'gpt-4o' (2.5/10)
    expect(costUsd("gpt-4o-mini", 1_000_000, 0)).toBe(0.15)
    expect(costUsd("gpt-4o", 1_000_000, 0)).toBe(2.5)
    // gemini-flash-lite beats gemini-flash beats gemini
    expect(costUsd("gemini-flash-lite", 1_000_000, 0)).toBe(0.0375)
    expect(costUsd("gemini-flash", 1_000_000, 0)).toBe(0.075)
  })

  it("is case-insensitive", () => {
    expect(costUsd("Claude-Opus-4", 1000, 1000)).toBe(costUsd("claude-opus-4", 1000, 1000))
  })

  it("meters an unknown model at the conservative fallback, never as free", () => {
    // Fail closed on the money path: an unpriced model bills at the most
    // expensive rate in the table (currently o1 at 15/60; the o*-pro ultra
    // tiers are excluded) instead of bypassing every budget. Derived, so it
    // tracks the table.
    expect(costUsd("totally-unknown-model", 1_000_000, 1_000_000)).toBe(75)
    expect(costUsd("gpt-5.2-turbo", 1_000_000, 0)).toBe(15)
    // the excluded ultra tier still meters at its own list rate
    expect(costUsd("o1-pro", 1_000_000, 1_000_000)).toBe(750)
  })

  it("prices the current Claude tiers", () => {
    // Verified against the Claude pricing reference 2026-08-01
    expect(costUsd("claude-fable-5", 1_000_000, 1_000_000)).toBe(60) // 10 + 50
    expect(costUsd("claude-opus-5", 1_000_000, 1_000_000)).toBe(30) // 5 + 25
    expect(costUsd("claude-sonnet-5", 1_000_000, 1_000_000)).toBe(18) // 3 + 15
    expect(costUsd("claude-haiku-4-5", 1_000_000, 1_000_000)).toBe(6) // 1 + 5
  })

  it("computes a mixed in/out charge", () => {
    // claude-opus = [5, 25]; 1000 in + 1000 out = (5000 + 25000)/1e6 = 0.03
    expect(costUsd("claude-opus-4", 1000, 1000)).toBe(0.03)
  })
})

describe("GATEWAY_PROVIDERS.extract — per-provider usage shape", () => {
  it("anthropic input/output tokens", () => {
    const u = GATEWAY_PROVIDERS.anthropic.extract({ model: "claude-x", usage: { input_tokens: 10, output_tokens: 4 } }, "v1/messages")
    expect(u).toEqual({ model: "claude-x", tokensIn: 10, tokensOut: 4 })
  })

  it("openai prompt/completion tokens (Chat Completions)", () => {
    const u = GATEWAY_PROVIDERS.openai.extract({ model: "gpt-4o", usage: { prompt_tokens: 20, completion_tokens: 5 } }, "v1/chat/completions")
    expect(u).toEqual({ model: "gpt-4o", tokensIn: 20, tokensOut: 5 })
  })

  it("openai input/output tokens (Responses API — the AI SDK native default)", () => {
    const u = GATEWAY_PROVIDERS.openai.extract({ model: "gpt-5", usage: { input_tokens: 12, output_tokens: 8 } }, "v1/responses")
    expect(u).toEqual({ model: "gpt-5", tokensIn: 12, tokensOut: 8 })
  })

  it("perplexity prompt/completion tokens (OpenAI-compatible shape)", () => {
    const u = GATEWAY_PROVIDERS.perplexity.extract({ model: "sonar-pro", usage: { prompt_tokens: 30, completion_tokens: 11 } }, "chat/completions")
    expect(u).toEqual({ model: "sonar-pro", tokensIn: 30, tokensOut: 11 })
  })

  it("gemini usageMetadata, model from path when modelVersion absent", () => {
    const u = GATEWAY_PROVIDERS.gemini.extract({ usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3 } }, "v1beta/models/gemini-2.5-flash:generateContent")
    expect(u).toEqual({ model: "gemini-2.5-flash", tokensIn: 7, tokensOut: 3 })
  })

  it("returns null when there is no usage to meter", () => {
    expect(GATEWAY_PROVIDERS.anthropic.extract({ model: "claude-x" }, "x")).toBeNull()
    expect(GATEWAY_PROVIDERS.openai.extract({}, "x")).toBeNull()
    expect(GATEWAY_PROVIDERS.gemini.extract({}, "x")).toBeNull()
    expect(GATEWAY_PROVIDERS.perplexity.extract({ model: "sonar" }, "x")).toBeNull()
  })
})

describe("makeStreamMeter — accumulates SSE usage", () => {
  it("accepts cumulative Anthropic delta input but preserves prior input when absent", () => {
    const m = makeStreamMeter("anthropic")
    m.feed({ type: "message_start", message: { usage: { output_tokens: 1 } } })
    m.feed({ type: "message_delta", usage: { input_tokens: 10, output_tokens: 4 } })
    expect(m.result()).toMatchObject({ tokensIn: 10, tokensOut: 4 })
    expect(m.hasCompleteUsage()).toBe(true)
    m.feed({ type: "message_delta", usage: { output_tokens: 5 } })
    expect(m.result()).toMatchObject({ tokensIn: 10, tokensOut: 5 })
    expect(m.hasCompleteUsage()).toBe(true)
    m.feed({ type: "message_delta", usage: { input_tokens: -1, output_tokens: 6 } })
    expect(m.hasCompleteUsage()).toBe(false)
  })
  it("anthropic: input on message_start, final output on message_delta", () => {
    const m = makeStreamMeter("anthropic")
    m.feed({ type: "message_start", message: { model: "claude-x", usage: { input_tokens: 12, output_tokens: 1 } } })
    m.feed({ type: "message_delta", usage: { output_tokens: 48 } })
    expect(m.result()).toEqual({ model: "claude-x", tokensIn: 12, tokensOut: 48 })
  })

  it("openai: reads usage from the final chunk (Chat Completions)", () => {
    const m = makeStreamMeter("openai")
    m.feed({ model: "gpt-4o", usage: { prompt_tokens: 20, completion_tokens: 30 } })
    expect(m.result()).toEqual({ model: "gpt-4o", tokensIn: 20, tokensOut: 30 })
  })

  it("openai: reads nested usage on the terminal event (Responses API)", () => {
    const m = makeStreamMeter("openai")
    m.feed({ type: "response.completed", response: { model: "gpt-5", usage: { input_tokens: 30, output_tokens: 12 } } })
    expect(m.result()).toEqual({ model: "gpt-5", tokensIn: 30, tokensOut: 12 })
  })

  it("perplexity: reads usage from stream chunks like openai", () => {
    const m = makeStreamMeter("perplexity")
    m.feed({ model: "sonar-pro", usage: { prompt_tokens: 40, completion_tokens: 9 } })
    expect(m.result()).toEqual({ model: "sonar-pro", tokensIn: 40, tokensOut: 9 })
  })

  it("gemini: reads usageMetadata", () => {
    const m = makeStreamMeter("gemini")
    m.feed({ modelVersion: "gemini-2.5", usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 7 } })
    expect(m.result()).toEqual({ model: "gemini-2.5", tokensIn: 5, tokensOut: 7 })
  })
})

describe("cached / thinking / array-shaped usage", () => {
  it("o1-pro and o3-pro get their own rates, not o1's or the fallback", () => {
    expect(costUsd("o1-pro-2025-03-19", 1_000_000, 1_000_000)).toBe(750) // 150 + 600
    expect(costUsd("o3-pro", 1_000_000, 1_000_000)).toBe(100) // 20 + 80
    expect(costUsd("o1", 1_000_000, 1_000_000)).toBe(75) // 15 + 60 unchanged
  })

  it("anthropic: cache writes and reads are part of the prompt and priced at 1.25x / 0.1x", () => {
    const u = GATEWAY_PROVIDERS.anthropic.extract(
      {
        model: "claude-sonnet-5",
        usage: { input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000, cache_read_input_tokens: 1_000_000, output_tokens: 1_000_000 },
      },
      "v1/messages",
    )!
    expect(u).toEqual({
      model: "claude-sonnet-5",
      tokensIn: 3_000_000,
      tokensOut: 1_000_000,
      cacheWriteTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
    })
    // sonnet [3, 15]: 1M base (3) + 1M write (3.75) + 1M read (0.3) + 1M out (15)
    expect(costUsd(u.model, u.tokensIn, u.tokensOut, u)).toBe(22.05)
  })

  it("anthropic: 1-hour cache writes bill at 2x", () => {
    const u = GATEWAY_PROVIDERS.anthropic.extract(
      {
        model: "claude-sonnet-5",
        usage: {
          input_tokens: 0,
          cache_creation_input_tokens: 2_000_000,
          cache_creation: { ephemeral_5m_input_tokens: 1_000_000, ephemeral_1h_input_tokens: 1_000_000 },
          output_tokens: 0,
        },
      },
      "v1/messages",
    )!
    // 1M * 3 * 1.25 + 1M * 3 * 2 = 3.75 + 6
    expect(costUsd(u.model, u.tokensIn, u.tokensOut, u)).toBe(9.75)
  })

  it("anthropic: preserves explicit zero cache counts without inventing omitted counts", () => {
    const usage = { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 0 }
    const extracted = GATEWAY_PROVIDERS.anthropic.extract({ usage }, "v1/messages")
    expect(extracted).toMatchObject({ tokensIn: 10, cacheWriteTokens: 0 })
    expect(extracted).not.toHaveProperty("cacheReadTokens")

    const m = makeStreamMeter("anthropic")
    m.feed({ type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 0 } } })
    expect(m.result()).toMatchObject({ tokensIn: 10, cacheReadTokens: 0 })
    expect(m.result()).not.toHaveProperty("cacheWriteTokens")
  })

  it("anthropic stream: cache tokens from message_start are metered", () => {
    const m = makeStreamMeter("anthropic")
    m.feed({ type: "message_start", message: { model: "claude-x", usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 1 } } })
    m.feed({ type: "message_delta", usage: { output_tokens: 20 } })
    expect(m.result()).toEqual({ model: "claude-x", tokensIn: 100, tokensOut: 20, cacheReadTokens: 90 })
  })

  it("openai: cached_tokens and reasoning_tokens are subsets — never double counted", () => {
    const u = GATEWAY_PROVIDERS.openai.extract(
      {
        model: "gpt-4o",
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 500,
          prompt_tokens_details: { cached_tokens: 800 },
          completion_tokens_details: { reasoning_tokens: 300 },
        },
      },
      "v1/chat/completions",
    )
    expect(u).toEqual({ model: "gpt-4o", tokensIn: 1000, tokensOut: 500 })
  })

  it("gemini: thinking tokens bill as output", () => {
    const u = GATEWAY_PROVIDERS.gemini.extract(
      { modelVersion: "gemini-2.5-pro", usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 400 } },
      "v1beta/models/gemini-2.5-pro:generateContent",
    )
    expect(u).toEqual({ model: "gemini-2.5-pro", tokensIn: 100, tokensOut: 450 })
    const m = makeStreamMeter("gemini")
    m.feed({ modelVersion: "gemini-2.5-pro", usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 400 } })
    expect(m.result()).toEqual({ model: "gemini-2.5-pro", tokensIn: 100, tokensOut: 450 })
  })

  it("gemini: streamGenerateContent without alt=sse returns a JSON array — meter the last chunk with usage", () => {
    const u = GATEWAY_PROVIDERS.gemini.extract(
      [
        { candidates: [], usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 3 } },
        { candidates: [], usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 40 }, modelVersion: "gemini-2.5-flash" },
        { candidates: [] },
      ],
      "v1beta/models/gemini-2.5-flash:streamGenerateContent",
    )
    expect(u).toEqual({ model: "gemini-2.5-flash", tokensIn: 12, tokensOut: 40 })
  })
})

describe("isMeteredPath — where the stored provider key may go", () => {
  it("covers every gateway provider", () => {
    for (const p of Object.keys(GATEWAY_PROVIDERS)) expect(METERED_PATHS[p], p).toBeDefined()
  })

  it("allows the metered generation endpoints", () => {
    expect(isMeteredPath("anthropic", "POST", "v1/messages")).toBe(true)
    expect(isMeteredPath("anthropic", "POST", "v1/messages/count_tokens")).toBe(true)
    for (const p of ["v1/chat/completions", "v1/responses", "v1/embeddings", "v1/completions"]) {
      expect(isMeteredPath("openai", "POST", p), p).toBe(true)
    }
    expect(isMeteredPath("perplexity", "POST", "chat/completions")).toBe(true)
    expect(isMeteredPath("gemini", "POST", "v1beta/models/gemini-2.5-flash:generateContent")).toBe(true)
    expect(isMeteredPath("gemini", "POST", "v1/models/gemini-2.5-pro:streamGenerateContent")).toBe(true)
  })

  it("refuses everything else", () => {
    expect(isMeteredPath("anthropic", "POST", "v1/messages/batches")).toBe(false)
    expect(isMeteredPath("anthropic", "GET", "v1/messages")).toBe(false)
    expect(isMeteredPath("openai", "POST", "v1/files")).toBe(false)
    expect(isMeteredPath("openai", "POST", "v1/batches")).toBe(false)
    expect(isMeteredPath("gemini", "POST", "v1beta/models/gemini-2.5-flash:batchGenerateContent")).toBe(false)
    expect(isMeteredPath("gemini", "POST", "v1beta/files")).toBe(false)
    expect(isMeteredPath("constructor", "POST", "v1/messages")).toBe(false)
  })
})

describe("tokenBudgetUsd — per-agent override > wallet policy > none", () => {
  const wallet = (cents: number | null) => ({ wallet: { policy: cents == null ? null : { dailyTokenBudgetUsd: cents } } })

  it("uses the per-agent override (cents→dollars)", () => {
    expect(tokenBudgetUsd({ id: "a", walletId: "w", isActive: true, dailyTokenBudgetUsd: 5000, ...wallet(10000) })).toBe(50)
  })

  it("falls back to the wallet policy when no override", () => {
    expect(tokenBudgetUsd({ id: "a", walletId: "w", isActive: true, dailyTokenBudgetUsd: null, ...wallet(10000) })).toBe(100)
  })

  it("is null (no enforcement) when neither is set", () => {
    expect(tokenBudgetUsd({ id: "a", walletId: "w", isActive: true, dailyTokenBudgetUsd: null, ...wallet(null) })).toBeNull()
  })

  it("a wallet with no policy uses the inherited default; its own policy or an override still wins", () => {
    const inherited = { dailyTokenBudgetUsd: 2500 }
    expect(tokenBudgetUsd({ id: "a", walletId: "w", isActive: true, dailyTokenBudgetUsd: null, ...wallet(null) }, inherited)).toBe(25)
    expect(tokenBudgetUsd({ id: "a", walletId: "w", isActive: true, dailyTokenBudgetUsd: null, ...wallet(10000) }, inherited)).toBe(100)
    expect(tokenBudgetUsd({ id: "a", walletId: "w", isActive: true, dailyTokenBudgetUsd: 400, ...wallet(null) }, inherited)).toBe(4)
  })
})

describe("forceStreamUsage — metering is not the caller's choice", () => {
  const decode = (b: ArrayBuffer | undefined) => JSON.parse(new TextDecoder().decode(b!))
  const encode = (o: unknown) => new TextEncoder().encode(JSON.stringify(o)).buffer as ArrayBuffer

  it("adds include_usage to an OpenAI stream that omitted it (the bypass)", () => {
    const out = forceStreamUsage("openai", encode({ model: "gpt-4o", stream: true }))
    expect(decode(out).stream_options).toEqual({ include_usage: true })
  })

  it("preserves other stream_options while forcing include_usage", () => {
    const out = forceStreamUsage("openai", encode({ stream: true, stream_options: { foo: 1 } }))
    expect(decode(out).stream_options).toEqual({ foo: 1, include_usage: true })
  })

  it("leaves non-streaming requests untouched", () => {
    const body = encode({ model: "gpt-4o", stream: false })
    expect(forceStreamUsage("openai", body)).toBe(body)
  })

  it("leaves providers that stream usage by default untouched", () => {
    const body = encode({ stream: true })
    expect(forceStreamUsage("anthropic", body)).toBe(body)
    expect(forceStreamUsage("gemini", body)).toBe(body)
  })

  it("returns unparseable or empty bodies unchanged rather than corrupting them", () => {
    const junk = new TextEncoder().encode("not json").buffer as ArrayBuffer
    expect(forceStreamUsage("openai", junk)).toBe(junk)
    expect(forceStreamUsage("openai", undefined)).toBeUndefined()
    const arr = encode([1, 2, 3])
    expect(forceStreamUsage("openai", arr)).toBe(arr)
  })
})
