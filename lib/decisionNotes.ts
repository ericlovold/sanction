// Human decisions are stored with the decider's address in the note
// ("Approved by <email>", "Rejected by <email>"; see lib/approvals.ts and
// humanRejectionNote in lib/decisions.ts). The signed-out public demo renders a
// real wallet to anyone, so those notes are shown there with a role label
// instead of the person. Pure and display-only: stored notes, decision codes
// and the audit trail are untouched.

const DECIDER_LABEL = "a reviewer"
// "Rejected by reviewer: <text>" is the custom-note form: the prefix already
// carries a role, and the text after it is the reviewer's own words.
const DEFAULT_NOTE = /^(Approved|Rejected) by (?!reviewer: )\S[\s\S]*$/
const ADDRESS = /[^\s<>"',;()]+@[^\s<>"',;()]+\.[a-z]{2,}/gi

export function publicDecisionNote(note: string | null | undefined): string | null | undefined {
  if (!note) return note
  const m = DEFAULT_NOTE.exec(note)
  const text = m ? `${m[1]} by ${DECIDER_LABEL}` : note
  // A reviewer's free-text note can still contain an address.
  return text.replace(ADDRESS, DECIDER_LABEL)
}
