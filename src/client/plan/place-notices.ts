import type { Sprint } from "../../shared/api.ts"
import { failedRequestAs, RequestFailed } from "../api.ts"
import type { NoticeTitle } from "../board/move-notices.ts"
import {
  type EarlierFailure,
  type IssuePlacement,
  NeighbourNotSaved,
  notSavedBeside,
  type PlacementOutcome,
  retryWithheld,
  type SprintNow,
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

/** A sprint as a notice names it. */
type SprintName = Pick<Sprint, "id" | "name">

/**
 * What a placement's Retry says when the sprint it would go into or out of is gone, whoever deleted
 * it, or is being deleted by the member's deletion on its way.
 */
const WITHHELD: Record<Exclude<SprintNow, "listed">, string> = {
  gone: "The sprint was deleted meanwhile, so Retry would change nothing.",
  deleting: "The sprint is being deleted, so Retry would change nothing.",
}

/**
 * Why the server refused a placement, or the member's placement before it, as a notice says it. A
 * placement names every list the member's own writes can have left its issue in, so the server
 * answers `plan_changed` once someone else moved the issue, an issue it was dropped beside, or
 * closed the sprint it goes to.
 */
const reasonOf = (error: Error) => {
  if (error instanceof NeighbourNotSaved) return notSavedBeside(error)
  // Only the Worker's 409: a gateway may answer any status with any code.
  if (error instanceof RequestFailed && error.status === 409 && error.code === "plan_changed") {
    return PLAN_CHANGED
  }
  return sentence(error.message)
}

const PLAN_CHANGED = "Someone else changed the plan meanwhile."

/**
 * What the Plan page says about a placement that was not saved, `outcome` as `placementOutcome`
 * says it ended, naming lists as the page shows `sprints`, or a sprint gone since as the page
 * showed it when the member made the placements it tells (`namedSprints`), with the Retry the
 * outcome offers. When the member's last placement of the issue before it failed too (`earlier`),
 * whose own notice this one silences, one notice says both: its own reason, unless that one failed
 * for the same, and that that one was not saved and why, or may not have been. A placement names
 * every list the member's own writes can have left its issue in (`placedFrom`), so a refusal of
 * those says that someone else changed the plan. One that may have been saved says it could not be
 * confirmed, as the plan, which reads itself again, may show it saved. A Retry into or out of a
 * sprint that the plans no longer list, or that a deletion of the member's on its way removes, is
 * not offered, and the notice says which (`now`).
 */
export const placementFailedNotice = (
  outcome: PlacementOutcome,
  sprints: ReadonlyArray<SprintName>,
  now: (sprint: number) => SprintNow,
): PlacementNotice => {
  const { retry } = outcome
  const withheld = retry === undefined ? undefined : retryWithheld(retry, now)
  const offered = withheld === undefined ? retry : undefined
  const named = namedSprints(sprints, outcome)
  const notice = placementWording(outcome, named, offered !== undefined, withheld)
  return offered === undefined ? notice : { ...notice, retry: offered }
}

/**
 * The sprints a placement's notice names lists by: `shown`, as the page shows them now, then those
 * the page showed when the member made each placement the notice tells, so a sprint deleted since
 * keeps the name the member saw.
 */
const namedSprints = (
  shown: ReadonlyArray<SprintName>,
  { write, earlier }: PlacementOutcome,
): ReadonlyArray<SprintName> => {
  const named = new Map(shown.map((sprint) => [sprint.id, sprint]))
  for (const told of [write, earlier?.write]) {
    if (told === undefined) continue
    for (const sprint of told.sprints) if (!named.has(sprint.id)) named.set(sprint.id, sprint)
  }
  return [...named.values()]
}

/**
 * What a placement's notice says, whether it offers Retry (`offered`) or withholds it, and why
 * (`withheld`).
 */
const placementWording = (
  { write, error, earlier }: PlacementOutcome,
  sprints: ReadonlyArray<SprintName>,
  offered: boolean,
  withheld: Exclude<SprintNow, "listed"> | undefined,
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
  const own = reasonOf(error)
  // Before any refusal by its code: a gateway's answer may carry any code, and says nothing of
  // whether the server saved the placement.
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
  const after = withheld !== undefined ? ` ${WITHHELD[withheld]}` : offered ? "" : ` ${READS_AGAIN}`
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
      detail: `Someone else changed the plan meanwhile, so ${ref} ${outcome}. ${READS_AGAIN}`,
    }
  }
  return {
    tone: "error",
    title: adding
      ? { before: "Could not add ", issue, after: ` to ${target}` }
      : { before: "Could not move ", issue, after: "" },
    detail: `${own}${withheld === undefined ? "" : ` ${WITHHELD[withheld]}`}`,
  }
}

/**
 * What a placement's notice says of the member's placement before it that failed too
 * (`PlacementOutcome.earlier`): whether it added the issue (`added`), that it was not saved and why
 * (`why`), or that it may not have been.
 */
const earlierSaid = (earlier: EarlierFailure, sprints: ReadonlyArray<SprintName>) => {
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
  const why = reasonOf(earlier.error)
  const said = added ? `It was not added to ${target}` : `Its move to ${target} was not saved`
  return { added, said: `${said}: ${why}`, why }
}

/**
 * What the Plan page says when the member chooses Retry of `retry` once the sprint it would go into
 * or out of is gone or being deleted (`withheld`), so Retry sends nothing.
 */
export const retryWithheldNotice = (
  retry: IssuePlacement,
  withheld: Exclude<SprintNow, "listed">,
): PlacementNotice => ({
  tone: "warning",
  title: {
    before: "",
    issue: { repo: retry.shown.repo, number: retry.shown.number },
    after: " did not move",
  },
  detail: WITHHELD[withheld],
})
