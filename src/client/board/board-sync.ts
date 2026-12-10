import {
  hashKey,
  type Query,
  type QueryClient,
  type QueryFilters,
  type QueryKey,
} from "@tanstack/react-query"
import type {
  Board,
  BoardCard,
  CreateCardRequest,
  CreateCardResult,
  DeleteBoardRequest,
  MoveCardRequest,
  MoveCardResult,
  PlaceIssueRequest,
  Plan,
  PlanResult,
  SavedBoard,
  UpdateBoardRequest,
} from "../../shared/api.ts"
import { isNotFound, RequestFailed } from "../api.ts"
import {
  everyPlanQueryKey,
  placedPlan,
  placeMutationKey,
  placeScope,
  planQueryKey,
  replaceItem,
  withBoardCard,
} from "../plan/plan-view.ts"
import {
  boardQueryKey,
  boardWriteKey,
  everyBoardOnly,
  everyBoardQueryKey,
  moveMutationKey,
  replaceCard,
  savedBoardQueryKey,
  settingsMutationKey,
  withCard,
  withCardPlan,
} from "./board-view.ts"
import { covers, type OrgReads, type OrgViews, project, type Read } from "./projection.ts"
import {
  type CreateWrite,
  type MoveWrite,
  NO_WRITES,
  type OrgQueue,
  type OrgWrite,
  PlaceSkipped,
  type PlaceWrite,
  refusal,
  type SettingsSave,
  sentCreate,
  sentMove,
  sentPlacement,
} from "./writes.ts"

const [BOARD_READ] = everyBoardQueryKey("")
const [BOARD_WRITE] = boardWriteKey("")

/** Whether a board write of the organization is pending, so a read now could undo it on screen. */
export const writingBoards = (queryClient: QueryClient, org: string) =>
  queryClient.isMutating({ mutationKey: boardWriteKey(org) }) > 0

/**
 * Keeps every board and plan read in the cache for the session, also once no page shows it: each
 * may hold the newest facts of an issue, or the newest settings of a board, which every board and
 * plan shows and every write resolves its place from (`project`). An organization has at most
 * `MAX_BOARDS` boards, each with a board and a plan.
 */
export const keepBoardReads = (queryClient: QueryClient) =>
  queryClient.setQueryDefaults([BOARD_READ], { gcTime: Number.POSITIVE_INFINITY })

/**
 * Makes every mutation keyed under `boardWriteKey(org)` a board write. When one starts, it stops
 * the organization's board reads in flight, whose answers predate it. When the organization's last
 * pending write ends, it stops the reads that started meanwhile and reads the boards again, once,
 * however many writes ended with it, and lets go of the writes that ended, which the writes that
 * the board's moves, new issues, and placements keep (`KEPT_WRITES`). A board's first read would
 * otherwise not restart: the read again joins a read in flight while the board has no answer yet.
 */
export const syncBoardsWithWrites = (queryClient: QueryClient) => {
  const writes = queryClient.getMutationCache()
  return writes.subscribe((event) => {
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
    if (!ended) return
    void queryClient.invalidateQueries(boards)
    for (const write of writes.findAll({ mutationKey: boardWriteKey(org) })) {
      if (write.state.status !== "pending") writes.remove(write)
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
  readAgainInFlight(queryClient, org)
}

/**
 * Counts a comment the member added to the issue `key` on every cached plan and board of the
 * organization, which all show the issue as its newest read has it.
 */
export const storeComment = (queryClient: QueryClient, org: string, key: string) => {
  const counted = (card: BoardCard) => ({ ...card, comments: card.comments + 1 })
  editEveryCached<Plan>(queryClient, { queryKey: everyPlanQueryKey(org) }, (plan) =>
    replaceItem(plan, key, counted),
  )
  editEveryCached<Board>(queryClient, everyBoardOnly(org), (board) =>
    replaceCard(board, key, counted),
  )
}

/**
 * Stores the settings the server answered a save of a board's settings with, which every view of
 * the board shows from then on (`project`). The board's read keeps the settings it was listed
 * under until the board is read again.
 */
export const storeSavedBoard = (queryClient: QueryClient, org: string, saved: SavedBoard) =>
  queryClient.setQueryData(savedBoardQueryKey(org, saved.id), saved)

/** Shows a placement's stored plan on every cached plan and board of the organization. */
export const storePlacement = (queryClient: QueryClient, org: string, result: PlanResult) => {
  editEveryCached<Plan>(queryClient, { queryKey: everyPlanQueryKey(org) }, (plan) =>
    placedPlan(plan, result),
  )
  editEveryCached<Board>(queryClient, everyBoardOnly(org), (board) =>
    withCardPlan(board, result.key, result.plan),
  )
  readAgainInFlight(queryClient, org)
}

/**
 * Starts again every read of the organization's boards and plans in flight. Its answer may predate
 * a write the server has just stored, and it would land as the newest read and show the write's
 * issue where it was before. A read that no page shows is let go, and the last write's end reads
 * its board or plan again.
 */
const readAgainInFlight = (queryClient: QueryClient, org: string) => {
  const reading = queryClient
    .getQueryCache()
    .findAll({ queryKey: everyBoardQueryKey(org), fetchStatus: "fetching" })
  for (const { queryKey } of reading) {
    void queryClient.cancelQueries({ queryKey, exact: true })
    void queryClient.refetchQueries({ queryKey, exact: true })
  }
}

/**
 * The organization's cached boards, plans, and saved settings as the server answered them, and
 * when. A board that answered 404 keeps its last answer in the cache, which nothing may act on.
 */
export const orgReads = (queryClient: QueryClient, org: string): OrgReads => {
  const boards = new Map<string, Read<Board>>()
  const plans = new Map<string, Read<Plan>>()
  const saved = new Map<string, Read<SavedBoard>>()
  for (const { queryKey, queryHash, state } of queryClient
    .getQueryCache()
    .findAll({ queryKey: everyBoardQueryKey(org) })) {
    if (state.data === undefined || isNotFound(state.error)) continue
    const id = String(queryKey.at(-1))
    const readAt = state.dataUpdatedAt
    if (queryHash === hashKey(boardQueryKey(org, id))) {
      boards.set(id, { data: state.data as Board, readAt })
    } else if (queryHash === hashKey(planQueryKey(org, id))) {
      plans.set(id, { data: state.data as Plan, readAt })
    } else if (queryHash === hashKey(savedBoardQueryKey(org, id))) {
      saved.set(id, { data: state.data as SavedBoard, readAt })
    }
  }
  return { boards, plans, saved }
}

/**
 * How long a card move, new issue, or placement stays in the mutation cache once it ends: until
 * the organization's last pending write ends (`syncBoardsWithWrites`). A write on its way rests
 * on how each write made before it ended (`orgQueue`), however long it waits, as offline.
 */
const KEPT_WRITES = { gcTime: Number.POSITIVE_INFINITY } as const

const isOrgWrite = (variables: unknown): variables is OrgWrite => {
  const tag = (variables as { readonly _tag?: unknown } | undefined)?._tag
  return tag === "Move" || tag === "Place" || tag === "Create"
}

/** The organization's writes as the mutation cache holds them, in the order the member made them. */
export const orgQueue = (queryClient: QueryClient, org: string): OrgQueue => {
  const pending: Array<OrgWrite> = []
  const saving: Array<SettingsSave> = []
  const failed = new Map<OrgWrite, Error>()
  const unplaced: Array<OrgWrite> = []
  const created = new Map<string, string>()
  const settings = hashKey(settingsMutationKey(org))
  for (const { options, state } of queryClient
    .getMutationCache()
    .findAll({ mutationKey: boardWriteKey(org) })) {
    const { variables: write, status, error } = state
    const key = options.mutationKey
    if (status === "pending" && key !== undefined && hashKey(key) === settings) {
      saving.push({ request: write as UpdateBoardRequest, after: pending.length })
    }
    if (!isOrgWrite(write)) continue
    if (status === "pending") pending.push(write)
    if (status === "error" && error !== null) failed.set(write, error)
    if (status !== "success") continue
    const answer = state.data as { readonly orderSaved?: boolean; readonly card?: BoardCard }
    if (answer.orderSaved === false) unplaced.push(write)
    if (write._tag === "Create" && answer.card !== undefined)
      created.set(write.key, answer.card.key)
  }
  return { pending, saving, failed, unplaced, created }
}

/** The organization's writes on their way, in the order the member made them. */
export const pendingWrites = (queryClient: QueryClient, org: string): ReadonlyArray<OrgWrite> =>
  orgQueue(queryClient, org).pending

/**
 * The organization's cached boards and plans as the server answered them, without the writes on
 * their way: what a write resolves its place from when its turn comes, and Undo its rank.
 */
const orgBase = (queryClient: QueryClient, org: string): OrgViews =>
  project(orgReads(queryClient, org), NO_WRITES)

/** The organization's cached boards and plans as they show now, with every write on its way. */
export const orgViews = (queryClient: QueryClient, org: string): OrgViews =>
  project(orgReads(queryClient, org), orgQueue(queryClient, org))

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
 * Reads the board `write` was made on, or its plan for a placement, and stores the answer, when
 * the cached read leaves out a repository or column that the board's newest settings show
 * (`covers`), so the write resolves its place from a listing of every issue those settings show.
 * The read goes past the query cache, as `readBoardsAgain` does. A read that fails fails the
 * write, which sends nothing.
 */
const readCovering = async (
  queryClient: QueryClient,
  org: string,
  write: OrgWrite,
  reads: BoardReads,
) => {
  if (covers(orgReads(queryClient, org), write)) return
  if (write._tag === "Place") {
    queryClient.setQueryData(planQueryKey(org, write.board), await reads.plan(org, write.board))
  } else {
    queryClient.setQueryData(boardQueryKey(org, write.board), await reads.board(org, write.board))
  }
}

/**
 * Reads again the organization's cached boards and plans that a page shows or that a write on its
 * way was made on, and stores the answers: what the member sees, and what the writes resolve their
 * places from. Every other board and plan reads itself again when a page shows it, once no write
 * is pending. The reads go past the query cache, so a write that starts meanwhile, which stops the
 * organization's reads, does not stop these. A read that fails leaves its board or plan as it was.
 */
const readBoardsAgain = (queryClient: QueryClient, org: string, reads: BoardReads) => {
  readAgainInFlight(queryClient, org)
  const madeOn = new Set(
    pendingWrites(queryClient, org).map((write) =>
      hashKey(
        write._tag === "Place" ? planQueryKey(org, write.board) : boardQueryKey(org, write.board),
      ),
    ),
  )
  const cache = queryClient.getQueryCache()
  const needed = (query: Query) => query.getObserversCount() > 0 || madeOn.has(query.queryHash)
  const reading = [
    ...cache.findAll(everyBoardOnly(org)).map((query) => ({
      query,
      read: () => reads.board(org, String(query.queryKey.at(-1))),
    })),
    ...cache.findAll({ queryKey: everyPlanQueryKey(org) }).map((query) => ({
      query,
      read: () => reads.plan(org, String(query.queryKey.at(-1))),
    })),
  ].filter(({ query }) => needed(query))
  return Promise.allSettled(
    reading.map(async ({ query, read }) => queryClient.setQueryData(query.queryKey, await read())),
  )
}

/**
 * What every card move of the organization shares, wherever it is made: it waits for the writes
 * made before it, the Plan page's placements among them, and what it sends comes from the board it
 * was made on as the server has it when its turn comes. It is not sent when that board no longer
 * reads its card's repository or shows the column it goes to (`OffBoard`), when an earlier move of
 * the same card was not saved (`MoveSkipped`), or when it was dropped beside an issue whose move or
 * placement made before it was not saved (`NeighbourNotSaved`). When that board's read leaves out
 * what its newest settings show, it is read first (`readCovering`). `send` makes the request; its
 * answer comes back with the request and the Undo the move then offers. A move that Forgejo
 * applied only in part changed the issue in ways the client cannot tell, so every cached board and
 * plan of the organization that a page shows or a write on its way was made on is read again with
 * `reads` before the write queued behind it starts.
 */
export const moveWrites = (
  queryClient: QueryClient,
  org: string,
  send: (request: MoveCardRequest) => Promise<MoveCardResult>,
  reads: BoardReads,
) => ({
  mutationKey: moveMutationKey(org),
  scope: placeScope(org),
  ...KEPT_WRITES,
  mutationFn: async (write: MoveWrite) => {
    await readCovering(queryClient, org, write, reads)
    const queue = orgQueue(queryClient, org)
    const base = orgBase(queryClient, org)
    const refused = refusal(write, queue, base.boards)
    if (refused !== undefined) throw refused
    const stored = base.boards.get(write.board)
    const sent = sentMove(stored, write, queue.created)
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
 * it when its turn comes, read first when its read leaves out what the board's newest settings
 * show (`readCovering`). It is not sent when it was dropped beside an issue whose move or placement
 * made before it was not saved (`NeighbourNotSaved`), or when it no longer fits that plan
 * (`PlaceSkipped`).
 */
export const placeWrites = (
  queryClient: QueryClient,
  org: string,
  send: (request: PlaceIssueRequest) => Promise<PlanResult>,
  reads: BoardReads,
) => ({
  mutationKey: placeMutationKey(org),
  scope: placeScope(org),
  ...KEPT_WRITES,
  mutationFn: async (write: PlaceWrite) => {
    await readCovering(queryClient, org, write, reads)
    const queue = orgQueue(queryClient, org)
    const base = orgBase(queryClient, org)
    const refused = refusal(write, queue, base.boards)
    if (refused !== undefined) throw refused
    const stored = base.plans.get(write.board)
    const request = sentPlacement(stored, write, queue.created)
    if (request === undefined) throw new PlaceSkipped()
    return send(request)
  },
})

/**
 * What every save of a board's settings shares, a column drag's among them: it goes in the
 * organization's one queue with its moves, new issues, and placements, so a write the member makes
 * after it is sent once its answer is stored (`storeSavedBoard`, in the page's `onSuccess`) and
 * resolves its place by the saved settings, or by the stored ones when the save fails. While it
 * waits, every view of the board shows by the settings it sends (`project`).
 */
export const settingsWrites = (
  org: string,
  send: (request: UpdateBoardRequest) => Promise<SavedBoard>,
) => ({
  mutationKey: settingsMutationKey(org),
  scope: placeScope(org),
  mutationFn: send,
})

/**
 * What every deletion of a board shares: it goes in the organization's one queue, after the writes
 * the member made on the board before it.
 */
export const boardDeletes = (
  org: string,
  send: (request: DeleteBoardRequest) => Promise<void>,
) => ({
  mutationKey: [...boardWriteKey(org), "delete"],
  scope: placeScope(org),
  mutationFn: send,
})

/**
 * What every new issue of the organization shares: it waits for the writes made before it, and
 * goes first in its column as the board it was made on has it when its turn comes, read first when
 * its read leaves out what its newest settings show (`readCovering`). It is not sent when that
 * board no longer reads its repository or shows its column (`OffBoard`).
 */
export const createWrites = (
  queryClient: QueryClient,
  org: string,
  send: (request: CreateCardRequest) => Promise<CreateCardResult>,
  reads: BoardReads,
) => ({
  mutationKey: [...boardWriteKey(org), "create"],
  scope: placeScope(org),
  ...KEPT_WRITES,
  mutationFn: async (write: CreateWrite) => {
    await readCovering(queryClient, org, write, reads)
    const queue = orgQueue(queryClient, org)
    const { boards } = orgBase(queryClient, org)
    const refused = refusal(write, queue, boards)
    if (refused !== undefined) throw refused
    return send(sentCreate(boards.get(write.board), write, queue.created))
  },
})
