// The client's write path against the worker: the board's and Plan page's caches in a QueryClient,
// writes queued in their shared scope with the mutation options the pages use, the projection the
// pages show, and requests that reach the worker over HTTP, where placementRank ranks on D1.

import {
  hashKey,
  MutationObserver,
  QueryClient,
  type QueryKey,
  QueryObserver,
} from "@tanstack/react-query"
import { Schema } from "effect"
import { RequestFailed } from "../src/client/api.ts"
import {
  createWrites,
  moveWrites,
  orgViews,
  pendingWrites,
  placeWrites,
  storeBoardCard,
  storePlacement,
  syncBoardsWithWrites,
  undoWhenSaved,
} from "../src/client/board/board-sync.ts"
import {
  boardQueryKey,
  type CardDrop,
  type CardMove,
  cardLanding,
} from "../src/client/board/board-view.ts"
import {
  type CreateWrite,
  type MoveWrite,
  madeCreate,
  madeMove,
  madePlacement,
  type OrgWrite,
  type PlaceWrite,
} from "../src/client/board/writes.ts"
import { type Placement, planQueryKey } from "../src/client/plan/plan-view.ts"
import {
  Board,
  type BoardCard,
  CreateCardResult,
  MoveCardResult,
  Plan,
  PlanResult,
} from "../src/shared/api.ts"
import { type Call, postJson } from "./harness.ts"

const MADE_AT = "2026-11-09T12:00:00Z"

export type Settled =
  | { readonly status: "fulfilled"; readonly value: unknown }
  | { readonly status: "rejected"; readonly reason: unknown }

const deferred = <A = void>() => {
  let resolve: (value: A) => void = () => {}
  let reject: (error: Error) => void = () => {}
  const promise = new Promise<A>((ok, fail) => {
    resolve = ok
    reject = fail
  })
  return { promise, resolve, reject }
}

/** A board or the plan of a board, as a page reads it. */
export type ViewId = { readonly kind: "board" | "plan"; readonly board: string }

/**
 * A member of `org` signed in with `cookie`. `readBoard` and `readPlan` store what the worker
 * answers in the caches at once, each read later than the one before. `open` reads a board or plan
 * as its page does, through the query cache, and so does every read that the board writes' sync
 * starts: each takes the worker's answer when it starts and holds it until `land` lets it land.
 * Writes wait, as they do offline, until `step` lets the next one go, which then resolves what it
 * sends from the caches and sends it, or until `fail` makes it fail as a refused request would.
 */
export const orgClient = (call: Call, cookie: string, org = "acme") => {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
      mutations: { gcTime: Number.POSITIVE_INFINITY },
    },
  })
  syncBoardsWithWrites(queryClient)
  let clock = 1
  const get = async <A>(path: string, schema: Schema.Decoder<A>) => {
    const response = await call(path, { headers: { cookie } })
    if (response.status !== 200) throw new Error(`${path} answered ${response.status}`)
    return Schema.decodeUnknownSync(schema)(await response.json())
  }
  const query = (board: string) => new URLSearchParams({ org, board })
  const fetchBoard = (_: string, board: string) => get(`/api/board?${query(board)}`, Board)
  const fetchPlan = (_: string, board: string) => get(`/api/plan?${query(board)}`, Plan)
  const readBoard = async (board: string) => {
    const read = await fetchBoard(org, board)
    queryClient.setQueryData(boardQueryKey(org, board), read, { updatedAt: clock++ })
    return read
  }
  const readPlan = async (board: string) => {
    const read = await fetchPlan(org, board)
    queryClient.setQueryData(planQueryKey(org, board), read, { updatedAt: clock++ })
    return read
  }

  // Reads as the pages make them. Each read takes the worker's answer when it starts, then waits
  // for `land`; a read started again replaces the one it stopped.
  const viewKey = ({ kind, board }: ViewId): QueryKey =>
    kind === "board" ? boardQueryKey(org, board) : planQueryKey(org, board)
  const holding = new Map<string, { readonly view: ViewId; readonly land: () => void }>()
  const answering = new Set<Promise<unknown>>()
  const readFn = (view: ViewId) => async () => {
    const held = deferred()
    holding.set(hashKey(viewKey(view)), { view, land: () => held.resolve() })
    const answer = (view.kind === "board" ? fetchBoard : fetchPlan)(org, view.board)
    answering.add(answer)
    const data = await answer.finally(() => answering.delete(answer))
    await held.promise
    return data
  }
  /** Waits until every read started so far has the worker's answer in hand. */
  const answered = async () => {
    while (answering.size > 0) await Promise.allSettled([...answering])
  }
  const opened = new Map<string, () => void>()
  /** Opens a board or plan as its page does, which reads it. */
  const open = async (view: ViewId) => {
    const key = viewKey(view)
    if (opened.has(hashKey(key))) throw new Error(`${view.kind} ${view.board} is open`)
    const observer = new QueryObserver(queryClient, { queryKey: key, queryFn: readFn(view) })
    opened.set(
      hashKey(key),
      observer.subscribe(() => {}),
    )
    await answered()
  }
  /** Closes a board or plan, which then leaves the cache as it does once no page shows it. */
  const close = (view: ViewId) => {
    const key = viewKey(view)
    opened.get(hashKey(key))?.()
    opened.delete(hashKey(key))
    queryClient.removeQueries({ queryKey: key, exact: true })
  }
  /** Reads an open board or plan again, as its page's refresh does. */
  const refresh = async (view: ViewId) => {
    void queryClient.refetchQueries({ queryKey: viewKey(view), exact: true })
    await answered()
  }
  /** The reads in flight, each holding the answer it took. */
  const reading = (): ReadonlyArray<ViewId> =>
    [...holding].flatMap(([hash, { view }]) =>
      queryClient.getQueryCache().get(hash)?.state.fetchStatus === "fetching" ? [view] : [],
    )
  /** Lets the read in flight of `view` land, and waits until the cache has its answer. */
  const land = async (view: ViewId) => {
    const hash = hashKey(viewKey(view))
    const held = holding.get(hash)
    const cached = queryClient.getQueryCache().get(hash)
    if (held === undefined || cached?.state.fetchStatus !== "fetching") {
      throw new Error(`no read of ${view.kind} ${view.board} is in flight`)
    }
    holding.delete(hash)
    held.land()
    for (let tick = 0; tick < 100 && cached?.state.fetchStatus === "fetching"; tick += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    await answered()
  }

  const post =
    <A>(path: string, schema: Schema.Decoder<A>) =>
    async (body: unknown): Promise<A> => {
      const response = await postJson(call, cookie, path, body)
      const json = (await response.json()) as { error?: string; code?: string }
      if (response.status !== 200) {
        throw new RequestFailed(json.error ?? path, response.status, json.code)
      }
      return Schema.decodeUnknownSync(schema)(json)
    }

  const gates = new Map<object, ReturnType<typeof deferred<void>>>()
  const queue: Array<{ readonly write: object; readonly result: Promise<Settled> }> = []
  /** Every request each write sent, in order. */
  const sent: Array<{ readonly path: string; readonly body: unknown }> = []
  let next = 0
  const sending =
    <A>(path: string, schema: Schema.Decoder<A>) =>
    (body: unknown) => {
      sent.push({ path, body })
      return post(path, schema)(body)
    }
  const enqueue = <W extends object, R>(
    options: { readonly mutationFn: (write: W) => Promise<R> } & object,
    write: W,
  ) => {
    const held = deferred()
    // A write refused before its turn throws when its turn comes, not as soon as it is refused.
    held.promise.catch(() => {})
    gates.set(write, held)
    const result = new MutationObserver(queryClient, {
      ...options,
      mutationFn: async (variables: W) => {
        await held.promise
        return options.mutationFn(variables)
      },
    })
      .mutate(write)
      .then(
        (value): Settled => ({ status: "fulfilled", value }),
        (reason): Settled => ({ status: "rejected", reason }),
      )
    queue.push({ write, result })
    return write
  }

  const moves = {
    ...moveWrites(queryClient, org, sending("/api/board/move", MoveCardResult), {
      board: fetchBoard,
      plan: fetchPlan,
    }),
    onSuccess: ({ card }: MoveCardResult) => storeBoardCard(queryClient, org, card),
  }
  const placements = {
    ...placeWrites(queryClient, org, sending("/api/plan/place", PlanResult)),
    onSuccess: (result: PlanResult) => storePlacement(queryClient, org, result),
  }
  const creates = {
    ...createWrites(queryClient, org, sending("/api/board/issues", CreateCardResult)),
    onSuccess: ({ card }: CreateCardResult) => storeBoardCard(queryClient, org, card),
  }

  const views = () => orgViews(queryClient, org)
  const shownBoard = (board: string) => {
    const shown = views().boards.get(board)
    if (shown === undefined) throw new Error(`board ${board} is not cached`)
    return shown
  }

  /** A move made on `board` as it shows now, queued behind the writes on their way. */
  const move = (board: string, cardMove: CardMove, undoing = false): MoveWrite => {
    const write = madeMove(shownBoard(board), cardMove, {
      ahead: pendingWrites(queryClient, org),
      undoing,
      madeAt: MADE_AT,
    })
    if (write === undefined) throw new Error(`board ${board} does not show ${cardMove.key}`)
    return enqueue(moves, write)
  }

  /**
   * A drop on `board` as it shows now to a member whose filters show the cards `visible` passes,
   * as the board turns it into a move; none when it stays.
   */
  const drop = (
    board: string,
    at: CardDrop,
    visible: (card: BoardCard) => boolean = () => true,
  ): MoveWrite | undefined => {
    const landing = cardLanding(shownBoard(board).cards, visible, at)
    return landing.move === null ? undefined : move(board, landing.move)
  }

  /**
   * Undo of a move, as the board starts it: once no write of the organization is pending, on
   * `board` if it is cached and shows the card. Says whether it was made, waited, or found the card gone.
   */
  const undo = (board: string, cardMove: CardMove): "made" | "waited" | "gone" => {
    let outcome: "made" | "waited" | "gone" = "waited"
    undoWhenSaved(
      queryClient,
      org,
      () => {
        const shown =
          views()
            .boards.get(board)
            ?.cards.some((card) => card.key === cardMove.key) === true
        if (shown) move(board, cardMove, true)
        outcome = shown ? "made" : "gone"
      },
      () => {
        outcome = "waited"
      },
    )
    return outcome
  }

  /** A placement made on the plan of `board` as it shows now. */
  const place = (board: string, placement: Placement): PlaceWrite => {
    const shown = views().plans.get(board)
    if (shown === undefined) throw new Error(`the plan of ${board} is not cached`)
    const write = madePlacement(shown, placement, pendingWrites(queryClient, org))
    if (write === undefined) throw new Error(`the placement of ${placement.key} does not fit`)
    return enqueue(placements, write)
  }

  /** A new issue made with the composer of a column on `board` as it shows now. */
  const create = (
    board: string,
    issue: { readonly repo: string; readonly title: string; readonly column: string },
  ): CreateWrite => enqueue(creates, madeCreate(shownBoard(board), issue, MADE_AT))

  const turn = () => {
    const write = queue[next]
    next += 1
    const held = write === undefined ? undefined : gates.get(write.write)
    if (write === undefined || held === undefined) throw new Error("no write waits")
    return { write, held }
  }
  /** Lets the next write go, and answers how it ended once the reads it started have answers. */
  const step = async () => {
    const { write, held } = turn()
    held.resolve()
    const settled = await write.result
    await answered()
    return settled
  }
  /** Makes the next write fail without reaching the server, as a refused request does. */
  const fail = async (error = new RequestFailed("Forgejo answered 500", 502, undefined)) => {
    const { write, held } = turn()
    held.reject(error)
    const settled = await write.result
    await answered()
    return settled
  }
  /** Lets every write go, in turn. */
  const settle = async () => {
    const ended: Array<Settled> = []
    while (next < queue.length) ended.push(await step())
    return ended
  }
  const waiting = (): ReadonlyArray<OrgWrite> => pendingWrites(queryClient, org)
  /** The writes made so far that have not had their turn, in order. */
  const queued = () => queue.slice(next).map(({ write }) => write)

  return {
    queryClient,
    readBoard,
    readPlan,
    fetchBoard: (board: string) => fetchBoard(org, board),
    fetchPlan: (board: string) => fetchPlan(org, board),
    open,
    close,
    refresh,
    reading,
    land,
    views,
    move,
    drop,
    undo,
    place,
    create,
    step,
    fail,
    settle,
    waiting,
    queued,
    sent,
  }
}

export type OrgClient = ReturnType<typeof orgClient>
