// The client's write path against the worker: the board's and Plan page's caches in a QueryClient,
// writes queued in their shared scope with the mutation options the pages use, the projection the
// pages show, and requests that reach the worker over HTTP, where placementRank ranks on D1.

import { MutationObserver, QueryClient } from "@tanstack/react-query"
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
} from "../src/client/board/board-sync.ts"
import {
  boardQueryKey,
  type CardDrop,
  type CardMove,
  type CreateWrite,
  cardLanding,
  type MoveWrite,
  madeMove,
} from "../src/client/board/board-view.ts"
import type { OrgWrite } from "../src/client/board/projection.ts"
import {
  madePlacement,
  type Placement,
  type PlaceWrite,
  planQueryKey,
} from "../src/client/plan/plan-view.ts"
import {
  Board,
  type CreateCardRequest,
  CreateCardResult,
  MoveCardResult,
  Plan,
  PlanResult,
} from "../src/shared/api.ts"
import { type Call, postJson } from "./harness.ts"

const MADE_AT = "2026-11-09T12:00:00Z"

type Settled =
  | { readonly status: "fulfilled"; readonly value: unknown }
  | { readonly status: "rejected"; readonly reason: unknown }

const gate = () => {
  let open: () => void = () => {}
  let refuse: (error: Error) => void = () => {}
  const promise = new Promise<void>((resolve, reject) => {
    open = resolve
    refuse = reject
  })
  return { promise, open, refuse }
}

/**
 * A member of `org` signed in with `cookie`. Reads store what the worker answers in the caches, as
 * the pages do, each read later than the one before. Writes wait, as they do offline, until `step`
 * lets the next one go, which then resolves what it sends from the caches and sends it, or until
 * `fail` makes it fail as a refused request would.
 */
export const orgClient = (call: Call, cookie: string, org = "acme") => {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
      mutations: { gcTime: Number.POSITIVE_INFINITY },
    },
  })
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

  const gates = new Map<object, ReturnType<typeof gate>>()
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
    const held = gate()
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

  /** A drop on `board` as it shows now, as the board turns it into a move; none when it stays. */
  const drop = (board: string, at: CardDrop): MoveWrite | undefined => {
    const landing = cardLanding(shownBoard(board).cards, () => true, at)
    return landing.move === null ? undefined : move(board, landing.move)
  }

  /** A placement made on the plan of `board` as it shows now. */
  const place = (board: string, placement: Placement): PlaceWrite => {
    const shown = views().plans.get(board)
    if (shown === undefined) throw new Error(`the plan of ${board} is not cached`)
    const write = madePlacement(shown, placement, pendingWrites(queryClient, org))
    if (write === undefined) throw new Error(`the placement of ${placement.key} does not fit`)
    return enqueue(placements, write)
  }

  /** A new issue made on `board`, as the composer names the column's first planned card. */
  const create = (board: string, request: CreateCardRequest): CreateWrite =>
    enqueue(creates, { board, request })

  const turn = () => {
    const write = queue[next]
    next += 1
    const held = write === undefined ? undefined : gates.get(write.write)
    if (write === undefined || held === undefined) throw new Error("no write waits")
    return { write, held }
  }
  /** Lets the next write go, and answers how it ended. */
  const step = async () => {
    const { write, held } = turn()
    held.open()
    return write.result
  }
  /** Makes the next write fail without reaching the server, as a refused request does. */
  const fail = async (error = new RequestFailed("Forgejo answered 500", 502, undefined)) => {
    const { write, held } = turn()
    held.refuse(error)
    return write.result
  }
  /** Lets every write go, in turn. */
  const settle = async () => {
    const ended: Array<Settled> = []
    while (next < queue.length) ended.push(await step())
    return ended
  }
  const waiting = (): ReadonlyArray<OrgWrite> => pendingWrites(queryClient, org)

  return {
    queryClient,
    readBoard,
    readPlan,
    fetchBoard: (board: string) => fetchBoard(org, board),
    fetchPlan: (board: string) => fetchPlan(org, board),
    views,
    move,
    drop,
    place,
    create,
    step,
    fail,
    settle,
    waiting,
    sent,
  }
}

export type OrgClient = ReturnType<typeof orgClient>
