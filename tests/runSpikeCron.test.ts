import { afterEach, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { GET } from "@/app/api/cron/run-spikes/route"
import { scanRunSpikes } from "@/lib/runSpikes"

vi.mock("@/lib/runSpikes", () => ({ scanRunSpikes: vi.fn() }))

const request = () => new NextRequest("https://test.local/api/cron/run-spikes", {
  headers: { authorization: "Bearer sample" },
})

afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks() })

it("requires the scheduler secret and refuses previews", async () => {
  vi.stubEnv("CRON_SECRET", "")
  expect((await GET(request())).status).toBe(401)
  vi.stubEnv("CRON_SECRET", "different")
  expect((await GET(request())).status).toBe(401)
  vi.stubEnv("CRON_SECRET", "sample")
  vi.stubEnv("VERCEL", "1")
  vi.stubEnv("VERCEL_ENV", "preview")
  expect((await GET(request())).status).toBe(403)
  expect(scanRunSpikes).not.toHaveBeenCalled()
})

it("surfaces scan failures without returning tenant data", async () => {
  vi.stubEnv("CRON_SECRET", "sample")
  vi.stubEnv("VERCEL_ENV", "production")
  const stats = { checked: 2, failed: 1, deferred: 0, recorded: 1, sent: 1 }
  vi.mocked(scanRunSpikes).mockResolvedValue(stats)
  const response = await GET(request())
  expect(response.status).toBe(500)
  expect(await response.json()).toEqual(stats)
})
