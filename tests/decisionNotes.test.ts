import { describe, expect, it } from "vitest"
import { humanRejectionNote } from "../lib/decisions"
import { publicDecisionNote } from "../lib/decisionNotes"

describe("publicDecisionNote (demo display)", () => {
  it("replaces the decider on the default approve and reject notes with a role label", () => {
    expect(publicDecisionNote("Approved by owner.person@example.com")).toBe("Approved by a reviewer")
    expect(publicDecisionNote("Rejected by owner.person@example.com")).toBe("Rejected by a reviewer")
    expect(publicDecisionNote(humanRejectionNote(undefined, "owner.person@example.com"))).toBe("Rejected by a reviewer")
  })

  it("keeps a reviewer's own words but never an address inside them", () => {
    expect(publicDecisionNote(humanRejectionNote("Wrong vendor", "x@example.com"))).toBe("Rejected by reviewer: Wrong vendor")
    expect(publicDecisionNote("Rejected by reviewer: ask bob@example.com first")).toBe("Rejected by reviewer: ask a reviewer first")
    expect(publicDecisionNote("Approved, checked with ann@example.org.")).toBe("Approved, checked with a reviewer.")
  })

  it("leaves engine notes and empty values alone", () => {
    expect(publicDecisionNote("Daily spend budget exceeded")).toBe("Daily spend budget exceeded")
    expect(publicDecisionNote(null)).toBeNull()
    expect(publicDecisionNote(undefined)).toBeUndefined()
    expect(publicDecisionNote("")).toBe("")
  })
})
