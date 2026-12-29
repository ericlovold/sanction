# Revocation and incident evidence

An operator pauses a job after a cost spike. Another charge appears. Can they
tell whether the agent started a new call, an existing call settled late, or
a provider reported usage after the fact?

The weekend milestone is a reproducible incident on a synthetic agent with
one call held open. The longer arc joins three records on one timeline.
The operator's decision, Sanction's enforcement and the provider's actions
each need independent evidence.

## 1. Record the control

An owner or admin opens **Agents → Run receipts** or follows a Slack alert.
Merely following the alert changes nothing. Confirming the pause disables
the key and sweeps active execution tokens. A receipt records the command in
that same transaction. A failed receipt write rolls everything back.

- Capture explicit dashboard commands and management API changes to
  `active`. Include the original wallet and agent, database recording time,
  authenticated user ID or management-key source, requested state and actual
  count of token rows marked revoked. Exclude secrets, names and email.
- Show the latest ten commands only to admins and owners in the current
  agent wallet, separately from any selected run. Keep the original rows in
  the old wallet on a move. Delete them with that wallet. A repeated pause
  gets a new receipt even when zero rows change.
- Order controls for one agent by the sequence assigned after its row update.
  The timestamp samples the database clock inside the transaction. Commit
  makes the change visible. A clock reading alone cannot establish the order
  of events across systems.
- Rehearse a call already at a simulated provider, pause, try another call,
  let the first settle, then resume. Require one dispatch before resume,
  no second reservation, a 401 for the fresh attempt, and one linked
  settlement. The resumed key must work without restoring revoked tokens.
- Scope excludes key rotation, automatic expiry, wallet freezes, grant
  invalidation, broker fixture cleanup and provider cancellation. Each needs
  its own semantics. No retrospective reconstruction of commands.

## 2. Show what crossed the gateway

The run page pairs each tagged hold with local dispatch and response
observations using its reservation ID. A budget refusal has a decision ID.
Unknown credentials, including a paused key, cannot add a run event.
Background observation writes can arrive late or fail. Settlement and
release still use the original reservation, even if timing is unavailable.

The regression suite pauses before admission, after admission but before
dispatch, and with a provider request outstanding. It also covers lost
responses, partial usage, retry deduplication and shared-budget concurrency.
A pause after admission can still be followed by dispatch. Closing that
interval would require a separate change to enforcement semantics.

## 3. Attach provider evidence

The internal `synthetic-v1` adapter binds a UUID reference to a single
attempted synthetic reservation within a wallet, agent and run. Each report
records acceptance, cancellation, completion or failure with its own UUID,
UTC source time and database observation time. Replays preserve the original
observation. Reusing an event ID within a wallet and source for a different
reference, time or outcome fails. A local timeout leaves the provider
outcome open. Reports never change the hold, settlement or execution state.

The migration adds two tables with insert and read policies. Deleting the
parent reservation also deletes its fixture evidence. Real gateway calls
skip both tables. Before any live ingestion, review source authentication,
provider-account ownership, trusted reference capture and replay handling.

## 4. Reconstruct an incident

From a run receipt, show operator, gateway and provider events with their
sources. Prefer causal links to wall-clock order. Test late settlement,
out-of-order delivery, identical timestamps, unknown outcomes and clock
skew. A reviewer must be able to tell which questions remain unanswered.
Never infer responsibility, legal effect or cancellation from event order.

## 5. Export a reviewable record

Extend the existing audit export after a format review. Include version,
scope, references, source provenance, ordering limits and missing evidence.
Verify the bundle independently with fixtures for omission, modification
and cross-wallet leakage. Current control rows alone carry no signature.

## Release gate for the first slice

Apply the additive migration before deploying the writers. Run
`npm run check`, `npm run test:db` on disposable Postgres, and the separate
gateway contention tests. Inspect the run receipt on desktop and mobile.
If rollback is needed, retain the table and mark the interval without
receipt writers as a gap. Never backfill a pause time from current state.
