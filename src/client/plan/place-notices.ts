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
  type UnsureWrite,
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

/** What a placement's Retry says when the sprint it would go into or out of is gone, whoever deleted it. */
const SPRINT_GONE = "The sprint was deleted meanwhile, so Retry would change nothing."

/**
 * What the Plan page says about a placement that was not saved, `outcome` as `placementOutcome`
 * says it ended, naming lists as the page shows `sprints`, or a sprint gone since as the page
 * showed it when the member made the placements it tells (`namedSprints`), with the Retry the
 * outcome offers. When the member's last placement of the issue before it failed too (`earlier`),
 * whose own notice this one silences, one notice says both: its own reason, unless that one failed
 * for the same, and that that one was not saved and why, or may not have been. A refusal of the
 * list it named after the member's writes that left the client unable to tell where the issue was
 * (`unsure`) says those, not that someone changed the plan. One that may have been saved says it
 * could not be confirmed, as the plan, which reads itself again, may show it saved. A Retry into or
 * out of a sprint that the plans no longer list (`listed`) is not offered.
 */
export const placementFailedNotice = (
  outcome: PlacementOutcome,
  sprints: ReadonlyArray<SprintName>,
  listed: (sprint: number) => boolean,
): PlacementNotice => {
  const { retry } = outcome
  const offered = retry !== undefined && !retryIntoGoneSprint(retry, listed) ? retry : undefined
  const withheld = retry !== undefined && offered === undefined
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
  { write, earlier, unsure }: PlacementOutcome,
): ReadonlyArray<SprintName> => {
  const named = new Map(shown.map((sprint) => [sprint.id, sprint]))
  for (const told of [write, earlier?.write, ...unsure.map((each) => each.write)]) {
    if (told?._tag !== "Place") continue
    for (const sprint of told.sprints) if (!named.has(sprint.id)) named.set(sprint.id, sprint)
  }
  return [...named.values()]
}

/**
 * What a placement's notice says, whether it offers Retry (`offered`) or withholds it
 * (`withheld`).
 */
const placementWording = (
  { write, error, earlier, unsure }: PlacementOutcome,
  sprints: ReadonlyArray<SprintName>,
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
  // The server did not have the issue in the list the page showed, which it named since the
  // member's own writes left the client unable to tell where it was: those say why.
  if (code === "plan_changed" && unsure.length > 0) {
    const first = [...unsure.map((each) => each.write), earlier?.write].find(
      (each) => each?._tag === "Place",
    )
    const moved = earlier === undefined || unsure.some((each) => each.write === earlier.write)
    const said = [
      ...unsure.map((each) => unsureSaid(each, sprints)),
      ...(moved ? [] : [earlierSaid(earlier, sprints, false).said]),
    ]
    return {
      tone: "warning",
      title: {
        before: (first ?? write).shown.plan === null ? "Could not add " : "Could not move ",
        issue,
        after: ` to ${target}`,
      },
      detail: `${said.join(" ")} ${READS_AGAIN}`,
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
 * (`why`), or that it may not have been. Without `refused`, a refusal of the list it named goes
 * without its reason, which the writes that left the client unable to tell where the issue was say
 * instead.
 */
const earlierSaid = (
  earlier: EarlierFailure,
  sprints: ReadonlyArray<SprintName>,
  refused = true,
) => {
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
  const said = added ? `It was not added to ${target}` : `Its move to ${target} was not saved`
  const unexplained =
    !refused && earlier.error instanceof RequestFailed && earlier.error.code === "plan_changed"
  return { added, said: unexplained ? `${said}.` : `${said}: ${why}`, why }
}

/**
 * What a placement's notice says of a write of the member's that left the client unable to tell
 * where the issue was (`PlacementOutcome.unsure`): a placement that may not have been saved, or a
 * deletion of a sprint that was not saved, and why, or may not have been.
 */
const unsureSaid = (
  { write, notSaved, error }: UnsureWrite,
  sprints: ReadonlyArray<SprintName>,
) => {
  if (write._tag === "Place") {
    return earlierSaid({ write, error: error ?? new Error(), notSaved: false }, sprints).said
  }
  const deleting = `Deleting ${listName(sprints, write.sprint)}`
  if (!notSaved || error === undefined) return `${deleting} may not have been saved.`
  const code = error instanceof RequestFailed ? error.code : undefined
  const why =
    code === "plan_changed"
      ? "Someone changed it meanwhile."
      : code === "board_not_found"
        ? "Someone deleted this board meanwhile."
        : sentence(error.message)
  return `${deleting} was not saved: ${why}`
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
