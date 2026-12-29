import { createHash, timingSafeEqual } from "node:crypto"
import { NextRequest, NextResponse } from "next/server"
import { scanRunSpikes } from "@/lib/runSpikes"

export const maxDuration = 300
const headers = { "Cache-Control": "no-store" }

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET
  const given = createHash("sha256").update(req.headers.get("authorization") ?? "").digest()
  const expected = createHash("sha256").update(`Bearer ${secret}`).digest()
  if (!secret || !timingSafeEqual(given, expected)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers })
  }
  if (process.env.VERCEL && process.env.VERCEL_ENV !== "production") {
    return NextResponse.json({ error: "Disabled on preview" }, { status: 403, headers })
  }
  const result = await scanRunSpikes()
  return NextResponse.json(result, { status: result.failed ? 500 : 200, headers })
}
