import { type InList, MAX_FROM_LISTS } from "../../shared/api.ts"
import { failedRequestAs, RequestFailed } from "../api.ts"
import { namedLists, placedFrom } from "./placed-from.ts"
import {
  endedAs,
  type IssuePlacement,
  NeighbourNotSaved,
  type OrgQueue,
  type PlaceWrite,
  savedPlacement,
} from "./writes.ts"

// What became of a placement that was not saved: why, what its notice tells, and what its Retry
// sends again, if it offers one.

/** A placement that was not saved, and why. */
export type FailedPlacement = { readonly write: PlaceWrite; readonly error: Error }

/**
 * Whether `error` says a placement was not saved: it was never sent, as beside a write that was not
 * saved, or Tabulo said so (`failedRequestAs`). Any other failure may follow a saved placement.
 */
const notSaved = (error: Error) =>
  error instanceof NeighbourNotSaved || failedRequestAs(error) === "notSaved"

/**
 * The member's last placement of the issue on its way when they made a failed placement
 * (`earlier`), when it failed too, and whether its failure says it was not saved (`notSaved`) or
 * it may have been.
 */
export type EarlierFailure = FailedPlacement & {
  readonly notSaved: boolean
  /** Whether its request named only some of the lists it would (`namedLists`). */
  readonly capped: boolean
}

/**
 * Refusals that a placement's Retry would earn again: the issue is in none of the lists it names
 * (`plan_changed`), an issue it was dropped beside is no longer there or shares its rank, or the
 * board, the repository, the issue, or the sprint changed.
 */
const FINAL_REFUSALS: ReadonlySet<string | undefined> = new Set([
  "plan_changed",
  "neighbour_moved",
  "rank_tie",
  "off_board",
  "board_not_found",
  "issue_closed",
  "sprint_not_found",
  "sprint_closed",
])

/**
 * What became of a placement that was not saved: why, the member's last placement of its issue
 * before it when that one failed too (`earlier`), whose notice it silenced and so tells as well,
 * whether its request named only some of the lists it would (`capped`), so that the member's own
 * writes may explain a refusal, and what Retry makes again, as `retryMove` does for a move, or
 * undefined when its notice offers none. This is the one rule for whether it offers Retry.
 */
export type PlacementOutcome = FailedPlacement & {
  readonly earlier: EarlierFailure | undefined
  readonly capped: boolean
  readonly retry: IssuePlacement | undefined
}

/**
 * How `failure` ended, with the organization's writes as `queue` has them then. Retry sends the
 * request that failed again: from the lists it named (`placedFrom`, `namedLists`), to the same place. No other
 * list is safe, since the server takes a placement only from the list and count the issue has, and
 * only it knows them once another member may have moved the issue. It goes only once Tabulo said
 * the placement was not saved (`failedRequestAs`): one that may have been saved goes nowhere again,
 * since another member may have moved the issue back to the list it names since, which the server
 * would take it from twice. So the plan reads itself again and shows where the issue is. A
 * placement the server refused for a reason it would give again offers none, and neither does a
 * drop beside a write that was not saved. Made as the placement fails, since the queue lets go of
 * the writes that ended and the keys new issues got (`created`) once no write is pending.
 */
export const placementOutcome = (
  { write, error }: FailedPlacement,
  queue: Pick<OrgQueue, "created" | "answers" | "failed" | "deletions">,
): PlacementOutcome => {
  const ended = endedAs(queue)
  const known = new Map<PlaceWrite, ReadonlyArray<InList>>()
  const capped = (each: PlaceWrite) => placedFrom(each, ended, known).length > MAX_FROM_LISTS
  const earlierError = write.earlier === undefined ? undefined : queue.failed.get(write.earlier)
  const earlier =
    write.earlier === undefined || earlierError === undefined
      ? undefined
      : {
          write: write.earlier,
          error: earlierError,
          notSaved: notSaved(earlierError),
          capped: capped(write.earlier),
        }
  const code = error instanceof RequestFailed ? error.code : undefined
  const { org, board, shown, sprints, placement } = savedPlacement(write, queue.created)
  const named = placedFrom(write, ended, known)
  return {
    write,
    error,
    earlier,
    capped: capped(write),
    retry:
      failedRequestAs(error) === "notSaved" && !FINAL_REFUSALS.has(code)
        ? { org, board, shown, sprints, from: namedLists(named), placement }
        : undefined,
  }
}

/**
 * A sprint as the client holds it now: listed by a cached read of a plan, being deleted by a
 * deletion of the member's on its way, or gone, as once someone deleted it or the server saved the
 * member's deletion of it.
 */
export type SprintNow = "listed" | "deleting" | "gone"

/**
 * Why Retry of `retry` is withheld, if it is: it would go into a sprint the plans no longer list,
 * or out of none but such sprints, which the server would refuse; `now` says what became of each.
 * A sprint being deleted decides only when no sprint it names is gone.
 */
export const retryWithheld = (
  retry: IssuePlacement,
  now: (sprint: number) => SprintNow,
): Exclude<SprintNow, "listed"> | undefined => {
  const states = (sprints: ReadonlyArray<number | null>) =>
    sprints.map((sprint) => (sprint === null ? "listed" : now(sprint)))
  const into = states([retry.placement.toSprint])
  const out = states(retry.from.map((each) => each.sprint))
  const withheld = into[0] !== "listed" ? into : out.every((state) => state !== "listed") ? out : []
  if (withheld.length === 0) return undefined
  return withheld.includes("gone") ? "gone" : "deleting"
}
