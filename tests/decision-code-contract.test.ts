import { describe, it, expect } from "vitest"
import { evaluate, type Decision } from "@/lib/evaluation"
import { SPEND_STATELESS, SPEND_STATEFUL, type SpendContext } from "@/lib/rules/spend"
import { PROVISION_STATELESS, PROVISION_STATEFUL, type ProvisionContext } from "@/lib/rules/provision"

// The exact rule composition the live routes run (authorize/route.ts runs
// STATELESS as the pre-lock gate, then the full list inside the lock) —
// includes executionBudgetRule, which the simulate/PDP LADDER variant omits.
const LIVE_SPEND = [...SPEND_STATELESS, ...SPEND_STATEFUL]
const LIVE_PROVISION = [...PROVISION_STATELESS, ...PROVISION_STATEFUL]
import { TOOL_RULES, type ToolContext } from "@/lib/rules/tool"
import { decisionCode, deriveReplayCode, humanRejectionNote, REMEDIATION, type DecisionCode } from "@/lib/decisions"
import { TOOL_REMEDIATION, type ToolDecisionCode } from "@/lib/toolDecisions"
import { WALLET_FROZEN_NOTE, PARENT_FROZEN_NOTE } from "@/lib/freeze"

// The decision-code contract: agents replan on stable machine codes, but the
// code is not persisted — replay re-derives it from the saved (status, note)
// via decisionCode()'s string matching, while a fresh decision carries the
// rule's own `code`. Nothing structural stops a reworded rule reason from
// silently breaking replay. This suite closes that hole: it drives the REAL
// ladders into every deny/escalate outcome and asserts the note-derived code
// equals the code the rule emitted. Reword a reason string in lib/rules/*
// without updating decisionCode() and the round-trip fails here, not in an
// agent's replan loop.

const base: SpendContext = {
  amountUsd: 10,
  amountCents: 1000,
  category: "software",
  blockedCategories: [],
  allowedCategories: [],
  perTxnMaxCents: 100_000,
  dailySpentUsd: 0,
  dailyBudgetCents: 100_000,
  monthlySpentUsd: 0,
  monthlyBudgetCents: null,
  autoApproveUnderCents: 5_000,
  escalateOverCents: 50_000,
}

const provisionBase: ProvisionContext = {
  ...base,
  resource: "azure.seat",
  blockedResources: [],
  allowedResources: [],
  escalateResources: [],
}

function statusOf(d: Decision): string {
  return d.effect === "allow" ? "approved" : d.effect === "escalate" ? "escalated" : "denied"
}

function roundTrip(d: Decision) {
  expect(d.effect).not.toBe("allow")
  expect(d.code).toBeDefined()
  // The persisted note re-derives to the exact code the rule emitted.
  expect(decisionCode(statusOf(d), d.reason ?? null)).toBe(d.code)
  // And every code an agent can see has a remediation hint.
  expect(REMEDIATION[d.code as DecisionCode]).toBeTruthy()
}

describe("spend ladder — every outcome's note re-derives to its own code", () => {
  const cases: [DecisionCode, SpendContext][] = [
    ["CATEGORY_BLOCKED", { ...base, blockedCategories: ["software"] }],
    ["CATEGORY_NOT_ALLOWED", { ...base, allowedCategories: ["services"] }],
    ["PER_TXN_LIMIT", { ...base, perTxnMaxCents: 500 }],
    ["DAILY_BUDGET_EXCEEDED", { ...base, dailyBudgetCents: 500 }],
    ["MONTHLY_BUDGET_EXCEEDED", { ...base, monthlySpentUsd: 10, monthlyBudgetCents: 1_500 }],
    ["EXEC_BUDGET_EXCEEDED", { ...base, exec: { valid: true, spentUsd: 95, budgetUsd: 100 } }],
    [
      "COST_PER_OUTCOME_CEILING",
      { ...base, cpo: { ceilingCents: 100, windowSpendUsd: 100, windowOutcomes: 10, minOutcomes: 5 } },
    ],
    ["ESCALATION_REQUIRED", { ...base, amountUsd: 600, amountCents: 60_000 }],
  ]

  it.each(cases)("%s", (code, ctx) => {
    const d = evaluate(ctx, LIVE_SPEND)
    expect(d.code).toBe(code)
    roundTrip(d)
  })
})

describe("provision ladder — the resource gate round-trips too", () => {
  const cases: [DecisionCode, ProvisionContext][] = [
    ["RESOURCE_BLOCKED", { ...provisionBase, blockedResources: ["azure.seat"] }],
    ["RESOURCE_NOT_ALLOWED", { ...provisionBase, allowedResources: ["m365.license"] }],
    ["ESCALATION_REQUIRED", { ...provisionBase, escalateResources: ["azure.seat"] }],
  ]

  it.each(cases)("%s", (code, ctx) => {
    const d = evaluate(ctx, LIVE_PROVISION)
    expect(d.code).toBe(code)
    roundTrip(d)
  })
})

// The tool ladder persists its reason as the decisionNote too (authorize/tool
// route), and a tool allow-list denial shares its wording with the category
// one — it used to replay as CATEGORY_NOT_ALLOWED. Same round-trip, every rule.
const toolBase: ToolContext = { tool: "shell.exec", blockedTools: [], allowedTools: [], escalateTools: [] }
const outsideHours = { outside_hours_utc: [9, 17] as [number, number] }
const afterCalls = { after_model_calls_today: 100 }

describe("tool ladder — every outcome's note re-derives to its own code", () => {
  const cases: [string, ToolDecisionCode, ToolContext][] = [
    ["blocked", "TOOL_BLOCKED", { ...toolBase, blockedTools: ["shell.exec"] }],
    ["not on the allow-list", "TOOL_NOT_ALLOWED", { ...toolBase, allowedTools: ["web.search"] }],
    ["escalate-listed", "TOOL_ESCALATION_REQUIRED", { ...toolBase, escalateTools: ["shell.exec"] }],
    ["agent asked for approval", "TOOL_ESCALATION_REQUIRED", { ...toolBase, requireApproval: true }],
    [
      "agent asked for approval, with a reason",
      "TOOL_ESCALATION_REQUIRED",
      { ...toolBase, requireApproval: true, approvalReason: "Category 'x' is blocked" },
    ],
    [
      "blocked outside hours",
      "TOOL_CONDITION_BLOCKED",
      { ...toolBase, requestHourUtc: 3, conditions: [{ pattern: "shell.*", effect: "block", when: outsideHours }] },
    ],
    [
      "blocked outside hours that wrap midnight",
      "TOOL_CONDITION_BLOCKED",
      { ...toolBase, requestHourUtc: 12, conditions: [{ pattern: "*", effect: "block", when: { outside_hours_utc: [22, 6] } }] },
    ],
    [
      "blocked after a call threshold",
      "TOOL_CONDITION_BLOCKED",
      { ...toolBase, modelCallsToday: 250, conditions: [{ pattern: "shell.exec", effect: "block", when: afterCalls }] },
    ],
    [
      "escalated outside hours",
      "TOOL_CONDITION_ESCALATION_REQUIRED",
      { ...toolBase, requestHourUtc: 3, conditions: [{ pattern: "shell.*", effect: "escalate", when: outsideHours }] },
    ],
    [
      "escalated after a call threshold",
      "TOOL_CONDITION_ESCALATION_REQUIRED",
      { ...toolBase, modelCallsToday: 250, conditions: [{ pattern: "shell.exec", effect: "escalate", when: afterCalls }] },
    ],
  ]

  it.each(cases)("%s → %s", (_name, code, ctx) => {
    const d = evaluate(ctx, TOOL_RULES)
    expect(d.code).toBe(code)
    roundTrip(d)
    // A fresh decision and its replay hand out the same remediation hint.
    expect(REMEDIATION[code]).toBe(TOOL_REMEDIATION[code])
  })

  it("the replay helper returns the first call's code for every tool outcome", () => {
    for (const [, code, ctx] of cases) {
      const d = evaluate(ctx, TOOL_RULES)
      const replay = deriveReplayCode(statusOf(d), d.reason ?? null, {
        code: "TOOL_ESCALATION_REQUIRED" as ToolDecisionCode,
        remediation: TOOL_REMEDIATION.TOOL_ESCALATION_REQUIRED,
      })
      expect(replay).toEqual({ code, remediation: TOOL_REMEDIATION[code] })
    }
  })

  // The tool name is the agent's own string, quoted mid-sentence. The engine's
  // words at the END of the note decide the code, whatever the name says.
  it.each([
    "x' is blocked",
    "x' is not in the allow-list",
    "x' is blocked outside 09–17 UTC (y)",
    "Category 'x",
    "Rejected by owner",
  ])("a tool named %j cannot steer its own code", (tool) => {
    const blocked = evaluate({ ...toolBase, tool, blockedTools: [tool] }, TOOL_RULES)
    expect(decisionCode("denied", blocked.reason ?? null)).toBe("TOOL_BLOCKED")
    const notAllowed = evaluate({ ...toolBase, tool, allowedTools: ["web.search"] }, TOOL_RULES)
    expect(decisionCode("denied", notAllowed.reason ?? null)).toBe("TOOL_NOT_ALLOWED")
  })

  it("other ladders' allow-list notes still derive their own codes", () => {
    expect(decisionCode("denied", "Category 'tools' is not in the allow-list")).toBe("CATEGORY_NOT_ALLOWED")
    expect(decisionCode("denied", "Resource 'Tool' is not in the resource allow-list")).toBe("RESOURCE_NOT_ALLOWED")
  })

  it("a capability escalation keeps the route's own code on replay", () => {
    const escalated = { code: "CAPABILITY_ESCALATION_REQUIRED", remediation: "wait" }
    expect(deriveReplayCode("escalated", "Capability 'net.egress' requires human approval (net.*)", escalated)).toEqual(escalated)
  })
})

// A reviewer's rejection note is free text. Stored bare it would be matched by
// the same string rules as engine reasons; humanRejectionNote() marks it and
// decisionCode() checks the mark first.
describe("human rejection — the reviewer's words never become an engine code", () => {
  const ENGINE_LOOKALIKES = [
    "Category 'gambling' is blocked",
    "Category looks wrong for this vendor",
    "Resource is not something we buy",
    "not in the allow-list",
    "Exceeds per-transaction limit of $50",
    "Daily spend budget exceeded",
    "Monthly spend budget exceeded",
    "Subtree daily spend cap exceeded",
    "Execution budget exceeded",
    "No policy configured",
    "Grant already consumed",
    "Wallet is frozen",
    "Escalation timed out — try again tomorrow",
    "Tool 'shell.exec' is blocked",
    "Tool 'shell.exec' is not in the allow-list",
    "Cost per outcome over ceiling",
  ]

  it.each(ENGINE_LOOKALIKES)("a rejection note of %j derives ESCALATION_REJECTED", (typed) => {
    // The lookalike really would be matched if it were stored as typed…
    expect(decisionCode("denied", typed)).not.toBe("ESCALATION_REJECTED")
    // …and never is once it goes through the rejection writer.
    const stored = humanRejectionNote(typed, "reviewer@example.com")
    expect(decisionCode("denied", stored)).toBe("ESCALATION_REJECTED")
    expect(stored.endsWith(typed)).toBe(true) // the reviewer's words are kept verbatim
  })

  it("the default note (no text typed) derives the same code", () => {
    expect(humanRejectionNote(undefined, "owner")).toBe("Rejected by owner")
    expect(humanRejectionNote("   ", "owner")).toBe("Rejected by owner")
    expect(decisionCode("denied", "Rejected by owner")).toBe("ESCALATION_REJECTED")
    expect(REMEDIATION.ESCALATION_REJECTED).toBeTruthy()
  })

  it("a custom note does not carry the reviewer's identity", () => {
    expect(humanRejectionNote("too expensive", "reviewer@example.com")).toBe("Rejected by reviewer: too expensive")
  })
})

describe("shell-written notes — strings minted outside the ladders still derive", () => {
  it("freeze notes (both shapes) derive WALLET_FROZEN", () => {
    expect(decisionCode("denied", WALLET_FROZEN_NOTE)).toBe("WALLET_FROZEN")
    expect(decisionCode("denied", `${PARENT_FROZEN_NOTE} 'ops' — all descendant activity is paused`)).toBe(
      "WALLET_FROZEN",
    )
  })
})
