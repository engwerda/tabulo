import type { Sprint } from "../../shared/api.ts"
import { pointsLabel, sprintProgress, unestimatedNote } from "../plan/plan-view.ts"
import { type ShownBoard, unloadedColumns } from "./board-view.ts"

/**
 * What the board's sprint bar says of `sprint`, the active sprint of `shown`, a board whose own
 * read is `read`: how much of the sprint's work on this board is done (`share`, `progress`), by
 * points when its issues have estimates, with how many have none (`unestimatedNote`), and by count
 * otherwise, which leaves out the issues of the columns the board hides, as the Plan page does not;
 * and whether the board lists every card it could (`complete`), which it does not while a column
 * may not show every card (`unloadedColumns`). Only a complete board says the sprint has no issues
 * on it (`empty`); an incomplete one counts the cards that loaded, and with none of the sprint's
 * says its progress is unknown, and why, with no `share`.
 */
export const sprintBar = (shown: ShownBoard, read: ShownBoard | undefined, sprint: Sprint) => {
  const cards = shown.cards.filter((card) => card.plan?.sprint === sprint.id)
  const unloaded = [...unloadedColumns(shown, read).values()]
  const complete = read !== undefined && unloaded.length === 0
  if (!complete && cards.length === 0) {
    const why = unloaded.includes("failed")
      ? "some repositories did not load"
      : "some cards have not loaded yet"
    return { share: null, progress: `Progress unknown: ${why}`, complete, empty: false }
  }
  const counts = sprintProgress(cards)
  const { issues, points } = counts
  const byPoints = points.total > 0
  const note = unestimatedNote(counts)
  const counted = byPoints
    ? `${points.done} of ${pointsLabel(points.total)} done`
    : `${issues.done} of ${issues.total} ${issues.total === 1 ? "issue" : "issues"} done`
  const where = complete ? "on this board" : "among the cards that loaded"
  return {
    share: byPoints ? points.done / points.total : issues.done / Math.max(issues.total, 1),
    progress: `${counted} ${where}${note === null ? "" : `, ${note}`}`,
    complete,
    empty: complete && cards.length === 0,
  }
}

export type SprintBar = ReturnType<typeof sprintBar>
