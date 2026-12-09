import { type QueryClient, QueryObserver } from "@tanstack/react-query"
import type {
  Board,
  BoardCard,
  CreateCardRequest,
  CreateCardResult,
  MoveCardRequest,
  MoveCardResult,
  Plan,
  PlanResult,
} from "../../shared/api.ts"
import { RequestFailed } from "../api.ts"
import { everyPlanQueryKey, placedPlan, placeScope, withBoardCard } from "../plan/plan-view.ts"
import {
  boardQueryKey,
  boardWriteKey,
  type CreateWrite,
  everyBoardOnly,
  everyBoardQueryKey,
  type MoveWrite,
  moveMutationKey,
  sentCreate,
  sentMove,
  unsavedBasis,
  withCardPlan,
  withStoredCard,
} from "./board-view.ts"

const [BOARD_WRITE] = boardWriteKey("")

/** Whether a board write of the organization is pending, so a read now could undo it on screen. */
export const writingBoards = (queryClient: QueryClient, org: string) =>
  queryClient.isMutating({ mutationKey: boardWriteKey(org) }) > 0

/**
 * Makes every mutation keyed under `boardWriteKey(org)` a board write. When one starts, it stops
 * the organization's board reads in flight, whose answers predate it, and keeps every board and
 * plan of the organization in the cache, also once no page shows it, since a write queued behind
 * it resolves its place from them when its turn comes. When the organization's last pending write
 * ends, it stops the reads that started meanwhile and reads the boards again, once, however many
 * writes ended with it, and lets the boards and plans it kept go. A board's first read would
 * otherwise not restart: the read again joins a read in flight while the board has no answer yet.
 */
export const syncBoardsWithWrites = (queryClient: QueryClient) => {
  // By organization, a way to let go of each board or plan kept, by its query's hash.
  const kept = new Map<string, Map<string, () => void>>()
  const keep = (org: string) => {
    const held = kept.get(org) ?? new Map<string, () => void>()
    kept.set(org, held)
    const queries = queryClient.getQueryCache().findAll({ queryKey: everyBoardQueryKey(org) })
    for (const query of queries.filter((each) => !held.has(each.queryHash))) {
      // An observer that never reads keeps the query, and leaves the query's options as they are.
      const observer = new QueryObserver(queryClient, {
        ...query.options,
        queryKey: query.queryKey,
        enabled: false,
      })
      const release = observer.subscribe(() => {})
      held.set(query.queryHash, release)
    }
  }
  const letGo = (org: string) => {
    for (const release of kept.get(org)?.values() ?? []) release()
    kept.delete(org)
  }
  return queryClient.getMutationCache().subscribe((event) => {
    if (event.type !== "updated") return
    const [scope, org] = event.mutation.options.mutationKey ?? []
    if (scope !== BOARD_WRITE || typeof org !== "string") return
    const started = event.action.type === "pending"
    const ended =
      (event.action.type === "success" || event.action.type === "error") &&
      !writingBoards(queryClient, org)
    if (!started && !ended) return
    const boards = { queryKey: everyBoardQueryKey(org) }
    void queryClient.cancelQueries(boards)
    if (started) keep(org)
    if (ended) {
      void queryClient.invalidateQueries(boards)
      letGo(org)
    }
  })
}

/**
 * Shows a board move or new issue as the server answered it on every cached plan and board of the
 * organization: in its column and at its rank on every board that shows that column and its
 * repository, and off every board that hides the column. A write queued behind it resolves its
 * neighbours from these boards and plans when its turn comes.
 */
export const storeBoardCard = (queryClient: QueryClient, org: string, card: BoardCard) => {
  queryClient.setQueriesData<Plan>({ queryKey: everyPlanQueryKey(org) }, (plan) =>
    plan === undefined ? plan : withBoardCard(plan, card),
  )
  queryClient.setQueriesData<Board>(everyBoardOnly(org), (board) =>
    board === undefined ? board : withStoredCard(board, card),
  )
}

/** Shows a placement's stored plan on every cached plan and board of the organization. */
export const storePlacement = (queryClient: QueryClient, org: string, result: PlanResult) => {
  queryClient.setQueriesData<Plan>({ queryKey: everyPlanQueryKey(org) }, (plan) =>
    plan === undefined ? plan : placedPlan(plan, result),
  )
  queryClient.setQueriesData<Board>(everyBoardOnly(org), (board) =>
    board === undefined ? board : withCardPlan(board, result.key, result.plan),
  )
}

/** How a board write reads a board or plan of the organization. */
export type BoardReads = {
  readonly board: (org: string, board: string) => Promise<Board>
  readonly plan: (org: string, board: string) => Promise<Plan>
}

/**
 * Reads every cached board and plan of the organization again and stores the answers. The reads
 * go past the query cache, so a write that starts meanwhile, which stops the organization's
 * reads, does not stop these. A read that fails leaves its board or plan as it was.
 */
const readBoardsAgain = (queryClient: QueryClient, org: string, reads: BoardReads) => {
  const cache = queryClient.getQueryCache()
  const reading = [
    ...cache.findAll(everyBoardOnly(org)).map(({ queryKey }) => ({
      queryKey,
      read: () => reads.board(org, String(queryKey.at(-1))),
    })),
    ...cache.findAll({ queryKey: everyPlanQueryKey(org) }).map(({ queryKey }) => ({
      queryKey,
      read: () => reads.plan(org, String(queryKey.at(-1))),
    })),
  ]
  return Promise.allSettled(
    reading.map(async ({ queryKey, read }) => queryClient.setQueryData(queryKey, await read())),
  )
}

/**
 * A move that was not sent because an earlier move of the same card, which the board showed it
 * after, was not saved. A move skipped in turn names the move that failed first.
 */
export class MoveSkipped extends Error {
  /** The earlier move that failed. */
  readonly after: MoveWrite
  /** Why the server did not save it. */
  readonly reason: Error

  constructor(after: MoveWrite, reason: Error) {
    super("An earlier move of the card was not saved")
    this.after = reason instanceof MoveSkipped ? reason.after : after
    this.reason = reason instanceof MoveSkipped ? reason.reason : reason
  }
}

/**
 * What every card move of the organization shares, wherever it is made: it waits for the writes
 * made before it, the Plan page's placements among them, and what it sends comes from the board it
 * was made on as the server has it when its turn comes. It is not sent when an earlier move of the
 * same card was not saved (`MoveSkipped`). `send` makes the request; its answer comes back with
 * the request and the Undo the move then offers. A move that Forgejo applied only in part changed
 * the issue in ways the client cannot tell, so every cached board and plan of the organization is
 * read again with `reads` before the write queued behind it starts.
 */
export const moveWrites = (
  queryClient: QueryClient,
  org: string,
  send: (request: MoveCardRequest) => Promise<MoveCardResult>,
  reads: BoardReads,
) => ({
  mutationKey: moveMutationKey(org),
  scope: placeScope(org),
  mutationFn: async (write: MoveWrite) => {
    const unsaved = new Map(
      queryClient
        .getMutationCache()
        .findAll({ mutationKey: moveMutationKey(org), status: "error" })
        .flatMap(({ state }) =>
          state.error === null ? [] : [[state.variables as MoveWrite, state.error] as const],
        ),
    )
    const after = unsavedBasis(write, [...unsaved.keys()])
    const reason = after === undefined ? undefined : unsaved.get(after)
    if (after !== undefined && reason !== undefined) throw new MoveSkipped(after, reason)
    const sent = sentMove(queryClient.getQueryData<Board>(boardQueryKey(org, write.board)), write)
    try {
      return { ...(await send(sent.request)), ...sent }
    } catch (error) {
      if (error instanceof RequestFailed && error.code === "move_partly_applied") {
        await readBoardsAgain(queryClient, org, reads)
      }
      throw error
    }
  },
})

/**
 * What every new issue of the organization shares: it waits for the writes made before it, and
 * goes first in its column as the board it was made on has it when its turn comes.
 */
export const createWrites = (
  queryClient: QueryClient,
  org: string,
  send: (request: CreateCardRequest) => Promise<CreateCardResult>,
) => ({
  mutationKey: [...boardWriteKey(org), "create"],
  scope: placeScope(org),
  mutationFn: ({ board, request }: CreateWrite) =>
    send(sentCreate(queryClient.getQueryData<Board>(boardQueryKey(org, board)), request)),
})
