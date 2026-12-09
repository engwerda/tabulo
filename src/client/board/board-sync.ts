import {
  type QueryClient,
  type QueryFilters,
  type QueryKey,
  QueryObserver,
} from "@tanstack/react-query"
import type {
  Board,
  BoardCard,
  CreateCardRequest,
  CreateCardResult,
  MoveCardRequest,
  MoveCardResult,
  PlaceIssueRequest,
  Plan,
  PlanResult,
} from "../../shared/api.ts"
import { isNotFound, RequestFailed } from "../api.ts"
import {
  everyPlanQueryKey,
  type PlaceWrite,
  placedPlan,
  placeMutationKey,
  placeScope,
  planQueryKey,
  sentPlacement,
  withBoardCard,
} from "../plan/plan-view.ts"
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
  withCard,
  withCardPlan,
} from "./board-view.ts"
import {
  type OrgReads,
  type OrgViews,
  type OrgWrite,
  project,
  type Read,
  unsavedNeighbour,
} from "./projection.ts"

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
 * Changes a cached board or plan without changing when the server answered it, which says whose
 * plans are newest when two caches disagree (`project`). Nothing when it is not cached.
 */
export const editCached = <A>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  edit: (data: A) => A,
) => {
  const readAt = queryClient.getQueryState(queryKey)?.dataUpdatedAt
  queryClient.setQueryData<A>(
    queryKey,
    (data) => (data === undefined ? data : edit(data)),
    readAt === undefined ? {} : { updatedAt: readAt },
  )
}

/** `editCached` for every cached query that `filters` finds. */
const editEveryCached = <A>(
  queryClient: QueryClient,
  filters: QueryFilters,
  edit: (data: A) => A,
) => {
  for (const { queryKey } of queryClient.getQueryCache().findAll(filters)) {
    editCached(queryClient, queryKey, edit)
  }
}

/**
 * Shows a board move or new issue as the server answered it on every cached plan and board of the
 * organization: in its column and at its rank on every board that shows that column and its
 * repository, and off every board that hides the column. A write queued behind it resolves its
 * neighbours from these boards and plans when its turn comes. A move on its way shows on them by
 * the same rules (`project`).
 */
export const storeBoardCard = (queryClient: QueryClient, org: string, card: BoardCard) => {
  editEveryCached<Plan>(queryClient, { queryKey: everyPlanQueryKey(org) }, (plan) =>
    withBoardCard(plan, card),
  )
  editEveryCached<Board>(queryClient, everyBoardOnly(org), (board) => withCard(board, card))
}

/** Shows a placement's stored plan on every cached plan and board of the organization. */
export const storePlacement = (queryClient: QueryClient, org: string, result: PlanResult) => {
  editEveryCached<Plan>(queryClient, { queryKey: everyPlanQueryKey(org) }, (plan) =>
    placedPlan(plan, result),
  )
  editEveryCached<Board>(queryClient, everyBoardOnly(org), (board) =>
    withCardPlan(board, result.key, result.plan),
  )
}

/**
 * The organization's cached boards and plans as the server answered them, and when. A board that
 * answered 404 keeps its last answer in the cache, which nothing may act on.
 */
export const orgReads = (queryClient: QueryClient, org: string): OrgReads => {
  const boards = new Map<string, Read<Board>>()
  const plans = new Map<string, Read<Plan>>()
  const boardKeyLength = boardQueryKey(org, "").length
  for (const { queryKey, state } of queryClient
    .getQueryCache()
    .findAll({ queryKey: everyBoardQueryKey(org) })) {
    if (state.data === undefined || isNotFound(state.error)) continue
    const id = String(queryKey.at(-1))
    const readAt = state.dataUpdatedAt
    if (queryKey.length === boardKeyLength) boards.set(id, { data: state.data as Board, readAt })
    else plans.set(id, { data: state.data as Plan, readAt })
  }
  return { boards, plans }
}

const isOrgWrite = (variables: unknown): variables is OrgWrite => {
  const tag = (variables as { readonly _tag?: unknown } | undefined)?._tag
  return tag === "Move" || tag === "Place"
}

/** The organization's moves and placements in `status`, in the order the member made them. */
const orgWrites = (queryClient: QueryClient, org: string, status: "pending" | "error") =>
  queryClient
    .getMutationCache()
    .findAll({ mutationKey: boardWriteKey(org), status })
    .flatMap((mutation) => {
      const { variables, error } = mutation.state
      return isOrgWrite(variables) ? [{ write: variables, error }] : []
    })

/** The organization's moves and placements on their way, in the order the member made them. */
export const pendingWrites = (queryClient: QueryClient, org: string): ReadonlyArray<OrgWrite> =>
  orgWrites(queryClient, org, "pending").map(({ write }) => write)

/** The organization's moves and placements that ended without being saved, and why. */
export const failedWrites = (queryClient: QueryClient, org: string) =>
  new Map(
    orgWrites(queryClient, org, "error").flatMap(({ write, error }) =>
      error === null ? [] : [[write, error] as const],
    ),
  )

/** The organization's cached boards and plans as they show now, with every write on its way. */
export const orgViews = (queryClient: QueryClient, org: string): OrgViews =>
  project(orgReads(queryClient, org), pendingWrites(queryClient, org))

/**
 * Runs `undo` once no write of the organization is pending; otherwise `wait` says so and offers it
 * again. Undo names the rank a card had, which the board can show where the server will put it
 * only among ranks the server has stored, never among the ranks the writes on their way show.
 */
export const undoWhenSaved = (
  queryClient: QueryClient,
  org: string,
  undo: () => void,
  wait: (again: () => void) => void,
) => {
  const attempt = () => (writingBoards(queryClient, org) ? wait(attempt) : undo())
  attempt()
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
 * A move or placement that was not sent because it was dropped beside an issue whose own write,
 * made before it, was not saved, so the page showed that issue where it is not.
 */
export class NeighbourNotSaved extends Error {
  /** The neighbour's write that was not saved. */
  readonly neighbour: OrgWrite

  constructor(neighbour: OrgWrite) {
    super("A neighbour's move was not saved")
    this.neighbour = neighbour
  }
}

/** A placement that no longer fit the plan when its turn came, so it was not sent. */
export class PlaceSkipped extends Error {
  constructor() {
    super("The placement no longer fits the plan")
  }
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
 * Throws `NeighbourNotSaved` when `write` was dropped beside an issue whose own write, made before
 * it, was not saved.
 */
const refuseUnsavedNeighbour = (write: OrgWrite, unsaved: ReadonlyMap<OrgWrite, Error>) => {
  const neighbour = unsavedNeighbour(write, [...unsaved.keys()])
  if (neighbour !== undefined) throw new NeighbourNotSaved(neighbour)
}

/**
 * What every card move of the organization shares, wherever it is made: it waits for the writes
 * made before it, the Plan page's placements among them, and what it sends comes from the board it
 * was made on as the server has it when its turn comes. It is not sent when an earlier move of the
 * same card was not saved (`MoveSkipped`), or when it was dropped beside an issue whose move or
 * placement made before it was not saved (`NeighbourNotSaved`). `send` makes the request; its
 * answer comes back with the request and the Undo the move then offers. A move that Forgejo
 * applied only in part changed the issue in ways the client cannot tell, so every cached board and
 * plan of the organization is read again with `reads` before the write queued behind it starts.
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
    const unsaved = failedWrites(queryClient, org)
    const after = unsavedBasis(write, [...unsaved.keys()])
    const reason = after === undefined ? undefined : unsaved.get(after)
    if (after !== undefined && reason !== undefined) throw new MoveSkipped(after, reason)
    refuseUnsavedNeighbour(write, unsaved)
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
 * What every placement of the organization shares: it waits for the writes made before it, the
 * board's moves among them, and its neighbours come from the plan it was made on as the server has
 * it when its turn comes. It is not sent when it was dropped beside an issue whose move or
 * placement made before it was not saved (`NeighbourNotSaved`), or when it no longer fits that
 * plan (`PlaceSkipped`).
 */
export const placeWrites = (
  queryClient: QueryClient,
  org: string,
  send: (request: PlaceIssueRequest) => Promise<PlanResult>,
) => ({
  mutationKey: placeMutationKey(org),
  scope: placeScope(org),
  mutationFn: async (write: PlaceWrite) => {
    refuseUnsavedNeighbour(write, failedWrites(queryClient, org))
    const request = sentPlacement(
      queryClient.getQueryData<Plan>(planQueryKey(org, write.board)),
      write,
    )
    if (request === undefined) throw new PlaceSkipped()
    return send(request)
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
