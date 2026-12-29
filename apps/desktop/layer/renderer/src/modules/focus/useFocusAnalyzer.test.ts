import { describe, expect, it } from "vitest"

import { planFocusBaseline } from "./useFocusAnalyzer"

describe("planFocusBaseline", () => {
  it("marks every stored entry as scored when no criteria is configured", () => {
    expect(
      planFocusBaseline({ entryIds: ["a", "b", "c"], recentIds: [], hasCriteria: false }),
    ).toEqual({ scoreIds: [], markIds: ["a", "b", "c"] })
  })

  it("scores the newest window and marks the rest when criteria exist", () => {
    expect(
      planFocusBaseline({
        entryIds: ["a", "b", "c", "d"],
        recentIds: ["c", "d"],
        hasCriteria: true,
      }),
    ).toEqual({ scoreIds: ["c", "d"], markIds: ["a", "b"] })
  })

  it("does nothing for an empty library", () => {
    expect(planFocusBaseline({ entryIds: [], recentIds: [], hasCriteria: true })).toEqual({
      scoreIds: [],
      markIds: [],
    })
  })

  it("never marks an entry that is scheduled for scoring", () => {
    const { scoreIds, markIds } = planFocusBaseline({
      entryIds: ["a", "b"],
      recentIds: ["b"],
      hasCriteria: true,
    })
    expect(scoreIds).toEqual(["b"])
    expect(markIds).toEqual(["a"])
  })
})
