import type { Sprint } from "../../shared/api.ts"
import { failedRequestAs, RequestFailed } from "../api.ts"
import type { NoticeTitle } from "../board/move-notices.ts"
import {
  type EarlierFailure,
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
 * the member's placement that put the issue in the list the page showed it in failed too
 * (`earlier`), whose own notice this one silences, one notice says both: its own reason, unless
 * that one failed for the same, and that that one was not saved and why, or may not have been. One
 * that may have been saved says it could not be confirmed, as the plan, which reads itself again,
 * may show it saved. A Retry into or out of a sprint that the plans no longer list (`listed`) is
 * not offered.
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

/**
 * What a placement's notice says, whether it offers Retry (`offered`) or withholds it
 * (`withheld`).
 */
const placementWording = (
  { write, error, earlier }: PlacementOutcome,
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
  // The member's placement before it failed too, and its own notice is silenced, so this one tells
  // both, whatever this one failed for, and a reason they share once.
  const told = earlier === undefined ? undefined : earlierSaid(earlier, sprints)
  const both = (own: string) =>
    told === undefined ? own : `${own === told.why ? "" : `${own} `}${told.said}`
  if (error instanceof NeighbourNotSaved) {
    return {
      tone: "warning",
      title: { before: "", issue, after: " did not move" },
      detail: both(notSavedBeside(error)),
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
      detail: both(
        `${code === "off_board" ? sentence(error.message) : "Someone deleted this board meanwhile."} ${ref} ${outcome}.`,
      ),
    }
  }
  // Someone closed the issue after the plan listed it, and a plan places only open issues.
  if (code === "issue_closed") {
    return {
      tone: "warning",
      title: { before: "", issue, after: " is closed" },
      detail: both(`It was closed after the plan listed it, so it ${outcome}.`),
    }
  }
  if (code === "sprint_not_found") {
    return {
      tone: "warning",
      title: adding
        ? "The sprint was deleted before the issue could be added"
        : "The sprint was deleted before the move could be saved",
      detail: both(`Someone deleted it meanwhile, so ${ref} ${outcome}.`),
    }
  }
  const own = sentence(error.message)
  // It may have been saved with its answer lost, so the plan, which reads itself again, may show it
  // where it went.
  if (failedRequestAs(error) === "unknown") {
    const added = told?.added ?? adding
    return {
      tone: "warning",
      title: added
        ? { before: "Could not confirm that ", issue, after: ` was added to ${target}` }
        : {
            before: "Could not confirm the move of ",
            issue,
            after: told === undefined ? "" : ` to ${target}`,
          },
      detail: `${both(own)} The plan reads itself again to show where ${ref} is now.`,
    }
  }
  const after = withheld ? ` ${SPRINT_GONE}` : offered ? "" : ` ${READS_AGAIN}`
  if (told !== undefined) {
    return {
      tone: offered ? "error" : "warning",
      title: {
        before: told.added ? "Could not add " : "Could not move ",
        issue,
        after: ` to ${target}`,
      },
      detail: `${both(own)}${after}`,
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
 * What a placement's notice says of the member's placement before it that failed too
 * (`PlacementOutcome.earlier`): whether it added the issue (`added`), that it was not saved and why
 * (`why`), or that it may not have been.
 */
const earlierSaid = (earlier: EarlierFailure, sprints: ReadonlyArray<Sprint>) => {
  const added = earlier.write.shown.plan === null
  const target = listName(sprints, earlier.write.placement.toSprint)
  if (!earlier.notSaved) {
    return {
      added,
      said: added
        ? `It may not have been added to ${target}.`
        : `Its move to ${target} may not have been saved.`,
      why: undefined,
    }
  }
  const why =
    earlier.error instanceof NeighbourNotSaved
      ? notSavedBeside(earlier.error)
      : sentence(earlier.error.message)
  return {
    added,
    said: `${added ? `It was not added to ${target}` : `Its move to ${target} was not saved`}: ${why}`,
    why,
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
