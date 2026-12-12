import type { Sprint } from "../../shared/api.ts"
import { pointsLabel, sprintProgress } from "../plan/plan-view.ts"
import { type ShownBoard, unloadedColumns } from "./board-view.ts"

/**
 * What the board's sprint bar says of `sprint`, the active sprint of `shown`, a board whose own
 * read is `read`: how much of the sprint's work on this board is done (`share`, `progress`), by
 * points when its issues have estimates and by count otherwise, which leaves out the issues of the
 * columns the board hides, as the Plan page does not; and whether the board lists every card it
 * could (`complete`), which it does not while a repository failed or its listing was cut short, or
 * a column has not loaded (`unloadedColumns`). Only a complete board says the sprint has no issues
 * on it (`empty`); an incomplete one says its progress counts the issues it could read.
 */
export const sprintBar = (shown: ShownBoard, read: ShownBoard | undefined, sprint: Sprint) => {
  const cards = shown.cards.filter((card) => card.plan?.sprint === sprint.id)
  const complete = read !== undefined && unloadedColumns(shown, read).size === 0
  const { issues, points } = sprintProgress(cards)
  const byPoints = points.total > 0
  const counted = byPoints
    ? `${points.done} of ${pointsLabel(points.total)} done`
    : `${issues.done} of ${issues.total} ${issues.total === 1 ? "issue" : "issues"} done`
  return {
    share: byPoints ? points.done / points.total : issues.done / Math.max(issues.total, 1),
    progress: `${counted} ${complete ? "on this board" : "among the issues this board could read"}`,
    complete,
    empty: complete && cards.length === 0,
  }
}

export type SprintBar = ReturnType<typeof sprintBar>
