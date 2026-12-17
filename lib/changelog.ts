// Build-in-public changelog. Add a new entry to the TOP of the array to publish.
// `body` is markdown (rendered with the shared <Markdown> component). Keep dates
// ISO (YYYY-MM-DD). `version` is optional — use it when a release is tagged.
//
// NOTE: seed dates/versions below are approximate — adjust to your actual release
// dates as you go. New entries on top.

export type ChangelogEntry = {
  date: string
  title: string
  version?: string
  tags?: string[]
  body: string
}

export const CHANGELOG: ChangelogEntry[] = [
  {
    date: "2026-12-07",
    title: "Category lists match in any case, and a replay returns the same reason code",
    tags: ["security", "policy", "decisions"],
    body: "Four fixes from a review of the money and trust paths.\n\n**Category lists.** Policy stores allowed and blocked categories trimmed and lowercased, but a request's category was compared exactly as sent. So `Gambling` passed a blocklist that says `gambling`, and `Software` was refused by an allow-list that says `software`. `POST /v1/authorize`, `POST /v1/authorize/provision` and the AuthZEN paths now normalise the category on entry, from one shared definition. The x402 quote route, the broker's payment gate and the `sanction-mcp` tools are covered because they call `/v1/authorize`. An approval issued before the change still redeems for the request it approved. The SDK's offline fallback follows the same rule in source and reaches npm with the next `sanction-sdk` release.\n\n**Reason codes on replay.** An idempotent replay of a tool decision could return a different code from the first call: `TOOL_NOT_ALLOWED` came back as `CATEGORY_NOT_ALLOWED`, and `TOOL_BLOCKED` as `POLICY_DENIED`. Every outcome of the tool ladder now replays with its own code. A reviewer's rejection has its own code, `ESCALATION_REJECTED`, and the words a reviewer types can no longer be read as an engine reason.\n\n**The public demo.** The signed-out demo's team page shows no email addresses and no management key prefix. Decision notes shown there say a reviewer decided, without the address.\n\n**OAuth revocation.** The local fix to refresh-token revocation is reviewed and pinned for better-auth 1.7.28 and 1.7.29.\n\n**If you branch on reason codes,** add `ESCALATION_REJECTED` and the `TOOL_*` codes to what you handle on a replay.",
  },
  {
    date: "2026-11-27",
    title: "Limits are per agent, and Spend now measures them that way",
    tags: ["budgets", "dashboard", "policy"],
    body: "Daily and monthly limits are counted for each agent on its own, and always were. Two pages said otherwise. Policy described the daily purchase limit as covering all agents together. Spend added up every agent's spend and compared the total with one agent's limit, so a wallet with 20 agents, each at $2.00 of a $10.00 limit, could read as 400% and exhausted while nothing was being refused.\n\n[Policy](/dashboard/policy) now says what happens: each agent's purchases stop at its daily limit, each agent's model spend at its own. A second line names the caps that do pool agents, or says the wallet sets none and the total grows with every agent added.\n\n[Spend](/dashboard/spend) leads with four figures: this month, model spend, purchases and today. **Daily limits** lists the agents that have used at least half of their own limit, the ones at a limit first. A shared meter appears only where a shared cap exists. **Where it went** breaks the month down by agent, model, task or category. Times that depend on the server's day now carry its zone.\n\nNo enforcement changed. **What this means for a team:** a $50.00 daily limit across 10 agents allows $500.00 a day. To cap the total, set a shared daily cap on the group.\n\n**Known gap:** purchases today counts requests by when they were created; enforcement counts by when they were decided. The two can differ slightly around midnight or while a grant is outstanding.",
  },
  {
    date: "2026-11-24",
    title: "Claude Code through the gateway, holding only a seat key",
    tags: ["gateway", "claude-code", "budgets"],
    body: "Claude Code can now send its model traffic through the [LLM gateway](/docs/gateway), which makes a seat's token budget a hard stop for a coding session. Until now its first request was refused: the gateway admits only request shapes it can size, and Claude Code sends five it did not know, among them context edits, inline system messages and tool additions. They were taken from recorded requests of Claude Code 2.1.329 and are admitted now.\n\nA seat key can also go where a client puts its provider credential: `Authorization: Bearer pxy_…`, `x-api-key: pxy_…` or `x-goog-api-key: pxy_…`. It identifies the seat and is removed from those headers before the request is forwarded. If no provider credential is left, the wallet's stored provider key pays for the call, on metered endpoints only. A team can keep one Anthropic key in Sanction while each developer holds only a seat key, which Claude Code's `apiKeyHelper` can read from the system keychain. A request carrying two different seat keys is refused. `x-sanction-key` beside your own provider key works as before.\n\n**Honest boundaries:** the gateway's list of accepted fields is an allow-list, so a later Claude Code release may send one that is refused until it is reviewed. Reservations are large: a trivial prompt reserved about $0.88 and cost under a cent, and a session stops when less than one reservation is left. On the stored key, usage is billed at API prices, not against a developer's Claude subscription. Images and PDFs in the conversation, Claude Code's web search and stored context are still refused. Both changes were tested against a local gateway, not the deployed one, and the `x-goog-api-key` position has no test of its own.",
  },
  {
    date: "2026-11-24",
    title: "Tool billing: what your AI tools report they cost",
    tags: ["usage", "cursor", "billing"],
    body: "Sanction can now show what your AI tools say you spent, beside what it meters itself.\n\n**Connect a provider.** On [Tool billing](/dashboard/ai-spend) a wallet admin pastes an admin key for Cursor, a Claude Console organization or an OpenAI organization. Sanction pulls the provider's own usage and cost report once an hour and shows spend by day and by person, with the time of the data on every figure. Per-person spend is visible to admins only. The key is stored encrypted, agents cannot use it, and disconnecting deletes it.\n\n**Or import an export.** Cursor and Grok Bot usage exports can be imported as CSV by an admin. The browser uploads only the chosen product's rows, and only the billing columns: item ID, time, product, charge category, usage type, token counts, currency, contracted price and model. Any other column in the file, such as an email address or a principal ID, stays on your machine. Kept values are not inspected, so an address written inside a model name would be stored as it is. Importing the same file twice adds nothing. Each product gets totals by day and model, with cached tokens and contracted prices.\n\n**Alerts.** Four rules run over what a connection pulls: a sudden rise against an identity's own baseline, an unattended automation burning spend, a person passing a daily line, and a Cursor day at or above 100 million reported tokens or 5,000 events. New alerts go to the wallet owner in one email per pull. Email is best effort, and an alert about activity more than 48 hours old, which a first pull can raise, is recorded without one, so the page is the record. A high-volume day in an import is flagged on the page and linked from Home; importing history sends no email.\n\n**One place.** The sidebar has a single **Usage** entry with three reports: Client sessions, Tool billing, and Spend & budgets.\n\n**Honest boundaries:** these connections are read-only. Sanction alerts and you act in the tool; nothing here can stop spend. The connectors were written from each provider's documentation and tested on synthetic data, and have not yet been checked against a live provider account, so treat the totals as unverified. Cursor documents its Admin API for Enterprise teams. Claude Enterprise, Claude Team and Claude Code on Pro or Max are not connected. Billing rows are kept apart from authorized spend, gateway metering and budgets, and are not yet linked to agents or groups.",
  },
  {
    date: "2026-11-22",
    title: "A group with no policy inherits its parent's model limits",
    tags: ["gateway", "budgets", "teams"],
    body: "Model spend limits are counted for each agent on its own: an agent uses its own limit, or the default in its wallet's policy. Until now a group with no policy of its own had no per-agent model limit at all. Only a shared cap on a wallet above it could stop its agents.\n\nThe gateway now holds such a group to the per-agent daily and monthly defaults of the nearest wallet above it that has a policy. Create a team under your organization and its agents are limited from the first call, with no setup on the team.\n\nWhat does not change: a group that has its own policy keeps its own limits, lower or higher than its parent's. An agent's own limit still wins. Shared caps apply as before. Purchases in a group with no policy are still refused until it has one. If no wallet up the tree has a policy, there is still no per-agent model limit.\n\n**If you run groups without a policy today,** their agents will start being refused at the parent's default. Give the group its own policy, or an agent its own limit, to set a different number.",
  },
  {
    date: "2026-11-21",
    title: "One dashboard design, and four pages rebuilt around what you came to do",
    tags: ["dashboard", "approvals", "policy"],
    body: "The dashboard had three unrelated looks and a four-item menu that hid most pages. It now has one design, in light and dark, and a menu that names every destination: Home, Approvals, Agents, Usage, Policy, Activity and Settings. On a phone the menu is a tab bar.\n\n**Home** shows requests waiting for you first, each with a link to review it. Under them it shows which model providers are connected with this month's recorded spend, and whether Claude Code and Codex are reporting.\n\n**Approvals** gives each request one card: what, who and when, why it stopped, what approving does. The deadline reads as time left and is flagged inside 15 minutes. Decided requests move to their own list.\n\n**Agents** has search by name, holder, group or key prefix, and an **Add agent** button in the header. Counts no longer treat an expired request as waiting or an expired key as active.\n\n**Policy** opens with **What happens now**: the saved policy in a few sentences, with tests that hold the wording to the engine's rules. Fields have plain labels such as **Largest single purchase** and **Ask a person above**.\n\nCards that name a third-party tool or provider carry its logo, with a line saying the marks belong to their owners.\n\n**Two bugs fixed on the way.** Approve is meant to take two clicks; one click was enough. And trying a draft policy reset the form to the saved values, so pressing Save next wrote the old policy and reported success. Neither was reproduced on production, because doing so would have approved a real request or overwritten a real policy.\n\n**Naming:** these pages say Agent. Older entries and some docs say Seat for the same thing.",
  },
  {
    date: "2026-11-20",
    title: "The homepage and About page say what Sanction is",
    tags: ["site"],
    body: "The [homepage](/) now tells one story in order: one approval inbox for the AI tools you use, what a yes covers, how the loop works, what Sanction does and does not do, governing your company's own AI use, and pricing. Each tool carries its tested status next to its name: Claude's full approval loop is verified, Grok is sign-in and status only, and Codex and Cursor are marked pending. A test fails CI if the page calls a tool verified while the [connection guide](/docs/connect) says its test is pending.\n\n[`/about`](/about) is now about the product: what it is, the three rules it is built on, and where to check each claim (source, changelog, roadmap, dated test status). Consulting moved to the founder's own site.\n\nThe use cases and platform detail left the homepage and remain at [`/use-cases`](/use-cases) and [`/platform`](/platform).",
  },
  {
    date: "2026-11-19",
    title: "Connecting an AI tool: one branded flow, and a Codex version floor",
    tags: ["connect", "oauth", "codex"],
    body: "The sign-in, confirmation and consent pages a person sees when connecting an AI tool now share the site's design and one layout: what the connection is for on one side, the decision on the other. The consent page asks which agent the tool acts as, lists what the tool will and will not be able to do, then offers **Allow connection** or **Deny**. A tool's name comes from its own registration, so it appears only beside the decision, capped at 80 characters. The consent and agent-creation actions are unchanged.\n\n**Codex:** use Codex 0.147 or later. Codex 0.144.1 stops after you approve with a missing-issuer error (reproduced 2026-11-19); the [install page](/install) and the connection guide now say so.\n\n**Honest boundaries:** Sanction has not yet recorded a completed sign-in on a newer Codex, and the Codex approval loop is still untested.",
  },
  {
    date: "2026-11-19",
    title: "A Claude Code plugin that asks before risky shell commands",
    tags: ["claude-code", "approvals", "plugin"],
    body: "Sanction now has a [Claude Code plugin](https://github.com/ericlovold/sanction/tree/main/claude-plugin). It pauses seven shell commands (`git push`, `npm publish`, `gh pr merge`, `rm -rf`, `terraform apply`, `terraform destroy`, `kubectl delete`) until a person approves the exact command. Everything else runs as usual, with no network call.\n\nThe hook blocks the command and asks Sanction for one human decision, with no policy edit. The reviewer sees the working directory, the full command and every rule it matched. Retrying the same command in the same session and directory redeems the approval once; a changed command, another session or a second run needs a new one. Claude Code's own permission rules still apply afterwards. A wallet policy that denies `claude-code.Bash` cannot be approved around, and the **Coding agent seat** pack now lists that tool.\n\nInstall from this repository with `claude plugin marketplace add ericlovold/sanction`, then `claude plugin install sanction@sanction`. It needs Claude Code 2.1.295 or newer, Node 20 or newer, and a dedicated seat key.\n\n**Honest boundaries:** the plugin is not listed in any Anthropic marketplace. It guards against mistakes, not a hostile operator: whoever controls the host's settings can disable it. Matching is best-effort, so aliases, variables and wrapper scripts are not caught. A Sanction outage blocks the listed commands. The installed plugin was tested on Claude Code 2.1.314 against a local Sanction service with synthetic identities, not against production, and the OS keychain prompt for the key is unverified.",
  },
  {
    date: "2026-11-18",
    title: "v0.10.0 — an agent asks, a person answers where they work",
    version: "0.10.0",
    tags: ["release", "approvals", "mcp", "slack", "gateway", "security"],
    body: "v0.9.0 put the engine in front of the call. **v0.10.0 is the approval release: an agent can ask for one human decision, a person answers where they already work, and the agent resumes with exactly what was approved.**\n\n**Asking.** The tool-authorization call takes `require_approval` and an `approval_reason`, so an agent can request review without a policy edit; hard denials still win and the timeout always denies. Waiting and denial are normal MCP results, not tool failures, with the same `authorized`, `status` and `next_action` fields in structured content and in text for text-only hosts. Pending checks say wait, then check once. Replaying a consumed grant is recorded as its own denied attempt. [`sanction-mcp` 0.10.0](https://www.npmjs.com/package/sanction-mcp) on npm carries all of it.\n\n**Answering.** **Send a test escalation** proves Slack in one click. Every Approve or Deny click shows its outcome on the card, and reconnecting a channel cannot revive an old button. Approval links survive sign-in and wallet switching.\n\n**Connecting.** [`/install`](/install) has one page per surface: Claude, Cursor, Codex, Grok, Slack, and ChatGPT (availability only). Signup leads to a three-step host connection that ends in one synthetic approval, and Grok Bot can connect to the approvals MCP over OAuth. A broker walkthrough proves one governed call, including refusal of changed arguments and grant reuse, and the broker now filters `tools/list` through the same ladder as `tools/call`. Claude Code and Codex usage arrives through their native OTLP logs.\n\n**Metering.** The LLM gateway holds estimated budget before it calls the model, so concurrent calls cannot overshoot a cap; a hold unresolved after 15 minutes is charged in full. It no longer rewrites your output limit, and current Claude and Gemini thinking passes.\n\n**Hardening.** Verifying the owner email reclaims a wallet and revokes credentials issued before it. Observe mode can no longer escape an ancestor's cap. OAuth refresh-token revocation is bound to its owner. Rate limits are atomic, database TLS verifies certificate and hostname, expired records clean themselves up, and one conformance suite pins authorization behavior across every MCP entry point.\n\n**Honest boundaries:** hosted MCP is still cooperative; the broker is what intercepts. Approval resumption inside a host is verified only by Claude's recorded smoke. The gateway guarantees estimated capacity, not the provider's invoice. The eve onboarding page is a preview with example data.",
  },
  {
    date: "2026-11-18",
    title: "The gateway holds budget before it calls the model",
    tags: ["gateway", "budgets", "enforcement"],
    body: "Concurrent gateway calls used to pass the same budget check before any usage arrived, so a burst could overshoot a cap. Every metered call now commits an **estimated hold** before the provider is contacted. Seat daily and monthly budgets, every ancestor pool cap, and `/v1/tokens` share the same admission locks and count outstanding holds. A completed call replaces its hold with one idempotent token log; prices are pinned at admission, and usage above the estimate is recorded in full, never clamped. A refused call returns `402` with a `request_id` for its audit record.\n\nA hold still unresolved **15 minutes** after admission (a cancelled stream, a provider 5xx, a network failure) is charged its full estimate, or its observed usage if higher, as spend dated when it was admitted. Daily and pool capacity return at the next midnight, monthly capacity at the next month, and an agent that disconnects early cannot lower its own charge. Honest scope: the guarantee covers estimated capacity, not the provider's invoice.",
  },
  {
    date: "2026-11-18",
    title: "The gateway forwards what you send",
    tags: ["gateway", "compatibility"],
    body: "The gateway no longer writes an output limit into your request, so it never truncates an answer. A request with no limit reserves budget for a 131,072-token response, the largest the gateway accepts; if that does not fit, the `402` carries a `remediation` naming the field to set. The only rewrites are on Chat Completions: `stream_options.include_usage` on streams, and a legacy `max_tokens` renamed to `max_completion_tokens`.\n\nCurrent Claude and Gemini thinking now passes. Claude `adaptive`, `enabled` (including interleaved budgets), `between_tools` and `disabled` work with or without tools, and tool loops can replay `thinking` and `redacted_thinking` blocks. Gemini accepts automatic thinking, `thinkingBudget` (including `-1`) and `thinkingLevel`. Each is bounded by the request's own output limit, which Anthropic and Google document as covering thinking. Anthropic still requires `max_tokens`, as its API does.\n\nStill refused before dispatch: media and file inputs, provider-stored context, server-side tools, Perplexity generation, Gemini 3 thought-signature replay, and request fields outside the reviewed set. Details in the [gateway guide](/docs/gateway).",
  },
  {
    date: "2026-11-18",
    title: "Two sign-in hardening fixes",
    tags: ["security", "oauth", "sign-in"],
    body: "**OAuth revocation is bound to its owner.** In the OAuth provider behind `/mcp/approvals`, revoking an already-rotated refresh token invalidated that user's tokens for the calling client before checking the client owned the token, so anyone holding one rotated token could revoke a user's sessions on a different client. Sanction now patches the provider at install and build so the ownership check runs first. The patch is pinned to reviewed versions (1.7.18 and 1.7.22) by exact file digest, and any other version fails the build until it is reviewed.\n\n**Recovery links stay private.** The sign-in recovery page is excluded from analytics and sends `Referrer-Policy: no-referrer` and `no-store`, and a failed send logs a generic message rather than provider error text that could echo the link.",
  },
  {
    date: "2026-11-17",
    title: "Expired records clean themselves up",
    tags: ["operations", "security"],
    body: "A daily job removes records that have outlived their purpose, at most 1,000 per table per run: execution tokens 30 days past expiry that never spent or released a credential, sign-in links and verification values 24 hours past expiry, and rate-limit counters 24 hours after their window. Tokens with spend or credential-access evidence keep their history. A removed token leaves token history, and verifying a mandate that referenced it returns `invalid` rather than `expired`. The job authenticates with the cron secret and refuses to run without one.",
  },
  {
    date: "2026-11-17",
    title: "Faster decisions and lighter pages",
    tags: ["performance"],
    body: "Hosted `/mcp` tool calls run the REST handlers in process instead of calling Sanction's own API over HTTP; each handler still authenticates its request. A spend authorization reads its daily and monthly totals in one statement under its lock, backed by a new spend-window index, and revoking a wallet's execution tokens has its own index. The Seats page aggregates lifetime activity and the Spend page its daily charts in PostgreSQL, so the server sends one row per seat or day rather than every log. `/start` is static, `/platform` and `/roadmap` are cached, markdown pages render on the server instead of shipping a parser to the browser, and dashboard pages resolve the session once per render.",
  },
  {
    date: "2026-11-13",
    title: "Usage, plans and connectors are easier to find",
    tags: ["dashboard", "onboarding"],
    body: "Individuals get a permanent **Developer usage** page on the dashboard with source-specific setup, Sanction pricing, governed spend, and a link to each provider's own usage page. The tool you picked survives sign-in and first-time social account setup. The public home has a connector entry point and individual terms, and the install guide links to the Claude and Cursor community listings.",
  },
  {
    date: "2026-11-10",
    title: "Preview: eve onboarding",
    tags: ["preview"],
    body: "`/dashboard/eve` shows an onboarding preview for eve-powered agents. It uses example data, is not in the sidebar, and does not run a live agent yet.",
  },
  {
    date: "2026-10-31",
    title: "One page per install surface",
    tags: ["install", "distribution"],
    body: "`/install` lists each surface Sanction connects to (Claude, Cursor, Codex, Grok, Slack and ChatGPT) with its setup, how to disconnect, and what the connection does not do. ChatGPT shows current availability rather than an install flow it does not support yet.",
  },
  {
    date: "2026-10-29",
    title: "One conformance suite for every entry point",
    tags: ["testing", "mcp"],
    body: "Authorization behavior is pinned by a shared, versioned set of synthetic cases run against HTTP-backed MCP, the in-process dispatcher, the published stdio package, broker classification, and encrypted tool-grant validation: all four authorizers, exact argument preservation, identity binding, expiry, replay, and fail-closed responses. A drift between entry points now fails CI. The governed-call walkthrough can also restart after its approval expires: the old records stay, the old test agent is disabled, and the fresh run needs a fresh approval.",
  },
  {
    date: "2026-10-28",
    title: "Connect your AI host in three steps",
    tags: ["onboarding", "mcp"],
    body: "Signup opens with a local approve-or-deny preview, then workspace creation and one connection step; the homepage's *Try one approval* opens that preview. The connection guide starts with a host chooser and three steps (connect, check, request one synthetic approval), with the full reference underneath. Onboarding progress recognizes MCP connections and refreshes on demand, completed setup collapses while keeping the approvals inbox one click away, and a copyable prompt helps you follow up on an approval. Copying keys at signup, on the roster and for batch seats is reliable and recoverable.",
  },
  {
    date: "2026-10-27",
    title: "Sign-in recovers instead of stranding you",
    tags: ["sign-in"],
    body: "Returning users who try to sign up again get a direct path to sign in. After requesting an email link you can correct the address or resend without refreshing. Failed social sign-ins explain what happened and how to retry. If the auth service fails to start, the next request recovers rather than leaving a broken instance that showed the demo wallet.",
  },
  {
    date: "2026-10-24",
    title: "Atomic rate limits and verified database TLS",
    tags: ["security", "hardening"],
    body: "Every rate-limit check is one atomic database statement, so concurrent first requests and window resets can no longer overwrite each other's counts. Database URLs using `sslmode=require`, `prefer` or `verify-ca` are normalized to `verify-full`, keeping certificate-chain and hostname verification as the driver's defaults change. Next.js moved to 16.4.2 for three security advisories, and is now on 16.4.6.",
  },
  {
    date: "2026-10-22",
    title: "Grok Bot can connect to the approvals MCP over OAuth",
    tags: ["mcp", "oauth"],
    body: "Hosts that probe `/.well-known/oauth-authorization-server` get the issuer document, dynamic client registration accepts the Grok Bot and Cursor redirect URIs, and decision text labels `authorized` and `next_action` for chat hosts. This is the connect path only: it does not claim a Grok Bot directory listing or a verified end-to-end approval inside Grok.",
  },
  {
    date: "2026-10-18",
    title: "Slack shows the result of every click",
    tags: ["slack", "approvals"],
    body: "Approve and Deny clicks publish their outcome through Slack's response webhook, so a stale or refused card says so instead of looking unchanged. Callback URLs are restricted to Slack's HTTPS webhook hosts with redirects disabled and a five-second timeout, and a failed delivery never retries the decision. Reinstalling into a channel the app has not joined now joins it (new `channels:join` scope), and `/slack/review` walks a reviewer through installing and testing the app.",
  },
  {
    date: "2026-10-14",
    title: "Keep old Slack approval buttons invalid after reconnect",
    tags: ["slack", "approvals", "security"],
    body: "Slack buttons now bind to the installation generation as well as the wallet, channel and approval. Reconnecting the same channel cannot revive an older button; existing cards without this binding must be reviewed in Sanction. Explicit token-revocation, expiry and inactive-account delivery responses retire only the matching installation, so a delayed error cannot disable a replacement. Transient delivery errors do not revoke access, and failed confirmation messages no longer report setup success. This is delivery-time reconciliation, not an uninstall-event handler. External-workspace verification and Marketplace submission remain pending.",
  },
  {
    date: "2026-10-08",
    title: "Stop pending authorization checks from reissuing themselves",
    tags: ["mcp", "approvals"],
    body: "When sanction_check_authorization is still pending or escalated, structured remediation and readable text now say the request is awaiting the owner's decision: do not proceed, do not check again automatically, and check again only after the owner says they have decided. The four authorize tools still say wait, then check once. The check-tool description treats timeout settlement as a possible side effect of a single check and keeps the not-read-only warning. Authorization semantics are unchanged. The stdio bundle is rebuilt; npm publication remains a separate step.",
  },
  {
    date: "2026-10-07",
    title: "Give pending approvals consistent wait guidance",
    tags: ["mcp", "approvals"],
    body: "Pending MCP decisions now give the same bounded instruction in readable text and structured remediation: wait for human review, then check once. Generic spend-threshold and repeated-polling hints no longer leak into tool approvals. Missing request IDs direct the host to notify the owner; malformed responses give stop guidance. Policy decisions and grant semantics are unchanged. The stdio bundle is rebuilt; npm publication remains a separate step.",
  },
  {
    date: "2026-10-02",
    title: "Prepare MCP 0.10.0 for one-off approvals",
    tags: ["mcp", "release"],
    body: "The stdio release candidate brings explicit human-approval requests, structured decisions with a JSON text fallback, replay audit references, and default approver-email redaction into one bundle. Waiting and denial are normal MCP results: integrations must branch on authorized and next_action, never isError alone. Package, runtime and Registry metadata now target 0.10.0; npm and Registry publication remain separate post-merge steps. The ten-tool wallet remains cooperative.",
  },
  {
    date: "2026-10-02",
    title: "Find your first approval from the product",
    tags: ["mcp", "distribution"],
    body: "A public connection guide brings together host setup, a harmless one-off approval prompt, exact-request redemption, and disconnection. The product page links to it directly. Claude's recorded approval-and-redemption smoke is distinguished from untested host configurations and marketplace submissions; connection alone remains cooperative.",
  },
  {
    date: "2026-10-01",
    title: "Keep default approver emails out of MCP decisions",
    tags: ["mcp", "privacy"],
    body: "MCP replaces a complete default approval or rejection note containing an email address with an owner label in both readable text and JSON. Stored audit notes and REST responses stay unchanged. Other note formats, including custom explanations, are preserved; this is not general personal-data redaction. Decision codes, stop guidance, and grant resumption are unchanged.",
  },
  {
    date: "2026-10-01",
    title: "Trace rejected tool-grant replays",
    tags: ["mcp", "security"],
    body: "Reusing a consumed tool grant records a separate denied attempt linked to the original approval after wallet and agent ownership checks. The original approval stays intact. REST and MCP expose audit references separately from usable grants, and replay guidance tells agents to stop without automatically requesting another approval. This adds traceability, not execution or retry authority.",
  },
  {
    date: "2026-10-01",
    title: "Ask for one human approval",
    tags: ["mcp", "approvals"],
    body: "The existing tool-authorization call accepts require_approval and an approval_reason. Agents can request human review without editing a policy, even when the action would otherwise be allowed. Hard denials still win, observe mode cannot skip an explicit request, and its timeout always denies. Approval uses the existing exact-argument, expiring, one-use grant. Hosted MCP remains cooperative; live host resumption and distribution of the rebuilt npm bundle remain pending.",
  },
  {
    date: "2026-10-01",
    title: "Expose MCP decisions to text-only hosts",
    tags: ["mcp", "approvals"],
    body: "Authorization and approval polling now include the same decision fields as JSON text and structured content. Hosts that expose only text can read authorized, status, and next_action without parsing prose. Contract tests verify both representations agree, including errors and unusable grants. Live host verification remains pending; the rebuilt stdio bundle requires a new npm release.",
  },
  {
    date: "2026-09-30",
    title: "Separate MCP decisions from tool failures",
    tags: ["mcp", "approvals"],
    body: "Authorization and approval polling now return structured decisions alongside readable text. Waiting and denial are normal decisions, not tool failures; neither permits execution. Polling distinguishes a usable grant from expired or consumed authority and never authorizes execution by itself. A production Claude OAuth smoke verified connection, escalation, rejection and disconnect; the revised response rendering still needs a post-deploy host check. The rebuilt stdio bundle requires a new npm release.",
  },
  {
    date: "2026-09-28",
    title: "Reserve broker decision metadata",
    tags: ["mcp", "security"],
    body: "The broker removes reserved Sanction metadata from upstream JSON and streaming responses, including resumed sessions. An upstream tool can no longer impersonate a broker approval instruction through that metadata. Ordinary results and other metadata are preserved; malformed or oversized responses fail closed. Hosts still need a trusted broker connection, and durable restart protection remains separate work.",
  },
  {
    date: "2026-09-28",
    title: "Prepare hosted MCP discovery and agent-native setup",
    tags: ["mcp", "distribution"],
    body: "Registry metadata now includes the hosted Streamable HTTP endpoint alongside npm, with the agent key marked secret and required. The Grok Bot guide separates a read-only connection check from cooperative authorization and enforced broker routing. Marketplace acceptance and OAuth onboarding remain pending; merging these artifacts does not publish the registry update. The roadmap prioritizes connection, approval resumption, and measured scale before broader distribution.",
  },
  {
    date: "2026-09-28",
    title: "Machine-readable broker approval handoff",
    tags: ["mcp", "approvals"],
    body: "Broker refusals now include structured decision metadata so hosts can read the approval request ID without parsing prose. A transport-independent client example bounds approval polling and retries the original call once with an active grant. Unknown outcomes are labeled explicitly and never automatically retried by the example. This prepares host integration; live Slack delivery and host-specific resumption still require verification.",
  },
  {
    date: "2026-09-28",
    title: "Keep the proof, move on to your own tool",
    tags: ["onboarding", "approvals"],
    body: "Developer setup now recognizes a completed broker walkthrough for the current wallet and links to that exact saved run, even after the test credentials expire or a newer test starts. Completion requires the recorded stop, changed-argument refusal, grant-reuse refusal, and one execution. The next action becomes configuring enforcement for your own tool; neither telemetry nor the synthetic proof is presented as protection for that tool.",
  },
  {
    date: "2026-09-27",
    title: "From developer reporting to an approval test",
    tags: ["onboarding", "approvals"],
    body: "Developer setup now leads directly to the existing broker walkthrough: stop a synthetic call, approve its exact request, and verify execution plus changed-argument and grant-reuse refusal. Admins can start the test; viewers get an admin handoff. Reporting and the synthetic proof remain separate from enforcement on your own tools. The quickstart also explains credential replacement after first email verification, and observe-mode guidance now preserves ancestor budget caps.",
  },
  {
    date: "2026-09-25",
    title: "Verifying your email reclaims your wallet",
    tags: ["security", "auth"],
    body: "Wallet signup doesn't verify the owner email, so the first time you prove it — a magic link or a verified Google/GitHub sign-in — Sanction treats it as a claim: agent keys issued before it are deactivated, execution tokens, team memberships and Slack installs are revoked, and webhooks are deleted. Re-mint agent keys from the dashboard. Later magic links only rotate the management key. Changing the owner email resets verification.",
  },
  {
    date: "2026-09-25",
    title: "Observe mode no longer escapes a parent's cap",
    tags: ["budgets", "observe", "fix"],
    body: "Observe mode now relaxes only the observed pool's own policy and caps. A daily cap set on any wallet above it still applies: an over-cap request is a real denial, and observed spend counts against that cap. Grant redemptions now reserve their amount once, on the day they are redeemed.",
  },
  {
    date: "2026-09-24",
    title: "Tool policy packs use explicit tool names",
    tags: ["policy", "fix"],
    body: "Four starting packs used wildcard-looking tool entries that the exact-name policy lists did not match. The corrected presets name concrete example tools, include approval-required tools in their allow-lists, and require matching those examples to your upstream. Fleet channel envelope now has a nonempty allow-list, so unlisted tools are denied. Existing saved policies are unchanged: review their tool lists and update through the policy editor or API; reapplying a whole pack also replaces its budget settings. Ordinary tool-list matching is unchanged.",
  },
  {
    date: "2026-09-17",
    title: "Return to the approval after switching wallets",
    tags: ["approvals", "fix"],
    body: "Approval links now pause on a focused sign-in or wallet-switch screen when the current wallet cannot access the decision. The requested review survives sign-in and switching. Tool emails describe the action instead of a $0 charge; spend approvals retain the engine’s reason and code; expired grants display as expired. Approval issues authority for a retry, not proof of execution.",
  },
  {
    date: "2026-09-13",
    title: "Connect a developer tool from the dashboard",
    tags: ["onboarding", "usage"],
    body: "Guided setup now lets you choose Claude Code or Codex and an active seat, copy configuration with key placeholders, and check delivery for that exact seat and tool. Missing and stale events stay explicit; delayed exports keep their original timestamps. The roster and Developer usage page link directly to setup. Receiving telemetry does not prove enforcement or control subscription billing.",
  },
  {
    date: "2026-09-11",
    title: "Developer usage and a native approval test",
    tags: ["usage", "integrations", "approvals"],
    body: "Connect Claude Code and Codex through native OTLP HTTP JSON logs. Developer usage shows sessions, delivery freshness, token counts, and available client estimates, separately from governed spend. Duplicate exports count once; over-budget observations remain visible. An optional Claude Code hook and dedicated test pack pause a file read for the existing approval inbox, then redeem a grant for the exact request. Telemetry alone does not enforce policy or control subscription billing. Setup: [Developer usage](/docs/developer-usage).",
  },
  {
    date: "2026-09-10",
    title: "The broker now filters tools/list",
    tags: ["mcp", "broker"],
    body: "BROKER-2 is a production claim. On `/mcp/broker/<upstream>`, `tools/list` is filtered through the same layered tool ladder as `tools/call`. The host's picker sees only tools policy would allow or escalate; blocked, unlisted, and unnamed tools are withheld, each with a who/what/why/when receipt on `_meta[\"sanction/list_filter\"]` and an `AuthorizationRequest` (`action: list`). Unparseable, frozen, or batched lists fail closed. Empty allow-list stays the existing opt-in contract — allow all except blocked. OAuth onboarding is still Next.",
  },
  {
    date: "2026-09-09",
    title: "Prove one governed tool call",
    tags: ["broker", "onboarding", "approvals"],
    body: "Admins can run a harmless broker walkthrough from the roster: pause a virtual file read, review its exact arguments, approve it, and verify one execution. Changed arguments and grant reuse must be refused before the walkthrough is marked complete. The upstream records its own call count; the result survives reload. The test pool inherits existing restrictions, and the test agent expires after one hour. This proves the controlled broker path only, not traffic outside Sanction.",
  },
  {
    date: "2026-09-06",
    title: "First hour: roster checklist and an Approvals inbox that is not empty",
    tags: ["onboarding", "approvals"],
    body: "After **/start**, the roster now lists the next three clicks: see a decision, connect Slack / the gateway / MCP, then apply the **coding-agent pack**. The Approvals empty state is no longer a dead end — **Send a test escalation** lives on the inbox itself (email works without Slack). The pack step does not claim tool governance until the policy actually matches Coding agent seat. Hosted MCP stays cooperative; the broker intercepts `tools/call`.",
  },
  {
    date: "2026-09-02",
    title: "Slack proves itself in one click",
    tags: ["slack", "approvals", "onboarding"],
    body: "After **Add to Slack**, the channel used to stay silent until a real agent escalated — so a new admin never saw the card, the Approve button, or the grant. The Approvals page now has **Send a test escalation**: it raises a genuine $30 escalation on one of your agents (labeled as a test, tagged `test` in the audit feed), delivers it through the same fan-out as any other — the Slack card, the email, your webhooks — and resolves through the same `resolveApproval` path. Approve it in the channel and the grant shows up on the page. The install funnel now records completed installs, test escalations, and Approve/Deny clicks, so the drop-off between \"connected\" and \"decided\" is visible. The [Slack guide](/docs/notifications) now leads with the one path and says plainly who can decide: anyone in the channel — pick a private one.",
  },
  {
    date: "2026-08-26",
    title: "v0.9.0 — the engine stops asking permission to enforce",
    version: "0.9.0",
    tags: ["release", "engine", "broker", "slack", "x402", "security"],
    body: "v0.8.0 made the wallet a thing you could paste, hand over, and verify. **v0.9.0 is the enforcement release: on governed paths, the engine no longer depends on the agent's cooperation.**\n\n**Interception.** The MCP broker fronts any upstream MCP server: register it, point the host at `/mcp/broker/<upstream>`, and every `tools/call` is authorized **before a byte reaches the upstream** — the upstream credential stays vaulted server-side, so the agent never holds it. And when a fronted upstream demands money with an x402 `402`, the broker prices the challenge and runs the ladder first; on anything but approval **the challenge is withheld** — an agent that never receives payment requirements cannot sign them. `POST /v1/authorize/quote` offers the same gate to any client. USD-pegged assets with known decimals only, worst case wins, no FX at decision time.\n\n**The tree and the clock.** Tool and capability rules now inherit down the wallet tree — a child may tighten, never loosen; block it at the org root and no team below can allow it back. Rules can also read context: `outside_hours_utc` escalates deploys after hours, and `after_model_calls_today` is the runaway breaker. Signals are captured once into evidence, so replay reads the snapshot, never the live clock.\n\n**The meter.** Every wallet counts decisions per month — approve, escalate, and deny each once; replays and simulations never. It surfaces on the spend console and `/v1/wallets/stats`. No fee attaches; the unit is measured honestly long before anything is priced in it.\n\n**Approvals where you are.** [Sanction for Slack](/slack) is a live install surface: **Add to Slack** binds a workspace and channel to your wallet over OAuth, the bot token lands in the wallet's encrypted vault, and interactive **Approve / Deny** cards resolve through the same grant-minting path as the dashboard, actor recorded.\n\n**Under the hood:** all 16 open dependency advisories cleared (`npm audit`: 0) — including Next.js SSRF and cache-confusion fixes via 16.3.3 — with weekly automated dependency PRs now standing guard; getsanction.com now speaks only for the authorization product; and a new guide covers composing Sanction with Vercel Connect: authorize the capability, then mint the token.",
  },
  {
    date: "2026-08-25",
    title: "Slack is now a live approval surface",
    tags: ["slack", "approvals", "distribution", "governance"],
    body: "**Sanction for Slack is live at [`/slack`](/slack).** When an agent crosses a policy boundary, the person who can decide no longer has to find the dashboard: they connect a workspace and channel with **Add to Slack**, then receive an interactive card where the work is already happening. **Approve** mints the same one-use, expiring grant as the dashboard; **Deny** stops the action. Both outcomes retain the actor and the complete decision record.\n\nThe install is wallet-bound from the first redirect. Slack OAuth state names the admin's wallet, the workspace bot token is stored under that wallet's SEC-1 envelope, and a click is accepted only after Slack signature verification and a match to the installed workspace and channel. A channel archive URL and platform bot token remain a fallback for existing webhook routes, but the normal path is now a real install — no pasted URL, no shared platform token.\n\nThis is distribution, not a parallel approval system: MCP, the SDK, REST, and Slack all resolve through the same policy ladder and `resolveApproval` path. The agent still retries with its grant; the audit trail still tells one story.",
  },
  {
    date: "2026-08-22",
    title: "The x402 spend gate: authorized before the wallet signs",
    tags: ["engine", "api", "mcp", "broker"],
    body: "STABLE-0 taught the ledger the rail. **STABLE-1 puts the engine in front of it.** An x402 `402` is a demand for money, and stablecoin settlement is irreversible \u2014 there is no chargeback, so the moment between receiving a payment challenge and signing it is the only control point there is. Sanction now takes that moment. Post the challenge to **`POST /v1/authorize/quote`** and it is priced and run through the same ladder as any other purchase \u2014 budgets, escalation bands, one-use grants, cascade caps, evidence, the decision meter \u2014 with STABLE-0 settlement metadata derived from the quote itself, so the audit row already says `x402 / usdc / base`. Through the **MCP broker this is interception, not cooperation**: when a fronted upstream answers 402, the broker prices and authorizes it, and on anything but an approval the challenge is **withheld** \u2014 an agent that never receives the payment requirements cannot sign them. Two rules keep it honest. **No oracle, no FX**: a quote is priced only when its asset is a USD-pegged stablecoin with known decimals (native USDC on Base today); anything else is denied as `QUOTE_NOT_PRICEABLE` rather than guessed, because a decision must never depend on a rate we looked up at decision time. **Worst case wins**: when a challenge offers several ways to pay, the most expensive is what gets authorized, and one unpriceable option poisons the whole challenge \u2014 the client could have picked exactly that one. Still non-custodial and veto-only: Sanction holds no keys and signs nothing. It decides whether the demand is allowed to reach your wallet.",
  },
  {
    date: "2026-08-22",
    title: "The ledger learns the rail; the meter learns the decision",
    tags: ["engine", "api", "console"],
    body: "Two small slices that point at the same future. **STABLE-0**: `POST /v1/authorize` now accepts optional `settlement` metadata — `{rail, asset, network}`, a closed vocabulary (`x402`/`usdc`/`base` is the triple the agent-payments world is converging on) — inert to the decision itself, recorded on the row, and surfaced in the audit feed and CSV. Stablecoin settlement is irreversible, which makes pre-transaction authorization the only control point; the ledger is now rail-aware before any rail-specific enforcement exists. Sanction authorizes the spend; any rail settles it. **MONO-0**: a per-wallet, per-month **decision counter** across all four authorize surfaces — approve, escalate, and deny each count once; idempotent replays, grant redemptions, and simulate runs never do, and metering runs after the response so it can never fail or slow a decision. It shows as *Decisions (month)* on the spend console and `month.decisions` on `/v1/wallets/stats`. No fee attaches to it — it exists so the unit is measured honestly long before anything is ever priced in it. Found and fixed while wiring: the provision route still caught a subtree-cap breach *inside* its transaction, committing the ancestor counters the reservation loop had already incremented — phantom pool spend on a denied provision. It now rolls back and persists the denial outside, evidence attached, exactly like the spend route.",
  },
  {
    date: "2026-08-20",
    title: "The broker: on fronted MCP servers, a hijacked agent cannot act",
    tags: ["mcp", "broker", "engine", "credentials"],
    body: "Until today, MCP governance was cooperative — the host had to ask. **The broker removes the asking.** Register an upstream MCP server on the wallet (`POST /v1/broker/upstreams`) and point the host at **`/mcp/broker/<upstream>`** instead of the upstream: every `tools/call` is authorized through the same shell as `POST /v1/authorize/tool` — inheritance, conditional rules, observe mode, evidence, escalation — **before a single byte reaches the upstream**. A refused call comes back as a proper MCP result with the machine code and remediation; an escalation names its `request_id`, and the approval is redeemed by retrying the same call with `_meta[\"sanction/grant_id\"]`. The credential story is the quiet half: the upstream's API key is SEC-1-vaulted on the wallet and injected server-side on the forward — the agent holds only its Sanction key, and the broker never copies inbound headers upstream, so the Sanction key cannot leak either. Honest scope, stated on the Wallet Card: interception holds for traffic through the broker (and the LLM gateway, as before); the plain wallet URL stays cooperative, and traffic that goes straight to an upstream is not governed. One shell, not a fork: the broker calls the same enforcement path the REST route uses, so the two surfaces cannot drift. Found and fixed along the way: the gateway's vaulted provider-key read ran outside the tenant context, and under the vault's forced row-level security that read silently returned nothing — a connected provider still answered PROVIDER_NOT_CONNECTED. Both reads now run inside the tenant transaction.",
  },
  {
    date: "2026-08-20",
    title: "Rules that read the clock and the meter",
    tags: ["engine", "governance", "conditions"],
    body: "A tool rule can now carry a **`when`**. Two predicates ship, a closed vocabulary with exactly one per rule: **`outside_hours_utc`** — production deploys escalate to a human outside business hours, wrapping midnight if your hours do — and **`after_model_calls_today`** — the runaway breaker: once an agent's model calls pass N today, block everything until a human looks. Effects are restrictive only; an allow is never conditional, so allow-list semantics never depend on a clock. Determinism holds the way ADR-0009 demands: the enforcement shell captures the signals **once** per request (the UTC hour, the persisted model-call count — fetched only when a rule actually conditions on it) and stores them in the decision's evidence, so replay reads the recorded snapshot, never the live clock. Conditions inherit down the wallet tree like every other rule — an org-level breaker binds every team. One honest correction from the design doc: the counting signal is **model calls**, not \"decisions\" — allowed tool calls are decision-only and never persisted, so a decisions counter would be blind to exactly the loops this exists to stop. Not a DSL, not an expression language: composition is more rules, which stays simulable and explainable.",
  },
  {
    date: "2026-08-20",
    title: "Block it once at the org — no team below can allow it back",
    tags: ["engine", "governance", "inheritance", "tree"],
    body: "Budgets always cascaded down the wallet tree; rules now do too. **Tool and capability decisions consult every ancestor policy** — each layer runs through the same pure ladder independently, and the verdicts fold deny > escalate > allow with the root-most objector named in the decision. The semantics are one sentence: **a child may tighten, never loosen.** Block `payments.charge` at the org root and no team's allow-list can bring it back; put `deploy.production` on the org's escalate list and every deploy below waits for a human; and a permissive parent (`allow *`) can never silently widen a team's strict allow-list — which is exactly why this is per-layer evaluation, not a merge of rule lists. Nothing copies down: every wallet keeps its own policy and revision chain, and each persisted decision records which layer decided plus every revision consulted, so evidence replay reproduces the verdict and the trail shows the whole chain was heard. Same fold on the REST routes and the AuthZEN PDP — one engine, every surface. The policy console shows what a wallet inherits, read-only, named by parent. Spend thresholds stay per-wallet by design: money ceilings are the piece owners tune per team, and the tree-wide money control remains the subtree cap.",
  },
  {
    date: "2026-08-19",
    title: "npm install sanction-sdk",
    tags: ["sdk", "distribution", "release"],
    body: "The TypeScript SDK is on npm: **`npm install sanction-sdk`** — 0.8.0, FSL-1.1-MIT, zero runtime dependencies, ESM + types. `SanctionClient` for the agent plane (authorize spend and tools, log tokens, the full escalate→poll→`grant_id` retry loop), `SanctionAdminClient` for the management plane, and the framework adapters — `SanctionMiddleware` for any tool runtime and `sanctionTool` for the Vercel AI SDK — so the tool executes behind the decision. Unscoped like `sanction-mcp`, published by the same automation path. The Python side (LiteLLM callback, LangChain/LangGraph + CrewAI bindings) is Next.",
  },
  {
    date: "2026-08-18",
    title: "v0.8.0 — a wallet you can paste, hand over, and verify",
    version: "0.8.0",
    tags: ["release", "mcp", "wallet", "console", "approvals", "team"],
    body: "Where v0.7.0 made governance **adoptable**, v0.8.0 makes the wallet a thing you can **paste, hand over, and verify**.\n\n**Paste it.** The wallet is a URL: **`https://getsanction.com/mcp`** speaks Streamable HTTP and authenticates with the agent key, so Cursor and Claude connectors take a URL and a header instead of a JSON blob — the same ten tools as `npx sanction-mcp`. A browser GET now returns a paste page rather than a raw 401. `sanction-mcp` is conformant with the 2026-07-28 revision and forwards W3C trace context, so a governed decision correlates with the agent run that asked for it. Still cooperative: the host must ask before acting. Broker interception of `tools/call` is Next, and we don't claim it today.\n\n**Verify it.** **`GET /.well-known/wallet-card.json`** is how a counterparty discovers what this wallet carries, and **`POST /v1/mandate/verify`** lets them check a presented execution mandate with no Sanction API key — frozen, revoked, expired, or garbage, each named, and invalid answers HTTP 200 so agents fail closed on the body.\n\n**Hand it over.** Wallets now have **people**: team membership with roles, a wallet switcher that reaches every membership, and a viewer role that genuinely cannot mutate. An org owner decides escalations anywhere in their subtree. And approvals reach you where you already are — **Add to Slack** installs per workspace over OAuth and posts interactive **Approve / Deny** cards that run the same `resolveApproval` path as the dashboard, with the actor recorded.\n\n**See it.** The console leads with a **roster** — the wallet tree as groups, agents as cards, a mandate stamp on each — and the rail is three items instead of thirteen. **Month runway** draws cumulative burn against the monthly cap with the projected exhaust date, and **seat health** flags the seats whose denial rate is hot or climbing, each with the decision code it keeps hitting. **Providers** are connected once: keys land in the vault and inject at the gateway.\n\n**One money fix worth naming:** gateway metering no longer fails open to $0 for a model missing from the price table — unknown models bill at the table-max fallback rate with a warning. Under-metering is a budget hole, so it now errs expensive.\n\n**Two enforcement-path fixes found by the pre-release review, both fail-open or state-corrupting.** A denied subtree-cap decision used to *commit* the ancestor counters the reservation had already incremented before it hit the cap — phantom spend against a parent pool that the reconcile could never heal downward, eventually denying legitimate spend on money nobody spent. The breach now rolls the whole transaction back, the way the grant path and the AuthZEN PDP already did, and the denial it writes carries the revision and context it was missing. Separately, OpenAI-compatible streams only report usage when the caller asks for it — so an agent could stream with `stream_options` omitted and burn the wallet's provider key unmetered. The gateway now sets `include_usage` on the way out: metering is not the governed party's choice, and a stream that still reports nothing is logged instead of passing silently.\n\nEleven policy packs ship installable, each previewable against your last 30 days before it applies. The TypeScript SDK ships as **`sanction-sdk`** — renamed from the planned `@sanction/sdk` scope so it publishes unscoped like `sanction-mcp`, no npm org required (older entries reference the scoped name; this one supersedes them). It builds, typechecks, and passes its 55 tests in-repo.",
  },
  {
    date: "2026-08-16",
    title: "A URL to paste: hosted Sanction MCP",
    tags: ["mcp", "wallet", "distribution"],
    body: "The wallet is now a URL. **`https://getsanction.com/mcp`** is Streamable HTTP, authenticated with the agent key (`x-api-key` or `Authorization: Bearer pxy_...`). Same ten tools as `npx sanction-mcp`. Still cooperative — the host must ask before acting; broker interception of `tools/call` is Next. Cursor / Claude connectors paste the URL and a header, not a JSON blob. Discovery: [`/.well-known/wallet-card.json`](/docs/agent-wallet) lists `carry.mcp_remote`. The card already names carry, present, verify, and the signed evidence export — a per-decision receipt both parties keep is Next.",
  },
  {
    date: "2026-08-15",
    title: "The dashboard is a roster",
    tags: ["console", "ux"],
    body: "Overview is no longer a monthly report of zeros. **Roster** is the home: the wallet tree as group cards, agents as cards inside them, a mandate stamp (live / paused / blocked) on each. Add an agent on the group you are looking at — name it, copy the key once. The rail is three items: Roster, Approvals, Vault. Old URLs stay; Vault is the drawer for credentials, people, policy, spend, and the signed record.",
  },
  {
    date: "2026-08-15",
    title: "Add to Slack — approve without pasting a channel URL",
    tags: ["approvals", "slack", "oauth"],
    body: "Interactive Approve/Deny no longer needs a platform bot token and a pasted archive URL. **Add to Slack** on the Approvals page runs Slack OAuth v2 (`chat:write` + `incoming-webhook`), stores the bot token under the wallet's SEC-1 envelope, and posts the card to the channel picked at install. Incoming webhooks still deep-link only. The env bot token remains a fallback for archive-URL routes. [Notifications](/docs/notifications).",
  },
  {
    date: "2026-08-13",
    title: "Approve or deny in Slack — without opening the dashboard",
    tags: ["approvals", "slack", "notifications"],
    body: "Incoming Slack webhooks still deep-link; they cannot receive button clicks. Interactive **Approve / Deny** is a Slack app: paste a channel archive URL (`https://slack.com/archives/C…`), set `SANCTION_SLACK_SIGNING_SECRET` and `SANCTION_SLACK_BOT_TOKEN`, and the bot posts the card via `chat.postMessage`. The click is HMAC-verified over the raw body and runs the same `resolveApproval` path as the dashboard — grant, audit, actor recorded as `slack:<username>`. The interactive endpoint fails closed if the signing secret is unset. [Notifications](/docs/notifications).",
  },
  {
    date: "2026-08-13",
    title: "One Python import: LiteLLM posts usage to Sanction",
    tags: ["sdk", "python", "litellm"],
    body: "Python agents get a real adapter, not a copy-paste recipe. **`SanctionLiteLLMLogger`** duck-types LiteLLM's `CustomLogger` and posts each successful completion to `POST /tokens`. Wire it with `litellm.callbacks = [SanctionLiteLLMLogger(api_key=...)]`. The package lives at `packages/sanction-python` (unpublished; runtime dep is httpx only — it never imports litellm). This is meter/report after the call. Fail-closed spend is still `/api/gateway/<provider>`. LangChain and CrewAI stay Next. [Adapter guide](/docs/framework-adapters).",
  },
  {
    date: "2026-08-12",
    title: "The agent wallet is a public object",
    tags: ["mcp", "wallet", "a2a", "mandate"],
    body: "The engine was already a wallet; MCP was a client. This ships the public object. **`GET /.well-known/wallet-card.json`** is how other agents discover carry, present, and verify — and that stdio MCP is still cooperative (only the LLM gateway intercepts today). **`POST /v1/mandate/verify`** lets a counterparty check a presented execution JWT with no API key: frozen, revoked, expired, or garbage, each named; invalid is HTTP 200 so agents fail closed on the body. `/exec` mints that mandate. Hosted remote MCP (the broker that intercepts `tools/call`) stays Next. [Guide](/docs/agent-wallet).",
  },
  {
    date: "2026-07-28",
    title: "MCP checks the badge. Sanction decides what the badge opens.",
    tags: ["mcp", "conformance", "observability", "audit"],
    body: "MCP shipped its largest revision since launch today: the protocol core goes stateless, the `initialize` handshake is gone, Roots/Sampling/Logging enter a formal deprecation lifecycle, and authorization gets hardened. If you read \"MCP hardens authorization\" and reached for the alarm — don't. That work is **authentication**: RFC 9207 issuer validation, credentials bound to their issuing server, metadata documents replacing dynamic registration. It proves who is calling. It says nothing about whether this agent may spend $4,000 with an unfamiliar merchant at 2am, under whose budget, or who signs when it crosses the line. The spec is not moving into the policy layer.\n\n`sanction-mcp` is conformant, and the parts that were ours are done. The stateless core is a tailwind — our authorize call was already a self-contained POST, and the escalation loop already threads state the way the revision prescribes, as an explicit `request_id` then a one-use `grant_id` the caller passes back. Zero dependencies on the three deprecated features. Tool schema bodies verified clean under a strict JSON Schema 2020-12 validator. And the deprecation of protocol Logging is now a feature: Sanction reads the revision's reserved **W3C trace context** keys off every tool call and forwards them to the API, so a governed decision correlates with the agent run that requested it — one story across your traces and our audit log. Tracing is diagnostic and never load-bearing; every value is validated against its W3C grammar before it becomes an outbound header, because host input that turns into headers is how you get header injection. All of it is a CI gate, not a claim: `tests/mcpConformance.test.ts` fails the build if the surface drifts. Next, and deliberately not this week: Tasks maps almost exactly onto escalation — a request that pauses for a human and mints a grant on approval *is* a resumable task — and MCP Apps can render the approve/deny card where the human already is. Both need the v2 SDK, which is beta. This package governs real money in other people's stacks; it doesn't take a beta dependency on release week. [Conformance details](/docs/mcp-2026-07-28).",
  },
  {
    date: "2026-07-19",
    title: "Connect a provider once",
    tags: ["providers", "gateway", "vault"],
    body: "Provider API keys stop living in every agent's environment. Connect a provider on the **Providers** page and the key is stored under the wallet's SEC-1 envelope as `provider:&lt;id&gt;`, then injected into that provider's native auth header at the gateway — server-side, never returned to the caller. Agents that bring their own provider auth are untouched. An agent with neither its own auth nor a vaulted key fails closed *before* any upstream call, with a pointer rather than a silent pass-through.",
  },
  {
    date: "2026-07-17",
    title: "A wallet holds people, and a viewer cannot touch anything",
    tags: ["team", "roles", "console"],
    body: "A wallet is no longer one human with one key. **Team membership** gives each person their own identity at their own role — `owner`, `admin`, `viewer` — invited by email and accepted through Better Auth, never through the shared management key. The role floor is structural, not cosmetic: every dashboard mutation action calls `requireSessionRole(\"admin\")`, so a viewer can read the whole console and change none of it. The two read-only policy actions (pack preview, draft simulation) stay open deliberately — simulating a hypothetical policy is visibility, not a mutation. A **wallet switcher** reaches every membership you hold, so owning your own wallet no longer hides the ones you were invited to.",
  },
  {
    date: "2026-07-16",
    title: "The MCP wallet knows which wallet it is",
    tags: ["mcp", "dx"],
    body: "`sanction_wallet_status` used to require `SANCTION_WALLET_ID` in the host config. It now derives the wallet from the agent key that is already authenticating the call, so an MCP host needs one secret instead of two. `SANCTION_WALLET_ID` still works when set.",
  },
  {
    date: "2026-07-14",
    title: "The org owner can decide anywhere in their subtree",
    tags: ["approvals", "governance", "console"],
    body: "An escalation used to be resolvable only by the owner of the exact wallet it belonged to — so a parent-org owner watching a child pool's escalation could see it and not act on it. Resolution now authorizes against the whole subtree (`subtreeWalletIds`), behind the same admin role floor, and runs the identical `resolveApproval` path with the actor recorded. The pool's own owner still resolves in their own inbox. Honest boundary: the subtree *authorization* is asserted by wiring rather than proven by a test that builds a real two-level org — it is listed in `docs/TRACEABILITY.md` Gaps until that test exists.",
  },
  {
    date: "2026-07-12",
    title: "v0.7.0 — adopt first, enforce when the numbers say so",
    version: "0.7.0",
    tags: ["release", "observe", "local", "sdk", "adoption"],
    body: "Where v0.6.0 made governance drop-in and provable, v0.7.0 makes it **adoptable** — you don't have to flip enforcement on to start. **Observe mode** runs the real engine and records exactly what it *would* have done, blocking nothing, so you can point Sanction at a live fleet, watch a week of would-be denials and the dollars behind them, and flip each pool to enforce when the ledger convinces you — the revision chain marking the moment it went live. Around that on-ramp: **Sanction Local's install package** (the no-egress pack + the assessor's self-verifying evidence download) turns the air-gapped runtime into something a regulated shop can actually stand up; the **`@sanction/sdk`** is publish-ready with the escalate→grant loop closed; escalation notices now **land the human on the exact decision**, not a generic inbox; and the first **pay-per-crawl** slice governs what your agents pay the metered web. Adopt quietly, enforce deliberately, govern where the agents already are.",
  },
  {
    date: "2026-07-12",
    title: "See what enforcement would do — before it does anything",
    tags: ["observe", "adoption", "governance", "console"],
    body: "The hardest part of adopting a governance layer is the first `deny` — nobody wants to be the reason a production agent stalled on day one. **Observe mode** removes that risk. Set a pool to `observe` and the identical decision engine runs on every request and persists the truthful would-be outcome — but blocks nothing: responses read approved with the real decision in `would_be`, no approvals page a human, and no counters move (an observed pool can never trip a shared cap for an enforcing sibling). Freeze and no-policy still enforce; everything else just watches. The new **Observe** console page reads those rows back as the flip-to-enforce case — per pool over 7 days, what enforcement *would* have denied or escalated with the dollars behind it and the exact decision codes that would fire, the real ledger with enforcement stood down, never a simulation. Flip a pool observe→enforce in one confirm-gated click; the policy revision chain records precisely when enforcement went live. Watch first, enforce when you're convinced — and org roots now read the whole subtree, so a parent wallet shows every pool's activity, not an empty page.",
  },
  {
    date: "2026-07-11",
    title: "The approval email lands you on the decision, not the inbox",
    tags: ["approvals", "notifications", "ux"],
    body: "When an agent's charge escalates, the notification that finds you — email, Slack, or a signed webhook — now deep-links to *that* pending request, not the generic approvals list. The email's \"Review & decide\" button drops you straight onto the decision waiting on you, so approving is one click from wherever the alert reached you. Small change, real difference when a fleet is escalating in parallel and you're deciding from your phone.",
  },
  {
    date: "2026-07-10",
    title: "The web now charges your agents. Sanction decides what they pay.",
    tags: ["adapters", "x402", "pay-per-crawl", "spend"],
    body: "Cloudflare flipped the switch: any site, dataset, API, or MCP tool behind them can now charge agents per request — a `402` with a `crawler-price` quote, settled over x402, with agent crawlers blocked by default on ad pages from September 15. The protocol's own answer to \"what will my fleet pay?\" is a static max-price header. A cap is not governance. The SDK's new `sanctionedFetch` wraps your crawler's fetch (your Web Bot Auth signing stays yours): a paid page's quote runs through `/authorize` as a real spend decision — merchant = the site, category = content-access — so auto-approve bands, per-domain audit, daily and pooled department budgets, human escalation on unusual prices, and one-call freeze all apply before a cent of payment intent leaves your stack. Approved quotes retry echoing the site's own price verbatim; anything else is a typed planning outcome carrying the request id. Every payment lands in the audit feed tagged `pay-per-crawl` with the URL, so finance can answer \"what did we pay the web last month, by department?\" — the question this era just invented. [Guide](/docs/pay-per-crawl).",
  },
  {
    date: "2026-07-10",
    title: "@sanction/sdk — publish-ready, escalate loop closed",
    tags: ["sdk", "adapters", "release"],
    body: "The TypeScript SDK is ready for npm as **`@sanction/sdk@0.6.0`** (FSL-1.1-MIT, same terms as the server source). Package metadata, LICENSE, build/`prepublishOnly`, and a manual `publish-sdk` workflow mirror the MCP publish path. The escalate→grant loop is complete in the client: `getAuthorization(requestId)` polls an escalated decision for its one-use `grantId`, and `sanctionTool` accepts `grantId` on retry. `npm install @sanction/sdk` once the workflow has run against the `sanction` npm org. Python adapters stay Next.",
  },
  {
    date: "2026-07-10",
    title: "Sanction Local's install package — no-egress pack + assessor download",
    tags: ["local", "packs", "audit"],
    body: "The Local roadmap item was \"runtime to install.\" The install half lands here. A new **`no-egress`** policy pack (`channel: local`) allows only exact on-box tools — `local.ollama`, `local.chroma`, `local.embeddings`, `local.memory` — blocks named cloud egress tools, and escalates or blocks new capability. Every deny still persists as an audit row (the no-egress evidence shape). On the console, the Audit page gains **Signed evidence (JSON)**: the same tamper-evident AUDIT-1 document as `GET /v1/audit/export`, cookie-authed so an operator downloads it for the assessor without curling an `sk_` key. Preview the pack against your last 30 days before applying; verify any export with `POST /v1/audit/verify`. Sanction decides and evidences — the runtime must still refuse egress.",
  },
  {
    date: "2026-07-10",
    title: "v0.6.0 — drop-in governance, provable history",
    version: "0.6.0",
    tags: ["release", "sdk", "audit", "authzen", "console"],
    body: "One day after v0.5.0 closed the surface-parity gap, v0.6.0 ships the two things a governance layer must do to be adopted and to be believed: **drop in without a rewrite**, and **prove its own record**. The SDK's framework adapters put the decision in front of execution — `authorizeTool`, `SanctionMiddleware`, and native Vercel AI SDK tool binding — so the model plans freely but the tool runs behind an approve. The decision history now exports as a **signed, hash-chained document** any auditor verifies self-contained, and the what-if simulator replays your real week **in order**, an early denial freeing budget downstream. Around the core: the AuthZEN PDP hardened (single-use denial tokens, no grant burn in batches, no approval dead loops, per-agent rate limits), capability governance reached the MCP runtime (`sanction_authorize_capability`, sanction-mcp 0.6.0), the org owner's console now sees the whole wallet tree, and the storefront finally names the internal-governance buyer it was built for. Full detail in the entries below.",
  },
  {
    date: "2026-07-10",
    title: "Capabilities ask first from any MCP host — sanction-mcp 0.6.0",
    tags: ["mcp", "capability", "release"],
    body: "Capability governance (CAP-1) reached the runtime where agents actually live. The new `sanction_authorize_capability` MCP tool asks before an agent installs a skill, adds a plugin, or reaches a new API — the same ordered rule ladder, approval inbox, and one-use grants as the REST surface, now from any MCP host. `npx sanction-mcp`; ten tools total.",
  },
  {
    date: "2026-07-10",
    title: "The org owner sees the whole org",
    tags: ["console", "governance", "pools"],
    body: "Budgets already cascaded through the wallet tree; now visibility does too. The **Audit page** reads your entire subtree — every department pool's decisions, token burn, and secret access in one trail, each row carrying its pool name, the per-agent rollup spanning the org. The **Approvals inbox** gains *Waiting in your pools*: escalations pending in the wallets below yours, visible the moment they stall — read-only by design, because each pool's owner decides in their own inbox; the org owner's job is knowing they're waiting, not deciding over their head. A leaf wallet sees exactly what it saw before. This is the internal-governance shape made whole: the CFO who set the department budgets can now watch the same tree enforce them.",
  },
  {
    date: "2026-07-09",
    title: "The PDP grows armor — AuthZEN hardening sprint 2",
    tags: ["authzen", "security", "hardening"],
    body: "Five deeper findings from the AuthZEN code review, closed. **Binding tokens are now single-use**: every requestable denial carries a jti that's consumed atomically with the escalation it opens — replay the same denial under a fresh idempotency key and you get a problem+json refusal, not a second approval (honest retries still replay safely; they're checked first). **Batch requests pre-validate every item** before anything evaluates, so a malformed sibling can no longer burn a grant redemption into a 400 it didn't cause. **Timeout-approvals mint a real grant** (`issuedBy: policy_timeout`) — an AARP poller now receives something redeemable instead of an approved-with-nothing dead loop. **All four AuthZEN endpoints rate-limit per agent** with `Retry-After` (the 50-item batch amplifies, so it gets the tighter window). And an explicit empty batch returns empty, not a surprise default-tuple evaluation. Fourteen new tests pin it all.",
  },
  {
    date: "2026-07-09",
    title: "What-if, replayed in order",
    tags: ["simulation", "policy", "evidence"],
    body: "The retro-simulation could already tell you which of last week's decisions a candidate policy would flip — but it held budget counters constant, so it couldn't model the knock-on: a policy that denies an early charge *frees that budget* for the request that came after. Now it can. `POST /v1/policy/simulate` takes `mode: \"sequential\"` — it replays the window in chronological order, threading each agent's approved spend forward (daily and monthly counters reset at the UTC boundaries), so a would-denial no longer counts against the requests that follow it. The default stays `as_recorded` (each decision replays with the budget it actually saw); `sequential` shows the week as it *would have lived* under the new policy. Same read-only honesty envelope — nothing persisted, debited, or escalated — and the response says which mode ran and that subtree/pool caps aren't threaded yet.",
  },
  {
    date: "2026-07-09",
    title: "The tool runs behind the decision — framework adapters land in the SDK",
    tags: ["sdk", "adapters", "integrations"],
    body: "The TypeScript SDK (in-repo; publishing is next) grew the adapter layer that puts Sanction's tool gate *in front of* execution instead of beside it in a log. `authorizeTool` wraps any \"run this tool\" thunk: approved → run; escalated → wait for the one-use grant; denied → `SanctionToolBlocked` with the machine code and request id, so a denial is a normal planning outcome, not a crash. `SanctionMiddleware` does the same as a wrap-everything layer, and `sanctionTool` binds it natively to Vercel AI SDK tools — the model can *plan* whatever it likes, but the tool only executes behind an approve. The adapters are framework-agnostic on purpose (they take a client and a thunk); LangChain, CrewAI, and LiteLLM bindings ride the same core next, recipes already in the [adapter guide](/docs/framework-adapters).",
  },
  {
    date: "2026-07-09",
    title: "v0.5.0 — one engine, every surface: AuthZEN + MCP reach parity",
    version: "0.5.0",
    tags: ["authzen", "mcp", "governance", "release"],
    body: "The guarantee Sanction sells — same request, same policy, same state, same decision — now holds *across surfaces*, not just on `/authorize`. The AuthZEN PDP and the MCP tools were built earlier and had quietly fallen behind the native path as new controls landed; this release closes the gap. A **frozen wallet** now denies on the AuthZEN evaluation *and* on grant redemption, exactly as every native route does — no spending through the one-control stop. **Cost-per-outcome ceilings** are enforced on the PDP too, so a spec-conformant enforcement point can't keep buying through a throttled channel. **Token budgets** — the seat's monthly line and the pooled per-department daily cap, not just the daily — are enforced when usage is logged via `/tokens` or MCP, closing a path that drained caps it didn't check. On the MCP side, escalations are no longer a dead end: a new `sanction_check_authorization` tool polls a pending approval for its one-use grant, and config or freeze failures surface their real cause instead of a generic denial. Access-request submissions now require an idempotency key so one approval can't be replayed into many. A cross-surface parity test suite pins it all so the surfaces can't drift again.",
  },
  {
    date: "2026-07-07",
    title: "sanction-mcp 0.4.0 — outcomes from any MCP host",
    version: "0.4.0",
    tags: ["mcp", "outcomes", "release"],
    body: "The MCP server learned to report results, not just ask permission. `sanction_log_outcome` records a confirmed business outcome — an enrollment, a booking, a signed engagement — from whatever MCP host your agent runs in, with `dedupe_key` idempotency so a retried tool call never double-counts. That closes the loop for cost-per-outcome governance without a single custom integration: the same agent that asks `sanction_authorize` before spending now attests what the spend produced. `npx sanction-mcp` as always; eight tools total.",
  },
  {
    date: "2026-07-07",
    title: "Spend answers to outcomes — ceilings, freeze, reallocation",
    tags: ["outcomes", "governance", "freeze", "budgets"],
    body: "A budget says what an agent *may* spend. An outcome says what the spend *was for*. Now Sanction governs on the ratio. Your systems attest results (`POST /v1/outcomes` — an enrollment, a booking; idempotent via `dedupe_key`, Sanction never invents them), and a wallet with a `cost_per_outcome` ceiling **escalates every further charge** once its windowed cost-per-outcome would cross the line — never denies, the channel just stops spending silently and starts asking a human. A cold-start guard keeps small samples ungoverned until there's enough signal. Around it, the two controls a CFO actually reaches for: **wallet freeze** — one call pauses a wallet and its entire subtree across every surface (spend, tools, provisioning, credentials, the gateway), deleting nothing, and unfreeze resumes where the fleet stopped — and **budget reallocation**, which moves cap between sibling pools atomically, refuses to overdraw, and leaves a revision trail plus an audit row. The dashboard's new **Outcomes** page reads it all back: cost per outcome per pool against its ceiling, with the engine's own status semantics — frozen, cold start, throttled, or earning its cost.",
  },
  {
    date: "2026-07-06",
    title: "Sanction Local's runtime went air-gapped",
    tags: ["local", "airgap", "audit"],
    body: "The reference client ([AIIA](https://github.com/ericlovo/AIIA), the agent runtime we dogfood Sanction with) now has a real air-gap mode: one flag (`AIIA_AIRGAP=1`) and inference, embeddings, retrieval, and memory all stay on the box. Every cloud egress point — LLM providers, transcription, notifications, TTS, web fetch — is denied **fail-closed**, and each denied attempt is reported to Sanction, where it persists as an audit row. That's the Sanction Local claim made mechanical: *data never leaves the building* isn't a promise, it's a deny-list plus an export your assessor can read. The runbook ships with it — probe script, health readout of every governed egress point, and the network-watch commands to verify silence on the wire yourself.",
  },
  {
    date: "2026-07-06",
    title: "Denials are now evidence",
    tags: ["audit", "authorization", "evidence"],
    body: "A denied tool authorization used to be decision-only — correct, deterministic, and gone. Now every deny on `/v1/authorize/tool` persists as an audit row carrying the policy revision it ran under and the exact context the engine evaluated, so it replays like every other decision. Allows stay decision-only (tools fire at high frequency; deterministic decisions replay for free) — but a deny is an anomaly, and on a no-egress policy it's the whole point: the row *is* the proof the attempt was stopped. Denied rows surface in the audit feed and the CSV export with everything else.",
  },
  {
    date: "2026-07-06",
    title: "Perplexity behind the gateway",
    tags: ["gateway", "providers", "metering"],
    body: "The LLM gateway now meters Perplexity. Point any OpenAI-compatible client at `/api/gateway/perplexity` with your `x-sanction-key` and every sonar call — search, reasoning, deep research — lands in the same token budget, spend caps, and audit trail as your Anthropic, OpenAI, and Gemini traffic. Streaming metered in-flight, fail-closed like the rest: if usage can't be metered, the response is withheld, not given away free.",
  },
  {
    date: "2026-07-06",
    title: "The console catches up to the API",
    tags: ["console", "onboarding", "auth"],
    body: "Everything the API could do that the console couldn't: closed. The full policy editor is on the dashboard — every field, packs with a one-click picker, and simulation preview inline so you see which of last month's calls would flip *before* you save. The audit & reporting page brings the decision feed and CSV export to the browser. Onboarding got a guidance layer with one-click MCP installs for Claude Code and Cursor. And Sign in with Apple joins Google and GitHub. You click what you used to curl.",
  },
  {
    date: "2026-07-05",
    title: "Policy packs — start from a policy that fits, with proof",
    tags: ["policy", "packs", "simulation"],
    body: "A blank policy form asks you to invent numbers. Packs start you from a position: **Metering first** (watch, don't block), **Startup defaults** (a ceiling, not a committee), **Team workspace** (departmental budgets, escalation where it matters), **Compliance baseline** (fail closed — everything asks). `GET /v1/policy/packs` lists them; one call applies one — through the same revision-writing path as every policy edit, so the evidentiary chain doesn't care whether you typed the numbers or picked a pack. And because simulation shipped first, every pack comes with proof instead of promises: `POST /v1/policy/packs/{id}/preview` replays your last 30 days under the pack and shows exactly which calls would have flipped — before you commit.",
  },
  {
    date: "2026-07-05",
    title: "The architecture, taught",
    tags: ["docs", "architecture"],
    body: "The docs taught integration before they taught the mental model. Fixed, in three surfaces. [How Sanction works](/architecture): the whole system in one diagram — identity stays upstream, every action passes through one atomic evaluation, three outcomes, execution wherever the agent runs. [Why Sanction](/why): the six claims underneath everything — identity isn't authorization, prompts aren't policy, observability isn't enforcement, approval is not execution, evidence requires replay, governance should travel with the agent. And a [Concepts library](/docs) — Authorization, Evidence & replay, Capability governance — so the model comes before the endpoints. Read those once and every API makes sense.",
  },
  {
    date: "2026-07-05",
    title: "What if? — test a policy against last week before you set it",
    tags: ["policy", "evidence", "simulation"],
    body: "Editing a budget used to be a guess: set $500, wait a week, see what breaks. Now you ask first. `POST /v1/policy/simulate` takes a candidate policy — any subset of the normal policy fields, in dollars — and replays your real decision history under it: *under a $500 daily budget, 14 of last week's 212 approvals would have been denied, $1,840 of spend would not have cleared, and these are the exact fourteen.* Every stored decision already carries the exact context the engine evaluated (that's the evidence layer), and the rules are pure, so the simulation is the same code path that made the original calls — not an estimate. The response is honest about its envelope: counters are held as recorded (an early simulated denial doesn't free up budget for a later request — yet), and anything it can't simulate is counted and named, never guessed.",
  },
  {
    date: "2026-07-05",
    title: "The Monday-morning digest",
    tags: ["reporting", "notifications"],
    body: "The week now reports itself. Subscribe a notification route to `report.weekly_digest` (one checkbox on the dashboard, or the `events` array on `POST /v1/webhooks`) and every Monday your Slack gets last week in one card: spend and token cost with week-over-week deltas, approved / denied / escalated counts, secret accesses, and the busiest agent. Machine endpoints get the same rollup as signed JSON. It's opt-in — nothing changes for existing routes unless they subscribed to everything — and a quiet week still reports: all zeros is information too.",
  },
  {
    date: "2026-07-05",
    title: "Reporting that looks both ways",
    tags: ["reporting", "projections", "budgets"],
    body: "Reporting used to answer one day at a time, looking backward. Now it spans periods and looks ahead. `GET /v1/reporting/summary` takes any range up to 92 days and returns totals, day-by-day buckets, and per-agent breakdowns — this week vs last week is two calls. `GET /v1/wallets/stats` now projects: today and this month each carry their budget, the linear pace projection, and an exhaustion forecast (\"at this pace, the month's budget runs out on the 23rd\"). The early-morning and early-month guards keep one 6 a.m. purchase from projecting nonsense. And `GET /v1/audit-events?format=csv` hands finance the whole feed, spreadsheet-ready. Scheduled digests — the Monday-morning summary in your Slack — are next.",
  },
  {
    date: "2026-07-05",
    title: "Capability governance — new powers ask first",
    tags: ["authorization", "capabilities", "skills"],
    body: "An agent that installs a skill, adds a plugin, or reaches a new API has changed what it can do. That change is now a governed action like spending money. One ordered rule list on the wallet policy, with namespaced patterns: block `skill:install:crypto-*`, escalate `skill:install:*`, allow `api:github.com/*`. `POST /v1/authorize/capability` answers allow, deny, or escalate; escalations land in the same approval inbox, approval mints the same one-use grant, and every escalation carries replayable evidence. The AuthZEN wire speaks it too: `resource.type: \"capability\"`, with the AARP appeal offer on escalations. Skills are how agents grow; now growing is governed.",
  },
  {
    date: "2026-07-04",
    title: "Denials that answer back",
    tags: ["authorization", "developer-experience", "evidence"],
    body: `A 403 is a dead end. A Sanction denial now answers the four questions an agent actually has:

- **What happened?** The machine code, as always: \`DAILY_BUDGET_EXCEEDED\`.
- **Why?** A \`limit\` block with the fired rule's live values: limit $200, used $184.20, remaining $15.80, you asked for $42.
- **What changes the answer?** \`resets_at\` tells you when the clock helps. And hard budget denials now carry the same signed \`access_request\` offer as escalations — on the native API and the AuthZEN wire both — so the agent can appeal to a human instead of waiting for midnight.
- **Where is the evidence?** \`links.record\` and \`links.evidence\` point at the decision and its replay.

The numbers come from the decision's own stored evidence, so an idempotent replay answers identically without re-reading budget state. An appealed denial lands in the same inbox as every escalation; approving mints the same one-use grant.`,
  },
  {
    date: "2026-07-04",
    title: "Decisions you can replay",
    tags: ["evidence", "policy", "audit"],
    body: `Audit tells you what happened. Evidence proves the engine decided correctly under the policy that existed then. Those are different problems, and today Sanction solves the second one:

- **Every policy edit is now an immutable revision.** Change a budget, a threshold, a tool list — the previous state is snapshotted forever, and the policy's revision number ticks up. There is no code path that mutates a policy without writing the record.
- **Every decision records what it saw.** The revision in force, and the exact context the engine evaluated — the amount, the budget state read under the lock, the lists, the thresholds.
- **\`GET /v1/authorize/{id}/evidence\`** returns all of it, plus a live replay: the same pure rules re-run over the stored context, right now, with a \`matches\` flag proving the record still reproduces the decision.

This is the determinism principle doing real work: same request, same policy revision, same state snapshot, same decision — so replay is one call to a pure function, not a reconstruction project. Existing policies were backfilled as revision 1; hash-chained exports stay on the roadmap as the next rung.`,
  },
  {
    date: "2026-07-04",
    title: "The approval loop speaks AuthZEN too — AARP, same day",
    tags: ["authorization", "standards", "authzen", "approvals"],
    body: `This morning Sanction learned to answer the AuthZEN evaluation wire. Tonight the part that makes Sanction *Sanction* — deny is easy, escalate is the product — rides the standard too, via the draft [Access Request and Approval Profile](https://openid.github.io/authzen/authzen-access-request-approval-profile-1_0.html):

- **Requestable denials.** A would-escalate evaluation now returns \`context.access_request\`: where to open the approval, and a signed \`binding_token\` proving the denial happened here.
- **\`POST /access/v1/access-request\`** turns that denial into a real escalation — the owner's inbox, email, Slack, webhooks, all of it. You get an AARP task handle back.
- **Poll the task**, and approval carries the profile's artifact: \`approval.id\` is the one-use grant, \`approved_until\` its expiry.
- **Redeem by re-evaluating** with \`context.approval\` — the grant is consumed atomically, one use, exactly the native semantics. A replay denies with \`aarp_reason: "approval_expired"\` and \`next_action: "request"\` so the agent replans instead of retrying forever.
- **\`GET /.well-known/authzen-configuration\`** advertises the endpoints and the access-request capability, so a PEP given only the hostname finds everything.

The profile is draft 1; we implemented the loop and skipped the periphery (callbacks — use notification routes; catalogs and form schemas) while it stabilizes. The loop itself has been in production here since before the profile named it.`,
  },
  {
    date: "2026-07-04",
    title: "Sanction speaks AuthZEN — a standards-native PDP",
    tags: ["authorization", "standards", "authzen"],
    body: `Sanction now answers the [OpenID AuthZEN Authorization API 1.0](https://openid.net/specs/authorization-api-1_0.html) — the approved standard for how an enforcement point asks a decision point "may this happen?". Any AuthZEN-capable gateway or framework can point at Sanction as its PDP with zero Sanction-specific code:

- **\`POST /access/v1/evaluation\`** — the standard subject/action/resource tuple in, \`{ "decision": true }\` out. \`resource.type\` selects the ladder: \`tool\` runs the block/allow/escalate lists, \`spend\` and \`provision\` run the dollar ladders against live budget state (daily, monthly, per-transaction, cascading subtree caps).
- **\`POST /access/v1/evaluations\`** — the batch form, with all three spec semantics: \`execute_all\`, \`deny_on_first_deny\`, \`permit_on_first_permit\`.
- **Denials explain themselves.** A deny is a spec-correct \`decision: false\`, and \`context\` carries Sanction's stable machine code and remediation — \`TOOL_BLOCKED\`, \`ESCALATION_REQUIRED\`, \`DAILY_BUDGET_EXCEEDED\` — so agents replan instead of guessing.
- **Decision-only, fail-closed.** Evaluation never debits a budget or opens an approval (the \`?simulate=true\` contract); a would-escalate answer tells the PEP exactly which Sanction endpoint opens the real approval and mints the one-use grant. The subject binds to the authenticated agent's key — asking about anyone else fails closed.

The AuthZEN access-request-and-approval profile (AARP) — the standards path for Sanction's escalate → approve → grant loop — is next.`,
  },
  {
    date: "2026-07-04",
    title: "Approvals that find you — Slack, natively",
    tags: ["approvals", "notifications", "slack"],
    body: `Paste a Slack incoming-webhook URL into notification routes and escalations arrive as readable messages, not raw JSON:

- **Approvals** land as "*tenet* needs approval for *$60.00* — Vendor" with a **Review in Sanction** button.
- **Budget warnings** read "*tenet* has used *84%* of its daily spend" — same 80% line as the dashboard meters and emails.
- **Resolutions and exhaustions** report themselves too. Machine consumers are untouched: non-Slack endpoints keep the HMAC-signed raw payload.

No Slack app to install, no OAuth — the incoming-webhook URL is the whole setup, and Sanction detects it automatically.`,
  },
  {
    date: "2026-07-03",
    title: "Seat wallets, slice 1 — seats you can hand around",
    tags: ["seats", "agents", "management"],
    body: `An agent is now a **seat**: a keyed identity with budgets you can hand to whoever holds it.

- **Contractor auto-shutoff** — set \`expires_at\` on any agent and its key fails closed past that instant, on the data plane and the LLM gateway both. No deactivation step to forget.
- **Holders** — every seat can carry the name of the human holding it, for the audit trail and the dashboard. Rotating a key accepts a new \`holder\` in the same motion: the person changes, the seat's history, budgets, and clearance stay.
- **Batch seats** — \`POST /v1/agents/batch\` stamps one template across up to 50 seats in one call: "five engineering seats, $20/day each, clearance 2, expiring end of quarter." Each key is shown once; only hashes are stored.

Slice 2 (seat-history semantics on reassignment, per-provider budgets within a seat) is being shaped with our design partner. Roadmap: seat wallets stays in **Now** until the full story ships.`,
  },
  {
    date: "2026-07-03",
    title: "Tool escalations reach the inbox — govern any action closes the loop",
    tags: ["authorization", "tools", "grants"],
    body: `Tool governance was decision-only: an escalated tool call answered \`escalated\` and then evaporated. Now it completes the same loop as spend and provision:

- **Escalations persist** — an escalated \`POST /v1/authorize/tool\` writes an audit row and lands in the owner's approval inbox alongside spend and provision requests, with webhook + email notification.
- **Approval mints a one-use tool grant** — redeem it by retrying the same tool (and server) with \`grant_id\`, or poll \`/v1/authorize/{id}\`. Consumption is atomic and one-use; a mismatched tool gets \`GRANT_MISMATCH\`, a replayed grant gets \`GRANT_ALREADY_USED\`.
- **Idempotency-Key on tool calls** — replaying the key returns the escalation's current state, including the terminal decision once the owner resolves it, so a re-POST doubles as a status check.
- **sanction-mcp** \`sanction_authorize_tool\` gains \`grant_id\`, and \`/api/openapi.json\` now documents the endpoint.

Proven end-to-end against real Postgres: escalate → inbox approval → grant minted → redeem on retry → second redemption refused. The full trace is in [docs/TRACEABILITY.md](https://github.com/ericlovold/sanction/blob/main/docs/TRACEABILITY.md).`,
  },
  {
    date: "2026-07-03",
    title: "The audit plane arrives — unified feed, daily summary, monthly caps, and a TypeScript SDK",
    tags: ["audit", "budgets", "sdk", "dashboard"],
    body: `Yesterday the authorization plane grew muscles; today it grew a memory and a voice:

- **Unified audit feed** — \`GET /v1/audit-events\` merges every spend decision, token log, and credential injection into one time-sorted feed with type filters and cursor pagination. The "what did my agents do?" endpoint.
- **Daily summary** — \`GET /v1/reporting/daily-summary\`: one call returns the day's spend, decision counts, token cost, secret accesses, and the five most expensive tasks. The screen you check before coffee.
- **Monthly spend caps** — policies can now set an opt-in \`monthly_spend_budget_usd\` alongside the daily cap, enforced atomically on **both** spend and provision (a provision is spend — no side doors). New \`MONTHLY_BUDGET_EXCEEDED\` decision code with a remediation hint.
- **@sanction/sdk** — a zero-dependency TypeScript SDK for both planes: \`SanctionClient\` (authorize, log tokens, scoped credential injection) and \`SanctionAdminClient\` (wallets, agents, policy). A \`denied\` decision is *returned, not thrown* — agents branch and replan.
- **Runnable starter kit** — \`examples/nightly-coding-agent\` demonstrates the whole governed-autonomy loop offline against a deterministic mock, plus copyable policy blueprints for coding and research agents.
- **Console shell** — the dashboard is now one console: a persistent sidebar with a live pending-approvals badge across Overview, Agents, Pools, Spend, Approvals, and Grants.
- **Red-team CI gate** — five adversarial guardrail probes (over-limit spend, blocked category, over-clearance credential, out-of-scope injection, exec-budget breach) now run on every push. The suite passing *is* the "5/5 guardrails held" scorecard.

Next on the [roadmap](/roadmap): Sanction Local, and a local-first SDK fallback for when the network isn't there.`,
  },
  {
    date: "2026-07-02",
    title: "Provision authorization, no-surprises alerts, DB-level tenant isolation — and sanction-mcp 0.3.0",
    version: "v0.3.0",
    tags: ["release", "security", "authorization"],
    body: `The biggest shipping day since going public — the authorization plane grew three new muscles:

- **Provision authorization** — govern resource provisioning as one native call: \`POST /v1/authorize/provision\` takes resource + line item + quantity + dollars, runs the same policy ladder and daily budget as spend, and adds resource allow/block/escalate lists. Escalations mint one-use grants; retry with the grant to proceed.
- **No-surprises budget alerts** — a new \`budget.threshold\` webhook + heads-up email fires exactly once when a charge crosses 80% of any daily budget or pool cap — *before* anything is denied. Dashboards now project the burn: "on pace for $86 today · cap hit ~4:12 PM."
- **Budget pools + allocation** — delegated pools across your account tree, with allocation strategies to rebalance a parent cap across child pools from the dashboard.
- **Postgres row-level security** — the credential vault and clearance tables are now tenant-isolated *at the database level*, fail-closed, on top of the KMS envelope encryption already at rest. A SQL bug can't read another tenant's rows; a DB dump can't be decrypted.
- **sanction-mcp 0.3.0** ([npm](https://www.npmjs.com/package/sanction-mcp)) — the MCP server catches up to all of it: a new \`sanction_authorize_provision\` tool, \`grant_id\` retries on authorize, and hardened transport (network failures now degrade to a clear deny, never an ambiguous error).

The [roadmap](/roadmap) moved with it: approval→grants, provision, pools, and threshold alerts are all *Now*; next up — Sanction Local and the agent-platform starter kit.`,
  },
  {
    date: "2026-07-01",
    title: "Human approvals now issue grants",
    tags: ["approvals", "wallets"],
    body: `Sanction's approval loop now has a durable authorization record:

- **Generic approvals** — spend escalations now land as \`PendingApproval\` rows that can also support tool and credential workflows.
- **Grants ledger** — owner approval issues a short-lived \`Grant\` with provenance: who approved it, what agent received it, what resource it covers, and why.
- **Opt-in subtree caps** — parent wallets can set \`subtree_daily_cap_usd\` to enforce a tree-wide daily spend cap across descendants. Leaving it null keeps subtree enforcement disabled while spend rollups remain visible.`,
  },
  {
    date: "2026-06-29",
    title: "v0.2.0 — framework guides, public roadmap, clearer positioning",
    version: "v0.2.0",
    tags: ["release"],
    body: `Our first feature release since going public:

- **Framework guides** — drop Sanction into your agent in minutes: [Quickstart](/docs/quickstart), [Vercel AI SDK](/docs/ai-sdk), [LangChain](/docs/langchain), [CrewAI](/docs/crewai).
- **Public roadmap + changelog + idea board** — [tell us what to build next](/roadmap) and vote on it.
- **Account tree** — govern many agents under one master account, with per-tenant budgets and subtree spend rollup.
- **Clearer positioning** — Sanction is the authorization layer for AI agents, with an honest integrations story.`,
  },
  {
    date: "2026-06-28",
    title: "Building Sanction in the open",
    tags: ["product"],
    body: `We're now shipping our roadmap and release notes in public. Every
product update lands here, and you can [tell us what to build next](/roadmap) —
submit ideas, vote, and watch them move from *under consideration* to *shipped*.

Subscribe below and we'll send updates as they ship. No spam.`,
  },
  {
    date: "2026-06-25",
    title: "Account tree — govern a fleet under one master account",
    tags: ["wallets", "platform"],
    body: `Wallets can now nest into an org → tenant → sub-tenant hierarchy.
Provision one agent per tenant, set per-tenant budgets, and roll spend up the
tree for chargeback — all from a single account.`,
  },
  {
    date: "2026-06-20",
    title: "Gateway metering across providers + escalation timeouts",
    tags: ["gateway", "policy"],
    body: `Route Anthropic, OpenAI, and Gemini through one gateway and one key —
every token metered and capped in one place. Plus: an escalated request that no
human resolves now settles to a fail-closed fallback, so a polling agent never
deadlocks.`,
  },
  {
    date: "2026-06-15",
    title: "Authenticated management plane + atomic spend",
    version: "Security gate · PR #1",
    tags: ["security"],
    body: `Closed a credential-disclosure path: the management plane now requires
an owner key on every call. Spend authorization is atomic and idempotent — a
retry can't double-spend, and two concurrent requests can't both slip past the
daily cap.`,
  },
]
