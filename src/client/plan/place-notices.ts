import type { Sprint } from "../../shared/api.ts"
import { RequestFailed } from "../api.ts"
import type { NoticeTitle } from "../board/move-notices.ts"
import {
  type FailedPlacement,
  type IssuePlacement,
  NeighbourNotSaved,
  notSavedBeside,
  retryIntoGoneSprint,
} from "../board/writes.ts"
import { sentence } from "../format.ts"
import { listName } from "./plan-view.ts"

// What the Plan page says about a placement that was not saved, and the Retry it offers.

/** A notice about a placement that was not saved, as the Plan page shows it. */
export type PlacementNotice = {
  readonly tone: "warning" | "error"
  readonly title: NoticeTitle
  readonly detail: string
  /** What Retry places, when the notice offers it. */
  readonly retry?: IssuePlacement
}

const READS_AGAIN = "The plan reads itself again to show it as it is now."

/** What a placement's Retry says when the sprint it would go into or out of is gone. */
const SPRINT_GONE = "Someone deleted the sprint meanwhile, so Retry would change nothing."

/**
 * What the Plan page says about the placement `failure`, naming lists as the page shows `sprints`,
 * and the Retry it offers, `retry` as `retryPlacement` makes it. When the first of the member's
 * placements of the issue that failed directly before it (`first`) put the issue in the list the
 * placement named, one notice says both: that the placement failed and why the first was not
 * saved. A Retry into or out of a sprint that the plans no longer list (`listed`) is not offered.
 */
export const placementFailedNotice = (
  { write, error }: FailedPlacement,
  first: FailedPlacement | undefined,
  retry: IssuePlacement | undefined,
  sprints: ReadonlyArray<Sprint>,
  listed: (sprint: number) => boolean,
): PlacementNotice => {
  const { shown } = write
  const issue = { repo: shown.repo, number: shown.number }
  const ref = `${shown.repo}#${shown.number}`
  const target = listName(sprints, write.placement.toSprint)
  const adding = shown.plan === null
  const outcome = adding ? `was not added to ${target}` : "did not move"
  if (error instanceof NeighbourNotSaved) {
    return {
      tone: "warning",
      title: { before: "", issue, after: " did not move" },
      detail: notSavedBeside(error),
    }
  }
  const code = error instanceof RequestFailed ? error.code : undefined
  // A settings save took the issue's repository off the board, or someone deleted the board.
  if (code === "off_board" || code === "board_not_found") {
    return {
      tone: "warning",
      title: adding
        ? "The board changed before the issue could be added"
        : "The board changed before the move could be saved",
      detail: `${code === "off_board" ? sentence(error.message) : "Someone deleted this board meanwhile."} ${ref} ${outcome}.`,
    }
  }
  // Someone closed the issue after the plan listed it, and a plan places only open issues.
  if (code === "issue_closed") {
    return {
      tone: "warning",
      title: { before: "", issue, after: " is closed" },
      detail: `It was closed after the plan listed it, so it ${outcome}.`,
    }
  }
  if (code === "sprint_not_found") {
    return {
      tone: "warning",
      title: adding
        ? "The sprint was deleted before the issue could be added"
        : "The sprint was deleted before the move could be saved",
      detail: `Someone deleted it meanwhile, so ${ref} ${outcome}.`,
    }
  }
  const offered = retry !== undefined && !retryIntoGoneSprint(retry, listed) ? retry : undefined
  const withheld = retry !== undefined && offered === undefined
  const after = withheld ? ` ${SPRINT_GONE}` : offered === undefined ? ` ${READS_AGAIN}` : ""
  if (first !== undefined) {
    const firstAdding = first.write.shown.plan === null
    const firstTarget = listName(sprints, first.write.placement.toSprint)
    const why =
      first.error instanceof NeighbourNotSaved
        ? notSavedBeside(first.error)
        : sentence(first.error.message)
    return {
      tone: offered === undefined ? "warning" : "error",
      title: {
        before: firstAdding ? "Could not add " : "Could not move ",
        issue,
        after: ` to ${target}`,
      },
      detail: `${firstAdding ? `It was not added to ${firstTarget}` : `Its move to ${firstTarget} was not saved`}: ${why}${after}`,
      ...(offered === undefined ? {} : { retry: offered }),
    }
  }
  // The same placement would answer 409 again, as with two neighbours that share a rank, so the
  // plan reads itself again, once no write is on its way, and the member places the issue anew.
  if (code === "plan_changed") {
    return {
      tone: "warning",
      title: adding
        ? "The plan changed before the issue could be added"
        : "The plan changed before the move could be saved",
      detail: `${ref} ${outcome}. ${READS_AGAIN}`,
    }
  }
  return {
    tone: "error",
    title: adding
      ? { before: "Could not add ", issue, after: ` to ${target}` }
      : { before: "Could not move ", issue, after: "" },
    detail: `${sentence(error.message)}${withheld ? ` ${SPRINT_GONE}` : ""}`,
    ...(offered === undefined ? {} : { retry: offered }),
  }
}

/**
 * What the Plan page says when the member chooses Retry of `retry` after someone deleted the sprint
 * it would go into or out of, so Retry sends nothing.
 */
export const retrySprintGoneNotice = (retry: IssuePlacement): PlacementNotice => ({
  tone: "warning",
  title: {
    before: "",
    issue: { repo: retry.shown.repo, number: retry.shown.number },
    after: " did not move",
  },
  detail: SPRINT_GONE,
})
