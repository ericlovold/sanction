import { revokeActiveExecutionTokens } from "./executionTokens"
import type { Prisma } from "./generated/prisma/client"
import { withTenant } from "./rls"

type Actor = { source: "dashboard_user"; actorUserId: string }
  | { source: "dashboard_key" | "api_key"; actorUserId?: never }

// Call only after the wallet-scoped Agent update matched one row, while that
// transaction holds the row lock. Repeated commands can sweep newly issued
// tokens too. Each receipt describes the command, not a state transition.
export async function recordAgentControl(
  tx: Prisma.TransactionClient,
  walletId: string,
  agentId: string,
  active: boolean,
  actor: Actor,
) {
  const tokensRevoked = active ? 0 : (await revokeActiveExecutionTokens({ walletId, agentId }, tx)).count
  await tx.agentControlReceipt.create({
    data: { walletId, agentId, active, tokensRevoked, source: actor.source, actorUserId: actor.actorUserId ?? null },
    select: { id: true },
  })
}

export function recentAgentControls(walletId: string, agentId: string) {
  return withTenant(walletId, async tx => {
    // Vercel previews share the pre-deploy schema. Only the read is optional.
    if (process.env.VERCEL_ENV === "preview") {
      const [schema] = await tx.$queryRaw<{ ready: boolean }[]>`
        SELECT to_regclass('"AgentControlReceipt"') IS NOT NULL AS ready
      `
      if (!schema.ready) return []
    }
    return tx.agentControlReceipt.findMany({
      where: { walletId, agentId },
      orderBy: { ordinal: "desc" },
      take: 10,
      select: { id: true, recordedAt: true, active: true, source: true, actorUserId: true, tokensRevoked: true },
    })
  })
}
