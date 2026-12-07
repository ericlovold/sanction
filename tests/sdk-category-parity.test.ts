import { describe, expect, it } from "vitest"
import { normalizeCategory as serverNormalize } from "../lib/category"
import { normalizeCategory as sdkNormalize } from "../sdk/src/localPolicy"

// The SDK's offline fallback keeps its own copy of the category normalisation
// (it has no server imports). This pins it to lib/category.ts so they can't drift.
describe("SDK category normalisation matches the server", () => {
  it.each([
    "software",
    "Gambling",
    "GAMBLING",
    " gambling ",
    "\tGambling\n",
    "Cloud Compute",
    "İstanbul",
    "ÀÉÎ",
    "",
    "   ",
  ])("%j", (raw) => {
    expect(sdkNormalize(raw)).toBe(serverNormalize(raw))
  })
})
