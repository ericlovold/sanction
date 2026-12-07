import { evaluate } from "@/lib/evaluation"
import { SPEND_LADDER } from "@/lib/rules/spend"
import { PROVISION_LADDER } from "@/lib/rules/provision"

// Typed decision codes for /authorize responses (UX-1).
//
// Agents replan reliably on a stable machine-readable `code` + `remediation`
// hint; they hallucinate on a bare 403 or free-text reason. These are derived
// purely from the persisted (status, decisionNote) so the same code is returned
// on idempotent replay — no schema column needed. Keep this in sync with the
// decisionNote strings written in app/api/v1/authorize/route.ts, and with the
// rule reasons in lib/rules/* (tests/decision-code-contract.test.ts drives the
// real ladders through decisionCode, so a reworded reason fails there).

export type DecisionCode =
  | "ESCALATION_REQUIRED"
  | "ESCALATION_TIMED_OUT"
  | "ESCALATION_REJECTED"
  | "NO_POLICY"
  | "CATEGORY_BLOCKED"
  | "CATEGORY_NOT_ALLOWED"
  | "RESOURCE_BLOCKED"
  | "RESOURCE_NOT_ALLOWED"
  | "AMOUNT_MISMATCH"
  | "PER_TXN_LIMIT"
  | "DAILY_BUDGET_EXCEEDED"
  | "MONTHLY_BUDGET_EXCEEDED"
  | "SUBTREE_CAP_EXCEEDED"
  | "EXEC_BUDGET_EXCEEDED"
  | "COST_PER_OUTCOME_CEILING"
  | "WALLET_FROZEN"
  | "GRANT_NOT_FOUND"
  | "GRANT_ALREADY_USED"
  | "GRANT_EXPIRED"
  | "GRANT_MISMATCH"
  | "GRANT_UNSUPPORTED"
  | "TOOL_BLOCKED"
  | "TOOL_NOT_ALLOWED"
  | "TOOL_ESCALATION_REQUIRED"
  | "TOOL_CONDITION_BLOCKED"
  | "TOOL_CONDITION_ESCALATION_REQUIRED"
  | "POLICY_DENIED"

export const REMEDIATION: Record<DecisionCode, string> = {
  ESCALATION_REQUIRED:
    "Human approval is required. Wait for human review, then check the request status once.",
  ESCALATION_TIMED_OUT:
    "The escalation passed its approval deadline and was auto-resolved by policy. Treat as denied; ask the owner to approve manually or raise the limit.",
  ESCALATION_REJECTED:
    "A human reviewer rejected this request. Treat as denied: do not retry it unchanged or request another approval automatically. Report the outcome, or revise the request.",
  NO_POLICY:
    "No spend policy is configured for this wallet. The owner must create one before purchases can be authorized.",
  CATEGORY_BLOCKED:
    "This category is on the wallet's blocked list. Use an allowed category or ask the owner to unblock it.",
  CATEGORY_NOT_ALLOWED:
    "This category is not on the wallet's allow-list. Use an allowed category or ask the owner to add it.",
  RESOURCE_BLOCKED:
    "This resource is on the wallet's blocked list. Provision an allowed resource or ask the owner to unblock it.",
  RESOURCE_NOT_ALLOWED:
    "This resource is not on the wallet's resource allow-list. Provision an allowed resource or ask the owner to add it.",
  AMOUNT_MISMATCH:
    "quantity × unit_price_usd must equal amount_usd. Recompute the total and retry with consistent numbers.",
  PER_TXN_LIMIT:
    "Amount exceeds the per-transaction limit. Split into smaller charges or ask the owner to raise the limit.",
  DAILY_BUDGET_EXCEEDED:
    "The wallet's daily spend budget is exhausted. Retry after the daily reset or ask the owner to raise the budget.",
  MONTHLY_BUDGET_EXCEEDED:
    "The wallet's monthly spend budget is exhausted. Retry after the monthly reset or ask the owner to raise the monthly cap.",
  SUBTREE_CAP_EXCEEDED:
    "This wallet tree's daily spend cap is exhausted. Retry after the daily reset or ask the owner to raise the parent cap.",
  EXEC_BUDGET_EXCEEDED:
    "This execution's hard spend cap is reached. Request a new execution token with a higher budget, or finish within the cap.",
  COST_PER_OUTCOME_CEILING:
    "This wallet's cost per outcome is over its ceiling — the channel is throttled to human-gated spend. Wait for approval, improve the channel's efficiency, or ask the owner to raise the ceiling.",
  WALLET_FROZEN:
    "This wallet (or a parent wallet) is frozen — all agent actions are paused. Ask the owner to unfreeze it.",
  GRANT_NOT_FOUND: "Request a fresh approval. This grant does not exist for the current agent.",
  GRANT_ALREADY_USED: "Stop. This grant has already been consumed. Do not retry or automatically request another approval.",
  GRANT_EXPIRED: "Request a fresh approval. This grant has expired.",
  GRANT_MISMATCH: "Retry with the exact action, amount, merchant, and category that the owner approved.",
  GRANT_UNSUPPORTED: "This grant type is not consumable by this endpoint.",
  // Tool ladder (lib/rules/tool.ts). lib/toolDecisions.ts re-exports these as
  // TOOL_REMEDIATION, so a fresh decision and its replay give the same hint.
  TOOL_BLOCKED: "This tool is on the wallet's blocked list. Use an allowed tool or ask the owner to unblock it.",
  TOOL_NOT_ALLOWED: "This tool is not on the wallet's allow-list. Ask the owner to add it, or use an allowed tool.",
  TOOL_ESCALATION_REQUIRED: "This tool requires human approval. Wait for human review, then check the request status once.",
  TOOL_CONDITION_BLOCKED:
    "A conditional rule blocks this tool right now (time window or usage threshold). Retry when the condition clears, or ask the owner to adjust it.",
  TOOL_CONDITION_ESCALATION_REQUIRED:
    "A conditional rule requires human approval right now (time window or usage threshold). Wait for human review, then check the request status once.",
  POLICY_DENIED: "Denied by policy. Review the reason and adjust the request.",
}

export type PolicyDecision = { status: "approved" | "escalated" | "denied"; note: string }

export type DecideInput = {
  amountUsd: number
  category: string
  blockedCategories: string[]
  allowedCategories: string[]
  perTxnMaxCents: number
  dailySpentUsd: number
  dailyBudgetCents: number
  // Optional monthly cap. Omit both for no monthly limit (backward-compatible).
  monthlySpentUsd?: number
  monthlyBudgetCents?: number | null
  autoApproveUnderCents: number
  escalateOverCents: number
  // Cost-per-outcome ceiling state (CPO-1). Omit when the wallet has no ceiling
  // configured — the rule is then not applicable. Passing this keeps the shared
  // ladder (AuthZEN PDP) in lockstep with the native /authorize CPO throttle.
  cpo?: {
    ceilingCents: number
    windowSpendUsd: number
    windowOutcomes: number
    minOutcomes: number
  }
}

/**
 * The pure spend-decision ladder — no exec-token, no IO. Now a thin adapter over
 * the policy decision engine (ADR-0009): it runs the SPEND_LADDER rules and maps
 * the Decision back to this legacy shape. The live /authorize route runs the same
 * rules (plus the exec-budget gate) inside its advisory lock, so the two can no
 * longer drift. Notes here must match the strings `decisionCode` maps.
 *
 * Precedence: blocked → allow-list → per-txn → daily budget → floor-over-escalation
 * (at/under the auto-approve floor we never escalate).
 */
export function decidePolicy(i: DecideInput): PolicyDecision {
  const d = evaluate(
    {
      amountUsd: i.amountUsd,
      amountCents: Math.round(i.amountUsd * 100),
      category: i.category,
      blockedCategories: i.blockedCategories,
      allowedCategories: i.allowedCategories,
      perTxnMaxCents: i.perTxnMaxCents,
      dailySpentUsd: i.dailySpentUsd,
      dailyBudgetCents: i.dailyBudgetCents,
      monthlySpentUsd: i.monthlySpentUsd ?? 0,
      monthlyBudgetCents: i.monthlyBudgetCents ?? null,
      autoApproveUnderCents: i.autoApproveUnderCents,
      escalateOverCents: i.escalateOverCents,
      cpo: i.cpo,
    },
    SPEND_LADDER,
  )
  const status = d.effect === "allow" ? "approved" : d.effect === "escalate" ? "escalated" : "denied"
  return { status, note: d.reason ?? "" }
}

export type ProvisionDecideInput = DecideInput & {
  resource: string
  blockedResources: string[]
  allowedResources: string[]
  escalateResources: string[]
}

/**
 * The pure provision-decision ladder — resource gate first, then the spend
 * dollar gates (a provision is spend). Same engine, same note/code contract:
 * the simulate path and the live /authorize/provision route run these rules.
 */
export function decideProvisionPolicy(i: ProvisionDecideInput): PolicyDecision {
  const d = evaluate(
    {
      amountUsd: i.amountUsd,
      amountCents: Math.round(i.amountUsd * 100),
      category: i.category,
      blockedCategories: i.blockedCategories,
      allowedCategories: i.allowedCategories,
      perTxnMaxCents: i.perTxnMaxCents,
      dailySpentUsd: i.dailySpentUsd,
      dailyBudgetCents: i.dailyBudgetCents,
      monthlySpentUsd: i.monthlySpentUsd ?? 0,
      monthlyBudgetCents: i.monthlyBudgetCents ?? null,
      autoApproveUnderCents: i.autoApproveUnderCents,
      escalateOverCents: i.escalateOverCents,
      cpo: i.cpo,
      resource: i.resource,
      blockedResources: i.blockedResources,
      allowedResources: i.allowedResources,
      escalateResources: i.escalateResources,
    },
    PROVISION_LADDER,
  )
  const status = d.effect === "allow" ? "approved" : d.effect === "escalate" ? "escalated" : "denied"
  return { status, note: d.reason ?? "" }
}

/**
 * Replay code + remediation for tool/capability routes, factored out so the two
 * can't drift (Sprint Fearless F-1: they already had). An escalated row keeps
 * its domain-specific code + remediation — the one its note names when
 * `decisionCode` recognises it (a conditional tool escalation), else the
 * route's default; a settled row (incl. a timed-out escalation) derives from
 * the persisted note via `decisionCode`, so replay and a fresh decision always
 * agree.
 */
export function deriveReplayCode<T extends string>(
  status: string,
  note: string | null,
  escalated: { code: T; remediation: string },
): { code: T | DecisionCode | undefined; remediation: string | undefined } {
  const derived = decisionCode(status, note)
  if (status === "escalated") {
    // The generic code means the note named nothing more specific.
    if (derived && derived !== "ESCALATION_REQUIRED") return { code: derived, remediation: REMEDIATION[derived] }
    return { code: escalated.code, remediation: escalated.remediation }
  }
  return { code: derived, remediation: derived ? REMEDIATION[derived] : undefined }
}

// A human reviewer's rejection. The reviewer's note is free text, so it is
// never stored bare: humanRejectionNote() puts it behind this prefix, and
// decisionCode() checks the prefix before any other matcher — whatever the
// reviewer typed ("Category looks wrong", "Exceeds per-transaction…") can't be
// read as an engine reason. No rule reason starts with these words.
export const HUMAN_REJECTION_PREFIX = "Rejected by "

/** The decisionNote for a human rejection: the default names the actor; a custom note is kept verbatim after the prefix. */
export function humanRejectionNote(note: string | undefined, resolvedBy: string): string {
  const text = note?.trim()
  return text ? `${HUMAN_REJECTION_PREFIX}reviewer: ${text}` : `${HUMAN_REJECTION_PREFIX}${resolvedBy}`
}

// Tool-ladder notes (lib/rules/tool.ts). Every tool reason starts `Tool '<name>'`
// and ends in engine-written words, so the END of the note decides — the tool
// name in the middle is the agent's own string and may contain anything.
const TOOL_CONDITION = String.raw`(?:outside \d{2}–\d{2} UTC|after \d+ model calls today \(\d+ so far\)) \([\s\S]*\)$`
const TOOL_CONDITION_BLOCKED_NOTE = new RegExp(`' is blocked ${TOOL_CONDITION}`)
const TOOL_CONDITION_ESCALATED_NOTE = new RegExp(`' requires human approval ${TOOL_CONDITION}`)

function toolDenialCode(note: string): DecisionCode {
  if (note.endsWith("' is not in the allow-list")) return "TOOL_NOT_ALLOWED"
  if (note.endsWith("' is blocked")) return "TOOL_BLOCKED"
  if (TOOL_CONDITION_BLOCKED_NOTE.test(note)) return "TOOL_CONDITION_BLOCKED"
  return "POLICY_DENIED"
}

function escalationCode(note: string | null): DecisionCode {
  // A CPO throttle is an escalation with its own stable code, so agents can
  // distinguish "over the auto-approve line" from "the channel is throttled".
  if (note === "Cost per outcome over ceiling") return "COST_PER_OUTCOME_CEILING"
  if (note?.startsWith("Tool '")) {
    if (note.endsWith("' requires human approval")) return "TOOL_ESCALATION_REQUIRED"
    if (TOOL_CONDITION_ESCALATED_NOTE.test(note)) return "TOOL_CONDITION_ESCALATION_REQUIRED"
  }
  if (note?.startsWith("Agent requested human approval")) return "TOOL_ESCALATION_REQUIRED"
  return "ESCALATION_REQUIRED"
}

/** Map a persisted decision to a stable code. `undefined` for an approval. */
export function decisionCode(status: string, note: string | null): DecisionCode | undefined {
  if (status === "approved") return undefined
  if (status === "escalated") return escalationCode(note)
  // denied
  if (!note) return "POLICY_DENIED"
  // First, before any matcher that reads the note's wording.
  if (note.startsWith(HUMAN_REJECTION_PREFIX)) return "ESCALATION_REJECTED"
  if (note.startsWith("Escalation timed out")) return "ESCALATION_TIMED_OUT"
  if (note === "This request requires a human-issued approval grant") return "GRANT_UNSUPPORTED"
  if (note === "Grant already consumed") return "GRANT_ALREADY_USED"
  if (note === "No policy configured") return "NO_POLICY"
  // Before the category matchers: "Tool 'x' is not in the allow-list" shares
  // their wording and used to replay as CATEGORY_NOT_ALLOWED.
  if (note.startsWith("Tool '")) return toolDenialCode(note)
  if (note.includes("not in the resource allow-list")) return "RESOURCE_NOT_ALLOWED"
  if (note.startsWith("Resource")) return "RESOURCE_BLOCKED"
  if (note.includes("not in the allow-list")) return "CATEGORY_NOT_ALLOWED"
  if (note.startsWith("Category")) return "CATEGORY_BLOCKED"
  if (note.startsWith("Exceeds per-transaction")) return "PER_TXN_LIMIT"
  if (note === "Daily spend budget exceeded") return "DAILY_BUDGET_EXCEEDED"
  if (note === "Monthly spend budget exceeded") return "MONTHLY_BUDGET_EXCEEDED"
  if (note === "Subtree daily spend cap exceeded") return "SUBTREE_CAP_EXCEEDED"
  if (note === "Execution budget exceeded") return "EXEC_BUDGET_EXCEEDED"
  if (
    note === "Wallet is frozen" ||
    note.startsWith("Parent wallet is frozen") ||
    note === "Wallet hierarchy could not be verified"
  )
    return "WALLET_FROZEN"
  return "POLICY_DENIED"
}

// OBS-1: an observed row keeps its truthful would-be status; this marker in
// detailsJson says enforcement stood down. Shared by every authorize route so
// the response-wrapping semantics can't drift as observe reaches new surfaces.
export function isObserved(r: { detailsJson?: unknown }): boolean {
  return typeof r.detailsJson === "object" && r.detailsJson !== null && (r.detailsJson as { observed?: boolean }).observed === true
}

// A real (enforced) decision on an observing wallet — an ancestor cap breach —
// must not carry the marker, or the response would wrap it as a would_be.
export function withoutObservedMarker<T extends Record<string, unknown>>(details: T | undefined): Omit<T, "observed"> | undefined {
  if (!details) return details
  const { observed: _observed, ...rest } = details
  return Object.keys(rest).length > 0 ? rest : undefined
}
