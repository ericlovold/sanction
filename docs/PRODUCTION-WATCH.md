# Production watch

> Operating manual for `.github/workflows/production-watch.yml`: what it
> checks, what it writes to production, how to set it up, and what to do when
> it posts to Slack.

## What it checks

| Job | When | Checks |
|---|---|---|
| **Deploy reached production** | every push to `main` | GitHub has a `Production` deployment of that commit with a `success` status within 15 minutes. Vercel writes it when the build finishes. |
| **Trust-path probe**, core | minutes 7 and 37 of every hour | An unknown agent key is refused (401). A $0.01 spend is approved. A $5 spend is denied with `PER_TXN_LIMIT`. The gateway authenticates the seat and fails closed with `PROVIDER_NOT_CONNECTED`, before any provider call. |
| **Trust-path probe**, full | 01:22, 07:22, 13:22, 19:22 UTC, and after every successful deploy | Core, plus: a $0.25 spend escalates with `ESCALATION_REQUIRED`, the owner approves it and gets a grant, the agent redeems the grant, and the same grant is refused a second time (`GRANT_ALREADY_USED`). |
| **Alert Slack** | either job failed | Posts what failed, the commit, and a link to the run. |

A failed probe is retried once after 60 seconds; the alert goes out only if
the retry fails too. The probe never calls a model provider, so it never
spends provider money and never proves that a real call is metered.

GitHub starts scheduled runs late. Expect a core run roughly every half hour,
not on the minute.

## What it writes to production

All of it lands in one wallet, `Demo — Production watch probe`, on one agent,
`production-watch-probe`. Admin metrics already exclude `Demo — …` wallets
from "real" counts. Every decision row carries merchant
`sanction-production-watch`, category `synthetic`, the tag
`synthetic: production-watch`, and the GitHub run id in its description.

| Mode | Rows per run | Recorded spend | Email |
|---|---|---|---|
| core | 2 decisions | $0.01 | none |
| full | 3 decisions, 1 approval, 1 grant | $0.26 | 1 escalation email to the probe wallet's owner |

The escalation email is the product working as designed: every escalation
emails the wallet owner, and there is no switch for it. Give the probe wallet
an owner address you can filter.

## Setup (once)

1. Create a Slack incoming webhook for the alert channel and store it:
   `gh secret set WATCH_SLACK_WEBHOOK_URL`
2. Create the probe wallet through the public API. This is the only step that
   creates anything in production: one wallet, one agent, one policy revision.

   ```bash
   WATCH_BASE_URL=https://getsanction.com WATCH_OWNER_EMAIL=<an address you can filter> \
     node scripts/watch/probe.mjs setup
   gh secret set WATCH_PROBE_JSON < scripts/watch/.keys.json
   rm scripts/watch/.keys.json
   ```

   The key file is gitignored and written owner-only. It holds the probe
   wallet's id, its management key, and its agent key, and nothing else.
3. Prove the alert: **Actions → Production Watch → Run workflow**, tick
   `force_failure`. The run fails without sending a request to production and
   the drill message arrives in Slack. This needs only the webhook secret.
4. Run it once for real: **Run workflow**, mode `full`, `force_failure` off.

The optional repository variable `WATCH_BASE_URL` points the probe at another
origin. Unset, it probes `https://getsanction.com`.

## When it posts

- **Deploy check failed.** Production may be behind `main`. Open Vercel: was
  there a build for the commit, and did it fail? Redeploy or revert the same
  day.
- **`no response (...)` on every check.** Production did not answer. Check
  Vercel and Neon status before the code.
- **One check failed.** The line names the check, what came back, and what was
  expected. `DAILY_BUDGET_EXCEEDED` on the small spend means the probe wallet
  ran out of its $20 daily budget (many manual runs), not that production
  broke.
- **`The probe is not configured`.** `WATCH_PROBE_JSON` is missing or
  malformed.
- **Wrong decisions on the spends only.** Someone edited the probe wallet's
  policy. `node scripts/watch/probe.mjs setup` with the key file in place
  re-applies it.

If the alert itself cannot be delivered, the run stays red and GitHub's
failure email is the fallback.

## Limits

- It cannot report that it is not running. A disabled workflow, a GitHub
  outage, or GitHub pausing schedules on an inactive repository is silent.
- It probes one path per decision. A bug in tool, capability, or provision
  authorization, or in the dashboard, does not trip it.
- The deploy check trusts the status Vercel reports to GitHub. It does not
  load the site and compare the commit.

## Local run

```bash
WATCH_BASE_URL=http://localhost:3000 WATCH_OWNER_EMAIL=probe@example.com \
  WATCH_KEYS_FILE=/tmp/watch-keys.json node scripts/watch/probe.mjs setup
WATCH_BASE_URL=http://localhost:3000 WATCH_KEYS_FILE=/tmp/watch-keys.json \
  node scripts/watch/probe.mjs run --mode full
```
