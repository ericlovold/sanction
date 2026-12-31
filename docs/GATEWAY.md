# Sanction Gateway — zero-instrumentation cost governance

Point your LLM client at Sanction instead of the provider. Sanction forwards the
call, reads token usage off the response, meters it against the agent's budget,
and returns the answer untouched after metering succeeds. **No `log_tokens` call
to remember** — change a base URL and add one header.

Before a metered generation starts, the gateway reserves its estimated maximum
cost against the seat's daily/monthly budgets and every ancestor's pooled daily
token cap. Recorded usage **plus outstanding reservations** must fit. Calls that
do not fit receive `402` before reaching the provider. Concurrent sibling seats
and self-reported `/tokens` writes compete for the same capacity.

Base URL: `https://getsanction.com/api/gateway/<provider>`
Auth: `x-sanction-key: pxy_…` (your agent key). Your provider key is forwarded as usual.

A client with only one credential slot can send the seat key there instead, as
`Authorization: Bearer pxy_…` or `x-api-key: pxy_…`. Sanction keeps it, never
forwards it, and pays the provider with the key stored under **Dashboard →
Providers**. Two different seat keys in one request are refused.

## Measure a scheduled run

Generate a fresh lowercase UUIDv4 when the job starts. Send it in
`x-sanction-run-id` on every metered gateway call from that invocation, including retries.
Concurrent runs on the same seat should use different IDs. Sanction strips this
header before forwarding a request. The ID groups calls and does not deduplicate them.

After the job exits, read `GET /api/v1/gateway/runs/{runId}` with the same seat's
`x-api-key`. Keep the launcher's exit status alongside the response. The launcher
reports job completion. Sanction reports the linked model costs, reservation
states and recorded gateway budget denials. A failed job can still incur costs.

A 404 means the seat has no gateway evidence for that ID. If
`accounting_complete` is false, the recorded amount can be partial or null.
Retain the ID to check again after settlement. A denial-only receipt reports
zero recorded model cost. Calls made without the header cannot be attributed
retroactively from a daily spend total.

### Report the job result from a launcher

After checking the job’s output, send one uncompressed JSON object (up to
1 KiB) to `POST /api/v1/gateway/runs/{runId}/outcome` using the same active
seat’s `x-api-key` and `Content-Type: application/json`. Use exactly two fields.

| status | reason | When to report it |
| --- | --- | --- |
| `completed` | `verified_steps` | Required output and checks passed |
| `partial` | `incomplete_steps` | Some output exists but steps were skipped or incomplete |
| `failed` | `process_failed` | The process failed or was interrupted |
| `unknown` | `unverified` | The result could not be established |

For example, a process that exited successfully but skipped a required refresh
can send `{"status":"partial","reason":"incomplete_steps"}`. Keep prompts,
file contents and logs local. Exit zero alone cannot establish completion.

The first write and identical retries return HTTP 200 with `run_id`, `status`
and `reason`. A frozen wallet or ancestor blocks reporting with 403.
A different result returns 409. A 404 means there is no matching
gateway evidence for this seat, including when a job failed before making any
calls. A recorded budget denial alone qualifies. Keep the original process
exit and accounting even if delivery fails. Retry only the same report, never
the model calls. The limit is 60 requests per minute per seat.

### Unusual run costs

Sanction flags a run when it costs at least twice the agent’s usual amount.
It looks back through 29 earlier runs and takes the median of the most recent
seven comparable runs. It needs at least three and a positive median. Each
run in the comparison must have a settled call, complete accounting and no
recorded gateway budget denial. Give each recurring job its own agent to
keep unrelated workloads out of the comparison.

Every 15 minutes, Sanction checks runs whose last settlement was between
five minutes and one hour ago. A quiet period does not prove the job ended.
Home shows the three most recent alerts from the past 24 hours. Open the
linked receipt to check the current total, including any later calls.

Slack installations subscribed to budget alerts before the run started
receive at most one notification attempt per run. If delivery fails, check
Home. Alerts leave the agent’s budget and permissions unchanged. Open the
receipt in the wallet where the run was metered, even if the agent has moved.

In a Slack alert, **Pause agent** opens a confirmation in Sanction.
Confirming disables the agent’s key and revokes active execution tokens.
Calls already in progress may finish. Use Agents to turn it back on.
**Adjust budget** opens the daily model limit for all runs by that agent.
Save a dollar amount or clear the field to use the wallet default. Only
the current wallet owner or an admin can make changes. Opening a link
does nothing to the agent, and a moved agent’s old receipt stays read-only.

For rollback, disable the run-spikes schedule and retain the
`gateway_run_spike` exclusion in the AI Spend query so these rows cannot
displace connector alerts. Keep the alert receipt route or let it return
404. Never redirect an old alert to the latest run.

### Investigate a charge after a pause

Open **Agents → Run receipts** for the agent in its own wallet. Owners and
admins can see up to ten recent pause and resume commands across all runs.
The first row is newest. Expand **Earlier commands** for prior receipts.
A dashboard user ID identifies the signed-in account. For a management key,
the receipt identifies only the dashboard or API channel.

Each timestamp is the database time when Sanction recorded the command
inside the transaction. The change becomes visible at commit. Repeating a
pause records another command. The count covers execution tokens marked
revoked by that command. Resuming leaves those tokens revoked.

A new gateway call after a committed pause fails while the agent is off.
A previously admitted call can still settle. A later charge alone cannot
tell you when a provider accepted work. The history covers explicit dashboard
and API commands since recording began. Automatic expiry and wallet freezes
are separate controls.

### Read a run receipt

Each tagged run shows three independent signals across the whole run.

- **Authorization** counts gateway reservations as admissions, including
  holds later released. Budget denials appear separately. A run can have both.
- **Execution** counts observed provider response headers by HTTP class.
  Dispatch attempts, missing responses and calls without observations stay
  separate. A stream can fail after a 2xx response.
- **Outcome** starts as **Unreported**. Check the output and required steps.
  For example, a report built with stale inputs after a skipped refresh may
  warrant **Partially completed**, even if every model call settled.

A **Launcher report** is the seat’s own assessment. Sanction records when it
arrives. Anyone holding that seat key can report, so this is not independent
verification. Existing runs without reports stay unreported. The latest
**Wallet report** takes precedence, even when it says **Unknown**. The
launcher assessment remains visible alongside it.

On the selected receipt, an owner or admin in the agent’s wallet can choose
**Report outcome** or **Update outcome**. **Unknown** explicitly records that
the result could not be established. The latest wallet report and its time
appear on the receipt. Earlier reports are retained. Reports have no effect
on policy, cost-per-outcome metrics or settlement. They describe the job as
assessed at that time. Check again if more calls arrive.

### Read the execution timeline

On a tagged run, expand a call to see what the gateway observed. The view
shows the newest 20 calls and budget decisions, ordered by reservation or
decision time. Each reservation ID identifies one call. **View timeline**
opens an earlier run. The totals above cover the entire run.

- **Budget reserved** records admission. A call admitted before a pause
  can still reach the provider afterward.
- **Dispatch attempted** marks the local fetch attempt. A lost connection
  leaves provider acceptance unknown. **Response headers received** records
  HTTP status, even if a stream later breaks.
- **Usage settled** records final metering. **Hold released** means the
  gateway released capacity after a qualifying rejection. A budget denial
  has its own decision ID and stops before dispatch.
- If authentication fails, Sanction ignores the supplied run ID. For
  example, an attempted call with an already paused key leaves no run event.

The gateway samples UTC times on its host. Pause receipts sample the database
clock. Near-simultaneous timestamps alone cannot establish causal order.
Dispatch and response writes run in the background. Refresh to see late
evidence. Older or interrupted calls may have missing stages. The timeline
records no request bodies, response bodies, credentials or header values.

## Anthropic (Python SDK)

```python
from anthropic import Anthropic
client = Anthropic(
    base_url="https://getsanction.com/api/gateway/anthropic",
    api_key="<ANTHROPIC_API_KEY>",
    default_headers={"x-sanction-key": "pxy_…"},
)
client.messages.create(model="claude-haiku-4-5-20251001", max_tokens=100,
                       messages=[{"role": "user", "content": "hi"}])
# → metered automatically as gateway:anthropic
```

## Claude Code

Claude Code can send its model traffic through the gateway, so a seat's token
budget is a hard stop for a coding session. Set two variables before starting
it (Claude Code 2.1.227 or newer):

```bash
export ANTHROPIC_BASE_URL=https://getsanction.com/api/gateway/anthropic
export ANTHROPIC_CUSTOM_HEADERS="x-sanction-key: pxy_…"
```

Your existing Claude login or API key keeps authenticating to Anthropic; the
gateway forwards it unchanged. When the budget cannot cover a request, Claude
Code shows `API Error: 402` with `GATEWAY_BUDGET_EXCEEDED` and the limit, and
does not retry.

Checked against Claude Code 2.1.329 on a local gateway with a Claude
subscription login: a multi-tool session (Bash, Read, Write, Edit and a
subagent) had every request accepted, and a budget set just above recorded
spend stopped the next session before it reached Anthropic.

- **Leave headroom.** Each request reserves its largest possible cost before it
  is sent. A Claude Code request carries the whole tool list, so a small prompt
  to a Haiku model reserved about $0.88 and then cost under one cent. Sessions
  stop when the remaining budget is smaller than one reservation, not at zero.
- **Subscription plans.** The figure metered is what the same tokens would cost
  at API prices. It is a usable cap, not what a flat-rate plan charges.
- **Not supported yet.** Images and PDFs in the conversation, and Claude Code's
  web search, are refused with a `400`. After a refusal Claude Code retries
  with every tool definition inlined, which is slower and costs more.
- **The key is in your environment.** Keep `ANTHROPIC_CUSTOM_HEADERS` out of
  project settings files that are committed.

### With only a seat key

A team can keep one Anthropic key in Sanction and give each developer only a
seat key. Connect Anthropic once under **Dashboard → Providers**, then have
Claude Code fetch the seat key from the system keychain instead of an
environment variable. On macOS, store it (the command prompts for the key, so
it stays out of shell history):

```bash
security add-generic-password -U -s sanction-seat-key -a "$USER" -w
```

and add this to `~/.claude/settings.json`:

```json
{
  "env": { "ANTHROPIC_BASE_URL": "https://getsanction.com/api/gateway/anthropic" },
  "apiKeyHelper": "security find-generic-password -s sanction-seat-key -w"
}
```

Claude Code sends whatever the helper prints as its credential. The gateway
recognises the seat key, keeps it, and calls Anthropic with the stored key.
Usage is billed to that key at API prices, not to a Claude subscription, and
the developer never holds it. Without a stored key the gateway answers `401`
with `PROVIDER_NOT_CONNECTED` and makes no upstream call.

Checked on a local gateway with Claude Code 2.1.329 and a stored Anthropic
key: with an `apiKeyHelper` that prints only the seat key, a tool-using session
had every request accepted and metered to that seat, and a budget set just
above recorded spend stopped the next session with `402`. The same seat key as
an OpenAI bearer token paid a Chat Completions call with the stored OpenAI key.

## OpenAI (Python SDK)

```python
from openai import OpenAI
client = OpenAI(
    base_url="https://getsanction.com/api/gateway/openai/v1",
    api_key="<OPENAI_API_KEY>",
    default_headers={"x-sanction-key": "pxy_…"},
)
client.chat.completions.create(model="gpt-4o-mini", max_completion_tokens=100,
                               messages=[{"role": "user", "content": "hi"}])
```

## Gemini (REST)

```bash
curl -X POST \
  "https://getsanction.com/api/gateway/gemini/v1beta/models/gemini-flash-latest:generateContent?key=$GOOGLE_API_KEY" \
  -H "x-sanction-key: pxy_…" -H "content-type: application/json" \
  -d '{"contents":[{"parts":[{"text":"hi"}]}],"generationConfig":{"maxOutputTokens":100,"thinkingConfig":{"thinkingBudget":0}}}'
```

## What it meters

Calls with reported usage land in your Spend dashboard by agent, model, and `gateway:<provider>`
task label, against the same daily token budget the policy enforces. Set per-agent
budgets with `PATCH /api/v1/agents`.

Daily and monthly model limits are counted for each agent on its own. An agent
uses its own limit if it has one, otherwise the default in its wallet's policy.
A group with no policy of its own takes the defaults from the nearest wallet
above it. A group that has a policy keeps its own numbers, lower or higher.
The caps that add agents together are `subtree_daily_token_cap_usd` on any
wallet above the agent.

## Streaming

Streaming is metered and **stays live** — the gateway tees the SSE stream to your
client untouched, so tokens arrive as the provider generates them, and settles the
meter when the stream ends:
- **Anthropic** & **Gemini** — usage is in the stream by default; metered automatically.
- **OpenAI Chat Completions** — Sanction forces `stream_options.include_usage`,
  and renames a legacy `max_tokens` to `max_completion_tokens` (the limit that
  includes reasoning tokens). Nothing else in the request is changed.
- A final usage report and terminal event settle the reservation. Cancellation,
  an incomplete stream, or missing usage retains the hold; restarting the
  gateway does not free it. After 15 minutes it is charged as spend dated at
  admission (see Settlement below).

## Stored provider keys: metered endpoints only

When a call carries no provider auth, the gateway injects the key you connected
under Dashboard → Providers, but only for endpoints whose responses it meters:
Anthropic `POST /v1/messages` (and `/v1/messages/count_tokens`); OpenAI
`POST /v1/chat/completions`, `/v1/responses`, `/v1/embeddings`, `/v1/completions`;
Gemini `POST .../models/{model}:generateContent`
and `:streamGenerateContent`. Any other path (batches, files, fine-tuning…)
returns `403` with `code: "GATEWAY_PATH_NOT_METERED"` and is never sent upstream,
because it would spend on the stored key with nothing metered. OpenAI
`/v1/responses` with `background: true` gets the same `403`: background mode
returns no usage and settles through an unmetered retrieval. A request that
brings its own provider auth header may still retrieve metadata with GET.
Unmetered POST paths are rejected with either credential source; ownership of
the provider key does not bypass reservations. GET retrievals do not charge a
second time for usage already reported by an earlier generation.

## Reservation sizing and supported requests

Sanction sizes a hold from the forwarded UTF-8 request bytes, framing allowance,
and the request's maximum output tokens using its model pricing table. Anthropic
input reserves the highest supported prompt-cache write multiplier.

**Sanction adds no output limit to your request**, so it never truncates an
answer (the only rewrites are the two Chat Completions fields noted above). If you set none,
the hold covers a 131,072-token response, the largest the gateway accepts, and a budget
too small for that returns a `402` with a `remediation` field explaining which
limit to set. Setting `max_completion_tokens`, `max_output_tokens`,
`max_tokens`, or `generationConfig.maxOutputTokens` reserves only what you ask
for. Anthropic requires `max_tokens`, as its API does.

Thinking is bounded by the same limit. Anthropic documents `max_tokens` as the
ceiling on all output, thinking included, and Google documents
`maxOutputTokens` as covering thinking and answer together, so every thinking
setting is admitted: Claude `adaptive`, `enabled` (with or without interleaved
thinking), `between_tools`, and `disabled`; Gemini automatic thinking,
`thinkingBudget` (including `-1`), and `thinkingLevel`.

This first reservation adapter supports bounded text generation and text
embeddings. Hidden or unbounded inputs are rejected before dispatch: media,
provider-stored conversations/cache references, background generation,
server-side tools/retrieval, and multiple candidates. Perplexity generation is
currently rejected because its search work cannot be bounded from the request.
A `400` response explains which input needs to change. Function definitions and
ordinary local tool results are supported where their text is in the request.
Responses assistant messages and function calls can be replayed inline, including
their validated metadata. Claude tool loops with thinking are supported,
including replayed `thinking` and `redacted_thinking` blocks. So is what Claude
Code adds to a request: context edits that clear earlier thinking or tool
results, with their options held to Anthropic's documented shapes (clearing
removes input; the hold adds a fixed allowance for the warning Anthropic may
send the model as tool-result clearing nears), system messages mid-conversation with
per-turn output settings and inline client tool definitions, deferred tool
loading, and tool calls marked as made directly by the model. Models that keep
prior reasoning bill it as input; Anthropic documents the `signature` (and
redacted `data`) as an encrypted copy of the full reasoning, so the hold counts
those bytes twice to bound it.

**Compatibility change:** requests that previously passed through a metered
endpoint may now need an explicit bound or a supported text-only shape. The
Anthropic token-count endpoint remains non-generating and does not reserve.

## Settlement and failure handling

Each reservation has one associated usage log. A successful settlement atomically
records usage and releases the unused portion. Retrying settlement cannot charge
twice. The price rates are captured at admission so a deployment cannot change
the basis halfway through a call.

Gemini reports that omit the candidate count settle only when its total token
count accounts for prompt, thinking, and candidate usage. Missing or inconsistent
totals keep the hold. This follows Google's
[usage-counter definitions](https://ai.google.dev/api/generate-content#UsageMetadata).
Malformed stream records and cancellation cannot release a hold based on earlier
usage alone. Budget denials have terminal audit records and return a `request_id`.

JSON request rejections (`400`, `401`, `403`, `404`, `422`, `429`) without
contradictory usage evidence release unused holds. Network failures, redirects, `408`, server errors, cancelled
streams, and missing usage remain charged conservatively. Partial usage is
recorded without freeing the remaining hold. Database failure before reservation
prevents dispatch; database failure after dispatch leaves the committed hold in
place.

A hold occupies every budget window while its call can still be running. Once
it is still pending or uncertain **15 minutes after admission** (the gateway
route runs for at most 300 seconds, with settlement retries inside that window),
it is charged its full estimate, or its observed usage if that is higher, as
spend dated when it was admitted. Daily seat and pool capacity come back at the
next midnight; monthly capacity at the next month. The charge never drops below
the estimate, so a client that disconnects before the final usage event cannot
lower its own cost. A settlement that arrives later replaces the estimate with
the actual cost, counted once. There is no dashboard release control in this slice.

## What the cap guarantees

The concurrency guarantee is that admitted **estimated capacity** plus recorded
usage fits every applicable cap when admission commits. Prices and input token
counts are estimates, not a guarantee about a provider invoice. Provider-reported
usage above a reservation is recorded in full, even if that crosses a cap; later
admissions stop. Sanction never clamps observed cost to make a cap appear to hold.
Non-token provider fees and calls sent directly to a provider are outside this
accounting.

The Spend dashboard reports observed usage. Outstanding holds are separate
`GatewayReservation` records and are included in admission decisions, including
the `spent_usd` occupancy returned with a reservation denial.
