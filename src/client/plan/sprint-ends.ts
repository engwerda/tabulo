import { matchQuery, type QueryClient, type QueryKey } from "@tanstack/react-query"
import type { BoardSprintList, Plan } from "../../shared/api.ts"
import { isNotFound, readTimesOf } from "../api.ts"
import {
  boardKnownGone,
  knownSprintEnd,
  sprintTakenOffAt,
  storeSprintEnded,
  writingBoards,
} from "../board/board-sync.ts"
import { orgKey } from "../board/board-view.ts"
import type { SprintEnd, SprintWrite } from "../board/writes.ts"
import {
  historyQueryKey,
  planQueryKey,
  type SprintEndOutcome,
  sprintEndAsRead,
} from "./plan-view.ts"

/**
 * What the cached reads of `board`'s plan and history show became of `sprint`, which a deletion or
 * close whose answer was lost named (`sprintEndAsRead`), each dated by its read (`readTimesOf`), or
 * by when it landed when the page did not date it; undefined while no plan of the board is cached,
 * or the board answered 404. A plan a store took the sprint off (`sprintTakenOffAt`) counts as
 * read when it did, so only a history sent since tells how it ended. Once the session knows the
 * board is gone (`boardKnownGone`), and the reads have not told how the sprint ended, it is
 * `boardDeleted`: the server deletes a board only once it has no open sprint, and its closed ones
 * with it, so the sprint ended, and no read of the board tells how any more. Where the reads
 * cannot tell a deletion from a close, `undecided` or `boardDeleted`, it ended as the facts of
 * every read and answer this session decide when they do (`knownSprintEnd`), as a sprint that
 * never started was deleted, and one a source named closed closed.
 */
export const sprintEndNow = (
  queryClient: QueryClient,
  org: string,
  board: string,
  sprint: number,
): "open" | "unread" | SprintEndOutcome | undefined => {
  const read = sprintEndRead(queryClient, org, board, sprint)
  const now = decided(read) || !boardKnownGone(queryClient, org, board) ? read : "boardDeleted"
  return now === "undecided" || now === "boardDeleted"
    ? (knownSprintEnd(queryClient, org, board, sprint) ?? now)
    : now
}

/** What the cached reads of `board`'s plan and history show became of `sprint` (`sprintEndNow`). */
const sprintEndRead = (queryClient: QueryClient, org: string, board: string, sprint: number) => {
  const dated = <A extends object>(queryKey: QueryKey) => {
    const state = queryClient.getQueryState<A>(queryKey)
    if (state?.data === undefined || isNotFound(state.error)) return undefined
    const times = readTimesOf(state.data)
    return {
      data: state.data,
      sentAt: times?.sentAt ?? state.dataUpdatedAt,
      landedAt: times?.landedAt ?? state.dataUpdatedAt,
    }
  }
  const plan = dated<Plan>(planQueryKey(org, board))
  if (plan === undefined) return undefined
  const takenOff = sprintTakenOffAt(queryClient, sprint) ?? plan.landedAt
  return sprintEndAsRead(
    sprint,
    { ...plan, landedAt: Math.max(plan.landedAt, takenOff) },
    dated<BoardSprintList>(historyQueryKey(org, board)),
  )
}

/** Says how reads decided `write`, a deletion or close whose answer was lost. */
type Tell = (write: SprintEnd, outcome: SprintEndOutcome) => void

const decided = (outcome: ReturnType<typeof sprintEndNow>): outcome is SprintEndOutcome =>
  outcome === "closed" ||
  outcome === "deleted" ||
  outcome === "undecided" ||
  outcome === "boardDeleted"

/**
 * The member's deletions and closes whose answer was lost (`failedRequestAs`), each with the notice
 * that says it could not be confirmed, until the board's plan and history, as the page read them,
 * decide how its sprint ended (`sprintEndNow`). Deciding one takes the sprint off the caches, as it
 * ended either way, and lets its notice go (`dismiss`) for what the caller tells. A write of the
 * member's to the sprint that the server saved afterwards shows that none of them was saved, since
 * the server refuses every write to a deleted or closed sprint: their notices go, and nothing is
 * told, so no cache edit that write makes reads as someone's deletion or close. They outlive the
 * page that made them. The Plan page and the tests' client both keep them so, and decide them as
 * the reads of a board's plan and history land while its page shows it (`watch`).
 */
export const lostSprintEnds = <N>(dismiss: (notice: N) => void) => {
  let waiting: ReadonlyArray<{ readonly write: SprintEnd; readonly notice: N }> = []
  const end = (
    queryClient: QueryClient,
    write: SprintEnd,
    outcome: SprintEndOutcome,
    tell: Tell,
  ) => {
    // Its answer, which named the issues it moved, was lost: reads show where they are.
    storeSprintEnded(queryClient, write.org, write, undefined)
    tell(write, outcome)
  }
  /**
   * Decides each waiting deletion or close of a sprint of `board` that its plan and history as
   * cached now decide, which `tell` says. One whose sprint the plan no longer lists waits for a
   * read of the history sent after the plan's answer came, which this starts when no write of the
   * organization is pending; the read after the last one ends serves otherwise.
   */
  const read = (queryClient: QueryClient, org: string, board: string, tell: Tell) => {
    const outcomes = waiting.flatMap((each) =>
      orgKey(each.write.org) === orgKey(org) && each.write.board === board
        ? [{ ...each, outcome: sprintEndNow(queryClient, org, board, each.write.sprint) }]
        : [],
    )
    const ended = outcomes.filter((each) => decided(each.outcome))
    waiting = waiting.filter((each) => !ended.some(({ write }) => write === each.write))
    for (const { write, notice, outcome } of ended) {
      dismiss(notice)
      if (decided(outcome)) end(queryClient, write, outcome, tell)
    }
    if (outcomes.some(({ outcome }) => outcome === "unread") && !writingBoards(queryClient, org)) {
      void queryClient.refetchQueries(
        { queryKey: historyQueryKey(org, board), exact: true },
        { cancelRefetch: false },
      )
    }
  }
  return {
    /**
     * `write` failed without saying whether it was saved: the plan read before it ended, and the
     * board's history read now when that plan no longer lists the sprint, may decide it, which
     * `tell` says; otherwise it waits, with the notice `notice` shows.
     */
    failed: async (
      queryClient: QueryClient,
      write: SprintEnd,
      readHistory: (org: string, board: string, signal: AbortSignal) => Promise<BoardSprintList>,
      notice: () => N,
      tell: Tell,
    ) => {
      const now = () => sprintEndNow(queryClient, write.org, write.board, write.sprint)
      if (now() === "unread") {
        await queryClient
          .fetchQuery({
            queryKey: historyQueryKey(write.org, write.board),
            queryFn: ({ signal }) => readHistory(write.org, write.board, signal),
            staleTime: 0,
          })
          .catch(() => undefined)
      }
      const outcome = now()
      if (decided(outcome)) end(queryClient, write, outcome, tell)
      else waiting = [...waiting, { write, notice: notice() }]
    },
    /** The server saved `write`: no deletion or close of its sprint that waits was saved. */
    saved: (write: SprintWrite) => {
      const before = waiting.filter(
        (each) =>
          orgKey(each.write.org) === orgKey(write.org) && each.write.sprint === write.sprint,
      )
      waiting = waiting.filter((each) => !before.includes(each))
      for (const { notice } of before) dismiss(notice)
    },
    /**
     * Decides the waiting deletions and closes of `board`'s sprints by its plan and history as
     * cached now, and again each time a read of either lands or the cache stores one, whether or not
     * its answer changed: an equal answer keeps the cached object, dated as the newer read
     * (`readTimesOf`), so only the landing tells that a newer read came; and each time one fails,
     * as its 404 `board_not_found` tells the board is gone (`boardKnownGone`). Answers what stops
     * it.
     */
    watch: (queryClient: QueryClient, org: string, board: string, tell: Tell) => {
      read(queryClient, org, board, tell)
      const reads = [planQueryKey(org, board), historyQueryKey(org, board)]
      return queryClient.getQueryCache().subscribe((event) => {
        if (event.type !== "updated") return
        if (event.action.type !== "success" && event.action.type !== "error") return
        if (reads.some((queryKey) => matchQuery({ queryKey, exact: true }, event.query))) {
          read(queryClient, org, board, tell)
        }
      })
    },
    /** The deletions and closes that wait, in the order they failed. */
    waiting: (): ReadonlyArray<SprintEnd> => waiting.map(({ write }) => write),
  }
}
