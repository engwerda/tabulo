import { describe, expect, it } from "vitest"
import boardDelete from "../sql/plans/statements/board-delete.sql?raw"
import boardDeleteSprints from "../sql/plans/statements/board-delete-sprints.sql?raw"
import epicCreate from "../sql/plans/statements/epic-create.sql?raw"
import epicDelete1 from "../sql/plans/statements/epic-delete-1.sql?raw"
import epicDelete2 from "../sql/plans/statements/epic-delete-2.sql?raw"
import epicImport1 from "../sql/plans/statements/epic-import-1.sql?raw"
import epicImport2 from "../sql/plans/statements/epic-import-2.sql?raw"
import epicImport3 from "../sql/plans/statements/epic-import-3.sql?raw"
import epicImportPreview from "../sql/plans/statements/epic-import-preview.sql?raw"
import epicRefusal from "../sql/plans/statements/epic-refusal.sql?raw"
import epicRename from "../sql/plans/statements/epic-rename.sql?raw"
import epicUpdate from "../sql/plans/statements/epic-update.sql?raw"
import planCreate from "../sql/plans/statements/plan-create.sql?raw"
import planCreateRefusal from "../sql/plans/statements/plan-create-refusal.sql?raw"
import planEpic from "../sql/plans/statements/plan-epic.sql?raw"
import planEpicClear from "../sql/plans/statements/plan-epic-clear.sql?raw"
import planEpicRefusal from "../sql/plans/statements/plan-epic-refusal.sql?raw"
import planPlace from "../sql/plans/statements/plan-place.sql?raw"
import planPlaceRefusal from "../sql/plans/statements/plan-place-refusal.sql?raw"
import planPoints from "../sql/plans/statements/plan-points.sql?raw"
import planPointsClear from "../sql/plans/statements/plan-points-clear.sql?raw"
import readActiveSprint from "../sql/plans/statements/read-active-sprint.sql?raw"
import readClosedSprints from "../sql/plans/statements/read-closed-sprints.sql?raw"
import readEpicIssues from "../sql/plans/statements/read-epic-issues.sql?raw"
import readEpics from "../sql/plans/statements/read-epics.sql?raw"
import readLastRank from "../sql/plans/statements/read-last-rank.sql?raw"
import readOpenEpics from "../sql/plans/statements/read-open-epics.sql?raw"
import readOpenSprints from "../sql/plans/statements/read-open-sprints.sql?raw"
import readPlans from "../sql/plans/statements/read-plans.sql?raw"
import readRankAbove from "../sql/plans/statements/read-rank-above.sql?raw"
import readRankBelow from "../sql/plans/statements/read-rank-below.sql?raw"
import readSprint from "../sql/plans/statements/read-sprint.sql?raw"
import readSprintIssues from "../sql/plans/statements/read-sprint-issues.sql?raw"
import readSprintStates from "../sql/plans/statements/read-sprint-states.sql?raw"
import sprintClose1 from "../sql/plans/statements/sprint-close-1.sql?raw"
import sprintClose2 from "../sql/plans/statements/sprint-close-2.sql?raw"
import sprintClose3 from "../sql/plans/statements/sprint-close-3.sql?raw"
import sprintCloseRefusal from "../sql/plans/statements/sprint-close-refusal.sql?raw"
import sprintCreate from "../sql/plans/statements/sprint-create.sql?raw"
import sprintDelete1 from "../sql/plans/statements/sprint-delete-1.sql?raw"
import sprintDelete2 from "../sql/plans/statements/sprint-delete-2.sql?raw"
import sprintStart from "../sql/plans/statements/sprint-start.sql?raw"
import sprintUpdate from "../sql/plans/statements/sprint-update.sql?raw"
import { BOARD_DELETE_SQL } from "../src/worker/board-store.ts"
import { PLAN_SQL } from "../src/worker/plan-store.ts"

// The statements in sql/plans/statements/ are the ones sql/plans/checks.sql proves. PlanStore
// runs a copy of each, which must stay the same text.

const FILES: Record<keyof typeof PLAN_SQL, string> = {
  "board-delete-sprints": boardDeleteSprints,
  "epic-create": epicCreate,
  "epic-delete-1": epicDelete1,
  "epic-delete-2": epicDelete2,
  "epic-import-1": epicImport1,
  "epic-import-2": epicImport2,
  "epic-import-3": epicImport3,
  "epic-import-preview": epicImportPreview,
  "epic-refusal": epicRefusal,
  "epic-rename": epicRename,
  "epic-update": epicUpdate,
  "plan-create": planCreate,
  "plan-create-refusal": planCreateRefusal,
  "plan-epic": planEpic,
  "plan-epic-clear": planEpicClear,
  "plan-epic-refusal": planEpicRefusal,
  "plan-place": planPlace,
  "plan-place-refusal": planPlaceRefusal,
  "plan-points": planPoints,
  "plan-points-clear": planPointsClear,
  "read-active-sprint": readActiveSprint,
  "read-closed-sprints": readClosedSprints,
  "read-epic-issues": readEpicIssues,
  "read-epics": readEpics,
  "read-last-rank": readLastRank,
  "read-open-epics": readOpenEpics,
  "read-open-sprints": readOpenSprints,
  "read-plans": readPlans,
  "read-rank-above": readRankAbove,
  "read-rank-below": readRankBelow,
  "read-sprint": readSprint,
  "read-sprint-issues": readSprintIssues,
  "read-sprint-states": readSprintStates,
  "sprint-close-1": sprintClose1,
  "sprint-close-2": sprintClose2,
  "sprint-close-3": sprintClose3,
  "sprint-close-refusal": sprintCloseRefusal,
  "sprint-create": sprintCreate,
  "sprint-delete-1": sprintDelete1,
  "sprint-delete-2": sprintDelete2,
  "sprint-start": sprintStart,
  "sprint-update": sprintUpdate,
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

  it("board-delete is its file's statement, which BoardStore runs", () => {
    expect(withoutComments(BOARD_DELETE_SQL)).toBe(withoutComments(boardDelete))
  })

  it("tells a changed statement from its file", () => {
    const changed = PLAN_SQL["read-rank-above"].replace("rank >= ?2", "rank > ?2")

    expect(withoutComments(changed)).not.toBe(withoutComments(readRankAbove))
    expect(withoutComments(`-- a note\n${readRankAbove}`)).toBe(withoutComments(readRankAbove))
  })
})
