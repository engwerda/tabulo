import { MutationObserver, QueryClient, QueryObserver } from "@tanstack/react-query"
import { describe, expect, it, vi } from "vitest"
import {
  moveWrites,
  storeBoardCard,
  storePlacement,
  syncBoardsWithWrites,
} from "../src/client/board/board-sync.ts"
import {
  boardQueryKey,
  boardWriteKey,
  type CardMove,
  type MoveWrite,
  movePlace,
  undoMove,
} from "../src/client/board/board-view.ts"
import {
  placeMutationKey,
  placeRequest,
  placeScope,
  planQueryKey,
} from "../src/client/plan/plan-view.ts"
import type {
  Board,
  BoardCard,
  MoveCardRequest,
  MoveCardResult,
  Plan,
  PlanItem,
} from "../src/shared/api.ts"

const deferred = <A>() => {
  let resolve: (value: A) => void = () => {}
  let reject: (error: Error) => void = () => {}
  const promise = new Promise<A>((settle, fail) => {
    resolve = settle
    reject = fail
  })
  return { promise, resolve, reject }
}

type Answer = { readonly read: number }

/** A board on screen whose reads answer from `answers`, or at once when it has none queued. */
const boardOnScreen = async () => {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Number.POSITIVE_INFINITY },
      mutations: { gcTime: Number.POSITIVE_INFINITY },
    },
  })
  syncBoardsWithWrites(queryClient)
  const answers: Array<Promise<Answer>> = []
  let reads = 0
  const board = new QueryObserver(queryClient, {
    queryKey: boardQueryKey("Acme", "default"),
    queryFn: () => {
      reads += 1
      return answers.shift() ?? Promise.resolve({ read: reads })
    },
  })
  board.subscribe(() => {})
  await vi.waitFor(() => expect(board.getCurrentResult().isSuccess).toBe(true))
  const write = (name: string, answer: Promise<unknown>, org = "acme") =>
    new MutationObserver(queryClient, {
      mutationKey: [...boardWriteKey(org), name],
      mutationFn: () => answer,
    })
      .mutate()
      .catch(() => {})
  const settledReads = async () => {
    await vi.waitFor(() => expect(board.getCurrentResult().fetchStatus).toBe("idle"))
    await new Promise((resolve) => setTimeout(resolve, 0))
    return reads
  }
  return { queryClient, board, answers, write, settledReads }
}

describe("board writes", () => {
  it("read the boards again once when writes of the organization settle together", async () => {
    const { write, settledReads } = await boardOnScreen()
    const answer = deferred<void>()

    const writes = Promise.all([write("move", answer.promise), write("settings", answer.promise)])
    answer.resolve()
    await writes

    expect(await settledReads()).toBe(2)
  })

  it("read the boards again only after the organization's last pending write", async () => {
    const { write, settledReads } = await boardOnScreen()
    const move = deferred<void>()
    const settings = deferred<void>()
    const other = deferred<void>()
    void write("other", other.promise, "globex")

    const moved = write("move", move.promise)
    const saved = write("settings", settings.promise)
    move.resolve()
    await moved
    const whileSaving = await settledReads()
    settings.reject(new Error("refused"))
    await saved

    expect(whileSaving).toBe(1)
    expect(await settledReads()).toBe(2)
  })

  it.each([
    ["board", boardQueryKey("acme", "other")],
    ["plan", planQueryKey("acme", "other")],
  ])("read a %s again after the writes when its first read started during one", async (_, key) => {
    const { queryClient, write } = await boardOnScreen()
    const save = deferred<void>()
    const before = deferred<Answer>()
    const answers = [before.promise, Promise.resolve({ read: 2 })]
    const saved = write("place", save.promise)
    const opened = new QueryObserver(queryClient, {
      queryKey: key,
      queryFn: () => answers.shift() ?? Promise.resolve({ read: 3 }),
    })
    opened.subscribe(() => {})

    save.resolve()
    await saved
    before.resolve({ read: 1 })
    await vi.waitFor(() => expect(opened.getCurrentResult().isSuccess).toBe(true))
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(opened.getCurrentResult()).toMatchObject({ fetchStatus: "idle", data: { read: 2 } })
  })

  it("stop a board read in flight without an error and keep data written meanwhile", async () => {
    const { queryClient, board, answers, write } = await boardOnScreen()
    const stale = deferred<Answer>()
    answers.push(stale.promise)

    void board.refetch()
    queryClient.setQueryData(boardQueryKey("acme", "default"), { read: 99 })
    void write("move", new Promise(() => {}))
    stale.resolve({ read: 2 })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(board.getCurrentResult()).toMatchObject({
      status: "success",
      fetchStatus: "idle",
      error: null,
      data: { read: 99 },
    })
  })
})

const issue = (number: number, rank: string | null): BoardCard => ({
  key: `acme/api#${number}`,
  repo: "api",
  number,
  title: `Issue ${number}`,
  url: "",
  state: "open",
  labels: [],
  assignees: [],
  milestone: null,
  author: { login: "ada", avatarUrl: "" },
  comments: 0,
  createdAt: "2026-10-01T00:00:00Z",
  updatedAt: "2026-11-01T00:00:00Z",
  closedAt: null,
  column: "todo",
  plan: rank === null ? null : { rank, sprint: null, points: null, epic: null },
  readOnlyReason: null,
})

const SAVED = {
  id: "default",
  name: "Board",
  repos: ["api"],
  unreadableRepos: 0,
  columns: ["todo", "Status/Blocked"],
  hidden: [],
  version: 1,
}
const TODO = { _tag: "Todo", key: "todo", title: "Todo" } as const
const BLOCKED = {
  _tag: "Status",
  key: "Status/Blocked",
  title: "Blocked",
  label: { id: 3, name: "Status/Blocked", color: "ef4444" },
} as const

const boardOf = (cards: ReadonlyArray<BoardCard>): Board => ({
  org: "acme",
  board: SAVED,
  viewerCanArrange: true,
  columns: [TODO, BLOCKED],
  allColumns: [TODO, BLOCKED],
  cards,
  failedRepos: [],
})

const planOf = (items: ReadonlyArray<PlanItem>): Plan => ({
  org: "acme",
  board: SAVED,
  viewerCanArrange: true,
  columns: [TODO],
  sprints: [],
  items,
  unlisted: {},
  failedRepos: [],
})

const rankIn = (cards: ReadonlyArray<BoardCard> | undefined, number: number) =>
  cards?.find((card) => card.number === number)?.plan?.rank

describe("a confirmed write of the one order", () => {
  it("reaches the plans and boards held, before the placement queued behind it resolves", async () => {
    const queryClient = new QueryClient()
    const cards = [issue(1, "a1"), issue(2, "a2"), issue(3, "a3")]
    queryClient.setQueryData(planQueryKey("acme", "default"), planOf(cards))
    queryClient.setQueryData(boardQueryKey("acme", "default"), boardOf(cards))
    queryClient.setQueryData(boardQueryKey("acme", "k3x9q2m7"), boardOf(cards))
    const moved = deferred<BoardCard>()

    // Offline, a board move puts #3 first; then Move to top on #2 waits behind it.
    const move = new MutationObserver(queryClient, {
      mutationKey: [...boardWriteKey("acme"), "move"],
      scope: placeScope("acme"),
      mutationFn: () => moved.promise,
      onSuccess: (card: BoardCard) => storeBoardCard(queryClient, "acme", card),
    }).mutate()
    const sent = new MutationObserver(queryClient, {
      mutationKey: placeMutationKey("acme"),
      scope: placeScope("acme"),
      mutationFn: async () => {
        const plan = queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))
        return (
          plan && placeRequest(plan, { key: "acme/api#2", target: { _tag: "End", end: "top" } })
        )
      },
    }).mutate()
    moved.resolve(issue(3, "a0V"))
    await move

    expect(await sent).toMatchObject({ afterKey: null, beforeKey: "acme/api#3" })
    for (const board of ["default", "k3x9q2m7"]) {
      expect(rankIn(queryClient.getQueryData<Board>(boardQueryKey("acme", board))?.cards, 3)).toBe(
        "a0V",
      )
    }
  })

  it("shows a placement's stored plan on every board and plan held, and nothing on a plan as a board", () => {
    const queryClient = new QueryClient()
    const cards = [issue(1, "a1"), issue(2, null)]
    queryClient.setQueryData(planQueryKey("acme", "default"), planOf(cards))
    queryClient.setQueryData(boardQueryKey("acme", "default"), boardOf(cards))

    storePlacement(queryClient, "Acme", {
      key: "acme/api#2",
      plan: { rank: "a0V", sprint: null, points: null, epic: null },
    })

    const plan = queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))
    expect(rankIn(plan?.items, 2)).toBe("a0V")
    expect(plan && "cards" in plan).toBe(false)
    expect(
      rankIn(queryClient.getQueryData<Board>(boardQueryKey("acme", "default"))?.cards, 2),
    ).toBe("a0V")
  })
})

/** A card move as the board makes it on `board`, which shows no moves on their way. */
const moveOn = (board: Board, cardMove: CardMove): MoveWrite => {
  const card = board.cards.find((each) => each.key === cardMove.key)
  if (card === undefined) throw new Error(`no card ${cardMove.key}`)
  return {
    board: board.board.id,
    cardMove,
    madeAt: "2026-11-09T12:00:00Z",
    storedColumn: card.column,
    shown: {
      request: {
        org: board.org,
        repo: card.repo,
        number: card.number,
        fromColumn: card.column,
        toColumn: cardMove.toColumn,
        ...movePlace(board.cards, cardMove),
      },
      undo: undoMove(card),
    },
  }
}

/** A server that moves each card at once; `sent` holds each request. */
const moveServer = () => {
  const sent: Array<MoveCardRequest> = []
  const send = (request: MoveCardRequest): Promise<MoveCardResult> => {
    sent.push(request)
    return Promise.resolve({
      card: { ...issue(request.number, "a9"), column: request.toColumn },
      orderSaved: true,
    })
  }
  return { sent, send }
}

describe("a queued card move", () => {
  it("offers Undo to the rank a placement made before it stored", async () => {
    const queryClient = new QueryClient()
    const cards = [issue(1, "a1"), issue(2, "a2"), issue(3, "a3")]
    queryClient.setQueryData(planQueryKey("acme", "default"), planOf(cards))
    queryClient.setQueryData(boardQueryKey("acme", "default"), boardOf(cards))
    const placed = deferred<{ key: string; plan: NonNullable<BoardCard["plan"]> }>()
    const { send } = moveServer()

    // Offline, a placement puts #3 first in the plan; then the board moves #3 out of Todo.
    const placement = new MutationObserver(queryClient, {
      mutationKey: placeMutationKey("acme"),
      scope: placeScope("acme"),
      mutationFn: () => placed.promise,
      onSuccess: (result) => storePlacement(queryClient, "acme", result),
    }).mutate()
    const write = moveOn(boardOf(cards), {
      key: "acme/api#3",
      toColumn: "Status/Blocked",
      target: { _tag: "End", end: "top" },
    })
    expect(write.shown.undo).toMatchObject({ target: { rank: "a3" } })
    const moved = new MutationObserver(queryClient, moveWrites(queryClient, "acme", send)).mutate(
      write,
    )
    placed.resolve({
      key: "acme/api#3",
      plan: { rank: "a0V", sprint: null, points: null, epic: null },
    })
    await placement

    expect((await moved).undo).toEqual({
      key: "acme/api#3",
      toColumn: "todo",
      target: { _tag: "Rank", rank: "a0V" },
    })
  })
})
