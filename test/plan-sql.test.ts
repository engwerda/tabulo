import { describe, expect, it } from "vitest"
import planPlace from "../docs/planning/sql/statements/plan-place.sql?raw"
import planPoints from "../docs/planning/sql/statements/plan-points.sql?raw"
import planPointsClear from "../docs/planning/sql/statements/plan-points-clear.sql?raw"
import readLastRank from "../docs/planning/sql/statements/read-last-rank.sql?raw"
import readPlans from "../docs/planning/sql/statements/read-plans.sql?raw"
import readRankAbove from "../docs/planning/sql/statements/read-rank-above.sql?raw"
import readRankBelow from "../docs/planning/sql/statements/read-rank-below.sql?raw"
import readSprintStates from "../docs/planning/sql/statements/read-sprint-states.sql?raw"
import { PLAN_SQL } from "../src/worker/plan-store.ts"

// The statements in docs/planning/sql/statements/ are the ones sql/checks.sql proves. PlanStore
// runs a copy of each, which must stay the same text.

const FILES: Record<keyof typeof PLAN_SQL, string> = {
  "plan-place": planPlace,
  "plan-points": planPoints,
  "plan-points-clear": planPointsClear,
  "read-last-rank": readLastRank,
  "read-plans": readPlans,
  "read-rank-above": readRankAbove,
  "read-rank-below": readRankBelow,
  "read-sprint-states": readSprintStates,
}

/** The statement without `--` comments, trailing spaces, and blank lines. */
const withoutComments = (sql: string) =>
  sql
    .split("\n")
    .map((line) => line.replace(/--.*$/, "").trimEnd())
    .filter((line) => line !== "")
    .join("\n")

describe("PlanStore's SQL", () => {
  it.each(Object.entries(PLAN_SQL))("%s is its file's statement", (name, sql) => {
    const file = FILES[name as keyof typeof PLAN_SQL]

    expect(withoutComments(sql)).toBe(withoutComments(file))
  })

  it("tells a changed statement from its file", () => {
    const changed = PLAN_SQL["read-rank-above"].replace("rank >= ?2", "rank > ?2")

    expect(withoutComments(changed)).not.toBe(withoutComments(readRankAbove))
    expect(withoutComments(`-- a note\n${readRankAbove}`)).toBe(withoutComments(readRankAbove))
  })
})
