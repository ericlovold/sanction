import { describe, it, expect } from "vitest"
import { categoryName, normalizeCategory } from "../lib/category"
import { spendGrantMatches, provisionGrantMatches } from "../lib/grants"
import { simulateEvidence } from "../lib/simulate"
import { replayEvidence, type DecisionEvidence } from "../lib/evidence"

// Categories are case-insensitive labels: policy stores them trimmed and
// lowercased, and every request is normalised the same way on entry. These
// cover the shared normaliser and the places a category recorded BEFORE that
// (as the agent sent it) still has to compare correctly.

describe("normalizeCategory", () => {
  it.each([
    ["Gambling", "gambling"],
    ["  gambling  ", "gambling"],
    ["\tCRYPTO\n", "crypto"],
    ["software", "software"],
  ])("%j → %j", (raw, want) => {
    expect(normalizeCategory(raw)).toBe(want)
    expect(categoryName.parse(raw)).toBe(want)
  })

  it("is idempotent", () => {
    expect(normalizeCategory(normalizeCategory("  Legal "))).toBe("legal")
  })
})

describe("grants approved before requests were normalised", () => {
  const spend = { action: "purchase", amountUsd: 40, amountCents: 4000, merchant: "OpenAI" }

  it("a spend approval recorded with the raw category still redeems for the same request", () => {
    const approved = { kind: "spend", action: "purchase", amount_usd: 40, merchant: "OpenAI", category: " Software ", description: null }
    expect(spendGrantMatches(approved, { ...spend, category: "software" })).toBe(true)
    expect(spendGrantMatches(approved, { ...spend, category: "services" })).toBe(false)
  })

  it("a provision approval recorded with the raw category still redeems for the same request", () => {
    const approved = { kind: "provision", resource: "azure.seat", line_item: "E3", quantity: 2, amount_usd: 40, category: "Licenses", description: null }
    const request = { resource: "azure.seat", lineItem: "E3", quantity: 2, amountUsd: 40, amountCents: 4000 }
    expect(provisionGrantMatches(approved, { ...request, category: "licenses" })).toBe(true)
    expect(provisionGrantMatches(approved, { ...request, category: "software" })).toBe(false)
  })

  it("an approval with no category never matches", () => {
    const approved = { kind: "spend", action: "purchase", amount_usd: 40, merchant: "OpenAI", description: null }
    expect(spendGrantMatches(approved, { ...spend, category: "" })).toBe(false)
  })
})

describe("decision contexts recorded before requests were normalised", () => {
  // A legacy approval: `Gambling` passed a blocklist that said `gambling`.
  const legacy: DecisionEvidence = {
    ladder: "spend",
    effect: "allow",
    rule_id: "ladder",
    reason: "Auto-approved (under auto-approve floor)",
    ctx: {
      amountUsd: 5,
      amountCents: 500,
      category: "Gambling",
      blockedCategories: ["gambling"],
      allowedCategories: [],
      perTxnMaxCents: 10_000,
      dailySpentUsd: 0,
      dailyBudgetCents: 1_000_000,
      monthlySpentUsd: 0,
      monthlyBudgetCents: null,
      autoApproveUnderCents: 1_000,
      escalateOverCents: 5_000,
    },
  }

  it("evidence replay still reproduces the decision that was actually made", () => {
    expect(replayEvidence(legacy)).toMatchObject({ effect: "allow", matches: true })
  })

  it("simulation answers what the engine would decide today", () => {
    const r = simulateEvidence(legacy, {})!
    expect(r.was.effect).toBe("allow")
    expect(r.would).toMatchObject({ effect: "deny", code: "CATEGORY_BLOCKED" })
    expect(r.changed).toBe(true)
  })

  it("a candidate blocklist catches a recorded mixed-case category", () => {
    const e = { ...legacy, ctx: { ...legacy.ctx, category: " Crypto ", blockedCategories: [] } }
    expect(simulateEvidence(e, { blocked_categories: ["crypto"] })!.would).toMatchObject({ effect: "deny", code: "CATEGORY_BLOCKED" })
  })
})
