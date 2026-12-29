import { NextRequest, NextResponse } from "next/server"
import { db } from "@/lib/db"
import { frozenNote, walletFreezeState } from "@/lib/freeze"
import { observeGatewayFetch } from "@/lib/gatewayTimeline"
import { isRunId } from "@/lib/runId"
import { hashApiKey } from "@/lib/apiKey"
import { GATEWAY_PROVIDERS, isBudgetExhausted, isMeteredPath, makeStreamMeter, forceStreamUsage, isUnmeteredBackgroundRequest, hasCompleteGeminiUsage } from "@/lib/gateway"
import type { GatewayUsage } from "@/lib/gateway"
import { reserveGatewayBudget, resolveGatewayBudget, releaseGatewayBudget, GatewayWalletFrozenError, recordGatewayBudgetDenial } from "@/lib/gatewayBudget"
import { prepareGatewayRequest, GatewayReservationRequestError, validateGatewayRequestBytes } from "@/lib/gatewayRequestBudget"
import { hasProviderAuth, providerAuthHeader, type ProviderId } from "@/lib/providers"
import { decryptCredentialEnvelope } from "@/lib/credentialCrypto"
import { withTenant } from "@/lib/rls"
import { notifyTokenBudgetThreshold } from "@/lib/thresholds"
import { logger } from "@/lib/log"

export const dynamic = "force-dynamic"
// Streaming responses relay at the provider's pace; give long generations room
// so a live stream is never cut mid-flight (the old buffered path could burn
// tokens then time out at 60s with nothing delivered).
export const maxDuration = 300

const OUTPUT_LIMIT_REMEDIATION =
  "This request set no output limit, so Sanction reserved budget for the largest possible response. " +
  "Set max_completion_tokens (Chat Completions), max_output_tokens (Responses), max_tokens (Completions), " +
  "or generationConfig.maxOutputTokens (Gemini) to reserve only what you need."

const log = logger("gateway")

// Headers we must not forward upstream (Sanction auth and dashboard session,
// hop-by-hop, encoding, and our edge's client-IP / platform headers). The
// caller's own provider auth (authorization, x-api-key, x-goog-api-key) is
// deliberately forwarded — it is how bring-your-own-key works.
const STRIP_REQ = new Set([
  "host", "x-sanction-key", "x-sanction-run-id", "x-mgmt-key", "cookie", "content-length", "accept-encoding", "connection",
  "forwarded", "x-real-ip",
])
const STRIP_REQ_PREFIXES = ["x-forwarded-", "x-vercel-"]
// Response headers we re-derive (body was decoded by fetch), plus upstream
// cookies, which must never be set on Sanction's origin.
const STRIP_RES = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "set-cookie"])

// Where a client puts its provider credential. A client that can only send one
// credential (Claude Code's apiKeyHelper, an SDK's api_key) may put its Sanction
// seat key there instead; the wallet's stored provider key then pays upstream.
const PROVIDER_AUTH_HEADERS = ["authorization", "x-api-key", "x-goog-api-key"]

/** The seat key a provider-auth header carries, or null when it holds anything else. */
function carriedSeatKey(name: string, value: string | null): string | null {
  if (!value) return null
  const token = name === "authorization" ? value.replace(/^Bearer\s+/i, "") : value
  return token.startsWith("pxy_") ? token : null
}

/** The one seat key this request presents: `x-sanction-key`, or the same key
 * carried as the provider credential. Two different keys is ambiguous, and an
 * ambiguous identity is refused rather than guessed. */
function seatKey(req: NextRequest): string | null {
  const keys = new Set<string>()
  const explicit = req.headers.get("x-sanction-key")
  if (explicit) keys.add(explicit)
  for (const name of PROVIDER_AUTH_HEADERS) {
    const value = req.headers.get(name)
    // Fetch joins duplicate headers. Each provider credential must be a single
    // value so a second credential cannot be forwarded as part of the first.
    if (value?.includes(",")) return null
    const carried = carriedSeatKey(name, value)
    if (carried) keys.add(carried)
  }
  return keys.size === 1 ? [...keys][0] : null
}

async function authAgent(req: NextRequest) {
  const key = seatKey(req)
  if (!key) return null
  const agent = await db.agent.findUnique({
    where: { apiKeyHash: hashApiKey(key) },
    include: { wallet: { include: { policy: true } } },
  })
  if (!agent || !agent.isActive) return null
  // Seat expiry fails closed on the gateway too - same rule as lib/auth.ts.
  if (agent.expiresAt && agent.expiresAt <= new Date()) return null
  return agent
}

function upstreamHeaders(req: NextRequest): Headers {
  const h = new Headers()
  req.headers.forEach((v, k) => {
    const name = k.toLowerCase()
    if (STRIP_REQ.has(name) || STRIP_REQ_PREFIXES.some((p) => name.startsWith(p))) return
    // A seat key is Sanction's credential wherever the client put it. It must
    // never reach the provider.
    if (PROVIDER_AUTH_HEADERS.includes(name) && carriedSeatKey(name, v)) return
    h.set(k, v)
  })
  return h
}

function passthroughResponse(upstream: Response, body: BodyInit | null): Response {
  const h = new Headers()
  upstream.headers.forEach((v, k) => {
    if (!STRIP_RES.has(k.toLowerCase())) h.set(k, v)
  })
  // Proxied LLM responses are per-request and must never be cached at the edge.
  h.set("cache-control", "no-store")
  return new Response(body, { status: upstream.status, headers: h })
}

function meteringFailure(): Response {
  return NextResponse.json(
    { error: "Sanction metering failed; provider response withheld" },
    { status: 502, headers: { "cache-control": "no-store" } },
  )
}

function hasCompleteJsonUsage(provider: string, path: string, body: ArrayBuffer): boolean {
  const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body))
  const chunks = Array.isArray(raw) ? raw : [raw]
  if (chunks.some((chunk) => !chunk || typeof chunk !== "object" || Array.isArray(chunk) ||
      chunk.error != null)) return false
  const obj = Array.isArray(raw) ? raw.findLast((v) => v?.usageMetadata) : raw
  const u = provider === "gemini" ? obj?.usageMetadata : obj?.usage
  const valid = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0
  if (provider === "openai" && path === "v1/embeddings") {
    return valid(u?.prompt_tokens) && valid(u?.total_tokens) && u.prompt_tokens === u.total_tokens
  }
  if (provider === "gemini") return hasCompleteGeminiUsage(u)
  if (provider === "anthropic") return valid(u?.input_tokens) && valid(u?.output_tokens)
  return valid(u?.prompt_tokens ?? u?.input_tokens) && valid(u?.completion_tokens ?? u?.output_tokens)
}

async function handle(req: NextRequest, ctx: { params: Promise<{ provider: string; path?: string[] }> }) {
  const { provider, path = [] } = await ctx.params
  const noStore = { "cache-control": "no-store" }
  const cfg = Object.hasOwn(GATEWAY_PROVIDERS, provider) ? GATEWAY_PROVIDERS[provider] : undefined
  if (!cfg) return NextResponse.json({ error: `Unknown gateway provider '${provider}'` }, { status: 404, headers: noStore })

  const agent = await authAgent(req)
  if (!agent) return NextResponse.json({ error: "Missing or invalid x-sanction-key. Send the seat key in x-sanction-key, or as the provider credential." }, { status: 401, headers: noStore })

  const runId = req.headers.get("x-sanction-run-id") ?? undefined
  if (runId !== undefined && !isRunId(runId)) {
    return NextResponse.json({ error: "x-sanction-run-id must be a lowercase UUIDv4", code: "INVALID_RUN_ID" }, { status: 400, headers: noStore })
  }

  // KILL-1: a frozen wallet (or ancestor) pauses the gateway too — metered LLM
  // calls are spend.
  const freeze = await walletFreezeState(db, agent.walletId)
  if (freeze.frozen) {
    return NextResponse.json({ error: frozenNote(freeze), code: "WALLET_FROZEN" }, { status: 403, headers: noStore })
  }

  const method = req.method
  const reserves = isMeteredPath(provider, method, path.join("/")) &&
    !(provider === "anthropic" && path.join("/") === "v1/messages/count_tokens")
  // Reserving requests use the atomic verdict below, including pinned wallet
  // attribution. The legacy spend-only check is for non-generating requests.
  if (!reserves) {
    const verdict = await isBudgetExhausted(agent)
    const { exhausted, spent, budget, horizon, capWalletId } = verdict
    if (exhausted) {
      let decisionId: string
      try {
        decisionId = await recordGatewayBudgetDenial(agent, { provider, path: path.join("/"), runId, verdict })
      } catch {
        return NextResponse.json({ error: "Sanction could not record the budget denial", code: "GATEWAY_RESERVATION_FAILED" }, { status: 503, headers: noStore })
      }
      const which = horizon ?? "daily"
      const label =
        which === "subtree-daily"
          ? "Pool daily token cap exhausted"
          : which === "monthly"
            ? "Monthly token budget exhausted"
            : "Daily token budget exhausted"
      return NextResponse.json(
        {
          error: label,
          request_id: decisionId,
          horizon: which,
          limit_usd: budget,
          spent_usd: spent,
          // Back-compat fields for existing integrations (daily wall shape).
          daily_limit_usd: which === "daily" ? budget : undefined,
          daily_spent_usd: which === "daily" ? spent : undefined,
          cap_wallet_id: capWalletId,
        },
        { status: 402, headers: noStore },
      )
    }
  }

  const url = `${cfg.baseUrl}/${path.join("/")}${req.nextUrl.search}`
  const rawBody = method === "GET" || method === "HEAD" ? undefined : await req.arrayBuffer()
  if (reserves) {
    try { validateGatewayRequestBytes(rawBody) } catch (err) {
      if (!(err instanceof GatewayReservationRequestError)) throw err
      return NextResponse.json({ error: err.message, code: err.code }, { status: 400, headers: noStore })
    }
  }
  // Metering is not the caller's choice: force stream usage reporting on the
  // way out (no-op for providers that already stream usage by default).
  let body = forceStreamUsage(provider, rawBody, path.join("/"))

  // Credential ownership must not select a route around the reservation gate.
  // GET metadata/retrieval is non-generating; billable POST paths must be known.
  if (method === "POST" && !isMeteredPath(provider, method, path.join("/"))) {
    return NextResponse.json({
      error: "This gateway endpoint cannot reserve and meter its cost. Use a supported text-generation or text-embedding endpoint.",
      code: "GATEWAY_PATH_NOT_METERED",
    }, { status: 403, headers: noStore })
  }

  // Provider-key injection (Providers page): when the caller sends NO provider
  // auth of its own, fall back to the wallet's vaulted provider:<id> key —
  // decrypted server-side, injected into the right header, never returned to
  // the caller. Callers that bring their own auth are untouched. No vaulted
  // key either → fail closed with a pointer, before any upstream call.
  const outHeaders = upstreamHeaders(req)
  if (!hasProviderAuth(outHeaders)) {
    // The stored key only goes to endpoints we meter; anything else would
    // spend on the wallet's key invisibly.
    if (!isMeteredPath(provider, method, path.join("/"))) {
      return NextResponse.json(
        {
          error: `The stored ${provider} key is only used for metered endpoints; ${method} /${path.join("/")} is not one. Send your own provider auth header to call it directly.`,
          code: "GATEWAY_PATH_NOT_METERED",
        },
        { status: 403, headers: noStore },
      )
    }
    if (isUnmeteredBackgroundRequest(provider, path.join("/"), body)) {
      return NextResponse.json(
        {
          error: `The stored ${provider} key is not used for background-mode responses (background: true): they return no usage and settle via an unmetered retrieval. Omit background so usage settles in the same request.`,
          code: "GATEWAY_PATH_NOT_METERED",
        },
        { status: 403, headers: noStore },
      )
    }
    const providerId = provider as ProviderId
    // SEC-3: CredentialVault is FORCE RLS — this read silently returned null
    // outside the tenant context, so a connected provider still answered
    // PROVIDER_NOT_CONNECTED. Found by the broker arc's live fire.
    const cred = await withTenant(agent.walletId, (tx) =>
      tx.credentialVault.findFirst({
        where: { walletId: agent.walletId, label: `provider:${providerId}`, revokedAt: null },
      }),
    )
    if (!cred) {
      return NextResponse.json(
        {
          error: `No ${provider} credential: send your own auth header, or connect ${provider} once under Dashboard → Providers`,
          code: "PROVIDER_NOT_CONNECTED",
        },
        { status: 401, headers: noStore },
      )
    }
    try {
      const key = await decryptCredentialEnvelope(cred)
      const h = providerAuthHeader(providerId, key)
      outHeaders.set(h.name, h.value)
    } catch {
      return NextResponse.json(
        { error: `Stored ${provider} credential could not be decrypted; reconnect it under Dashboard → Providers`, code: "PROVIDER_KEY_UNREADABLE" },
        { status: 502, headers: noStore },
      )
    }
  }
  // GET metadata and token counting do not start generation or need holds.
  // Every metered generation commits a durable hold before fetch can begin.
  let reservationId: string | undefined
  let requestModel = ""
  let admittedSpent = 0
  let admittedBudget: number | null = null
  if (reserves) {
    try {
      const prepared = prepareGatewayRequest(provider, path.join("/"), body)
      body = prepared.body
      requestModel = prepared.model
      const held = await reserveGatewayBudget(agent, {
        provider, model: prepared.model, reservedUsd: prepared.reservedUsd, runId,
      })
      if (held.exhausted) {
        return NextResponse.json({
          error: "Insufficient token budget for this request and calls already in flight",
          code: "GATEWAY_BUDGET_EXCEEDED",
          request_id: held.decisionId,
          horizon: held.horizon,
          limit_usd: held.budget,
          spent_usd: held.spent,
          requested_reservation_usd: prepared.reservedUsd,
          // No output limit means the reservation covers the largest possible
          // response. Say so, and how to reserve less.
          ...(prepared.defaultedOutput ? { remediation: OUTPUT_LIMIT_REMEDIATION } : {}),
          daily_limit_usd: held.horizon === "daily" ? held.budget : undefined,
          daily_spent_usd: held.horizon === "daily" ? held.spent : undefined,
          cap_wallet_id: held.capWalletId,
        }, { status: 402, headers: noStore })
      }
      if (!held.reservationId) throw new Error("Missing gateway reservation")
      reservationId = held.reservationId
      admittedSpent = held.spent
      admittedBudget = held.budget
    } catch (err) {
      if (err instanceof GatewayWalletFrozenError) {
        return NextResponse.json({ error: err.message, code: err.code }, { status: 403, headers: noStore })
      }
      if (err instanceof GatewayReservationRequestError) {
        return NextResponse.json({ error: err.message, code: err.code }, { status: 400, headers: noStore })
      }
      log.error("gateway budget reservation failed", { agentId: agent.id, provider })
      return NextResponse.json({ error: "Sanction could not reserve token budget", code: "GATEWAY_RESERVATION_FAILED" }, { status: 503, headers: noStore })
    }
  }
  const notifyThreshold = async (cost: number) => {
    try {
      await notifyTokenBudgetThreshold({
        walletId: agent.walletId,
        agentId: agent.id,
        ownerEmail: agent.wallet.ownerEmail,
        agentName: agent.name,
        prevUsd: admittedSpent,
        nextUsd: admittedSpent + cost,
        budgetUsd: admittedBudget,
      })
    } catch {
      // Threshold alerts are best-effort; the usage write above is not.
    }
  }
  const meterObservedUsage = async (usage: GatewayUsage, complete: boolean): Promise<boolean> => {
    // Retrieval can repeat an earlier response's usage. It is not new spend.
    if (!reservationId) return true
    try {
      const cost = await resolveGatewayBudget(reservationId, { ...usage, model: requestModel }, complete)
      await notifyThreshold(cost)
      return true
    } catch {
      return false
    }
  }
  // Settlement is idempotent by reservation ID. If all writes fail, the
  // committed hold still consumes budget; a failure cannot reopen capacity.
  const meterWithRetry = async (usage: GatewayUsage, complete: boolean): Promise<void> => {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (await meterObservedUsage(usage, complete)) return
    }
    console.error("gateway settlement failed after retries — reservation retained", {
      agentId: agent.id, provider, tokensIn: usage.tokensIn, tokensOut: usage.tokensOut,
    })
  }

  let upstream: Response
  try {
    const send = () => fetch(url, { method, headers: outHeaders, body, redirect: "error" })
    upstream = reservationId && runId
      ? await observeGatewayFetch({ id: reservationId, walletId: agent.walletId, agentId: agent.id, runId }, send)
      : await send()
  } catch {
    return NextResponse.json({ error: "Upstream provider unreachable" }, { status: 502, headers: noStore })
  }

  const ct = upstream.headers.get("content-type") ?? ""

  // Relay SSE live. Only a complete usage report plus a terminal event can
  // release unused capacity. Partial usage is recorded with the hold retained.
  if (ct.includes("text/event-stream") && upstream.body) {
    const meter = makeStreamMeter(provider)
    const decoder = new TextDecoder("utf-8", { fatal: true })
    const reader = upstream.body.getReader()
    let buf = ""
    let settled = false
    let terminal = false
    let streamError = false
    let cancelling = false
    const parse = (chunk: Uint8Array, final = false) => {
      try { buf += decoder.decode(chunk, { stream: !final }) } catch {
        streamError = true
        return
      }
      let nl: number
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (line.startsWith("data:")) {
          const payload = line.slice(5).trim()
          if (payload === "[DONE]") terminal = true
          if (payload && payload !== "[DONE]") {
            try {
              const event = JSON.parse(payload)
              if (event.error != null || event.type === "error" || event.type === "response.failed") streamError = true
              if (event.type === "message_stop" || event.type === "response.completed" || event.type === "response.incomplete" ||
                  (provider === "gemini" && event.candidates?.some((c: { finishReason?: string }) => c.finishReason))) terminal = true
              meter.feed(event)
            } catch {
              // A later undecodable record may contain final usage. Earlier
              // observations are retained, but cannot release this hold.
              streamError = true
            }
          }
        }
      }
    }
    const settle = async (outcome: "complete" | "cancelled" | "upstream-error") => {
      if (settled) return
      settled = true
      const usage = meter.result()
      if (usage.tokensIn || usage.tokensOut || meter.hasCompleteUsage()) {
        await meterWithRetry(usage, upstream.ok && outcome === "complete" && !streamError && terminal && meter.hasCompleteUsage())
      } else {
        // No evidence of final cost: keep the full hold, even across restarts.
        log.warn("gateway stream reported no usage — reservation retained", {
          provider,
          agentId: agent.id,
          walletId: agent.walletId,
          path: path.join("/"),
          outcome,
        })
      }
    }
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        let next: ReadableStreamReadResult<Uint8Array>
        try {
          next = await reader.read()
        } catch (err) {
          await settle("upstream-error")
          controller.error(err)
          return
        }
        if (next.done) {
          parse(new TextEncoder().encode("\n"), true) // consume a final data line without newline
          if (!cancelling) {
            await settle("complete")
            controller.close()
          }
          return
        }
        controller.enqueue(next.value) // live pass-through — the client sees every token as it lands
        parse(next.value)
      },
      async cancel(reason) {
        cancelling = true
        // Stop the provider generating first, then bill what it already reported.
        await reader.cancel(reason).catch(() => {})
        await settle("cancelled")
      },
    })
    return passthroughResponse(upstream, stream)
  }

  // JSON response -> read, meter, return.
  if (ct.includes("application/json")) {
    let buf: ArrayBuffer
    try { buf = await upstream.arrayBuffer() } catch { return meteringFailure() }
    let usage: GatewayUsage | null = null
    try {
      const json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf))
      // Rejected request with no contradictory usage evidence. Transport
      // failures, 408/5xx, malformed bodies and streams keep their holds.
      if (reservationId && [400, 401, 403, 404, 422, 429].includes(upstream.status) &&
          json && typeof json === "object" && !Array.isArray(json) &&
          !Object.hasOwn(json, "usage") && !Object.hasOwn(json, "usageMetadata")) {
        try { await releaseGatewayBudget(reservationId) } catch { return meteringFailure() }
        return passthroughResponse(upstream, buf)
      }
      usage = cfg.extract(json, path.join("/"))
    } catch {
      // not parseable / no usage - pass the body through untouched
    }
    let complete = false
    try { complete = hasCompleteJsonUsage(provider, path.join("/"), buf) } catch { /* retain the hold */ }
    if (usage || complete) {
      if (!(await meterObservedUsage(usage ?? { model: requestModel, tokensIn: 0, tokensOut: 0 }, upstream.ok && complete))) {
        return meteringFailure()
      }
    }
    return passthroughResponse(upstream, buf)
  }

  return passthroughResponse(upstream, upstream.body)
}

// Next detects route methods by static named-export analysis; declaring them as
// functions (not `export const POST = handle`) is required for the route to register.
export async function POST(req: NextRequest, ctx: { params: Promise<{ provider: string; path?: string[] }> }) {
  return handle(req, ctx)
}
export async function GET(req: NextRequest, ctx: { params: Promise<{ provider: string; path?: string[] }> }) {
  return handle(req, ctx)
}
