import { z } from "zod"
import { db } from "./db"
import { MAX_CAPABILITY_RULES, MAX_CAPABILITY_PATTERN_LEN } from "./policyLimits"
import { categoryName } from "./category"

// Policy is stored in cents; the API and UI speak dollars. This module is the
// single place that validates input, converts dollars -> cents, and writes —
// shared by the REST endpoint (x-mgmt-key) and the dashboard server action so
// the two can never drift.

const dollars = z.number().min(0).max(1_000_000)
const categories = z.array(categoryName.min(1).max(40)).max(50)
// Tool names are case-sensitive and may be namespaced (e.g. github.create_deployment).
const tools = z.array(z.string().trim().min(1).max(80)).max(200)
const capabilityRules = z
  .array(z.object({ pattern: z.string().trim().min(1).max(MAX_CAPABILITY_PATTERN_LEN), effect: z.enum(["block", "allow", "escalate"]) }))
  .max(MAX_CAPABILITY_RULES)
// COND-1: conditional tool rules — a CLOSED vocabulary, exactly one predicate
// per rule (no AND/OR: composition is more rules, which stays simulable and
// explainable). Effects are restrictive only; allow remains unconditional
// membership. Hours are UTC (0-23); [22, 6] wraps midnight; start === end is
// rejected as meaningless. after_model_calls_today counts the agent's
// persisted gateway/token-log calls today — chosen over "decisions today"
// because allowed tool calls are decision-only (never persisted), so a
// decisions counter would be blind to exactly the runaway loops this exists
// to stop.
const hourUtc = z.number().int().min(0).max(23)
const toolConditions = z
  .array(
    z
      .object({
        pattern: z.string().trim().min(1).max(80),
        effect: z.enum(["block", "escalate"]),
        when: z
          .object({
            outside_hours_utc: z.tuple([hourUtc, hourUtc]).optional(),
            after_model_calls_today: z.number().int().min(1).max(1_000_000).optional(),
          })
          .refine((w) => (w.outside_hours_utc ? 1 : 0) + (w.after_model_calls_today ? 1 : 0) === 1, {
            message: "when takes exactly one predicate",
          }),
      })
      .refine((r) => !r.when.outside_hours_utc || r.when.outside_hours_utc[0] !== r.when.outside_hours_utc[1], {
        message: "outside_hours_utc start and end must differ",
      }),
  )
  .max(50)

export const policyInputSchema = z
  .object({
    daily_token_budget_usd: dollars,
    monthly_token_budget_usd: dollars.nullable(),
    daily_spend_budget_usd: dollars,
    monthly_spend_budget_usd: dollars.nullable(),
    subtree_daily_cap_usd: dollars.nullable(),
    subtree_daily_token_cap_usd: dollars.nullable(),
    per_transaction_max_usd: dollars,
    auto_approve_under_usd: dollars,
    escalate_over_usd: dollars,
    allowed_categories: categories,
    blocked_categories: categories,
    allowed_tools: tools,
    blocked_tools: tools,
    escalate_tools: tools,
    capability_rules: capabilityRules,
    tool_conditions: toolConditions,
    escalation_timeout_mins: z.number().int().min(0).max(10_080), // 0 = never; cap 7 days
    escalation_timeout_action: z.enum(["deny", "approve"]),
    // OBS-1: observe runs the full engine but blocks nothing (see schema note).
    enforcement_mode: z.enum(["enforce", "observe"]),
    // CPO-1: cost-per-outcome ceiling — spend ÷ outcomes governance (CAC/CPA).
    outcome_kind: z.string().trim().toLowerCase().min(1).max(40).nullable(),
    cost_per_outcome_ceiling_usd: dollars.nullable(),
    cost_per_outcome_window_days: z.number().int().min(1).max(365),
    cost_per_outcome_min_outcomes: z.number().int().min(0).max(100_000),
  })
  .partial()

export type PolicyInput = z.infer<typeof policyInputSchema>

const toCents = (n: number) => Math.round(n * 100)

/** Validate a partial policy update, convert to cents, and upsert it. Returns the policy in dollars. */
export async function applyPolicyUpdate(walletId: string, input: unknown) {
  const parsed = policyInputSchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false as const, error: "Invalid policy", details: parsed.error.flatten() }
  }
  const d = parsed.data

  const data: Record<string, unknown> = {}
  if (d.daily_token_budget_usd !== undefined) data.dailyTokenBudgetUsd = toCents(d.daily_token_budget_usd)
  if (d.monthly_token_budget_usd !== undefined) {
    data.monthlyTokenBudgetUsd = d.monthly_token_budget_usd === null ? null : toCents(d.monthly_token_budget_usd)
  }
  if (d.daily_spend_budget_usd !== undefined) data.dailySpendBudgetUsd = toCents(d.daily_spend_budget_usd)
  if (d.monthly_spend_budget_usd !== undefined) {
    data.monthlySpendBudgetUsd = d.monthly_spend_budget_usd === null ? null : toCents(d.monthly_spend_budget_usd)
  }
  if (d.subtree_daily_cap_usd !== undefined) {
    data.subtreeDailyCapUsd = d.subtree_daily_cap_usd === null ? null : toCents(d.subtree_daily_cap_usd)
  }
  if (d.subtree_daily_token_cap_usd !== undefined) {
    data.subtreeDailyTokenCapUsd = d.subtree_daily_token_cap_usd === null ? null : toCents(d.subtree_daily_token_cap_usd)
  }
  if (d.per_transaction_max_usd !== undefined) data.perTransactionMaxUsd = toCents(d.per_transaction_max_usd)
  if (d.auto_approve_under_usd !== undefined) data.autoApproveUnderUsd = toCents(d.auto_approve_under_usd)
  if (d.escalate_over_usd !== undefined) data.escalateOverUsd = toCents(d.escalate_over_usd)
  if (d.allowed_categories !== undefined) data.allowedCategories = d.allowed_categories
  if (d.blocked_categories !== undefined) data.blockedCategories = d.blocked_categories
  if (d.allowed_tools !== undefined) data.allowedTools = d.allowed_tools
  if (d.blocked_tools !== undefined) data.blockedTools = d.blocked_tools
  if (d.escalate_tools !== undefined) data.escalateTools = d.escalate_tools
  if (d.capability_rules !== undefined) data.capabilityRules = d.capability_rules
  if (d.tool_conditions !== undefined) data.toolConditions = d.tool_conditions
  if (d.escalation_timeout_mins !== undefined) data.escalationTimeoutMins = d.escalation_timeout_mins
  if (d.escalation_timeout_action !== undefined) data.escalationTimeoutAction = d.escalation_timeout_action
  if (d.enforcement_mode !== undefined) data.enforcementMode = d.enforcement_mode
  if (d.outcome_kind !== undefined) data.outcomeKind = d.outcome_kind
  if (d.cost_per_outcome_ceiling_usd !== undefined) {
    data.costPerOutcomeCeilingUsd = d.cost_per_outcome_ceiling_usd === null ? null : toCents(d.cost_per_outcome_ceiling_usd)
  }
  if (d.cost_per_outcome_window_days !== undefined) data.costPerOutcomeWindowDays = d.cost_per_outcome_window_days
  if (d.cost_per_outcome_min_outcomes !== undefined) data.costPerOutcomeMinOutcomes = d.cost_per_outcome_min_outcomes

  if (Object.keys(data).length === 0) {
    return { ok: false as const, error: "No fields to update" }
  }

  const policy = await db.$transaction((tx) => upsertPolicyWithRevision(tx, walletId, data))

  return { ok: true as const, policy: policyToDollars(policy) }
}

type RevisionClient = Pick<typeof db, "policy" | "policyRevision">

/**
 * The ONLY way policy rows change (EVID-1): upsert the policy, bump
 * currentRevision, and write the immutable PolicyRevision snapshot in the
 * same transaction. Decisions record the revision they ran under, so every
 * mutation path that skips this helper breaks the evidentiary chain — don't.
 */
export async function upsertPolicyWithRevision(client: RevisionClient, walletId: string, data: Record<string, unknown>) {
  const policy = await client.policy.upsert({
    where: { walletId },
    update: { ...data, currentRevision: { increment: 1 } },
    create: { walletId, ...data },
  })
  await client.policyRevision.create({
    data: {
      policyId: policy.id,
      walletId,
      revision: policy.currentRevision,
      snapshotJson: policySnapshot(policy) as never,
    },
  })
  return policy
}

/** The immutable per-revision snapshot: every governed policy field, in cents. */
export function policySnapshot(p: Record<string, unknown>) {
  const {
    id: _id,
    walletId: _walletId,
    currentRevision: _currentRevision,
    updatedAt: _updatedAt,
    ...fields
  } = p
  return fields
}

type PolicyRow = {
  dailyTokenBudgetUsd: number
  monthlyTokenBudgetUsd?: number | null
  dailySpendBudgetUsd: number
  monthlySpendBudgetUsd: number | null
  subtreeDailyCapUsd: number | null
  subtreeDailyTokenCapUsd?: number | null
  perTransactionMaxUsd: number
  autoApproveUnderUsd: number
  escalateOverUsd: number
  allowedCategories: string[]
  blockedCategories: string[]
  allowedTools: string[]
  blockedTools: string[]
  escalateTools: string[]
  capabilityRules?: unknown
  toolConditions?: unknown
  escalationTimeoutMins: number
  escalationTimeoutAction: string
  enforcementMode?: string
  outcomeKind?: string | null
  costPerOutcomeCeilingUsd?: number | null
  costPerOutcomeWindowDays?: number
  costPerOutcomeMinOutcomes?: number
}

export function policyToDollars(p: PolicyRow) {
  return {
    daily_token_budget_usd: p.dailyTokenBudgetUsd / 100,
    monthly_token_budget_usd: p.monthlyTokenBudgetUsd == null ? null : p.monthlyTokenBudgetUsd / 100,
    daily_spend_budget_usd: p.dailySpendBudgetUsd / 100,
    monthly_spend_budget_usd: p.monthlySpendBudgetUsd === null ? null : p.monthlySpendBudgetUsd / 100,
    subtree_daily_cap_usd: p.subtreeDailyCapUsd === null ? null : p.subtreeDailyCapUsd / 100,
    subtree_daily_token_cap_usd: p.subtreeDailyTokenCapUsd == null ? null : p.subtreeDailyTokenCapUsd / 100,
    per_transaction_max_usd: p.perTransactionMaxUsd / 100,
    auto_approve_under_usd: p.autoApproveUnderUsd / 100,
    escalate_over_usd: p.escalateOverUsd / 100,
    allowed_categories: p.allowedCategories,
    blocked_categories: p.blockedCategories,
    allowed_tools: p.allowedTools,
    blocked_tools: p.blockedTools,
    escalate_tools: p.escalateTools,
    capability_rules: p.capabilityRules ?? [],
    tool_conditions: p.toolConditions ?? [],
    escalation_timeout_mins: p.escalationTimeoutMins,
    escalation_timeout_action: p.escalationTimeoutAction,
    enforcement_mode: p.enforcementMode ?? "enforce",
    outcome_kind: p.outcomeKind ?? null,
    cost_per_outcome_ceiling_usd: p.costPerOutcomeCeilingUsd == null ? null : p.costPerOutcomeCeilingUsd / 100,
    cost_per_outcome_window_days: p.costPerOutcomeWindowDays ?? 30,
    cost_per_outcome_min_outcomes: p.costPerOutcomeMinOutcomes ?? 5,
  }
}
