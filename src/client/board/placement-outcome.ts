import { failedRequestAs, mayHaveSaved, RequestFailed } from "../api.ts"
import { namedLists, placedFrom } from "./placed-from.ts"
import {
  endedAs,
  type IssuePlacement,
  type OrgQueue,
  type PlaceWrite,
  savedPlacement,
} from "./writes.ts"

// What became of a placement that was not saved: why, what its notice tells, and what its Retry
// sends again, if it offers one.

/** A placement that was not saved, and why. */
export type FailedPlacement = { readonly write: PlaceWrite; readonly error: Error }

/**
 * The member's last placement of the issue on its way when they made a failed placement
 * (`earlier`), when it failed too, and whether its failure says it was not saved (`notSaved`) or
 * it may have been.
 */
export type EarlierFailure = FailedPlacement & { readonly notSaved: boolean }

/**
 * Refusals that a placement's Retry would earn again: the issue is in none of the lists it names
 * (`plan_changed`), an issue it was dropped beside is no longer there or shares its rank, or the
 * board, the repository, the issue, or the sprint changed, its name naming another issue now among
 * them (`issue_replaced`).
 */
const FINAL_REFUSALS: ReadonlySet<string | undefined> = new Set([
  "plan_changed",
  "neighbour_moved",
  "rank_tie",
  "off_board",
  "board_not_found",
  "issue_closed",
  "issue_replaced",
  "sprint_not_found",
  "sprint_closed",
])

/**
 * What became of a placement that was not saved: why, the member's last placement of its issue
 * before it when that one failed too (`earlier`), whose notice it silenced and so tells as well,
 * and what Retry makes again, as `retryMove` does for a move, or undefined when its notice offers
 * none. This is the one rule for whether it offers Retry.
 */
export type PlacementOutcome = FailedPlacement & {
  readonly earlier: EarlierFailure | undefined
  readonly retry: IssuePlacement | undefined
  /**
   * `write` as the server took it, with the keys and repository ids the new issues it was dropped
   * beside got (`savedPlacement`), by which a read shows where it put its issue (`placedAsRead`).
   */
  readonly saved: PlaceWrite
}

/**
 * How `failure` ended, with the organization's writes as `queue` has them then. Retry sends the
 * request that failed again: from the lists it named (`placedFrom`, `namedLists`), to the same
 * place. No other list is safe, since the server takes a placement only from the list and count the
 * issue has, and only it knows them once another member may have moved the issue. It goes only once
 * the server refused the placement below 500 (`failedRequestAs`): one that may have been saved goes
 * nowhere again, since another member may have moved the issue back to the list it names, or
 * reordered it, since, which the server would take it from twice. So the plan reads itself again
 * and shows where the issue is. A placement the server refused for a reason it would give again
 * offers none, and neither does a drop beside a write that was not saved. Made as the placement
 * fails, since the queue lets go of the writes that ended and the keys new issues got (`created`)
 * once no write is pending.
 */
export const placementOutcome = (
  { write, error }: FailedPlacement,
  queue: Pick<OrgQueue, "created" | "answers" | "failed" | "endings" | "unsettled">,
): PlacementOutcome => {
  const earlierError = write.earlier === undefined ? undefined : queue.failed.get(write.earlier)
  const earlier =
    write.earlier === undefined || earlierError === undefined
      ? undefined
      : {
          write: write.earlier,
          error: earlierError,
          notSaved: !mayHaveSaved(earlierError),
        }
  const code = error instanceof RequestFailed ? error.code : undefined
  const saved = savedPlacement(write, queue.created)
  const { org, board, shown, sprints, placement } = saved
  return {
    write,
    error,
    earlier,
    saved,
    retry:
      failedRequestAs(error) === "notSaved" && !FINAL_REFUSALS.has(code)
        ? {
            org,
            board,
            shown,
            sprints,
            from: namedLists(placedFrom(write, endedAs(queue), queue.unsettled)),
            placement,
          }
        : undefined,
  }
}

/**
 * A sprint as the client holds it now: listed by a cached read of a plan, being deleted or closed
 * by a write of the member's on its way, or listed by none, as once someone deleted or closed it,
 * the server saved the member's deletion or close of it, or no page read it at all.
 */
export type SprintNow = "listed" | "deleting" | "closing" | "gone"

/**
 * Why Retry of `retry` is withheld, if it is: it would go into a sprint known to have ended, or out
 * of none but such sprints, which the server would refuse; `now` says what became of each. A sprint
 * no cached plan lists is gone only when the page listed it as the member made the placement
 * (`IssuePlacement.sprints`); one it never listed, as another board's, may well be there, so the
 * server decides. A sprint being deleted or closed decides only when no sprint it names is gone.
 */
export const retryWithheld = (
  retry: IssuePlacement,
  now: (sprint: number) => SprintNow,
): Exclude<SprintNow, "listed"> | undefined => {
  const listedThen = new Set(retry.sprints.map((sprint) => sprint.id))
  const stateOf = (sprint: number | null): SprintNow => {
    if (sprint === null) return "listed"
    const state = now(sprint)
    return state === "gone" && !listedThen.has(sprint) ? "listed" : state
  }
  const states = (sprints: ReadonlyArray<number | null>) => sprints.map(stateOf)
  const into = states([retry.placement.toSprint])
  const out = states(retry.from.map((each) => each.sprint))
  const withheld = into[0] !== "listed" ? into : out.every((state) => state !== "listed") ? out : []
  if (withheld.length === 0) return undefined
  return withheld.includes("gone")
    ? "gone"
    : (withheld.find((state) => state !== "listed") ?? "deleting")
}
