import type { Prisma } from "./generated/prisma/client"

// Only production builds migrate Vercel's shared database. A preview may
// serve requests against either schema. Do not cache a negative result.
export async function hasTokenCacheColumns(client: Pick<Prisma.TransactionClient, "$queryRaw">) {
  if (process.env.VERCEL_ENV === "production" || (!process.env.VERCEL && !process.env.VERCEL_ENV)) return true
  const [row] = await client.$queryRaw<{ ready: boolean }[]>`
    SELECT count(*) = 2 AS ready FROM pg_catalog.pg_attribute
    WHERE attrelid = '"TokenLog"'::regclass AND NOT attisdropped
      AND attname IN ('cacheReadTokens', 'cacheWriteTokens')
  `
  return row.ready
}
