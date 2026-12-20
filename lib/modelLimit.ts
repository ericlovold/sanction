// Never interpret a missing comparison value as an inherited limit (or as
// Prisma's undefined, which would silently drop the comparison).
export function originalModelLimit(form: FormData): number | null | undefined {
  const raw = form.get("original_model_limit_cents")
  if (raw === "inherit") return null
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return undefined
  const cents = Number(raw)
  return cents <= 2_147_483_647 ? cents : undefined
}

export const limitConflict = "Nothing saved. The daily model limit changed or this agent is unavailable. Reload the page before editing again."
