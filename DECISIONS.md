# Decisions

## 2026-12-07: See it, then govern it

Eric chose option C, "see it, then govern it": first make agent spend and actions visible, then add governance and approvals on top. Tool billing already works that way. Every live connector is read-only. Sanction can show spend and raise alerts. It cannot stop spend inside the connected tool.

Live API connections on `/dashboard/ai-spend`: Cursor Admin API (team usage events; Enterprise-only, Cursor refuses the call on other plans), Claude Console organization Admin API (usage and cost analytics for the Claude API route), and OpenAI organization Admin API (hourly completion tokens and daily billed cost). Each has a working connect form on that page.

Live CSV import, linked from Tool billing but stored apart from those charts: Cursor unified usage export at `/dashboard/usage/cursor`, and Grok Bot unified usage export at `/dashboard/usage/grok-bot`.

Not built yet (labeled "Not yet" on the page, not preview): Claude Enterprise analytics keys, Claude Team spend-report upload, and Claude Code on Pro or Max through Anthropic reporting. The OpenAI connector does not cover ChatGPT Team, Business, or Enterprise seats. The Cursor connector does not cover individual (non-team) accounts. Claude Code and Codex client sessions live on `/dashboard/usage` as observation-only reporting, not as Tool billing connectors.
