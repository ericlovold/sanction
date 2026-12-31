# Domain Model & Ubiquitous Language

> The shared vocabulary for Sanction — every core concept mapped to the Prisma
> model that backs it and the code path that enforces it. Written for engineers
> and AI coding agents so we all use the same words for the same things.
>
> **Provenance:** distilled from a Codex discovery sprint (2026-07-02) and then
> verified line-by-line against `prisma/schema.prisma`. Where the sprint's mental
> model diverged from the shipped schema, this file follows the code and flags the
> gap. If the schema changes, update this file in the same PR.

**One sentence:** Sanction is the authorization and governance control plane for
AI agents — it governs both **inference** (token spend) and **actions**
(purchases, provisioning, tool calls, credential access), enforcing policy
*before* anything happens.

---

## The platform, as five systems

```
                   AI Agent
                      │  x-api-key: pxy_…
        ┌─────────────┴─────────────┐
   Gateway                    Authorization
 token metering              policy decisions
 provider routing            approve / escalate / deny
        │                           │
        └─────────────┬─────────────┘
                      │
              Governance layer
        wallets · budgets · policies
        clearance · grants · audit trail
                      │
             Management plane
                sk_ key
```

| System | What it does | Primary code |
|--------|--------------|--------------|
| **Gateway** | Meters token spend, routes provider calls | `app/api/gateway/`, `app/api/v1/tokens/route.ts` |
| **Authorization** | The decision engine — allow / escalate / deny on every request | `app/api/v1/authorize/route.ts`, `lib/decisions.ts` |
| **Governance layer** | Wallets, budgets, policies, clearance, grants, the audit trail | `prisma/schema.prisma`, `app/api/v1/wallets/` |
| **Management plane** | Owner-only admin: create agents, manage vault/policy, read stats | `sk_` management key, `lib/auth.ts` |
| **Runtime credential** | The agent's identity in the field | `pxy_` API key, `lib/apiKey.ts` |

---

## Ubiquitous language

Legend: **Shipped** = a real model/field enforced in code today · **Derived** =
a real concept expressed through other models (no dedicated table) · **Roadmap** =
named in the discovery doc but not yet a first-class entity.

| Concept | Status | Backing model / field | Where it lives |
|---------|--------|-----------------------|----------------|
| **Wallet** | Shipped | `Wallet` | Budget container **and** the account-tree node (`parentId` self-relation). The ownership root. |
| **User** | Shipped | `User` (Better Auth) | Human identity from Google/GitHub sign-in; owns one or more Wallets. |
| **Agent** | Shipped | `Agent` | Runtime identity under a Wallet. Optional per-agent budget overrides. Product-facing name: **Seat** (next row). |
| **Seat** | Derived | `Agent.holder` / `Agent.expiresAt` + `AgentClearance` + rotation | The product contract over `Agent` (SEATS-1): an occupiable identity you hand to whoever holds it — named holder, contractor auto-expiry (the key fails closed past the date), rotation that moves the holder while history/budgets/clearance stay with the seat, batch creation from one template. Dashboards and the PWA say **Seat**; the schema and API paths keep the `Agent` noun. |
| **Agent Key (`pxy_`)** | Shipped | `Agent.apiKeyHash` / `apiKeyPrefix` | Runtime credential; presented as `x-api-key`. SHA-256 hashed at rest. |
| **Management Key (`sk_`)** | Shipped | `Wallet.mgmtKeyHash` / `mgmtKeyPrefix` | Administrative credential; gates the management plane. Shown once at creation; rotated via `MagicLink`. |
| **Policy** | Shipped | `Policy` (one per Wallet) | The rules: spend ladder, tool/resource allow-block-escalate lists, escalation timeout + fallback action. |
| **Authorization Request** | Shipped | `AuthorizationRequest` | A decision request. `kind` = `spend` \| `provision` \| `tool` \| `capability`; `status` = pending/approved/denied/escalated. `idempotencyKey` dedupes retries. Optional `runId` links a gateway budget denial to a caller-labeled run within one agent. Unlabeled rows keep `null`. |
| **Decision** | Derived | `AuthorizationRequest.status` + `/authorize` response | Not a table — it's the terminal status plus a machine-readable `DecisionCode` and `REMEDIATION` hint from `lib/decisions.ts`. |
| **Pending Approval** | Shipped | `PendingApproval` | The waiting state. Generic across spend/tool/credential/future actions — anything that escalates to a human lands here. |
| **Gateway reservation** | Shipped | `GatewayReservation` + unique `TokenLog.gatewayReservationId` | Durable estimated capacity held before a metered provider call. Shared token-budget locks cover seat daily/monthly and ancestor pool caps. Complete usage settles once. An unresolved hold occupies every window for 15 minutes, then is charged its full estimate (or observed usage, if higher) as spend dated at admission. Optional `runId` links the held capacity and its settlement to a caller-labeled run within one agent. Unlabeled rows keep `null`. |
| **Grant** | Shipped | `Grant` | Ephemeral authority minted from a human approval. The agent retries with it; single-use (`consumedAt`). The audit answer to "who authorized this, under what constraints?" |
| **Budget Pool** | Derived | `Wallet` tree + `Policy.subtreeDailyCapUsd` + `WalletBudgetCounter` | "Shared allocation" = caps cascade down the Wallet tree; `WalletBudgetCounter` enforces subtree caps atomically. Surfaced at `/dashboard/pools`. No `Pool` table. |
| **Clearance** | Shipped | `AgentClearance` | 1–5 level + `industry` (healthcare/legal/financial/…). An agent accesses a credential only if its clearance ≥ `CredentialVault.minClearance`. |
| **Credential Vault entry** | Shipped | `CredentialVault` | AES-256-GCM encrypted secret. Never returned raw — only injected under a scoped execution token. |
| **Wallet Key (DEK)** | Shipped | `WalletKey` | Per-wallet data-encryption key, stored **wrapped** (KMS in prod, env-master locally). Envelope encryption for the vault; supports rotation + versioning. |
| **Execution Token / Mandate** | Shipped | `ExecutionToken` | Short-lived (15-min TTL) scoped JWT (`jti` = id). Bounds which credentials an execution may inject and its spend authority. Product-facing name for the same object when presented to a child agent or counterparty: **Mandate**. Counterparties verify liveness at `POST /v1/mandate/verify` (WALLET-1) without an API key. |
| **Wallet Card** | Shipped | *(discovery document)* | Platform discovery at `GET /.well-known/wallet-card.json` — carry, present, verify, evidence, and the honesty contract. Not a Prisma model. Per-agent cards are Next. |
| **Credential Injection** | Shipped | `CredentialInjection` | Immutable audit row: which credential was injected under which execution token, when. Never hard-deleted. |
| **Webhook** | Shipped | `Webhook` | Owner endpoint notified on approval/escalation/budget events; HMAC-SHA256 signed. |
| **Audit Event** | Partial | *(distributed — see below)* | No unified `AuditEvent` table today. The decision stream exports as a signed, hash-chained, tamper-evident document (AUDIT-1: `GET /v1/audit/export`, verified self-contained via `POST /v1/audit/verify`); across-time chain anchors are AUDIT-2 (Later). |
| **Organization** | Roadmap | *(the Wallet tree fills this role)* | No `Organization` model. Org → tenant → sub-tenant is modeled as a self-nesting `Wallet` hierarchy. |
| **Policy Revision** | Shipped | `PolicyRevision` | Every policy mutation writes one — the immutable record of what the policy was at a moment. A decision persists the revision in force, which is what makes evidence replay (`GET /v1/authorize/{id}/evidence`) provable rather than approximate. |
| **Slack Install** | Shipped | `SlackInstall` | A workspace's Slack OAuth install: bot token encrypted under the wallet's SEC-1 envelope (a secret-bearing row), plus the channel chosen at install. Backs interactive Approve/Deny; the pasted incoming-webhook route needs no install. |
| **Outcome** | Shipped | `OutcomeEvent` | A reported result of governed work. Cost-per-outcome ceilings compare spend against these, and a wallet over its ceiling throttles to human-gated spend. |
| **Budget Reallocation** | Shipped | `BudgetReallocation` | An auditable move of budget across the wallet tree — who moved what, between which wallets, when. |
| **Usage Connection** | Shipped | `UsageConnection` + a `usage:<provider>:<id>` row in `CredentialVault` | A provider admin credential the wallet connected so Sanction can pull that provider's own usage and cost reporting (`lib/connectors/`: Cursor, Claude via the Anthropic Admin API, OpenAI; one adapter each in `adapters.ts`). The **observe** layer: retrospective, never in the authorization path, never authority to spend. One per provider per wallet. The key is envelope-encrypted, reserved from `/exec`, and hard-deleted on disconnect. |
| **Usage Fact** | Shipped | `UsageFact` (FORCE RLS) | The one normalized grain every provider maps into: usage and cost for one identity, model and attribution (conversation / automation) in one UTC hour. Money is integer **nano-dollars** (`costNanos`), because providers report finer than a micro-dollar. `costBasis` separates `billed` from plan-`included` usage and from `estimated` (not priced by the provider yet; replaced on a later pull). Distinct from `TokenLog` (gateway-metered, enforceable) and `UsageObservation` (client-reported telemetry). |
| **Usage Sync Run** | Shipped | `UsageSyncRun` (FORCE RLS) | One row per pull: endpoint, window, trigger, outcome. The audit record of every use of a connector credential, and what connection health is read from. |
| **Usage Alert** | Shipped | `UsageAlert` (FORCE RLS) | A runaway guardrail that fired (`runaway_rate`, `headless_burn`, `daily_cap`, `cursor_daily_volume`) with its evidence. `daily_cap` applies to people, not service accounts or API keys. `cursor_daily_volume` fires at or above 100 million reported tokens or 5,000 events in one UTC day for any Cursor identity, service accounts included. Rules are pure (`lib/connectors/guardrails.ts`), so an incident replays deterministically. The table also holds `gateway_run_spike` (`lib/runSpikes.ts`), checked every 15 minutes: a gateway run that cost at least twice the median of that agent's previous comparable runs (three to seven of them). It goes to Slack where connected and shows on Home, not by email, and is left out of Tool billing. An alert observes; it stops nothing. |
| **Billing Item** | Shipped | `CursorBillingItem` (app-layer wallet scoping, no RLS policy) | One row of a provider's usage export, imported as CSV by a wallet admin for one product (`Cursor` or `Grok Bot`; `lib/cursorCsv.ts`, `lib/cursorBilling.ts`). The browser parses the file and uploads only the named billing columns: item ID, time, product, charge category, usage type, model, token counts, currency and the contracted price as reported. Any other column, such as an email address or a principal ID, is never sent. Kept values are not scrubbed: an address written inside `Model` or another kept field is uploaded and stored. Keyed `(walletId, itemHash)`, so re-importing adds nothing. Reported history only: independent of `UsageFact` (pulled by a connection), of authorizations and of budgets. |
| **Team Member** | Shipped | `WalletMember` (WALLET-MEMBERS) | A second (or third) human's access to a Wallet, at a role: `owner` \| `admin` \| `viewer` (plain strings, not a DB enum — matches this schema's convention). Invited by email, accepted via Better Auth (Google/GitHub only — the legacy `sk_`/magic-link session is a single shared secret and can't represent a distinct human). The Wallet's own creator is implicitly `owner` with no row here — see Ownership below. |

---

## Ownership & the account tree

The discovery doc puts an **Organization** at the root. In the shipped schema
there is no such model — **`Wallet` is the root, and it nests into itself**:

- `Wallet.parentId` → self-relation `WalletTree`. `null` = a root wallet.
- Subtree reporting rolls spend **up**; `/authorize` enforces opt-in subtree caps
  down (`Policy.subtreeDailyCapUsd`, tracked by `WalletBudgetCounter`).
- **Rules inherit down** (INHERIT-1): tool and capability decisions consult
  every ancestor policy as an evaluation-time overlay — each layer evaluated
  independently through the pure ladder, verdicts folded deny > escalate >
  allow, root-most objector named. A child may tighten, never loosen; no
  copy-down, every wallet keeps its own revision chain; evidence records the
  deciding layer and the full consulted-revision trail (`lib/inheritance.ts`).
  Spend/provision thresholds stay per-wallet — money ceilings are the piece
  owners tune per team; the tree-wide money control is the subtree cap.
- **Rules can be conditional** (COND-1): a tool rule may carry a `when` — a
  closed vocabulary, one predicate per rule: `outside_hours_utc` (deploys
  escalate outside business hours) or `after_model_calls_today` (a runaway
  breaker: block everything once today's model calls pass N). Signals are
  captured once by the enforcement shell and persisted in evidence, so replay
  reads the snapshot, never the live clock. Conditions inherit like any other
  rule.
- A `User` (Better Auth human identity) owns one or more Wallets; a Wallet is
  claimed by email on first social sign-in (`lib/session.ts`).
- Beyond the one owning `User`, a Wallet can have additional human members via
  `WalletMember` (WALLET-MEMBERS) — invited by email, each at their own role
  (`owner`/`admin`/`viewer`), signed in with their own Google/GitHub account.
  `lib/session.ts`'s `getSessionMember()` resolves *who* is acting and at what
  role; `lib/roles.ts`'s `hasRole()` is the floor check dashboard mutations
  enforce. A wallet switcher reaches every membership: someone who owns their
  own Wallet and is *also* an accepted member of another one lands on the one
  they own by default (`resolveWalletForUser`'s documented precedence) and
  switches from there (`components/wallet-switcher.tsx`).

So "who owns everything" is answered by **User → Wallet(root) → child Wallets →
Agents**, plus **WalletMember → Wallet** for everyone else with access — not
by an Organization entity. Use *Wallet tree* for the hierarchy; reserve
*organization* for prose only.

---

## The authorization lifecycle

Grounded in `app/api/v1/authorize/route.ts` + `lib/decisions.ts`. Amounts in cents.

```
Authorization Request (POST /api/v1/authorize)
        │
   No policy? ───────────────► DENIED        ("No policy configured" — default deny)
        │
   Policy spend ladder (Policy model):
     amount ≤ autoApproveUnderUsd .................. APPROVED (silent)
     autoApproveUnderUsd < amount ≤ escalateOverUsd  APPROVED
     escalateOverUsd < amount ≤ perTransactionMaxUsd ESCALATED → human
     amount > perTransactionMaxUsd ................. DENIED (hard cap)
        │
   ┌────┴─────────────┬───────────────────────────┐
APPROVED           ESCALATED                     DENIED
   │                  │                             │
 execute      PendingApproval (waiting)          stop
                      │
              human approves/denies
                      │  approve
                 Grant minted (active)
                      │
              agent retries /authorize with grant_id
                      │
                 Grant validated & consumed → APPROVED → execute
                      │
                 Grant expires / revoked (terminal)
```

**Design invariants worth stating explicitly (all enforced in code):**

- **Default deny / fail closed.** No policy → deny. A `deny` gate is terminal.
  Escalations that no human resolves within `escalationTimeoutMins` settle to
  `escalationTimeoutAction` (default `deny`) on the next read — no deadlocks.
  On the gateway, a group with no policy of its own is held to the per-agent
  model limits of the nearest wallet above it (`inheritedTokenDefaults`), so a
  new group is never unlimited by omission. Purchases in such a group are
  still denied until it has a policy.
- **Runtime enforcement.** The decision happens *inline*, before the
  provider/merchant/tool call — not after the fact in a log.
- **Small trusted surface.** Most flows reduce to **Authorize → Approve → Grant →
  Retry**. Same shape for spend, provision (`kind="provision"`), and tools
  (`/authorize/tool`).
- **Idempotency.** `AuthorizationRequest.idempotencyKey` is unique per agent; a
  retry replays the original decision rather than double-charging.
- **Grants, not direct execution.** A human approval doesn't execute the action —
  it mints a one-use `Grant` the agent must retry with. Cleaner to audit and replay.

---

## The audit surface (there is no single "Audit Event")

The discovery doc lists one immutable **Audit Event** stream. Today the trail is
**distributed across purpose-built, append-only tables** — each answers a
different question:

| Question | Table |
|----------|-------|
| What did this agent spend on tokens? | `TokenLog` |
| Which credential was injected, when, under what execution? | `CredentialInjection` |
| Who authorized this action, under what constraints? | `Grant` |
| What scoped authority was issued for this execution? | `ExecutionToken` |
| What decision did policy return, and why? | `AuthorizationRequest` (status + note) |

The **decision stream is exportable as signed evidence** (AUDIT-1, shipped):
`GET /v1/audit/export` returns the wallet's `AuthorizationRequest` history as a
hash-chained, HMAC-signed document, and `POST /v1/audit/verify` re-checks it
self-contained — altering, dropping, or reordering any row names the first
broken link. The other tables remain separate streams (a unified export across
all of them, plus chain anchors *across* exports, is AUDIT-2). Treat "the audit
trail" as this set of tables, with decisions exportable as tamper-evident
evidence.

---

## Positioning notes (validated)

The discovery doc's strategic framing checks out against `lib/roadmap.ts` and is
worth keeping as canonical positioning:

- **Preventive, not observability.** "Your agent *cannot* do this until policy
  says yes" — not "here's what your agent did."
- **The MCP wedge.** "Govern any MCP tool" (shipped, `now`) gives the agent a
  wallet in the MCP ecosystem: LLM → Sanction → policy → approve → tool. Read
  that arrow honestly — **today's MCP surface is cooperative, not
  intercepting.** Both `npx sanction-mcp` and the hosted `/mcp` URL rely on the
  host asking before it acts; the honesty contract lives on the Wallet Card.
  The LLM gateway intercepts inference; the **MCP broker** (BROKER-1,
  `/mcp/broker/<upstream>`) intercepts `tools/call` through the
  `/authorize/tool` ladder for any upstream the wallet registers — on brokered
  traffic, a hijacked agent cannot invoke what policy forbids, and the
  upstream credential lives in the vault, never with the agent. Traffic that
  bypasses the broker is not governed; the claim stays scoped to what flows
  through it.
- **The arc.** Today: govern spend, provisioning, tool, and capability actions
  through one engine, with human approval everywhere it escalates, Sanction
  Local for air-gapped deployments, the MCP broker, and the published
  TypeScript SDK (`npm install sanction-sdk`) — shipped. Next: PyPI publish
  and LangChain/LangGraph + CrewAI adapters, per-agent Wallet Cards, and
  decision receipts. Later: cryptographic audit anchors + customer-managed
  keys + payment-rail neutrality. `lib/roadmap.ts` is the authority; this
  line is a summary of it.
- **Across platforms, not inside one.** Incumbents optimize governance inside
  their own platform. Sanction optimizes authorization across platforms —
  providers, payment rails, identities, and agent ecosystems.

## Engineering principles

Three invariants that prevent roadmap drift. Copy and code both answer to them:

- **Identity stays upstream.** Sanction consumes canonical identity (Better
  Auth users, upstream IdPs) and mints governed runtime identity (seats,
  `pxy_` keys). Two different identity domains; the output is always an
  authorization decision, never an identity of record.
- **Atomic authorization.** Budget, policy, approval, grant, ledger, and
  audit resolve together, in one engine, under one lock. Bolting approvals
  onto an external PDP recreates the race conditions, stale budgets, and
  replay problems this fusion eliminates. The approval loop only works
  because it is the same code path as the decision.
- **Determinism.** The same request, against the same policy revision and
  state snapshot, always produces the same decision. Rules are pure over
  their context (ADR-0009) precisely so decisions can be replayed, debugged,
  and evidenced.

See `lib/roadmap.ts` for the live Now/Next/Later — it already reflects all of the
above; this section is the *why*, not a second source of truth.
