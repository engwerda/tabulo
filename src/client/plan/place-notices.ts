import type { Sprint } from "../../shared/api.ts"
import { RequestFailed } from "../api.ts"
import type { NoticeTitle } from "../board/move-notices.ts"
import {
  type IssuePlacement,
  NeighbourNotSaved,
  notSavedBeside,
  type PlacementOutcome,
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
 * What the Plan page says about a placement that was not saved, `outcome` as `placementOutcome`
 * says it ended, naming lists as the page shows `sprints`, with the Retry the outcome offers. When
 * placements of the issue that put it in the list it named failed (`run`), one notice says both:
 * its own reason, unless the first of them failed for the same, and that the first was not saved
 * and why, or that the one that put the issue there may not have been. A Retry into or out of a
 * sprint that the plans no longer list (`listed`) is not offered.
 */
export const placementFailedNotice = (
  outcome: PlacementOutcome,
  sprints: ReadonlyArray<Sprint>,
  listed: (sprint: number) => boolean,
): PlacementNotice => {
  const { retry } = outcome
  const offered = retry !== undefined && !retryIntoGoneSprint(retry, listed) ? retry : undefined
  const withheld = retry !== undefined && offered === undefined
  const notice = placementWording(outcome, sprints, offered !== undefined, withheld)
  return offered === undefined ? notice : { ...notice, retry: offered }
}

/** What a placement's notice says, whether it offers Retry (`offered`) or withholds it (`withheld`). */
const placementWording = (
  { write, error, run }: PlacementOutcome,
  sprints: ReadonlyArray<Sprint>,
  offered: boolean,
  withheld: boolean,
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
  const after = withheld ? ` ${SPRINT_GONE}` : offered ? "" : ` ${READS_AGAIN}`
  if (run !== undefined) {
    const earlier = run._tag === "NotSaved" ? run.first : run.placement
    const earlierAdding = earlier.write.shown.plan === null
    const earlierTarget = listName(sprints, earlier.write.placement.toSprint)
    const title = {
      before: earlierAdding ? "Could not add " : "Could not move ",
      issue,
      after: ` to ${target}`,
    }
    if (run._tag === "MaybeSaved") {
      return {
        tone: offered ? "error" : "warning",
        title,
        detail: `${sentence(error.message)} ${earlierAdding ? `It may not have been added to ${earlierTarget}` : `Its move to ${earlierTarget} may not have been saved`}.${after}`,
      }
    }
    const why =
      earlier.error instanceof NeighbourNotSaved
        ? notSavedBeside(earlier.error)
        : sentence(earlier.error.message)
    const own = sentence(error.message)
    return {
      tone: offered ? "error" : "warning",
      title,
      detail: `${own === why ? "" : `${own} `}${earlierAdding ? `It was not added to ${earlierTarget}` : `Its move to ${earlierTarget} was not saved`}: ${why}${after}`,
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
