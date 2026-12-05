import { NextRequest, NextResponse } from "next/server"
import { after } from "next/server"
import { z } from "zod"
import { db } from "@/lib/db"
import { withTenant } from "@/lib/rls"
import { authenticateAgent } from "@/lib/auth"
import { decisionCode, isObserved, REMEDIATION, withoutObservedMarker, type DecisionCode } from "@/lib/decisions"
import { APPEALABLE_DENIALS, decisionEvidence, limitFromDecision } from "@/lib/evidence"
import { accessRequestOffer, publicOrigin } from "@/lib/authzen"
import { evaluate } from "@/lib/evaluation"
import { SPEND_STATELESS, SPEND_STATEFUL, type SpendContext } from "@/lib/rules/spend"
import { categoryName } from "@/lib/category"
import { deliverEvent, approveUrlFor } from "@/lib/webhooks"
import { sendEscalationEmail } from "@/lib/email"
import { verifyExecutionJWT } from "@/lib/jwt"
import { logger } from "@/lib/log"
import { settlementSchema } from "@/lib/settlement"
import { recordDecision } from "@/lib/decisionMeter"
import { approvedViaGrant, createSpendPendingApproval } from "@/lib/approvals"
import { consumeSpendGrant } from "@/lib/grants"
import { cpoContext } from "@/lib/outcomes"
import { freezeStateFromChain, frozenNote } from "@/lib/freeze"
import { notifySpendBudgetThreshold, notifyPoolCapThresholds } from "@/lib/thresholds"
import type { CascadeCrossing } from "@/lib/cascadeBudget"
import {
  CascadeBudgetExceeded,
  agentSpendTotals,
  approvedSpendSum,
  SUBTREE_CAP_EXCEEDED_NOTE,
  cascadeDailyWouldExceed,
  effectivePerTransactionMaxCents,
  reserveCascadeDailySpend,
  walletAncestorChain,
} from "@/lib/cascadeBudget"

const log = logger("v1/authorize")

const schema = z.object({
  action: z.enum(["purchase", "subscribe", "transfer"]),
  amount_usd: z.number().positive(),
  merchant: z.string(),
  // Normalised exactly like the policy lists it is compared against
  // (lib/category.ts) — a category is a case-insensitive label.
  category: categoryName,
  description: z.string().optional(),
  grant_id: z.string().optional(),
  // Attribution tags (e.g. {channel: "paid-media", play: "d2c-search"}): stored
  // on the decision and surfaced in the audit feed/CSV so spend rolls up by
  // whatever dimensions the operator reports on. Inert to the decision itself —
  // rules never read tags (determinism: same request + policy ⇒ same outcome).
  tags: z
    .record(z.string().trim().min(1).max(40), z.string().trim().min(1).max(80))
    .refine((t) => Object.keys(t).length <= 8, { message: "At most 8 tags" })
    .optional(),
  // STABLE-0: which rail this spend will settle on ({rail, asset, network},
  // closed vocabulary — lib/settlement.ts). Inert to the decision like tags;
  // recorded on the row so the ledger is rail-aware.
  settlement: settlementSchema.optional(),
})

export async function POST(req: NextRequest) {
  const { agent, error } = await authenticateAgent(req)
  if (!agent) {
    log.warn("auth failed", { error })
    return NextResponse.json({ error }, { status: 401 })
  }

  // FUND-1: simulate=true runs all policy checks and returns the decision
  // without persisting anything. Lets devs validate their policy config without
  // real spend flowing. Response is identical to a live call plus { simulated: true }.
  const simulate = req.nextUrl.searchParams.get("simulate") === "true"

  const body = await req.json().catch(() => null)
  const parsed = schema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid request", details: parsed.error.flatten() }, { status: 400 })
  }

  const { action, amount_usd, merchant, category, description, grant_id, tags, settlement } = parsed.data
  if (simulate && grant_id) {
    return NextResponse.json({ error: "grant_id cannot be used with simulate=true" }, { status: 400 })
  }


  const policy = agent.wallet.policy
  // OBS-1: observe mode runs the identical engine and persists the truthful
  // would-be decision (marked observed). It relaxes only this wallet's own
  // policy and cap: no own-level cascade/exec debits, no approvals, no pages.
  // Ancestor subtree caps still reserve and can deny — the agent really spends.
  // Freeze (above) and no-policy (below) still enforce: the kill switch is an
  // owner action, and observe is a property OF a policy.
  const observe = policy?.enforcementMode === "observe"
  const idempotencyKey = req.headers.get("idempotency-key") || undefined
  // UX-3: a hard budget denial is appealable — attach the same signed
  // access_request offer the AuthZEN wire carries, so "what changes the
  // answer" includes a human, not just the clock.
  const withAppeal = async (body: Record<string, unknown>) => {
    if (body.status === "denied" && typeof body.code === "string" && APPEALABLE_DENIALS.has(body.code)) {
      body.access_request = await accessRequestOffer(
        agent,
        {
          subject: { type: "agent", id: agent.id },
          action: { name: action, properties: { amount_usd, category } },
          resource: { type: "spend", id: merchant },
        },
        typeof body.reason === "string" ? body.reason : undefined,
        publicOrigin(req),
      )
    }
    return body
  }

  // Idempotent replay: a retry with the same key returns the original decision.
  if (idempotencyKey && !grant_id) {
    const existing = await db.authorizationRequest.findUnique({
      where: { agentId_idempotencyKey: { agentId: agent.id, idempotencyKey } },
    })
    if (existing && existing.kind !== "spend") {
      return NextResponse.json({ authorized: false, status: "denied", code: "IDEMPOTENCY_CONFLICT", reason: "Idempotency key belongs to a different action" }, { status: 409 })
    }
    if (existing) return NextResponse.json(await withAppeal(decisionResponse(existing, agent.name, await approvedViaGrant(existing))), { status: httpFor(existing) })
  }

  // Spend rows keep detailsJson free (provision writes its own shape in its own
  // route), so attribution tags ride there without a schema change.
  const base = {
    agentId: agent.id,
    action,
    amountUsd: amount_usd,
    merchant,
    category,
    description,
    idempotencyKey,
    // The observed marker rides detailsJson like tags do — the row keeps the
    // truthful would-be status, and this marker says enforcement stood down.
    detailsJson:
      tags || settlement || observe
        ? { ...(tags ? { tags } : {}), ...(settlement ? { settlement } : {}), ...(observe ? { observed: true } : {}) }
        : undefined,
  }
  const amountCents = Math.round(amount_usd * 100)

  const ancestorChain = await walletAncestorChain(db, agent.walletId)

  // KILL-1: a frozen wallet (or ancestor) is a terminal deny before any other
  // gate — the owner pulled the one-control stop; nothing spends until unfrozen.
  // Freeze state rides the chain fetch above: zero extra queries.
  const freeze = freezeStateFromChain(ancestorChain, agent.walletId)
  if (freeze.frozen) {
    return NextResponse.json(deniedResponse("WALLET_FROZEN", frozenNote(freeze), agent.name, amount_usd, merchant), { status: 403 })
  }

  // Optional execution context: if the agent presents its exec JWT, this call is
  // additionally capped by that execution's hard budget (enforced in the lock).
  let execTokenId: string | null = null
  const authz = req.headers.get("authorization")
  if (authz?.startsWith("Bearer ")) {
    let claims
    try {
      claims = await verifyExecutionJWT(authz.slice(7), agent.walletId)
    } catch {
      return NextResponse.json({ error: "Invalid or expired execution token" }, { status: 401 })
    }
    if (claims.agent !== agent.id || claims.wallet !== agent.walletId) {
      return NextResponse.json({ error: "Execution token does not belong to this agent" }, { status: 403 })
    }
    execTokenId = claims.jti
  }

  if (grant_id) {
    const now = new Date()
    try {
      const grantResult = await withTenant(agent.walletId, async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${agent.id})::int8)`
        return consumeSpendGrant(tx, {
          grantId: grant_id,
          walletId: agent.walletId,
          agentId: agent.id,
          request: { action, amountUsd: amount_usd, amountCents, merchant, category, description },
          ancestorChain,
          execTokenId,
          now,
        })
      })

      if (grantResult.ok) {
        return NextResponse.json(
          {
            ...decisionResponse(grantResult.request, agent.name),
            grant_id: grantResult.grantId,
            grant_status: "consumed",
            grant_consumed_at: grantResult.consumedAt,
            grant_expires_at: grantResult.grantExpiresAt,
          },
          { status: 200 },
        )
      }

      return NextResponse.json(
        deniedResponse(grantResult.code, grantResult.reason, agent.name, amount_usd, merchant),
        { status: grantResult.status },
      )
    } catch (e) {
      if (e instanceof CascadeBudgetExceeded) {
        return NextResponse.json(
          deniedResponse("SUBTREE_CAP_EXCEEDED", SUBTREE_CAP_EXCEEDED_NOTE, agent.name, amount_usd, merchant),
          { status: 403 },
        )
      }
      throw e
    }
  }

  // No policy = deny by default
  if (!policy) {
    // MONO-0: deny-by-default is still a rendered decision.
    after(() => recordDecision(agent.walletId))
    return persist({ ...base, status: "denied", decidedAt: new Date(), decisionNote: "No policy configured" }, agent.name)
  }

  // Effective limits: a per-agent override wins over the wallet policy, then every
  // ancestor wallet can only tighten the per-transaction ceiling. Tree-wide daily
  // caps are separate and opt-in via Policy.subtreeDailyCapUsd below.
  const perTxnMax = effectivePerTransactionMaxCents(agent.perTransactionMaxUsd, policy.perTransactionMaxUsd, ancestorChain)
  const dailySpendBudget = agent.dailySpendBudgetUsd ?? policy.dailySpendBudgetUsd
  const escalateOver = agent.escalateOverUsd ?? policy.escalateOverUsd

  // Shared spend context for the decision engine (ADR-0009). Budget-state fields
  // (dailySpentUsd, exec) are filled per phase; everything else is stable here.
  const ctxBase: Omit<SpendContext, "dailySpentUsd" | "monthlySpentUsd" | "exec"> = {
    amountUsd: amount_usd,
    amountCents,
    category,
    blockedCategories: policy.blockedCategories,
    allowedCategories: policy.allowedCategories,
    perTxnMaxCents: perTxnMax,
    dailyBudgetCents: dailySpendBudget,
    monthlyBudgetCents: policy.monthlySpendBudgetUsd,
    autoApproveUnderCents: policy.autoApproveUnderUsd,
    escalateOverCents: escalateOver,
    escalationTimeoutMins: policy.escalationTimeoutMins,
    escalationTimeoutAction: policy.escalationTimeoutAction as "approve" | "deny",
  }

  // Stateless gates (no budget state) run before the advisory lock. The simulate
  // path uses the shared ladder (decidePolicy) below, so it need not repeat them.
  // Observe skips the early return: an observed request proceeds whatever its
  // would_be, so it must reach the ancestor reservation in the transaction,
  // which re-runs these gates for the would_be.
  if (!simulate && !observe) {
    const gateCtx = { ...ctxBase, dailySpentUsd: 0, monthlySpentUsd: 0 }
    const gate = evaluate(gateCtx, SPEND_STATELESS)
    if (gate.effect === "deny") {
      const rec = await db.authorizationRequest.create({
        data: {
          ...base,
          status: "denied",
          decidedAt: new Date(),
          decisionNote: gate.reason,
          policyRevision: policy.currentRevision,
          decisionContextJson: decisionEvidence("spend", gateCtx),
        },
      })
      after(() => recordDecision(agent.walletId))
      return NextResponse.json(await withAppeal(decisionResponse(rec, agent.name)), { status: httpFor(rec) })
    }
  }

  // Stateful gates: agent daily spend + opt-in subtree counters. The agent-local
  // check preserves existing per-agent budget behavior; subtree counters are the
  // enterprise hard stop for parent wallets that set subtreeDailyCapUsd.
  const dayStart = new Date()
  dayStart.setHours(0, 0, 0, 0)
  const monthStart = new Date()
  monthStart.setDate(1)
  monthStart.setHours(0, 0, 0, 0)

  // Simulation: compute the decision through the same full rule sequence, then
  // check existing ancestor counters only when the engine would approve. That
  // preserves live precedence: policy denies/escalations win before subtree caps.
  if (simulate) {
    const [dailySpend, monthlySpend, cpo] = await Promise.all([
      approvedSpendSum(db, agent.id, dayStart, observe),
      approvedSpendSum(db, agent.id, monthStart, observe),
      cpoContext(db, agent.walletId, policy, undefined, observe),
    ])

    let exec: SpendContext["exec"]
    if (execTokenId) {
      const et = await withTenant(agent.walletId, (tx) =>
        tx.executionToken.findUnique({ where: { id: execTokenId } }),
      )
      const valid = !!et && et.status === "active" && et.expiresAt >= new Date()
      exec = { valid, spentUsd: et?.spentUsd ?? 0, budgetUsd: et?.budgetUsd ?? 0 }
    }

    const decision = evaluate(
      { ...ctxBase, dailySpentUsd: dailySpend._sum.amountUsd ?? 0, monthlySpentUsd: monthlySpend._sum.amountUsd ?? 0, exec, cpo },
      [...SPEND_STATELESS, ...SPEND_STATEFUL],
    )
    const status = decision.effect === "allow" ? "approved" : decision.effect === "escalate" ? "escalated" : "denied"
    const note = decision.reason ?? ""
    if (observe) {
      // Mirrors live observe: an ancestor cap breach is a real deny whatever the
      // engine said; the wallet's own cap only shapes the would_be.
      if (await cascadeDailyWouldExceed(db, agent.walletId, amountCents, new Date(), ancestorChain.slice(1))) {
        return simulateResponse("denied", SUBTREE_CAP_EXCEEDED_NOTE, agent.name, amount_usd, merchant)
      }
      if (decision.effect === "allow" && (await cascadeDailyWouldExceed(db, agent.walletId, amountCents, new Date(), ancestorChain.slice(0, 1), true))) {
        return simulateResponse("denied", SUBTREE_CAP_EXCEEDED_NOTE, agent.name, amount_usd, merchant, true)
      }
      return simulateResponse(status, note, agent.name, amount_usd, merchant, true)
    }
    if (decision.effect === "allow" && (await cascadeDailyWouldExceed(db, agent.walletId, amountCents, new Date(), ancestorChain))) {
      return simulateResponse("denied", SUBTREE_CAP_EXCEEDED_NOTE, agent.name, amount_usd, merchant)
    }
    return simulateResponse(status, note, agent.name, amount_usd, merchant)
  }

  // Captured inside the transaction below. A subtree-cap breach rolls that
  // transaction back, so the denial row is written in the catch — it still has
  // to carry the revision and context the engine evaluated, or evidence replay
  // has a hole for this whole denial class. Declared out here because a `let`
  // inside `try` is not in scope in `catch`.
  let evidenceForDenial: { policyRevision: number; decisionContextJson: ReturnType<typeof decisionEvidence> } | null = null

  try {
    // Threshold-crossing state, captured inside the transaction (where the
    // budget reads are consistent) and notified after the response.
    let spendCrossing: { prevCents: number; nextCents: number } | null = null
    let poolCrossings: CascadeCrossing[] = []

    const result = await withTenant(agent.walletId, async (tx) => {
      // Preserve the existing per-agent serialization for the agent-local daily
      // budget and execution-token debit. Ancestor counters use conditional atomic
      // writes, so sibling agents can still compete safely on shared parents.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${agent.id})::int8)`

      // Read budget state under the lock, then decide via the engine. The daily
      // and execution-budget gates are stateful, so they run here (not in the
      // stateless pre-check) — and before the ladder, so a sub-floor charge can
      // never bypass a hard budget.
      const [spend, cpo] = await Promise.all([
        agentSpendTotals(tx, agent.id, dayStart, monthStart, observe),
        // CPO-1: windowed spend + outcomes for the ceiling, read under the same
        // lock as the budget state so the throttle can't race its own approvals.
        cpoContext(tx, agent.walletId, policy, undefined, observe),
      ])
      let exec: SpendContext["exec"]
      if (execTokenId) {
        const et = await tx.executionToken.findUnique({ where: { id: execTokenId } })
        const valid = !!et && et.status === "active" && et.expiresAt >= new Date()
        exec = { valid, spentUsd: et?.spentUsd ?? 0, budgetUsd: et?.budgetUsd ?? 0 }
      }

      const ctxFull = { ...ctxBase, ...spend, exec, cpo }
      const decision = evaluate(ctxFull, observe ? [...SPEND_STATELESS, ...SPEND_STATEFUL] : SPEND_STATEFUL)
      // EVID-1: persist the revision in force plus the exact context evaluated,
      // so this decision can be replayed and proven later.
      const evidence = { policyRevision: policy.currentRevision, decisionContextJson: decisionEvidence("spend", ctxFull) }
      evidenceForDenial = evidence

      // Ancestor caps always apply. Observe relaxes only this wallet's own
      // policy and caps, and an observed request proceeds whatever its would_be
      // — so it reserves against every capped wallet strictly above this one,
      // and a breach there is a real deny (handled in the catch below).
      if (observe) {
        poolCrossings = await reserveCascadeDailySpend(tx, agent.walletId, amountCents, new Date(), ancestorChain.slice(1))
      }

      if (decision.effect === "deny") {
        return tx.authorizationRequest.create({ data: { ...base, ...evidence, status: "denied", decidedAt: new Date(), decisionNote: decision.reason } })
      }
      if (decision.effect === "escalate") {
        // Ladder escalations persist no decisionNote (the response derives
        // ESCALATION_REQUIRED from status). A CPO throttle persists its note so
        // replay derives the distinct COST_PER_OUTCOME_CEILING code.
        const escalated = await tx.authorizationRequest.create({
          data: { ...base, ...evidence, status: "escalated", decisionNote: decision.code === "COST_PER_OUTCOME_CEILING" ? decision.reason : undefined },
        })
        // Observed escalations log; they never page anyone (OBS-1).
        if (!observe) {
          await createSpendPendingApproval(tx, { walletId: agent.walletId, agentName: agent.name, request: escalated, policy, reason: decision.reason, code: decision.code })
        }
        return escalated
      }

      // Approved by the engine. Reserve daily spend against every capped ancestor
      // wallet — walks root→leaf with conditional atomic writes; any parent cap
      // breach throws and rolls back the whole transaction. Then honor the
      // reserve_budget obligation (exec-token debit) when there's a token to enforce
      // against — debited on every approval, including sub-floor ones.
      if (!observe) {
        // Deliberately unguarded: a cap breach must roll back every ancestor
        // counter this loop already incremented. Catching here would COMMIT
        // those increments alongside a denial — phantom spend that the
        // GREATEST() reconcile can never heal downward. Handled outside the
        // transaction, the same way the grant path and the AuthZEN PDP do it.
        poolCrossings = await reserveCascadeDailySpend(tx, agent.walletId, amountCents, new Date(), ancestorChain)

        const prevDailyCents = Math.round(spend.dailySpentUsd * 100)
        spendCrossing = { prevCents: prevDailyCents, nextCents: prevDailyCents + amountCents }
      } else if (await cascadeDailyWouldExceed(tx, agent.walletId, amountCents, new Date(), ancestorChain.slice(0, 1), true)) {
        // The wallet's OWN cap is relaxed in observe, but the would_be must stay
        // truthful: check it read-only here — the same answer FUND-1's simulate
        // path gives. (Ancestor caps were reserved for real above.)
        return tx.authorizationRequest.create({ data: { ...base, ...evidence, status: "denied", decidedAt: new Date(), decisionNote: SUBTREE_CAP_EXCEEDED_NOTE } })
      }

      const approved = await tx.authorizationRequest.create({
        data: { ...base, ...evidence, status: "approved", decidedAt: new Date(), decisionNote: decision.reason },
      })
      if (!observe && execTokenId && decision.obligations.some((o) => o.type === "reserve_budget")) {
        await tx.executionToken.update({ where: { id: execTokenId }, data: { spentUsd: { increment: amount_usd } } })
      }
      return approved
    })

    // Notify the owner (best-effort, after the response) when a human is needed
    // or a budget tripped — the make-or-break human-in-the-loop moment.
    if (!observe && result.status === "escalated") {
      const approval = await db.pendingApproval.findFirst({
        where: { sourceType: "authorization_request", sourceId: result.id },
        select: { id: true, actionType: true, resourceJson: true, reason: true },
      })
      after(() =>
        Promise.all([
          deliverEvent(agent.walletId, "approval.created", {
            approval_id: approval?.id,
            request_id: result.id,
            action_type: approval?.actionType ?? `spend.${action}`,
            agent: agent.name,
            resource: approval?.resourceJson ?? { kind: "spend", action, amount_usd, merchant, category, description },
            reason: approval?.reason ?? "Exceeds escalation threshold",
            approve_url: approveUrlFor(result.id),
          }),
          deliverEvent(agent.walletId, "escalation.created", {
            approval_id: approval?.id, request_id: result.id, agent: agent.name, action, amount_usd, merchant, category, description, approve_url: approveUrlFor(result.id),
          }),
          // Email the owner directly, so escalations reach them even with no webhook registered.
          sendEscalationEmail(agent.wallet.ownerEmail, {
            reason: approval?.reason ?? result.decisionNote ?? "Exceeds escalation threshold",
            agentName: agent.name, amountUsd: amount_usd, merchant, category, description, approveUrl: approveUrlFor(result.id),
          }).catch((err) => log.warn("escalation email failed", { err: String(err) })),
        ]),
      )
    } else if (!observe && result.status === "denied" && (result.decisionNote === "Daily spend budget exceeded" || result.decisionNote === SUBTREE_CAP_EXCEEDED_NOTE)) {
      after(() =>
        deliverEvent(agent.walletId, "budget.exhausted", {
          agent: agent.name, scope: result.decisionNote === SUBTREE_CAP_EXCEEDED_NOTE ? "subtree_daily_spend" : "daily_spend", amount_usd, merchant, category,
        }),
      )
    }

    // Early warning at the threshold line (no surprises): this approval crossed
    // 80% of the agent's daily budget and/or a pool cap — tell the owner now,
    // before anything is denied.
    // Observed requests reserve real ancestor spend whatever their would_be.
    if ((result.status === "approved" && spendCrossing) || poolCrossings.length > 0) {
      // TS cannot see the assignment inside the transaction callback — widen back.
      const crossing = spendCrossing as { prevCents: number; nextCents: number } | null
      after(() =>
        Promise.all([
          crossing
            ? notifySpendBudgetThreshold({
                walletId: agent.walletId,
                agentId: agent.id,
                ownerEmail: agent.wallet.ownerEmail,
                agentName: agent.name,
                prevCents: crossing.prevCents,
                nextCents: crossing.nextCents,
                capCents: dailySpendBudget,
              })
            : Promise.resolve(),
          poolCrossings.length > 0
            ? notifyPoolCapThresholds(agent.walletId, agent.wallet.ownerEmail, poolCrossings)
            : Promise.resolve(),
        ]),
      )
    }

    // MONO-0: one fresh decision rendered (approve/escalate/deny alike, observe
    // included — the engine ran). Replays, grant redemptions, and simulate
    // never reach here. Metered after the response; can never fail the path.
    after(() => recordDecision(agent.walletId))
    return NextResponse.json(await withAppeal(decisionResponse(result, agent.name)), { status: httpFor(result) })
  } catch (e: unknown) {
    // Subtree cap breach: the transaction has rolled back, so no counter moved.
    // Persist the denial on its own, carrying the evidence captured before the
    // reservation attempt.
    if (e instanceof CascadeBudgetExceeded) {
      const rec = await db.authorizationRequest.create({
        data: {
          ...base,
          // An ancestor cap breach is a real deny even in observe mode.
          detailsJson: withoutObservedMarker(base.detailsJson),
          ...(evidenceForDenial ?? {}),
          status: "denied",
          decidedAt: new Date(),
          decisionNote: SUBTREE_CAP_EXCEEDED_NOTE,
        },
      })
      after(() => recordDecision(agent.walletId))
      return NextResponse.json(await withAppeal(decisionResponse(rec, agent.name)), { status: httpFor(rec) })
    }
    // Unique violation on (agentId, idempotencyKey) => concurrent duplicate; return the winner.
    if (idempotencyKey && isUniqueViolation(e)) {
      const existing = await db.authorizationRequest.findUnique({
        where: { agentId_idempotencyKey: { agentId: agent.id, idempotencyKey } },
      })
      if (existing && existing.kind !== "spend") {
        return NextResponse.json({ authorized: false, status: "denied", code: "IDEMPOTENCY_CONFLICT", reason: "Idempotency key belongs to a different action" }, { status: 409 })
      }
      if (existing) return NextResponse.json(await withAppeal(decisionResponse(existing, agent.name, await approvedViaGrant(existing))), { status: httpFor(existing) })
    }
    throw e
  }
}

type Decision = {
  id: string
  status: string
  decisionNote: string | null
  amountUsd: number
  merchant: string
  decisionContextJson?: unknown
  detailsJson?: unknown
}

async function persist(data: Record<string, unknown>, agentName: string) {
  const rec = await db.authorizationRequest.create({ data: data as never })
  return NextResponse.json(decisionResponse(rec, agentName), { status: httpFor(rec) })
}

function decisionResponse(r: Decision, agentName: string, grantGated = false) {
  const code = decisionCode(r.status, r.decisionNote)
  const common = {
    request_id: r.id,
    // UX-3: the limit that fired with live values, from the decision's own
    // stored evidence — identical on idempotent replays, zero extra reads.
    limit: limitFromDecision(code, r.decisionContextJson),
    links: { record: `/api/v1/authorize/${r.id}`, evidence: `/api/v1/authorize/${r.id}/evidence` },
    agent: agentName,
    amount_usd: r.amountUsd,
    merchant: r.merchant,
  }
  if (isObserved(r)) {
    // Nothing is blocked in observe mode — the agent proceeds, and the
    // decision the engine WOULD have made rides along for the record.
    return {
      authorized: true,
      status: "approved",
      mode: "observe",
      would_be: {
        status: r.status,
        reason: r.decisionNote ?? undefined,
        code,
        remediation: code ? REMEDIATION[code] : undefined,
      },
      ...common,
    }
  }
  if (grantGated) {
    // A human-approved escalation minted a one-use grant; replaying the key is
    // a status check, never a second authorization (see approvedViaGrant).
    return {
      authorized: false,
      status: "denied",
      approval_status: r.status,
      reason: "Approval status only; redeem the one-use grant to authorize an attempt",
      ...common,
    }
  }
  return {
    authorized: r.status === "approved",
    status: r.status,
    reason: r.decisionNote ?? undefined,
    // Machine-readable code + remediation hint so an agent can replan (UX-1).
    code,
    remediation: code ? REMEDIATION[code] : undefined,
    ...common,
  }
}

// Observed decisions always answer 200 — the truthful status lives in would_be.
function httpFor(r: Decision): number {
  return isObserved(r) ? 200 : statusCode(r.status)
}

function deniedResponse(code: DecisionCode, reason: string, agentName: string, amount_usd: number, merchant: string) {
  return {
    authorized: false,
    status: "denied",
    request_id: null,
    reason,
    code,
    remediation: REMEDIATION[code],
    agent: agentName,
    amount_usd,
    merchant,
  }
}

function statusCode(status: string): number {
  if (status === "approved" || status === "escalated") return 200
  return 403
}

function isUniqueViolation(e: unknown): boolean {
  return typeof e === "object" && e !== null && "code" in e && (e as { code?: string }).code === "P2002"
}

// FUND-1: dry-run response — same shape as a live decision, no DB write.
function simulateResponse(status: string, note: string, agentName: string, amount_usd: number, merchant: string, observed = false) {
  const code = decisionCode(status, note)
  if (observed) {
    return NextResponse.json({
      simulated: true,
      authorized: true,
      status: "approved",
      mode: "observe",
      would_be: { status, reason: note || undefined, code, remediation: code ? REMEDIATION[code] : undefined },
      request_id: null,
      agent: agentName,
      amount_usd,
      merchant,
    }, { headers: { "Cache-Control": "no-store" } })
  }
  return NextResponse.json(
    {
      simulated: true,
      authorized: status === "approved",
      status,
      request_id: null,
      reason: note,
      code,
      remediation: code ? REMEDIATION[code] : undefined,
      agent: agentName,
      amount_usd,
      merchant,
    },
    { status: statusCode(status), headers: { "Cache-Control": "no-store" } },
  )
}
