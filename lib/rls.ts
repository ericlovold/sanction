/**
 * SEC-3: Postgres Row-Level Security (RLS) tenant scoping.
 *
 * `withTenant(walletId, fn)` opens a transaction, sets the transaction-local
 * `app.wallet_ids` GUC that the RLS policies key on, then runs `fn` against the
 * scoped transaction client. Any query `fn` makes against an RLS-protected table
 * (CredentialVault, AgentClearance, SlackInstall, ExecutionToken,
 * CredentialInjection, AgentControlReceipt, ProviderCallLink, and
 * ProviderAcknowledgement) can ONLY see or write rows for
 * `walletId`, even if the query forgets its `where` clause. This is the
 * DB-level backstop beneath the app-layer `walletId` filtering.
 *
 * IMPORTANT — the app's DB role MUST have neither SUPERUSER nor BYPASSRLS for
 * RLS to take effect (Neon's default owner has BYPASSRLS — see docs/SECURITY.md).
 * Postgres bypasses RLS for those roles, and for a table's owner unless the table
 * is set to FORCE ROW LEVEL SECURITY (the migrations set FORCE; this does not override BYPASSRLS). Never
 * run the app as a superuser; tests verify isolation against a non-superuser role.
 */

import { db } from "./db"
import type { Prisma } from "./generated/prisma/client"

/**
 * Run `fn` with RLS scoped to one tenant — or, for the account-tree case, a set
 * of tenants (a parent reading its subtree). The policies key on membership in
 * `app.wallet_ids` (comma-joined), so the single-id and subtree cases share one
 * primitive. Pass a single walletId for the common case; pass the BFS'd subtree
 * id list for `/wallets/tree`.
 */
export function withTenant<T>(
  wallet: string | string[],
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return db.$transaction(async (tx) => {
    await scopeTenant(tx, wallet)
    return fn(tx)
  })
}

/**
 * Scope an already-open transaction to a tenant — for a transaction that must
 * also touch RLS-protected rows atomically with other writes (withTenant opens
 * its own transaction, so it can't join one).
 */
export async function scopeTenant(tx: Prisma.TransactionClient, wallet: string | string[]): Promise<void> {
  const ids = (Array.isArray(wallet) ? wallet : [wallet]).filter(Boolean)
  // Transaction-local (is_local=true): auto-resets at COMMIT/ROLLBACK, so it
  // can never leak to another tenant on a pooled connection. The CSV is a
  // bound parameter (cuids contain no commas → no injection / no ambiguity).
  await tx.$executeRaw`SELECT set_config('app.wallet_ids', ${ids.join(",")}, true)`
}
