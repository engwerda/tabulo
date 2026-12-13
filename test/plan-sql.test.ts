import { describe, expect, it } from "vitest"
import boardDelete from "../docs/planning/sql/statements/board-delete.sql?raw"
import boardDeleteSprints from "../docs/planning/sql/statements/board-delete-sprints.sql?raw"
import epicCreate from "../docs/planning/sql/statements/epic-create.sql?raw"
import epicDelete1 from "../docs/planning/sql/statements/epic-delete-1.sql?raw"
import epicDelete2 from "../docs/planning/sql/statements/epic-delete-2.sql?raw"
import epicImport1 from "../docs/planning/sql/statements/epic-import-1.sql?raw"
import epicImport2 from "../docs/planning/sql/statements/epic-import-2.sql?raw"
import epicImport3 from "../docs/planning/sql/statements/epic-import-3.sql?raw"
import epicImportPreview from "../docs/planning/sql/statements/epic-import-preview.sql?raw"
import epicRefusal from "../docs/planning/sql/statements/epic-refusal.sql?raw"
import epicRename from "../docs/planning/sql/statements/epic-rename.sql?raw"
import epicUpdate from "../docs/planning/sql/statements/epic-update.sql?raw"
import planCreate from "../docs/planning/sql/statements/plan-create.sql?raw"
import planCreateRefusal from "../docs/planning/sql/statements/plan-create-refusal.sql?raw"
import planEpic from "../docs/planning/sql/statements/plan-epic.sql?raw"
import planEpicClear from "../docs/planning/sql/statements/plan-epic-clear.sql?raw"
import planEpicRefusal from "../docs/planning/sql/statements/plan-epic-refusal.sql?raw"
import planPlace from "../docs/planning/sql/statements/plan-place.sql?raw"
import planPlaceRefusal from "../docs/planning/sql/statements/plan-place-refusal.sql?raw"
import planPoints from "../docs/planning/sql/statements/plan-points.sql?raw"
import planPointsClear from "../docs/planning/sql/statements/plan-points-clear.sql?raw"
import readActiveSprint from "../docs/planning/sql/statements/read-active-sprint.sql?raw"
import readClosedSprints from "../docs/planning/sql/statements/read-closed-sprints.sql?raw"
import readEpicIssues from "../docs/planning/sql/statements/read-epic-issues.sql?raw"
import readEpics from "../docs/planning/sql/statements/read-epics.sql?raw"
import readLastRank from "../docs/planning/sql/statements/read-last-rank.sql?raw"
import readOpenEpics from "../docs/planning/sql/statements/read-open-epics.sql?raw"
import readOpenSprints from "../docs/planning/sql/statements/read-open-sprints.sql?raw"
import readPlans from "../docs/planning/sql/statements/read-plans.sql?raw"
import readRankAbove from "../docs/planning/sql/statements/read-rank-above.sql?raw"
import readRankBelow from "../docs/planning/sql/statements/read-rank-below.sql?raw"
import readSprint from "../docs/planning/sql/statements/read-sprint.sql?raw"
import readSprintIssues from "../docs/planning/sql/statements/read-sprint-issues.sql?raw"
import readSprintStates from "../docs/planning/sql/statements/read-sprint-states.sql?raw"
import sprintClose1 from "../docs/planning/sql/statements/sprint-close-1.sql?raw"
import sprintClose2 from "../docs/planning/sql/statements/sprint-close-2.sql?raw"
import sprintClose3 from "../docs/planning/sql/statements/sprint-close-3.sql?raw"
import sprintCloseRefusal from "../docs/planning/sql/statements/sprint-close-refusal.sql?raw"
import sprintCreate from "../docs/planning/sql/statements/sprint-create.sql?raw"
import sprintDelete1 from "../docs/planning/sql/statements/sprint-delete-1.sql?raw"
import sprintDelete2 from "../docs/planning/sql/statements/sprint-delete-2.sql?raw"
import sprintStart from "../docs/planning/sql/statements/sprint-start.sql?raw"
import sprintUpdate from "../docs/planning/sql/statements/sprint-update.sql?raw"
import { BOARD_DELETE_SQL } from "../src/worker/board-store.ts"
import { PLAN_SQL } from "../src/worker/plan-store.ts"

// The statements in docs/planning/sql/statements/ are the ones sql/checks.sql proves. PlanStore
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
