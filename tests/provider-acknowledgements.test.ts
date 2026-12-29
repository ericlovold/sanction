import { randomUUID } from "node:crypto"
import { expect, it, vi } from "vitest"
import { bindSyntheticCall, recordSyntheticAcknowledgement } from "@/lib/providerAcknowledgements"
import { withTenant } from "@/lib/rls"

vi.mock("@/lib/rls", () => ({ withTenant: vi.fn() }))

const scope = { walletId: "w", agentId: "a", runId: randomUUID(), reservationId: "r" }
const event = {
  eventId: randomUUID(), kind: "accepted", externalRef: randomUUID(), sourceAt: "2026-12-29T22:45:00.123Z",
} as const

it("rejects malformed scope and references before touching tenant state", async () => {
  for (const patch of [{ walletId: "a,b" }, { agentId: "" }, { runId: "bad" }, { reservationId: "" }]) {
    expect(await bindSyntheticCall({ ...scope, ...patch }, event.externalRef)).toBe("invalid")
    expect(await recordSyntheticAcknowledgement({ ...scope, ...patch }, event)).toBe("invalid")
  }
  expect(await bindSyntheticCall(scope, "bad")).toBe("invalid")
  expect(withTenant).not.toHaveBeenCalled()
})

it("rejects noncanonical, impossible or lossy dates and unknown events", async () => {
  for (const patch of [
    { sourceAt: "2026-02-29T00:00:00.000Z" }, { sourceAt: "2026-13-01T00:00:00.000Z" },
    { sourceAt: "2026-12-29T00:00:00.1234Z" }, { sourceAt: "2026-12-29" },
    { eventId: "bad" }, { externalRef: "bad" }, { kind: "finished" },
  ]) {
    expect(await recordSyntheticAcknowledgement(scope, { ...event, ...patch } as typeof event)).toBe("invalid")
  }
  expect(withTenant).not.toHaveBeenCalled()
})
