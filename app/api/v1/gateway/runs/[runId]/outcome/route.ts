import { NextRequest, NextResponse } from "next/server"
import { authenticateAgent } from "@/lib/auth"
import { internalAgentIdentity } from "@/lib/internalAgentAuth"
import { parseLauncherOutcome, recordLauncherOutcome } from "@/lib/launcherOutcome"
import { rateLimit } from "@/lib/rateLimit"
import { isRunId } from "@/lib/runId"

const headers = { "Cache-Control": "no-store" }
const MAX_BYTES = 1024

function error(status: number, message: string) {
  return NextResponse.json({ error: message }, { status, headers })
}

async function readReport(req: NextRequest) {
  const mediaType = req.headers.get("content-type")?.split(";")[0].trim().toLowerCase()
  if (mediaType !== "application/json" || req.headers.has("content-encoding")) {
    return error(415, "Use uncompressed JSON")
  }
  if (Number(req.headers.get("content-length")) > MAX_BYTES) return error(413, "Report too large")
  const reader = req.body?.getReader()
  if (!reader) return error(400, "Missing report")

  // Limit actual bytes even if Content-Length is absent or understated.
  const bytes = new Uint8Array(MAX_BYTES)
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (size + value.byteLength > MAX_BYTES) {
        await reader.cancel()
        return error(413, "Report too large")
      }
      bytes.set(value, size)
      size += value.byteLength
    }
    const json = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size))
    return parseLauncherOutcome(JSON.parse(json)) ?? error(400, "Invalid report")
  } catch {
    return error(400, "Invalid report")
  }
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ runId: string }> }) {
  try {
    // authenticateAgent otherwise gives a bound MCP identity precedence over x-api-key.
    if (internalAgentIdentity(req)) return error(401, "Unauthorized")
    const { agent } = await authenticateAgent(req)
    if (!agent) return error(401, "Unauthorized")

    const limit = await rateLimit("launcher_outcome", agent.id, 60, 60)
    if (!limit.ok) {
      return NextResponse.json({ error: "Too many requests" }, {
        status: 429, headers: { ...headers, "Retry-After": String(limit.retryAfter ?? 60) },
      })
    }
    const { runId } = await params
    if (!isRunId(runId)) return error(400, "Invalid run ID")
    const report = await readReport(req)
    if (report instanceof NextResponse) return report

    const result = await recordLauncherOutcome(agent.walletId, agent.id, runId, report, agent.apiKeyHash)
    if (result === "frozen") {
      return NextResponse.json({ error: "Wallet is frozen", code: "WALLET_FROZEN" }, { status: 403, headers })
    }
    if (result === "missing") return error(404, "Run not found")
    if (result === "conflict") return error(409, "A different report already exists")
    if (result === "saved") {
      return NextResponse.json({ run_id: runId, status: report.status, reason: report.reason }, { headers })
    }
  } catch {
    // Keep authentication, limiter and persistence failures opaque.
  }
  return error(503, "Reporting unavailable")
}
