// What the dashboard says about the Claude Code plugin. The plugin itself is
// the source of truth: tests/claude-code-seat-page.test.tsx fails if the gated
// list here drifts from `gatedPrefixes` in claude-plugin/hooks/claude-hook.mjs.

export const CLAUDE_CODE_GATED = [
  "git push", "npm publish", "gh pr merge", "rm -rf",
  "terraform apply", "terraform destroy", "kubectl delete",
] as const

export const CLAUDE_CODE_INSTALL = [
  "claude plugin marketplace add ericlovold/sanction",
  "claude plugin install sanction@sanction",
] as const

export const CLAUDE_CODE_CONFIGURE_CHECK = "claude plugin configure sanction@sanction"

// The optional gateway step. tests/claude-code-seat-page.test.tsx fails if
// these drift from what `npx sanction-mcp init --gateway` writes (lib/mcpInit.ts).
export const CLAUDE_CODE_KEYCHAIN_STORE = 'security add-generic-password -U -s sanction-seat-key -a "$USER" -w'
// Both outrank apiKeyHelper in Claude Code, so a set one is sent instead of the seat key.
export const CLAUDE_CODE_UNSET_OVERRIDES = "unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN"
export const CLAUDE_CODE_GATEWAY_SETTINGS = JSON.stringify({
  env: { ANTHROPIC_BASE_URL: "https://getsanction.com/api/gateway/anthropic" },
  apiKeyHelper: "security find-generic-password -s sanction-seat-key -w",
})
