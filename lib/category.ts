import { z } from "zod"

// Spend categories are case-insensitive labels. Policy stores its allow/block
// lists in this canonical form (lib/policy.ts builds its list schema from
// `categoryName`), and every request that feeds the spend ladder is normalised
// the same way on entry — so `Gambling` or ` gambling ` cannot slip past a
// blocklist that says `gambling`. One definition, so the two sides can't drift.
//
// This module has NO server imports: the pure modules (lib/grants.ts,
// lib/simulate.ts) and the request schemas can all share it.
export const categoryName = z.string().trim().toLowerCase()

/** The same normalisation for call sites that hold a bare string. */
export const normalizeCategory = (raw: string): string => categoryName.parse(raw)
