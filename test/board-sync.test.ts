import {
  MutationObserver,
  QueryClient,
  type QueryKey,
  QueryObserver,
  type QueryPersister,
} from "@tanstack/react-query"
import { describe, expect, expectTypeOf, it, vi } from "vitest"
import { RequestFailed, readClock, sentRead, sentWrite } from "../src/client/api.ts"
import {
  type BoardReads,
  createWrites,
  keepBoardReads,
  keepLastSeen,
  keepNameOwners,
  keepNewestPlans,
  moveWrites,
  orgReads,
  sprintWrites,
  storeBoardCard,
  storeComment,
  storePlan,
  storeSprint,
  storeSprintEnded,
  syncBoardsWithWrites,
  undoWhenSaved,
  writesAhead,
} from "../src/client/board/board-sync.ts"
import {
  boardListQueryKey,
  boardQueryKey,
  boardWriteKey,
  type CardMove,
  columnCards,
  isAnswered,
  replaceCard,
  type ShownBoard,
  type ShownCard,
} from "../src/client/board/board-view.ts"
import { nextOrgViews, type OrgViewsSnapshot } from "../src/client/board/org-views.ts"
import { NO_NAME_CLAIMS, overlappingReads, project } from "../src/client/board/projection.ts"
import {
  boardMove,
  type Created,
  type CreateWrite,
  MoveSkipped,
  type MoveWrite,
  madeCreate,
  madeMove,
  madePlacement,
  NOTHING_AHEAD,
  type OrgQueue,
  type OrgWrite,
  type PlaceWrite,
  type PointsWrite,
  retryMove,
  type SprintEnd,
  type SprintEnded,
  sentCreate,
  sentEstimate,
  sentMove,
  sentPlacement,
} from "../src/client/board/writes.ts"
import {
  historyQueryKey,
  knownFull,
  placeMutationKey,
  placeScope,
  planLists,
  planQueryKey,
  sprintIssues,
} from "../src/client/plan/plan-view.ts"
import type {
  Board,
  BoardCard,
  CardPlan,
  CreateCardRequest,
  CreateCardResult,
  InList,
  MoveCardRequest,
  MoveCardResult,
  MovedIssue,
  Plan,
  PlanItem,
  Sprint,
} from "../src/shared/api.ts"
import { testReadRepos, testRepoId } from "./fixtures.ts"
import { NO_WRITES } from "./org-queue.ts"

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

  it("leave every board and plan in the cache once no page shows it, before and after them", async () => {
    // A query that no page shows leaves the cache at once, as the board list does.
    const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0 } } })
    keepBoardReads(queryClient)
    syncBoardsWithWrites(queryClient)
    const keys = [
      boardQueryKey("acme", "default"),
      planQueryKey("acme", "k3x9q2m7"),
      boardQueryKey("globex", "default"),
      boardListQueryKey("acme"),
    ]
    const shown = keys.map((queryKey) => {
      const observer = new QueryObserver(queryClient, {
        queryKey,
        queryFn: () => Promise.resolve({ read: 1 }),
      })
      return { observer, stop: observer.subscribe(() => {}) }
    })
    await vi.waitFor(() =>
      expect(shown.every(({ observer }) => observer.getCurrentResult().isSuccess)).toBe(true),
    )
    const cached = () => keys.map((key) => queryClient.getQueryData(key) !== undefined)
    const save = deferred<void>()

    for (const { stop } of shown) stop()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(cached()).toEqual([true, true, true, false])

    const saved = new MutationObserver(queryClient, {
      mutationKey: [...boardWriteKey("Acme"), "create"],
      mutationFn: () => save.promise,
    }).mutate()
    save.resolve()
    await saved
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(cached()).toEqual([true, true, true, false])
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
  repoId: testRepoId("api"),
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
  plan:
    rank === null
      ? null
      : { rank, sprint: null, points: null, epic: null, listChanges: 0, revision: 1 },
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
  label: { id: 3, name: "Status/Blocked", color: "ef4444", exclusive: true },
} as const
/** Blocked's label as a card has it. */
const BLOCKED_ON_CARD = { ...BLOCKED.label, exclusive: true, org: true, column: true }

const boardOf = (cards: ReadonlyArray<BoardCard>): Board => ({
  org: "acme",
  board: SAVED,
  viewerCanArrange: true,
  columns: [TODO, BLOCKED],
  allColumns: [TODO, BLOCKED],
  cards,
  failedRepos: [],
  readRepos: testReadRepos(["api"]),
  closedSince: "2026-10-24T09:00:00.000Z",
  sprint: null,
  sprintSince: null,
  sprintLimit: "2026-08-09T09:00:00.000Z",
})

const planOf = (items: ReadonlyArray<PlanItem>): Plan => ({
  org: "acme",
  board: SAVED,
  viewerCanArrange: true,
  columns: [TODO],
  sprints: [],
  items,
  unlisted: {},
  otherSprints: [],
  failedRepos: [],
  readRepos: testReadRepos(["api"]),
  closedSince: "2026-10-24T09:00:00.000Z",
  doneSince: "2026-10-24T09:00:00.000Z",
  sprintLimit: "2026-08-09T09:00:00.000Z",
})

const rankIn = (cards: ReadonlyArray<ShownCard> | undefined, number: number) =>
  cards?.find((card) => card.number === number)?.plan?.rank

describe("a confirmed write of the one order", () => {
  it("reaches the plans and boards held, before the placement queued behind it starts", async () => {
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
      onSuccess: (card: BoardCard) => storeBoardCard(queryClient, "acme", { card }),
    }).mutate()
    const shown = new MutationObserver(queryClient, {
      mutationKey: placeMutationKey("acme"),
      scope: placeScope("acme"),
      mutationFn: async () => {
        const plan = queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))
        return plan && planLists(plan).backlog[0]?.key
      },
    }).mutate()
    moved.resolve(issue(3, "a0V"))
    await move

    expect(await shown).toBe("acme/api#3")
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

    storePlan(queryClient, "Acme", {
      key: "acme/api#2",
      repoId: testRepoId("api"),
      number: 2,
      plan: { rank: "a0V", sprint: null, points: null, epic: null, listChanges: 0, revision: 1 },
    })

    const plan = queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))
    expect(rankIn(plan?.items, 2)).toBe("a0V")
    expect(plan && "cards" in plan).toBe(false)
    expect(
      rankIn(queryClient.getQueryData<Board>(boardQueryKey("acme", "default"))?.cards, 2),
    ).toBe("a0V")
  })

  it("puts an answered plan on no card of its key that is another issue, of a repository renamed away since", () => {
    const queryClient = new QueryClient()
    // The board's read has the first api#2; the plan's has the issue of the repository that took
    // the name since.
    const first = issue(2, "a1")
    const taken = { ...issue(2, null), repoId: testRepoId("next") }
    queryClient.setQueryData(boardQueryKey("acme", "default"), boardOf([first]))
    queryClient.setQueryData(planQueryKey("acme", "default"), planOf([taken]))
    const answer = { key: "acme/api#2", repoId: taken.repoId, number: 2 }
    const plan = { sprint: 4, points: null, epic: null, listChanges: 1, revision: 1 }

    storePlan(queryClient, "acme", { ...answer, plan: { ...plan, rank: "a0V" } })
    const deletion = { org: "acme", board: "default", sprint: 4, version: 1 }
    storeSprintEnded(
      queryClient,
      "acme",
      { _tag: "SprintDelete", ...deletion },
      {
        returned: [
          { ...answer, plan: { ...plan, rank: "a0W", sprint: null, listChanges: 2, revision: 2 } },
        ],
      },
    )

    expect(
      queryClient.getQueryData<Board>(boardQueryKey("acme", "default"))?.cards[0]?.plan,
    ).toEqual(first.plan)
    expect(queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))?.items[0]?.plan).toEqual(
      {
        ...plan,
        rank: "a0W",
        sprint: null,
        listChanges: 2,
        revision: 2,
      },
    )
  })
})

/** A card move as the board makes it on `board`, which shows the writes `ahead` on their way. */
const moveOn = (
  board: ShownBoard,
  cardMove: CardMove,
  ahead: ReadonlyArray<OrgWrite> = [],
): MoveWrite => {
  const move = boardMove(board, cardMove)
  if (move === undefined) throw new Error(`no card ${cardMove.key}`)
  return madeMove(move, {
    ahead: { ...NOTHING_AHEAD, writes: ahead, placedBy: viewsWith(board, ahead).placedBy },
    origin: "board",
    madeAt: "2026-11-09T12:00:00Z",
  })
}

/** Whether `board` shows no new issue on its way, as a read shows none. */
const isRead = (board: ShownBoard): board is Board => board.cards.every(isAnswered)

/** `board` as read: `board` itself when it shows no new issue on its way. */
const asRead = (board: ShownBoard): Board =>
  isRead(board) ? board : { ...board, cards: board.cards.filter(isAnswered) }

/**
 * `board`, and what puts each card where it shows it, with `writes`, moves made on it, on their
 * way.
 */
const viewsWith = (board: ShownBoard, writes: ReadonlyArray<OrgWrite>) =>
  project(
    {
      boards: new Map([[board.board.id, { data: asRead(board), readAt: 1 }]]),
      plans: new Map(),
      saved: new Map(),
      known: new Map(),
      history: new Map(),
      batches: [],
      sprintsSeen: [],
      seen: new Map(),
      dead: new Map(),
      archived: new Map(),
      states: new Map(),
      owners: NO_NAME_CLAIMS,
      knownSprints: new Map(),
      listed: new Map(),
      replaced: new Map(),
    },
    { ...NO_WRITES, pending: writes },
  )

/** `board` as it shows with `writes`, moves made on it, on their way. */
const shownWith = (board: ShownBoard, writes: ReadonlyArray<OrgWrite>) =>
  viewsWith(board, writes).boards.get(board.board.id) ?? board

/** Reads for writes that never read a board or plan again. */
const NO_READS: BoardReads = {
  board: () => Promise.reject(new Error("No board read expected")),
  plan: () => Promise.reject(new Error("No plan read expected")),
}

describe("a confirmed card move or new issue", () => {
  it("reaches the column of every board held, before a new issue queued behind it starts", async () => {
    const queryClient = new QueryClient()
    const cards = [issue(1, "a1"), issue(2, "a2"), { ...issue(5, "a5"), column: "Status/Blocked" }]
    const saved = { ...boardOf(cards), board: { ...SAVED, id: "k3x9q2m7" } }
    queryClient.setQueryData(boardQueryKey("acme", "default"), boardOf(cards))
    queryClient.setQueryData(boardQueryKey("acme", "k3x9q2m7"), saved)
    const created: Array<CreateCardRequest> = []

    // Offline, #5 goes to the top of Todo on the default board; then, on the saved board, a new
    // issue goes to the top of Todo, where #1 is first as that board shows it.
    const move = new MutationObserver(queryClient, {
      ...moveWrites(
        queryClient,
        "acme",
        (request) =>
          Promise.resolve({
            card: { ...issue(request.number, "a0V"), column: request.toColumn },
            orderSaved: true,
            was: { column: request.fromColumn, rank: "a5" },
          }),
        NO_READS,
      ),
      // As the board does, before the write behind it starts.
      onSuccess: (answer) => storeBoardCard(queryClient, "acme", answer),
    }).mutate(
      moveOn(boardOf(cards), {
        key: "acme/api#5",
        toColumn: "todo",
        target: { _tag: "End", end: "top" },
      }),
    )
    let todoWhenSent: ReadonlyArray<number> | undefined
    const create = new MutationObserver(
      queryClient,
      createWrites(queryClient, "acme", (request) => {
        created.push(request)
        todoWhenSent = columnCards(
          queryClient.getQueryData<Board>(boardQueryKey("acme", "k3x9q2m7"))?.cards ?? [],
          "todo",
        ).map((card) => card.number)
        return Promise.resolve({
          card: issue(9, "a0F"),
          orderSaved: true,
          planSaved: true,
          sprintState: null,
          activeSprint: null,
        })
      }),
    ).mutate(
      madeCreate(
        { org: "acme", board: "k3x9q2m7" },
        { repo: "api", repoId: testRepoId("api"), title: "New", column: "todo" },
        "2026-11-09T12:00:00Z",
      ),
    )
    await move
    await create

    expect(created).toEqual([
      {
        org: "acme",
        board: "k3x9q2m7",
        repo: "api",
        repoId: testRepoId("api"),
        title: "New",
        column: "todo",
      },
    ])
    expect(todoWhenSent).toEqual([5, 1, 2])
    const todo = queryClient
      .getQueryData<Board>(boardQueryKey("acme", "k3x9q2m7"))
      ?.cards.filter((card) => card.column === "todo")
    expect(todo?.map((card) => card.number)).toEqual([1, 2, 5])
  })

  it("leaves a board that hides its column, and joins a board that shows its repository", () => {
    const queryClient = new QueryClient()
    const cards = [issue(1, "a1"), { ...issue(5, "a5"), column: "Status/Blocked" }]
    const hiding = {
      ...boardOf(cards.slice(0, 1)),
      board: { ...SAVED, id: "hiding", hidden: ["Status/Blocked"] },
      columns: [TODO],
    }
    const web = { ...boardOf([]), board: { ...SAVED, id: "web", repos: ["web"] } }
    queryClient.setQueryData(boardQueryKey("acme", "default"), boardOf(cards))
    queryClient.setQueryData(boardQueryKey("acme", "hiding"), hiding)
    queryClient.setQueryData(boardQueryKey("acme", "web"), web)
    const numbers = (board: string) =>
      queryClient
        .getQueryData<Board>(boardQueryKey("acme", board))
        ?.cards.map((card) => `${card.number} ${card.column}`)

    storeBoardCard(queryClient, "acme", { card: { ...issue(1, "a1"), column: "Status/Blocked" } })
    storeBoardCard(queryClient, "acme", { card: { ...issue(5, "a5"), column: "todo" } })
    storeBoardCard(queryClient, "Acme", { card: issue(9, "a0") })

    expect(numbers("default")).toEqual(["1 Status/Blocked", "5 todo", "9 todo"])
    expect(numbers("hiding")).toEqual(["5 todo", "9 todo"])
    expect(numbers("web")).toEqual([])
  })

  it("puts a card answered under the organization its repository went to on none of its boards or plans", () => {
    const queryClient = new QueryClient()
    const [held, other] = [issue(1, "a1"), issue(2, "a2")]
    // An assignee edit Forgejo followed to api, transferred to globex as it wrote, answers the
    // issue there; the boards and plans read api of acme, which no longer names it.
    const moved = {
      ...held,
      key: "globex/api#1",
      url: "https://forgejo.example/globex/api/issues/1",
      assignees: [{ login: "ada", avatarUrl: "" }],
    }
    queryClient.setQueryData(boardQueryKey("acme", "default"), boardOf([held, other]))
    queryClient.setQueryData(planQueryKey("acme", "default"), planOf([held, other]))

    storeBoardCard(queryClient, "acme", { card: moved })

    expect(queryClient.getQueryData<Board>(boardQueryKey("acme", "default"))?.cards).toEqual([
      other,
    ])
    expect(queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))?.items).toEqual([other])
  })

  it("keeps the later plan a read has of the issue under the name its repository had", () => {
    const queryClient = new QueryClient()
    const held = issue(1, "a1")
    // The read has the issue in sprint 5 of the board, whose other issues it lists all.
    const later = { ...(held.plan as CardPlan), rank: "a2", sprint: 5, revision: 3 }
    // An edit's answer, under the name api took as it wrote, with an older plan than the read's.
    const renamed = { ...held, key: "acme/service#1", repo: "service" }
    const both = { ...SAVED, repos: ["api", "service"] }
    queryClient.setQueryData(boardQueryKey("acme", "default"), {
      ...boardOf([{ ...held, plan: later }]),
      board: both,
    })
    queryClient.setQueryData(planQueryKey("acme", "default"), {
      ...planOf([{ ...held, plan: later }]),
      board: both,
      unlisted: { 5: 0 },
    })

    storeBoardCard(queryClient, "acme", { card: renamed })

    const stored = { ...renamed, plan: later }
    expect(queryClient.getQueryData<Board>(boardQueryKey("acme", "default"))?.cards).toEqual([
      stored,
    ])
    const plan = queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))
    expect(plan?.items).toEqual([stored])
    // The plan lists the issue under its new name, so it counts no issue of the sprint it leaves out.
    expect(plan?.unlisted).toEqual({ 5: 0 })
  })

  /** Sprint `id` of the board, in `state`. */
  const sprintOf = (id: number, state: Sprint["state"]): Sprint => ({
    id,
    board: "default",
    name: `Sprint ${id}`,
    startsOn: "2026-11-02",
    endsOn: "2026-11-13",
    state,
    version: 1,
    done: null,
  })
  /** A close of Sprint `closing` (5) into Sprint 6, which rolled `rolledOver` issues over, naming `moved`. */
  const closeInto6 = (
    queryClient: QueryClient,
    rolledOver: number,
    moved: Array<MovedIssue>,
    closing = 5,
  ) =>
    storeSprintEnded(
      queryClient,
      "acme",
      {
        _tag: "SprintClose",
        org: "acme",
        board: "default",
        sprint: closing,
        version: 1,
        rollover: 6,
      },
      {
        sprint: { ...sprintOf(closing, "closed"), version: 2, done: { issues: 0, points: 0 } },
        rolledOver,
        kept: 0,
        moved,
      },
    )

  /** Dates a read as sent after every close stored so far, whose answers came before it. */
  const sentSince = () => ({ updatedAt: readClock() })

  /** A plan of api's issue #1 in sprint 5 of the board, at `revision`. */
  const inSprint = (revision: number): CardPlan => ({
    rank: "a1",
    sprint: 5,
    points: null,
    epic: null,
    listChanges: 1,
    revision,
  })

  it.each([
    ["the plan the read has", inSprint(1), undefined],
    ["a later plan another read answered since", null, inSprint(2)],
  ])(
    "counts in its sprint, by %s, another repository's issue the answer takes the key of",
    (_, read, later) => {
      const queryClient = new QueryClient()
      keepNewestPlans(queryClient)
      const held = { ...issue(1, null), plan: read }
      if (later !== undefined) {
        queryClient.setQueryData(
          planQueryKey("acme", "other"),
          { ...planOf([{ ...held, plan: later }]), board: { ...SAVED, id: "other" } },
          { updatedAt: 1 },
        )
      }
      queryClient.setQueryData(
        planQueryKey("acme", "default"),
        { ...planOf([held]), unlisted: { 5: 0 } },
        { updatedAt: 2 },
      )
      // api took another name, and another repository took api's, with an issue #1 of its own.
      const other = { ...issue(1, null), repoId: testRepoId("api") + 100, title: "Another" }

      storeBoardCard(queryClient, "acme", { card: other })

      expect(queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))?.items).toEqual([
        other,
      ])
      const shown = project(orgReads(queryClient, "acme"), NO_WRITES).plans.get("default")
      expect(shown?.unlisted).toEqual({ 5: 1 })
    },
  )

  it("counts in its sprint a new issue answered of a repository the plan's read failed to list", () => {
    // Round 130: the plan's read failed to list web, so the server counts every issue of web in
    // sprint 5, the new one too, which the plan does not name.
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    queryClient.setQueryData(planQueryKey("acme", "default"), {
      ...planOf([]),
      board: { ...SAVED, repos: ["api", "web"] },
      failedRepos: [{ repo: "web", message: "Forgejo failed" }],
      unlisted: { 5: 0 },
    })
    const created: BoardCard = {
      ...issue(7, null),
      key: "acme/web#7",
      repo: "web",
      repoId: testRepoId("web"),
      plan: inSprint(1),
    }

    storeBoardCard(queryClient, "acme", { card: created })

    const shown = project(orgReads(queryClient, "acme"), NO_WRITES).plans.get("default")
    expect(shown?.unlisted).toEqual({ 5: 1 })
  })

  it.each([
    {
      // Round 162: the plan's read failed to list web, so it counted web#7 in Sprint 5 without
      // naming it.
      case: "of a repository the plan's read failed to list",
      failedRepos: [{ repo: "web", message: "Forgejo failed" }],
    },
    {
      // Round 163: the plan's read listed web, and another member made web#7 in Sprint 5 since, so
      // the read counted it nowhere.
      case: "that came since the plan's read of its repository",
      failedRepos: [],
    },
  ])("counts in its rollover an issue a close answered $case", ({ failedRepos }) => {
    // A close of Sprint 5 into Sprint 6 rolls web#7 over and names it, so Sprint 6 holds its 199
    // issues and web#7, and the server refuses another (400 sprint_full).
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    queryClient.setQueryData(planQueryKey("acme", "default"), {
      ...planOf([]),
      board: { ...SAVED, repos: ["api", "web"] },
      sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
      failedRepos,
      readRepos: testReadRepos(failedRepos.length === 0 ? ["api", "web"] : ["api"]),
      unlisted: { 5: failedRepos.length, 6: 199 },
    })
    const rolled = {
      key: "acme/web#7",
      repoId: testRepoId("web"),
      number: 7,
      plan: { ...inSprint(2), sprint: 6, listChanges: 2 },
    }

    closeInto6(queryClient, 1, [rolled])

    const shown = project(orgReads(queryClient, "acme"), NO_WRITES).plans.get("default")
    expect(shown?.unlisted).toEqual({ 6: 200 })
  })

  it.each([
    {
      // Round 164: the plan lists api#7 in Sprint 5.
      case: "in the sprint",
      before: 5,
    },
    {
      // Round 165: the plan lists api#7 in the backlog, and another member put it in Sprint 5 since.
      case: "elsewhere",
      before: null,
    },
    {
      // Round 166: the member saved an estimate of api#7 since, whose answer the plan stores.
      case: "in the sprint, its estimate saved since,",
      before: 5,
      estimated: true,
    },
  ])(
    "counts in its rollover at least the issues a close moved unnamed, one the plan lists $case among them",
    ({ before, estimated = false }) => {
      // Sprint 6 holds 198 issues the plan leaves out. A close of Sprint 5 into Sprint 6 rolls one
      // issue over without naming it, which may be api#7, as once api took another name. A newer read
      // of another board shows api#7 in Sprint 6, so Sprint 6 holds 199 issues, and the server takes
      // another.
      const queryClient = new QueryClient()
      keepNewestPlans(queryClient)
      const held = { ...issue(7, null), plan: { ...inSprint(1), sprint: before } }
      queryClient.setQueryData(
        planQueryKey("acme", "default"),
        {
          ...planOf([held]),
          sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
          unlisted: { 5: 0, 6: 198 },
        },
        { updatedAt: 1 },
      )

      closeInto6(queryClient, 1, [])
      // One change the close made, and for one elsewhere one that put it in Sprint 5 first.
      const listChanges = before === 5 ? 2 : 3
      const rolled = { ...held, plan: { ...inSprint(3), sprint: 6, listChanges } }
      queryClient.setQueryData(
        boardQueryKey("acme", "other"),
        { ...boardOf([rolled]), board: { ...SAVED, id: "other" } },
        sentSince(),
      )
      if (estimated) {
        storePlan(queryClient, "acme", {
          key: "acme/api#7",
          repoId: testRepoId("api"),
          number: 7,
          plan: { ...rolled.plan, points: 3, revision: 4 },
        })
      }

      const shown = project(orgReads(queryClient, "acme"), NO_WRITES).plans.get("default")
      const lists = planLists(shown as Plan)
      expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#7"])
      expect(sprintIssues(lists, 6)).toBeNull()
      expect(knownFull(lists, 6)).toBe(false)
    },
  )

  it("counts in its rollover every issue a close moved unnamed while no read names one there", () => {
    // Round 165: the plan lists api#1 in Sprint 5, and Sprint 5 holds 199 issues it leaves out. A
    // close of Sprint 5 into Sprint 6 rolls all 200 over without naming them, so Sprint 6 is full,
    // though the plan still has api#1 in Sprint 5, and the server refuses another (400
    // sprint_full).
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([{ ...issue(1, null), plan: inSprint(1) }]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
        unlisted: { 5: 199, 6: 0 },
      },
      { updatedAt: 1 },
    )

    closeInto6(queryClient, 200, [])

    const shown = project(orgReads(queryClient, "acme"), NO_WRITES).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(sprintIssues(lists, 6)).toBe(200)
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover every issue a close moved unnamed when another board shows one there", () => {
    // Round 166: Sprint 5 holds 200 issues the plan leaves out, and a close of Sprint 5 into Sprint 6
    // rolls them all over without naming them. Another board, which reads web, shows web#7 in
    // Sprint 6, which may be one of them: Sprint 6 is full either way, and the server refuses
    // another (400 sprint_full).
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
        unlisted: { 5: 200, 6: 0 },
      },
      { updatedAt: 1 },
    )

    closeInto6(queryClient, 200, [])
    const web7: BoardCard = {
      ...issue(7, null),
      key: "acme/web#7",
      repo: "web",
      repoId: testRepoId("web"),
      plan: { ...inSprint(3), sprint: 6, listChanges: 2 },
    }
    queryClient.setQueryData(
      boardQueryKey("acme", "other"),
      {
        ...boardOf([web7]),
        board: { ...SAVED, id: "other", repos: ["web"] },
        readRepos: testReadRepos(["web"]),
      },
      sentSince(),
    )

    const shown = project(orgReads(queryClient, "acme"), NO_WRITES).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(sprintIssues(lists, 6)).toBe(200)
    expect(knownFull(lists, 6)).toBe(true)
  })

  /** A placement of `shown` from `from` to the bottom of Sprint `toSprint` of the board, made now. */
  const placing = (
    queryClient: QueryClient,
    shown: BoardCard,
    toSprint: number | null,
    from: ReadonlyArray<InList> = [{ sprint: null, listChanges: 0 }],
  ) =>
    madePlacement(
      {
        org: "acme",
        board: "default",
        shown,
        sprints: [],
        from,
        placement: { key: shown.key, toSprint, target: { _tag: "End", end: "bottom" } },
      },
      writesAhead(queryClient, "acme"),
    )

  it.each([
    // Round 167: both placements are on their way.
    { case: "on its way", saved: false },
    // Round 168: the server saved the first, whose answer the plan stores.
    { case: "saved", saved: true },
  ])(
    "counts in its rollover each issue the member places there that had no plan, the first $case",
    ({ saved }) => {
      // A close of Sprint 5 into empty Sprint 6 rolls its 199 issues over without naming them. The
      // member places api#1 and api#2, which have no plan, into Sprint 6: neither can be one of
      // them, so the first fills Sprint 6, and the server refuses the second (400 sprint_full).
      const queryClient = new QueryClient()
      keepNewestPlans(queryClient)
      const [one, two] = [issue(1, null), issue(2, null)]
      queryClient.setQueryData(
        planQueryKey("acme", "default"),
        {
          ...planOf([one, two]),
          sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
          unlisted: { 5: 199, 6: 0 },
        },
        { updatedAt: 1 },
      )

      closeInto6(queryClient, 199, [])
      const first = placing(queryClient, one, 6)
      if (saved) {
        storePlan(queryClient, "acme", {
          key: "acme/api#1",
          repoId: testRepoId("api"),
          number: 1,
          plan: { rank: "a1", sprint: 6, points: null, epic: null, listChanges: 1, revision: 1 },
        })
      }

      const shown = project(orgReads(queryClient, "acme"), {
        ...NO_WRITES,
        pending: saved ? [placing(queryClient, two, 6)] : [first, placing(queryClient, two, 6)],
      }).plans.get("default")
      const lists = planLists(shown as Plan)
      expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1"])
      expect(knownFull(lists, 6)).toBe(true)
    },
  )

  it.each([
    {
      // Round 203: Sprint 6 holds 199 issues, and the server takes api#2.
      case: "that is there again",
      read: 199,
      since: [6],
    },
    {
      // Round 204: another member then moves web#7 to the backlog, as the other board's next read
      // shows, so Sprint 6 holds 199 issues, and the server takes api#2.
      case: "that left it since",
      read: 200,
      since: [6, null],
    },
  ])(
    "counts in its rollover once an issue the plan's read counted there that a close moved back unnamed $case",
    ({ read, since }) => {
      // The plan's read failed to list web, so it counted web#7, which another board shows in
      // Sprint 6, among the issues of Sprint 6 it leaves out, as the member's estimate of web#7
      // keeps. Another member moves web#7 to Sprint 5, and a close of Sprint 5 into Sprint 6 rolls
      // it back over without naming it, as a read of the other board since shows.
      const queryClient = new QueryClient()
      keepNewestPlans(queryClient)
      const two = issue(2, null)
      queryClient.setQueryData(
        planQueryKey("acme", "default"),
        {
          ...planOf([two]),
          board: { ...SAVED, repos: ["api", "web"] },
          sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
          failedRepos: [{ repo: "web", message: "Forgejo failed" }],
          readRepos: testReadRepos(["api"]),
          unlisted: { 5: 0, 6: read },
        },
        { updatedAt: 1 },
      )
      const web7: BoardCard = {
        ...issue(7, null),
        key: "acme/web#7",
        repo: "web",
        repoId: testRepoId("web"),
      }
      const readOther = (plan: CardPlan) =>
        queryClient.setQueryData(
          boardQueryKey("acme", "other"),
          {
            ...boardOf([{ ...web7, plan }]),
            board: { ...SAVED, id: "other", repos: ["web"] },
            readRepos: testReadRepos(["web"]),
          },
          sentSince(),
        )
      readOther({ ...inSprint(1), sprint: 6 })
      storePlan(queryClient, "acme", {
        key: web7.key,
        repoId: web7.repoId,
        number: 7,
        plan: { ...inSprint(2), sprint: 6, points: 3 },
      })
      readOther({ ...inSprint(3), sprint: 5, points: 3, listChanges: 2 })

      closeInto6(queryClient, 1, [])
      for (const [at, sprint] of since.entries()) {
        readOther({ ...inSprint(4 + at), sprint, points: 3, listChanges: 3 + at })
      }

      const before = project(orgReads(queryClient, "acme"), NO_WRITES).plans.get("default")
      expect(knownFull(planLists(before as Plan), 6)).toBe(false)
      const shown = project(orgReads(queryClient, "acme"), {
        ...NO_WRITES,
        pending: [placing(queryClient, two, 6)],
      }).plans.get("default")
      expect(planLists(shown as Plan).planned[0]?.items.map((each) => each.key)).toEqual([
        "acme/api#2",
      ])
    },
  )

  it.each([
    { case: "there", since: [6], full: true },
    { case: "elsewhere since", since: [6, null], full: false },
  ])(
    "counts in its rollover once an issue the page knows only by its plan, $case, that a close moved there unnamed",
    ({ since, full }) => {
      // Sprint 6 holds 199 issues the plan leaves out. Another member puts api#9 in Sprint 5, and a
      // close of Sprint 5 into Sprint 6 rolls it over without naming it, as once api's listing
      // failed. The page learns api#9's plan only from answers that list no card: Sprint 6 holds
      // 200 issues while api#9 is there, and 199 once it left.
      const queryClient = new QueryClient()
      keepNewestPlans(queryClient)
      const two = issue(2, null)
      queryClient.setQueryData(
        planQueryKey("acme", "default"),
        {
          ...planOf([two]),
          sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
          unlisted: { 5: 0, 6: 199 },
        },
        { updatedAt: 1 },
      )

      closeInto6(queryClient, 1, [])
      for (const [at, sprint] of since.entries()) {
        storePlan(queryClient, "acme", {
          key: "acme/api#9",
          repoId: testRepoId("api"),
          number: 9,
          plan: { ...inSprint(2 + at), sprint, points: 3, listChanges: 2 + at },
        })
      }

      const shown = project(orgReads(queryClient, "acme"), NO_WRITES).plans.get("default")
      const lists = planLists(shown as Plan)
      expect(lists.planned[0]?.items.map((each) => each.key)).toEqual([])
      expect(knownFull(lists, 6)).toBe(full)
    },
  )

  it.each([
    {
      // Round 205: another member moves web#7 to Sprint 5, and a close of Sprint 5 into Sprint 6
      // names it back there, so Sprint 6 holds 199 issues.
      case: "a close named it back there",
      read: 199,
      closed: true,
    },
    {
      // Round 205: another member moves web#7 to the backlog, so Sprint 6 holds 199 issues.
      case: "it left since",
      read: 200,
      closed: false,
    },
    {
      // Round 206: and closes it, and the other board's next read lists it no more, so the page
      // knows it only by its plans.
      case: "it left since and no read lists it",
      read: 200,
      closed: false,
      gone: true,
    },
  ])(
    "counts an issue the plan's read counted without naming it where reads on either side of it had it, when $case",
    async ({ read, closed, gone = false }) => {
      // Reads of another board just before and just after the plan's read show web#7 in Sprint 6 at
      // one revision, so the plan's read, which failed to list web, counted it there among the
      // issues of Sprint 6 it leaves out. The server takes api#2 there.
      const queryClient = new QueryClient()
      keepBoardReads(queryClient)
      keepNewestPlans(queryClient)
      const two = issue(2, null)
      const web7: BoardCard = {
        ...issue(7, null),
        key: "acme/web#7",
        repo: "web",
        repoId: testRepoId("web"),
      }
      const other = (plan: CardPlan): Board => ({
        ...boardOf([{ ...web7, plan }]),
        board: { ...SAVED, id: "other", repos: ["web"] },
        readRepos: testReadRepos(["web"]),
      })
      await readBoard(queryClient, other({ ...inSprint(1), sprint: 6 }))
      await readPlan(queryClient, {
        ...planOf([two]),
        board: { ...SAVED, repos: ["api", "web"] },
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
        failedRepos: [{ repo: "web", message: "Forgejo failed" }],
        readRepos: testReadRepos(["api"]),
        unlisted: { 5: 0, 6: read },
      })
      await readBoard(queryClient, other({ ...inSprint(1), sprint: 6 }))
      await readBoard(
        queryClient,
        other({ ...inSprint(2), sprint: closed ? 5 : null, listChanges: 2 }),
      )
      if (gone) {
        await readBoard(queryClient, {
          ...other({ ...inSprint(2), sprint: null, listChanges: 2 }),
          cards: [],
        })
      }
      if (closed) {
        closeInto6(queryClient, 1, [
          {
            key: web7.key,
            repoId: web7.repoId,
            number: 7,
            plan: { ...inSprint(3), sprint: 6, listChanges: 3 },
          },
        ])
      }

      const before = project(orgReads(queryClient, "acme"), NO_WRITES).plans.get("default")
      expect(knownFull(planLists(before as Plan), 6)).toBe(false)
      const shown = project(orgReads(queryClient, "acme"), {
        ...NO_WRITES,
        pending: [placing(queryClient, two, 6)],
      }).plans.get("default")
      expect(planLists(shown as Plan).planned[0]?.items.map((each) => each.key)).toEqual([
        "acme/api#2",
      ])
    },
  )

  it.each([
    {
      // The read counted web#7 in Sprint 5. Another member moves it to Sprint 6 and then to
      // Sprint 7, which only reads after the plan's show.
      case: "after",
      before: [],
      after: [
        [6, 2],
        [7, 3],
      ],
      unlisted: { 5: 1, 6: 199, 7: 0 },
      six: 199,
    },
    {
      // Another member moves web#7 from Sprint 6, where a read before the plan's had it, to
      // Sprint 5, where the read counted it and a read after the plan's has it.
      case: "before or after",
      before: [[6, 1]],
      after: [[5, 2]],
      unlisted: { 5: 1, 6: 198, 7: 0 },
      six: 198,
    },
  ] as const)(
    "counts an issue the plan's read counted without naming it by its newest plan when no revision of it had it both before and after the read, only $case",
    async ({ before, after, unlisted, six }) => {
      // The plan's read failed to list web; no read shows which revision of web#7 it read, so it
      // counted web#7 where its newest plan has it, and Sprint 6 holds the issues the read counted.
      const queryClient = new QueryClient()
      keepBoardReads(queryClient)
      keepNewestPlans(queryClient)
      const readOther = ([sprint, revision]: readonly [number, number]) =>
        readBoard(queryClient, {
          ...boardOf([
            {
              ...issue(7, null),
              key: "acme/web#7",
              repo: "web",
              repoId: testRepoId("web"),
              plan: { ...inSprint(revision), sprint, listChanges: revision },
            },
          ]),
          board: { ...SAVED, id: "other", repos: ["web"] },
          readRepos: testReadRepos(["web"]),
        })
      for (const seen of before) await readOther(seen)
      await readPlan(queryClient, {
        ...planOf([issue(2, null)]),
        board: { ...SAVED, repos: ["api", "web"] },
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        failedRepos: [{ repo: "web", message: "Forgejo failed" }],
        readRepos: testReadRepos(["api"]),
        unlisted,
      })
      for (const seen of after) await readOther(seen)

      const shown = project(orgReads(queryClient, "acme"), NO_WRITES).plans.get("default")
      expect(sprintIssues(planLists(shown as Plan), 6)).toBe(six)
    },
  )

  it("counts in its rollover once an issue two closes moved there unnamed when the plan's read counted none there", () => {
    // Round 204: the plan's read failed to list web, and counted Sprint 5's 199 issues, web#7 among
    // them, and none in Sprint 6. A close of Sprint 5 into Sprint 6 rolls them over without naming
    // them; another member moves web#7 to Sprint 7, and a close of Sprint 7 into Sprint 6 rolls it
    // back, as a read of another board shows at each change: Sprint 6 holds 199 issues, and the
    // server takes api#2.
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    const two = issue(2, null)
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([two]),
        board: { ...SAVED, repos: ["api", "web"] },
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        failedRepos: [{ repo: "web", message: "Forgejo failed" }],
        readRepos: testReadRepos(["api"]),
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const readOther = (sprint: number, listChanges: number) =>
      queryClient.setQueryData(
        boardQueryKey("acme", "other"),
        {
          ...boardOf([
            {
              ...issue(7, null),
              key: "acme/web#7",
              repo: "web",
              repoId: testRepoId("web"),
              plan: { ...inSprint(listChanges), sprint, listChanges },
            },
          ]),
          board: { ...SAVED, id: "other", repos: ["web"] },
          readRepos: testReadRepos(["web"]),
        },
        sentSince(),
      )
    readOther(5, 1)

    closeInto6(queryClient, 199, [])
    readOther(6, 2)
    readOther(7, 3)
    closeInto6(queryClient, 1, [], 7)
    readOther(6, 4)

    const before = project(orgReads(queryClient, "acme"), NO_WRITES).plans.get("default")
    expect(knownFull(planLists(before as Plan), 6)).toBe(false)
    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    expect(planLists(shown as Plan).planned[0]?.items.map((each) => each.key)).toEqual([
      "acme/api#2",
    ])
  })

  it.each([
    { case: "on its way", saved: false },
    // Round 168: the server saved it, whose answer the plan stores.
    { case: "saved", saved: true },
  ])(
    "counts in its rollover one fewer once an issue that may be one a close moved unnamed leaves it, the move $case",
    ({ saved }) => {
      // A close of Sprint 5 into empty Sprint 6 rolls its 200 issues over without naming them. A
      // newer read of another board shows api#1 in Sprint 6, which changed lists twice, so it may be
      // one of them. The member moves api#1 to the backlog and places api#2, which has no plan,
      // into Sprint 6: Sprint 6 then holds 199 issues, or 200, and the server may take api#2.
      const queryClient = new QueryClient()
      keepNewestPlans(queryClient)
      const two = issue(2, null)
      queryClient.setQueryData(
        planQueryKey("acme", "default"),
        {
          ...planOf([two]),
          sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
          unlisted: { 5: 200, 6: 0 },
        },
        { updatedAt: 1 },
      )

      closeInto6(queryClient, 200, [])
      const one = { ...issue(1, null), plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
      queryClient.setQueryData(
        boardQueryKey("acme", "other"),
        { ...boardOf([one, two]), board: { ...SAVED, id: "other" } },
        sentSince(),
      )
      const out = placing(queryClient, one, null, [{ sprint: 6, listChanges: 2 }])
      if (saved) {
        storePlan(queryClient, "acme", {
          key: "acme/api#1",
          repoId: testRepoId("api"),
          number: 1,
          plan: { ...one.plan, sprint: null, listChanges: 3, revision: 3 },
        })
      }

      const shown = project(orgReads(queryClient, "acme"), {
        ...NO_WRITES,
        pending: saved ? [placing(queryClient, two, 6)] : [out, placing(queryClient, two, 6)],
      }).plans.get("default")
      const lists = planLists(shown as Plan)
      expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#2"])
    },
  )

  it.each([
    { case: "on its way", saved: false },
    { case: "saved", saved: true },
  ])(
    "counts in its rollover an issue the member placed there through another sprint, the last placement $case",
    ({ saved }) => {
      // Round 169: a close of Sprint 5 into empty Sprint 6 rolls its 199 issues over without naming
      // them. The member places api#1, which has no plan, into Sprint 7, saved, and then into Sprint
      // 6, and places api#2 into Sprint 6: api#1 changed lists only by the member's placements, so
      // it is none of them, it fills Sprint 6, and the server refuses api#2 (400 sprint_full).
      const queryClient = new QueryClient()
      keepNewestPlans(queryClient)
      const [one, two] = [issue(1, null), issue(2, null)]
      queryClient.setQueryData(
        planQueryKey("acme", "default"),
        {
          ...planOf([one, two]),
          sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
          unlisted: { 5: 199, 6: 0, 7: 0 },
        },
        { updatedAt: 1 },
      )

      closeInto6(queryClient, 199, [])
      const answer = (sprint: number, listChanges: number, revision: number) => ({
        key: "acme/api#1",
        repoId: testRepoId("api"),
        number: 1,
        plan: { rank: "a1", sprint, points: null, epic: null, listChanges, revision },
      })
      storePlan(queryClient, "acme", answer(7, 1, 1))
      const into6 = placing(queryClient, { ...one, plan: answer(7, 1, 1).plan }, 6, [
        { sprint: 7, listChanges: 1 },
      ])
      if (saved) storePlan(queryClient, "acme", answer(6, 2, 2))

      const shown = project(orgReads(queryClient, "acme"), {
        ...NO_WRITES,
        pending: saved ? [placing(queryClient, two, 6)] : [into6, placing(queryClient, two, 6)],
      }).plans.get("default")
      const lists = planLists(shown as Plan)
      expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1"])
      expect(knownFull(lists, 6)).toBe(true)
    },
  )

  it.each([
    { case: "on its way", saved: false },
    { case: "saved", saved: true },
  ])(
    "counts in its rollover an issue the member places there from another sprint someone else put it in, the placement $case",
    ({ saved }) => {
      // Round 170: a close of Sprint 5 into empty Sprint 6 rolls its 199 issues over without naming
      // them. A newer read of another board shows api#1, which had no plan, in Sprint 7 with two list
      // changes, one fewer than it would have had it rolled over and left. The member places it into
      // Sprint 6, and then api#2: api#1 is none of them, it fills Sprint 6, and the server refuses
      // api#2 (400 sprint_full).
      const queryClient = new QueryClient()
      keepNewestPlans(queryClient)
      const [one, two] = [issue(1, null), issue(2, null)]
      queryClient.setQueryData(
        planQueryKey("acme", "default"),
        {
          ...planOf([one, two]),
          sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
          unlisted: { 5: 199, 6: 0, 7: 0 },
        },
        { updatedAt: 1 },
      )

      closeInto6(queryClient, 199, [])
      const in7 = { ...one, plan: { ...inSprint(2), sprint: 7, listChanges: 2 } }
      queryClient.setQueryData(
        boardQueryKey("acme", "other"),
        { ...boardOf([in7, two]), board: { ...SAVED, id: "other" } },
        sentSince(),
      )
      const into6 = placing(queryClient, in7, 6, [{ sprint: 7, listChanges: 2 }])
      if (saved) {
        storePlan(queryClient, "acme", {
          key: "acme/api#1",
          repoId: testRepoId("api"),
          number: 1,
          plan: { ...in7.plan, sprint: 6, listChanges: 3, revision: 3 },
        })
      }

      const shown = project(orgReads(queryClient, "acme"), {
        ...NO_WRITES,
        pending: saved ? [placing(queryClient, two, 6)] : [into6, placing(queryClient, two, 6)],
      }).plans.get("default")
      const lists = planLists(shown as Plan)
      expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1"])
      expect(knownFull(lists, 6)).toBe(true)
    },
  )

  it("counts in its rollover an issue another board knew without a plan before the close", () => {
    // Round 170: the plan lists api#2, and a read of another board, newer than the plan's, lists
    // api#1 too, without a plan. A close of Sprint 5 into empty Sprint 6 rolls its 199 issues over
    // without naming them, and a newer read of the other board shows api#1 in Sprint 6 with one list
    // change, so someone put it there since, and it is none of them: Sprint 6 is full, and the
    // server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    const [one, two] = [issue(1, null), issue(2, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
        unlisted: { 5: 199, 6: 0 },
      },
      { updatedAt: 1 },
    )
    const other = { ...SAVED, id: "other" }
    queryClient.setQueryData(
      boardQueryKey("acme", "other"),
      { ...boardOf([one, two]), board: other },
      { updatedAt: 2 },
    )

    closeInto6(queryClient, 199, [])
    queryClient.setQueryData(
      boardQueryKey("acme", "other"),
      {
        ...boardOf([{ ...one, plan: { ...inSprint(1), sprint: 6, listChanges: 1 } }, two]),
        board: other,
      },
      sentSince(),
    )

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover an issue the page saw without a plan before no read listed it", () => {
    // Round 171: the plan lists api#2, and a read of another board lists api#1 too, without a plan.
    // The other board's next read fails to list api, so no cached read lists api#1 when a close of
    // Sprint 5 into empty Sprint 6 rolls its 199 issues over without naming them. A read of a third
    // board shows api#1 in Sprint 6 with one list change, so someone put it there since: Sprint 6 is
    // full, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    const [one, two] = [issue(1, null), issue(2, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
        unlisted: { 5: 199, 6: 0 },
      },
      { updatedAt: 1 },
    )
    const other = { ...SAVED, id: "other" }
    queryClient.setQueryData(
      boardQueryKey("acme", "other"),
      { ...boardOf([one, two]), board: other },
      { updatedAt: 2 },
    )
    queryClient.setQueryData(
      boardQueryKey("acme", "other"),
      {
        ...boardOf([]),
        board: other,
        failedRepos: [{ repo: "api", message: "Forgejo failed" }],
        readRepos: testReadRepos([]),
      },
      { updatedAt: 3 },
    )

    closeInto6(queryClient, 199, [])
    queryClient.setQueryData(
      boardQueryKey("acme", "third"),
      {
        ...boardOf([{ ...one, plan: { ...inSprint(1), sprint: 6, listChanges: 1 } }, two]),
        board: { ...SAVED, id: "third" },
      },
      sentSince(),
    )

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover an issue a read since the close showed in another sprint first", () => {
    // Round 171: a close of Sprint 5 into empty Sprint 6 rolls its 199 issues over without naming
    // them. A read of another board shows api#1, which had no plan, in Sprint 7 with one list
    // change, so the close did not move it, and a newer read shows it in Sprint 6 with two: Sprint 6
    // is full, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    const [one, two] = [issue(1, null), issue(2, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )

    closeInto6(queryClient, 199, [])
    const other = { ...SAVED, id: "other" }
    for (const [sprint, listChanges, revision] of [
      [7, 1, 1],
      [6, 2, 2],
    ] as const) {
      queryClient.setQueryData(
        boardQueryKey("acme", "other"),
        {
          ...boardOf([{ ...one, plan: { ...inSprint(revision), sprint, listChanges } }, two]),
          board: other,
        },
        sentSince(),
      )
    }

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it.each([
    {
      // Round 172: a read since the close lists api#1 without a plan, and someone puts it in Sprint 7
      // and then in Sprint 6, which a newer read shows with two list changes.
      case: "that a read since showed without a plan",
      reads: [null, { ...inSprint(2), sprint: 6, listChanges: 2 }],
    },
    {
      // Round 172: someone made api#1's first plan in Sprint 6, which a read since shows at revision 1.
      case: "whose first plan came since",
      reads: [{ ...inSprint(1), sprint: 6, listChanges: 1 }],
    },
  ])(
    "counts in its rollover an issue the page knew nothing of before the close $case",
    ({ reads }) => {
      // A close of Sprint 5 into empty Sprint 6 rolls its 199 issues over without naming them, and
      // api#1 is none of them: Sprint 6 is full, and the server refuses api#2 (400 sprint_full).
      const queryClient = new QueryClient()
      keepNewestPlans(queryClient)
      const [one, two] = [issue(1, null), issue(2, null)]
      queryClient.setQueryData(
        planQueryKey("acme", "default"),
        {
          ...planOf([two]),
          sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
          unlisted: { 5: 199, 6: 0 },
        },
        { updatedAt: 1 },
      )

      closeInto6(queryClient, 199, [])
      for (const plan of reads) {
        queryClient.setQueryData(
          boardQueryKey("acme", "other"),
          { ...boardOf([{ ...one, plan }, two]), board: { ...SAVED, id: "other" } },
          sentSince(),
        )
      }

      const shown = project(orgReads(queryClient, "acme"), {
        ...NO_WRITES,
        pending: [placing(queryClient, two, 6)],
      }).plans.get("default")
      const lists = planLists(shown as Plan)
      expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1"])
      expect(knownFull(lists, 6)).toBe(true)
    },
  )

  it("counts in its rollover an issue whose list changes since the close no change of lists gives", () => {
    // Round 172: the plan lists api#1 in Sprint 5 with one list change, and Sprint 5 holds 199
    // issues more. Someone moves api#1 to Sprint 7, a close of Sprint 5 into empty Sprint 6 rolls
    // the 199 over without naming them, and someone moves api#1 into Sprint 6, which a read since
    // shows with three changes. Had the close moved it, it would have had two then, and one change
    // more cannot leave it in Sprint 6: Sprint 6 is full, and the server refuses api#2 (400
    // sprint_full).
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    const one = { ...issue(1, null), plan: inSprint(1) }
    const two = issue(2, null)
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )

    closeInto6(queryClient, 199, [])
    queryClient.setQueryData(
      boardQueryKey("acme", "other"),
      {
        ...boardOf([{ ...one, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }, two]),
        board: { ...SAVED, id: "other" },
      },
      sentSince(),
    )

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it.each([
    {
      // Someone places api#1 in Sprint 6 at another rank before the close.
      case: "a rank",
      since: { rank: "a2", revision: 2 },
    },
    {
      // Someone estimates api#1, then places it in Sprint 6 at another rank, before the close.
      case: "a rank and points",
      since: { rank: "a2", points: 3, revision: 3 },
    },
    {
      // Someone chooses an epic for api#1, then places it in Sprint 6 at another rank, before the
      // close.
      case: "a rank and an epic",
      since: { rank: "a2", epic: { id: 1, title: "Launch" }, revision: 3 },
    },
  ])(
    "counts in its rollover an issue a read since the close shows with $case the close keeps",
    ({ since }) => {
      // Round 173: the plan lists api#1 in Sprint 5 with one list change, and Sprint 5 holds 199
      // issues more, which a close of Sprint 5 into empty Sprint 6 rolls over without naming them.
      // A read since shows api#1 in Sprint 6 with two changes. A close keeps an issue's rank,
      // points, and epic, so had it moved api#1, api#1 would have needed one write more than its
      // revision allows: Sprint 6 is full, and the server refuses api#2 (400 sprint_full).
      const queryClient = new QueryClient()
      keepNewestPlans(queryClient)
      const one = { ...issue(1, null), plan: inSprint(1) }
      const two = issue(2, null)
      queryClient.setQueryData(
        planQueryKey("acme", "default"),
        {
          ...planOf([one, two]),
          sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
          unlisted: { 5: 199, 6: 0 },
        },
        { updatedAt: 1 },
      )

      closeInto6(queryClient, 199, [])
      queryClient.setQueryData(
        boardQueryKey("acme", "other"),
        {
          ...boardOf([
            { ...one, plan: { ...inSprint(1), sprint: 6, listChanges: 2, ...since } },
            two,
          ]),
          board: { ...SAVED, id: "other" },
        },
        sentSince(),
      )

      const shown = project(orgReads(queryClient, "acme"), {
        ...NO_WRITES,
        pending: [placing(queryClient, two, 6)],
      }).plans.get("default")
      const lists = planLists(shown as Plan)
      expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1"])
      expect(knownFull(lists, 6)).toBe(true)
    },
  )

  it.each([
    {
      // Someone estimates api#1 since, which keeps its rank.
      case: "that someone estimated since",
      since: { points: 3, revision: 3 },
    },
    {
      // Someone places api#1 in another sprint and back since, which gives it another rank.
      case: "that someone placed away and back since",
      since: { rank: "a3", listChanges: 4, revision: 4 },
    },
  ])("counts in its rollover once an issue it moved unnamed $case", ({ since }) => {
    // Round 173: the plan lists api#1 in Sprint 5 with one list change, and Sprint 5 holds 198
    // issues more. A close of Sprint 5 into empty Sprint 6 rolls all 199 over without naming them,
    // and a read since shows api#1 in Sprint 6 as someone changed it since. The member places api#2,
    // which has no plan, into Sprint 6, which holds 199 issues, and the server takes it.
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    const one = { ...issue(1, null), plan: inSprint(1) }
    const two = issue(2, null)
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
        unlisted: { 5: 198, 6: 0 },
      },
      { updatedAt: 1 },
    )

    closeInto6(queryClient, 199, [])
    queryClient.setQueryData(
      boardQueryKey("acme", "other"),
      {
        ...boardOf([
          { ...one, plan: { ...inSprint(1), sprint: 6, listChanges: 2, ...since } },
          two,
        ]),
        board: { ...SAVED, id: "other" },
      },
      sentSince(),
    )

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#2"])
  })

  it("counts in its rollover once an issue a read the close made shows there", async () => {
    // Round 173: Sprint 6 holds 198 issues the plan leaves out, and the plan and another board list
    // api#1 in Sprint 5. A close of Sprint 5 into Sprint 6 rolls api#1 over without naming it, and
    // reads again what lists it: the plan's read fails, and the board's shows api#1 in Sprint 6 at
    // revision 2 with two list changes, as the close left it. Sprint 6 holds 199 issues, and the
    // server takes api#2.
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const one = { ...issue(1, null), plan: inSprint(1) }
    const two = issue(2, null)
    const other = { ...SAVED, id: "other" }
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
        unlisted: { 5: 0, 6: 198 },
      },
      { updatedAt: 1 },
    )
    queryClient.setQueryData(
      boardQueryKey("acme", "other"),
      { ...boardOf([one, two]), board: other },
      { updatedAt: 1 },
    )
    const rolled = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const reads: BoardReads = {
      board: () => sentRead(async () => ({ ...boardOf([rolled, two]), board: other })),
      plan: () => Promise.reject(new RequestFailed("Unavailable", 503, "board_read_failed")),
    }
    const write: SprintEnd = {
      _tag: "SprintClose",
      org: "acme",
      board: "default",
      sprint: 5,
      version: 1,
      rollover: 6,
    }
    await new MutationObserver(queryClient, {
      ...sprintWrites(
        queryClient,
        "acme",
        {
          create: () => Promise.reject(new Error("not sent")),
          update: () => Promise.reject(new Error("not sent")),
          start: () => Promise.reject(new Error("not sent")),
          delete: () => Promise.reject(new Error("not sent")),
          close: () =>
            sentWrite(async () => ({
              sprint: { ...sprintOf(5, "closed"), version: 2, done: { issues: 0, points: 0 } },
              rolledOver: 1,
              kept: 0,
              moved: [],
            })),
        },
        reads,
      ),
      onSuccess: (answer, sent) =>
        storeSprintEnded(queryClient, "acme", sent as SprintEnd, answer as SprintEnded),
    }).mutate(write)

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#2"])
  })

  it("counts in its rollover a new issue the member made since the close, whatever plan its answer has", () => {
    // Round 174: a close of Sprint 5 into empty Sprint 6 rolls its 199 issues over without naming
    // them. The member then makes api#3, and before its plan is stored someone places it in Sprint 7
    // and then in Sprint 6, so the answer has it there at revision 2 with two list changes. The
    // close came before Forgejo made it: Sprint 6 is full, and the server refuses api#2 (400
    // sprint_full).
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    const two = issue(2, null)
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )

    closeInto6(queryClient, 199, [])
    const created: CreateCardResult = {
      card: { ...issue(3, null), plan: { ...inSprint(2), sprint: 6, listChanges: 2 } },
      orderSaved: true,
      planSaved: false,
      sprintState: null,
      activeSprint: null,
    }
    storeBoardCard(queryClient, "acme", created)

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover an issue a later deletion's answer shows came from the deleted sprint", () => {
    // Round 175: the plan lists api#1 without a plan, and a close of Sprint 5 into empty Sprint 6
    // rolls its 200 issues over without naming them. Someone places api#1 in Sprint 8 and then in
    // Sprint 7, and the member deletes Sprint 7, whose answer returns api#1 to the backlog at
    // revision 3 with three list changes. It was in Sprint 7 right before, with two, which a
    // rollover cannot give: Sprint 6 is full, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    const [one, two] = [issue(1, null), issue(2, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two]),
        sprints: [
          sprintOf(5, "active"),
          sprintOf(6, "planned"),
          sprintOf(7, "planned"),
          sprintOf(8, "planned"),
        ],
        unlisted: { 5: 200, 6: 0, 7: 0, 8: 0 },
      },
      { updatedAt: 1 },
    )

    closeInto6(queryClient, 200, [])
    storeSprintEnded(
      queryClient,
      "acme",
      { _tag: "SprintDelete", org: "acme", board: "default", sprint: 7, version: 1 },
      {
        returned: [
          {
            key: one.key,
            repoId: one.repoId,
            number: 1,
            plan: { ...inSprint(3), sprint: null, listChanges: 3 },
          },
        ],
      },
    )

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items).toEqual([])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover once an issue two closes moved there unnamed", () => {
    // Round 176: Sprint 6 holds 198 issues the plan leaves out, and the plan lists api#1 in Sprint 5.
    // A close of Sprint 5 into Sprint 6 rolls api#1 over without naming it, which a read of another
    // board then shows there. The member moves api#1 to Sprint 7, and a close of Sprint 7 into
    // Sprint 6 rolls it over again without naming it, which a newer read shows. Sprint 6 holds 199
    // issues, and the server takes api#2.
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    const one = { ...issue(1, null), plan: inSprint(1) }
    const two = issue(2, null)
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 0, 6: 198, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const shows = (sprint: number, listChanges: number) =>
      queryClient.setQueryData(
        boardQueryKey("acme", "other"),
        {
          ...boardOf([{ ...one, plan: { ...inSprint(listChanges), sprint, listChanges } }, two]),
          board: { ...SAVED, id: "other" },
        },
        sentSince(),
      )

    closeInto6(queryClient, 1, [])
    shows(6, 2)
    storePlan(queryClient, "acme", {
      key: one.key,
      repoId: one.repoId,
      number: 1,
      plan: { ...inSprint(3), sprint: 7, listChanges: 3 },
    })
    closeInto6(queryClient, 1, [], 7)
    shows(6, 4)

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#2"])
  })

  it("counts in its rollover an issue that either of two closes may have moved, but not both", () => {
    // Round 176: Sprint 6 holds 199 issues the plan leaves out, and the plan lists api#1 in Sprint 5
    // with one list change. A close of Sprint 5 and then one of Sprint 7 each roll one issue into
    // Sprint 6 without naming it, and a read since shows api#1 in Sprint 8 with four changes. Either
    // close may have moved it, but no path through both gives four: Sprint 6 holds 200 issues, and
    // the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    const one = { ...issue(1, null), plan: inSprint(1) }
    const two = issue(2, null)
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two]),
        sprints: [
          sprintOf(5, "active"),
          sprintOf(6, "planned"),
          sprintOf(7, "planned"),
          sprintOf(8, "planned"),
        ],
        unlisted: { 5: 0, 6: 199, 7: 0, 8: 0 },
      },
      { updatedAt: 1 },
    )

    closeInto6(queryClient, 1, [])
    closeInto6(queryClient, 1, [], 7)
    queryClient.setQueryData(
      boardQueryKey("acme", "other"),
      {
        ...boardOf([{ ...one, plan: { ...inSprint(4), sprint: 8, listChanges: 4 } }, two]),
        board: { ...SAVED, id: "other" },
      },
      sentSince(),
    )

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items).toEqual([])
    expect(knownFull(lists, 6)).toBe(true)
  })

  /**
   * A read past the gate (`afterRequests`), which sends no read while a write's request is on its
   * way: the reads below stand for reads the server answered while the close's request was, which
   * the rules of reads on their way with a close (`keepBatch`, `closeOrder`, `mostHeld`) still take.
   */
  const pastTheGate =
    <T, K extends QueryKey>(): QueryPersister<T, K> =>
    (queryFn, context) =>
      queryFn(context)

  /**
   * Closes Sprint 5 of the board into Sprint 6 through `sprintWrites`, which rolls `rolledOver`
   * issues over, naming only `moved`, while the reads `meanwhile` makes land, on their way with it.
   */
  const closeWhile = async (
    queryClient: QueryClient,
    meanwhile: () => Promise<void>,
    moved: Array<MovedIssue> = [],
    rolledOver = 199,
  ) => {
    const notSent = () => Promise.reject(new Error("not sent"))
    await new MutationObserver(queryClient, {
      ...sprintWrites(
        queryClient,
        "acme",
        {
          create: notSent,
          update: notSent,
          start: notSent,
          delete: notSent,
          close: () =>
            sentWrite(async () => {
              await meanwhile()
              return {
                sprint: { ...sprintOf(5, "closed"), version: 2, done: { issues: 0, points: 0 } },
                rolledOver,
                kept: 0,
                moved,
              }
            }),
        },
        { board: notSent, plan: notSent },
      ),
      onSuccess: (answer, sent) =>
        storeSprintEnded(queryClient, "acme", sent as SprintEnd, answer as SprintEnded),
    }).mutate({
      _tag: "SprintClose",
      org: "acme",
      board: "default",
      sprint: 5,
      version: 1,
      rollover: 6,
    })
  }

  /** A read of `board`, as `sentRead` dates it, that the cache takes as its own answer. */
  const readBoard = (queryClient: QueryClient, board: Board) =>
    queryClient.fetchQuery({
      persister: pastTheGate(),
      queryKey: boardQueryKey("acme", board.board.id),
      queryFn: () => sentRead(async () => board),
    })

  /** A read of `plan`, as `sentRead` dates it, that the cache takes as its own answer. */
  const readPlan = (queryClient: QueryClient, plan: Plan) =>
    queryClient.fetchQuery({
      persister: pastTheGate(),
      queryKey: planQueryKey("acme", plan.board.id),
      queryFn: () => sentRead(async () => plan),
    })

  /**
   * A read of `read`, a board or a plan, sent now, as `readBoard` and `readPlan` make it, whose
   * answer comes once the function it answers is called. The cache takes it in only then, past the
   * gate, since a write's request stops a read in flight (`onItsWay`).
   */
  const sendRead = (queryClient: QueryClient, read: Board | Plan) => {
    let answer = () => {}
    const answered = new Promise<void>((resolve) => {
      answer = resolve
    })
    const sent = sentRead(async () => {
      await answered
      return read
    })
    return () => {
      answer()
      return queryClient.fetchQuery<Board | Plan>({
        persister: pastTheGate(),
        queryKey: ("cards" in read ? boardQueryKey : planQueryKey)("acme", read.board.id),
        queryFn: () => sent,
      })
    }
  }

  it("counts in its rollover an issue a read on its way with the close showed elsewhere", async () => {
    // Round 176: the plan lists api#1 without a plan. While a close of Sprint 5 into empty Sprint 6
    // is on its way, a read of another board shows api#1 in Sprint 7 at revision 2 with two list
    // changes; the close rolls its 199 issues over without naming them. Someone moves api#1 into
    // Sprint 6, which a read since shows at revision 3 with three. Whichever side of the close the
    // read saw, the close did not move api#1: Sprint 6 is full, and the server refuses api#2 (400
    // sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two] = [issue(1, null), issue(2, null)]
    const other = { ...SAVED, id: "other" }
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const otherShows = (sprint: number, listChanges: number) => ({
      ...boardOf([{ ...one, plan: { ...inSprint(listChanges), sprint, listChanges } }, two]),
      board: other,
    })
    await closeWhile(queryClient, async () => {
      queryClient.setQueryData(
        boardQueryKey("acme", "other"),
        await sentRead(async () => otherShows(7, 2)),
      )
    })
    queryClient.setQueryData(boardQueryKey("acme", "other"), otherShows(6, 3), sentSince())

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover an issue a read on its way with the close showed in the closed sprint", async () => {
    // Round 177: the plan lists api#1 without a plan. While a close of Sprint 5 into empty Sprint 6
    // is on its way, someone places api#1 in Sprints 7, 8, and 5, where a read of another board
    // shows it at revision 3 with three list changes, and then in Sprint 6 at another rank; the
    // close rolls the 199 other issues over without naming them. A read since shows api#1 in Sprint 6
    // at revision 4 with four. A closed sprint takes no issue, so the close came after the read, and
    // the rank shows it did not move api#1: Sprint 6 is full, and the server refuses api#2 (400
    // sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two] = [issue(1, null), issue(2, null)]
    const other = { ...SAVED, id: "other" }
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two]),
        sprints: [
          sprintOf(5, "active"),
          sprintOf(6, "planned"),
          sprintOf(7, "planned"),
          sprintOf(8, "planned"),
        ],
        unlisted: { 5: 199, 6: 0, 7: 0, 8: 0 },
      },
      { updatedAt: 1 },
    )
    const otherShows = (sprint: number, listChanges: number, rank: string) => ({
      ...boardOf([{ ...one, plan: { ...inSprint(listChanges), sprint, listChanges, rank } }, two]),
      board: other,
    })
    await closeWhile(queryClient, async () => {
      queryClient.setQueryData(
        boardQueryKey("acme", "other"),
        await sentRead(async () => otherShows(5, 3, "a1")),
      )
    })
    queryClient.setQueryData(boardQueryKey("acme", "other"), otherShows(6, 4, "a2"), sentSince())

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover an issue a board read on its way with the close showed beside its sprint active", async () => {
    // Round 178: the plan lists api#1 without a plan. While a close of Sprint 5 into empty Sprint 6
    // is on its way, someone places api#1 in Sprints 7 and 6, where a read of the closing board
    // shows it at revision 2 with two list changes beside Sprint 5 active, which it read in one
    // batch; the close rolls the 199 other issues over without naming them. A read since shows api#1
    // as it was. The close came after that plan, so it did not move api#1: Sprint 6 is full, and the
    // server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two] = [issue(1, null), issue(2, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }

    await closeWhile(queryClient, async () => {
      await readBoard(queryClient, { ...boardOf([inSix, two]), sprint: sprintOf(5, "active") })
    })
    queryClient.setQueryData(
      boardQueryKey("acme", "other"),
      { ...boardOf([inSix, two]), board: { ...SAVED, id: "other" } },
      sentSince(),
    )

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover an issue a board read sent after the close showed beside no active sprint", async () => {
    // Round 178: the plan lists api#1 without a plan. A close of Sprint 5 into empty Sprint 6 rolls
    // 199 issues over without naming them, and then someone places api#1 in Sprint 7, where a read
    // of the closing board, sent after the close was, shows it at revision 1 beside no active
    // sprint; someone then moves it through Sprint 8 into Sprint 6, which a read since shows at
    // revision 3 with three list changes. Sprint 5 was active from before the close was sent until
    // it came, so the read came after the close, which did not move api#1: Sprint 6 is full, and
    // the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two] = [issue(1, null), issue(2, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two]),
        sprints: [
          sprintOf(5, "active"),
          sprintOf(6, "planned"),
          sprintOf(7, "planned"),
          sprintOf(8, "planned"),
        ],
        unlisted: { 5: 199, 6: 0, 7: 0, 8: 0 },
      },
      { updatedAt: 1 },
    )
    const shows = (sprint: number, listChanges: number) => ({
      ...one,
      plan: { ...inSprint(listChanges), sprint, listChanges },
    })

    await closeWhile(queryClient, async () => {
      await readBoard(queryClient, boardOf([shows(7, 1), two]))
    })
    queryClient.setQueryData(
      boardQueryKey("acme", "other"),
      { ...boardOf([shows(6, 3), two]), board: { ...SAVED, id: "other" } },
      sentSince(),
    )

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover an issue a read on its way with the close showed beside another in the closed sprint", async () => {
    // Round 179: Sprint 5 holds 198 issues the plan leaves out and api#3, and the plan lists api#1
    // without a plan. While a close of Sprint 5 into empty Sprint 6 is on its way, someone places
    // api#1 in Sprints 7 and 6, where a read of another board shows it at revision 2 with two list
    // changes beside api#3 still in Sprint 5, both read in one batch; the close rolls all 199 over,
    // naming only api#3. A read since shows api#1 as it was and api#3 in Sprint 6. The close came
    // after that batch, so it did not move api#1: Sprint 6 is full, and the server refuses api#2
    // (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two] = [issue(1, null), issue(2, null)]
    const three = { ...issue(3, null), plan: inSprint(1) }
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 198, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const rolled = { ...three, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const other = { ...SAVED, id: "other" }

    await closeWhile(queryClient, async () => {
      await readBoard(queryClient, { ...boardOf([inSix, two, three]), board: other })
    }, [{ key: three.key, repoId: three.repoId, number: 3, plan: rolled.plan }])
    await readBoard(queryClient, { ...boardOf([inSix, two, rolled]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover an issue a read on its way with the close showed beside an issue the close moved later", async () => {
    // Round 180: Sprint 5 holds 198 issues the plan leaves out, and the plan lists api#1 and api#3
    // without a plan. While a close of Sprint 5 into empty Sprint 6 is on its way, someone places
    // api#1 through Sprint 7 into Sprint 6 and api#3 into Sprint 7, where a read of another board
    // shows them in one batch at revisions 2 and 1; someone then moves api#3 into Sprint 5, and the
    // close rolls all 199 over, naming only api#3 at revision 3. A read since shows api#1 as it was.
    // The batch had api#3 before the close moved it, so it came before the close, which did not
    // move api#1: Sprint 6 is full, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 198, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const other = { ...SAVED, id: "other" }

    await closeWhile(queryClient, async () => {
      await readBoard(queryClient, { ...boardOf([inSix, two, inSeven]), board: other })
    }, [{ key: three.key, repoId: three.repoId, number: 3, plan: rolled.plan }])
    await readBoard(queryClient, { ...boardOf([inSix, two, rolled]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover once an issue a read on its way with the close showed there, beside an issue at the revision the close gave it", async () => {
    // Round 207: Sprint 6 holds 197 issues the plan leaves out, and Sprint 5 holds api#1 and web#7,
    // which reads of another board just before and just after the plan's read show there at
    // revision 1; the plan's read failed to list web. That board then leaves web. While a close of
    // Sprint 5 into Sprint 6 is on its way, a read of a new board shows both in Sprint 6 at revision
    // 2; the close rolls both over, naming only api#1 at revision 2. The batch had api#1 at the
    // revision the close gave it, so it came after the close, which moved web#7: Sprint 6 holds 199
    // issues, and the server takes api#2.
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const one = { ...issue(1, null), plan: inSprint(1) }
    const two = issue(2, null)
    const web7: BoardCard = {
      ...issue(7, null),
      key: "acme/web#7",
      repo: "web",
      repoId: testRepoId("web"),
      plan: { ...inSprint(1), rank: "a0" },
    }
    const boardOn = (id: string, repos: Array<string>, cards: ReadonlyArray<BoardCard>): Board => ({
      ...boardOf(cards),
      board: { ...SAVED, id, repos },
      readRepos: testReadRepos(repos),
    })
    await readBoard(queryClient, boardOn("other", ["web"], [web7]))
    await readPlan(queryClient, {
      ...planOf([one, two]),
      board: { ...SAVED, repos: ["api", "web"] },
      sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
      failedRepos: [{ repo: "web", message: "Forgejo failed" }],
      readRepos: testReadRepos(["api"]),
      unlisted: { 5: 1, 6: 197 },
    })
    await readBoard(queryClient, boardOn("other", ["web"], [web7]))
    await readBoard(queryClient, boardOn("other", [], []))
    const rolled = (card: BoardCard) => ({
      ...card,
      plan: { ...inSprint(2), rank: card.plan?.rank ?? "", sprint: 6, listChanges: 2 },
    })

    await closeWhile(
      queryClient,
      async () => {
        await readBoard(
          queryClient,
          boardOn("third", ["api", "web"], [rolled(one), two, rolled(web7)]),
        )
      },
      [{ key: one.key, repoId: one.repoId, number: 1, plan: rolled(one).plan }],
      2,
    )

    const before = project(orgReads(queryClient, "acme"), NO_WRITES).plans.get("default")
    expect(knownFull(planLists(before as Plan), 6)).toBe(false)
    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    expect(planLists(shown as Plan).planned[0]?.items.map((each) => each.key)).toEqual([
      "acme/api#1",
      "acme/api#2",
    ])
  })

  it("counts in its rollover an issue a read showed before a read on its way with the close found its sprint active", async () => {
    // Round 180: Sprint 5 holds 199 issues the plan leaves out, and the plan lists api#1 without a
    // plan. While a close of Sprint 5 into empty Sprint 6 is on its way, someone places api#1
    // through Sprint 7 into Sprint 6, where a read of another board shows it at revision 2 with two
    // list changes. After that read came, a read of the closing board, which lists no api#1, finds
    // Sprint 5 still active; the close rolls all 199 over without naming them. A read since shows
    // api#1 as it was. The second read came before the close, and the first before it, so the close
    // did not move api#1: Sprint 6 is full, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two] = [issue(1, null), issue(2, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const other = { ...SAVED, id: "other" }

    await closeWhile(queryClient, async () => {
      await readBoard(queryClient, { ...boardOf([inSix, two]), board: other })
      await readBoard(queryClient, { ...boardOf([two]), sprint: sprintOf(5, "active") })
    })
    await readBoard(queryClient, { ...boardOf([inSix, two]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover an issue a read on its way with the close showed beside an issue it had before the page knew it", async () => {
    // Round 180: Sprint 5 holds 199 issues the plan leaves out, and the plan lists api#1 and api#3
    // without a plan. Someone places api#1 through Sprint 7 into Sprint 6 and api#3 in Sprint 7,
    // where a read of a third board shows them at revisions 2 and 1, and then ranks api#3 again,
    // which a read of another board, sent after the first and answered before it, shows at revision
    // 2. The member closes Sprint 5 into empty Sprint 6, and the first read comes while the close is
    // on its way; the close rolls all 199 over without naming them. A read since shows api#1 as it
    // was. The first read had api#3 before the page knew it when the close was sent, so it came
    // before the close, which did not move api#1: Sprint 6 is full, and the server refuses api#2
    // (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const ranked = { ...three, plan: { ...inSprint(2), sprint: 7, rank: "a2" } }
    const other = { ...SAVED, id: "other" }

    const first = sendRead(queryClient, {
      ...boardOf([inSix, two, inSeven]),
      board: { ...SAVED, id: "third" },
    })
    await readBoard(queryClient, { ...boardOf([two, ranked]), board: other })
    await closeWhile(queryClient, async () => {
      await first()
    })
    await readBoard(queryClient, { ...boardOf([inSix, two, ranked]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover an issue a read on its way with the close showed beside an issue a read before the close had later", async () => {
    // Round 180: Sprint 5 holds 199 issues the plan leaves out, and the plan lists api#1 and api#3
    // without a plan. While a close of Sprint 5 into empty Sprint 6 is on its way, someone places
    // api#1 through Sprint 7 into Sprint 6 and api#3 in Sprint 7, where a read of another board
    // shows them at revisions 2 and 1, and then ranks api#3 again, which a read of the closing
    // board, sent before the first came, shows at revision 2 beside Sprint 5 active. The close rolls
    // all 199 over without naming them, and a read since shows api#1 as it was. The second read
    // came before the close, and the first, which had api#3 before it, came before the second, so
    // the close did not move api#1: Sprint 6 is full, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const ranked = { ...three, plan: { ...inSprint(2), sprint: 7, rank: "a2" } }
    const other = { ...SAVED, id: "other" }

    await closeWhile(queryClient, async () => {
      const first = sendRead(queryClient, { ...boardOf([inSix, two, inSeven]), board: other })
      await readBoard(queryClient, { ...boardOf([two, ranked]), sprint: sprintOf(5, "active") })
      await first()
    })
    await readBoard(queryClient, { ...boardOf([inSix, two, ranked]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover only one of two issues a read on its way with the close showed on either side of it", async () => {
    // Round 181: Sprint 5 holds 199 issues the plan leaves out, and the plan lists api#1 and api#3
    // without a plan. While a close of Sprint 5 into empty Sprint 6 is on its way, a read of another
    // board shows api#1 in Sprint 6 at revision 2 with two list changes and api#3 in Sprint 7 at
    // revision 1 with one; the close rolls all 199 over without naming them. A read since shows
    // api#1 as it was and api#3 in Sprint 6 at revision 3 with three. The close moved api#1 only if
    // the read came after it, and api#3 only if it came before, so it moved at most one: Sprint 6
    // is full, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const other = { ...SAVED, id: "other" }

    await closeWhile(queryClient, async () => {
      await readBoard(queryClient, { ...boardOf([inSix, two, inSeven]), board: other })
    })
    await readBoard(queryClient, { ...boardOf([inSix, two, rolled]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover only one of two issues nine reads on their way with the close, one with another, showed on either side of it", async () => {
    // Round 192: as above, but nine reads of other boards, each on its way with the others, show
    // api#1 in Sprint 6 and api#3 in Sprint 7 alike. Each of them came after the close for the close
    // to have moved api#1 and before it for api#3, so it moved at most one, of all 512 ways they
    // came, and the page knows Sprint 6 is full: the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }

    await closeWhile(queryClient, async () => {
      const reads = Array.from({ length: 9 }, (_, index) =>
        sendRead(queryClient, {
          ...boardOf([inSix, two, inSeven]),
          board: { ...SAVED, id: `board${index}` },
        }),
      )
      for (const answer of reads) await answer()
    })
    await readBoard(queryClient, {
      ...boardOf([inSix, two, rolled]),
      board: { ...SAVED, id: "other" },
    })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover only one of two issues nine reads on their way with the close, one with another, showed on either side of it, beside issues of their own the close cannot have moved", async () => {
    // Round 193: as above, but each of the nine reads also lists a backlog issue of a repository of
    // its own, which no plan learned since the close's answer came shows, so the close cannot have
    // moved it: Sprint 6 is full all the same.
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const ownIssue = (repo: string): BoardCard => ({
      ...issue(1, "a5"),
      key: `acme/${repo}#1`,
      repo,
      repoId: testRepoId(repo),
    })

    await closeWhile(queryClient, async () => {
      const reads = Array.from({ length: 9 }, (_, index) =>
        sendRead(queryClient, {
          ...boardOf([inSix, two, inSeven, ownIssue(`own${index}`)]),
          board: { ...SAVED, id: `board${index}`, repos: ["api", `own${index}`] },
          readRepos: testReadRepos(["api", `own${index}`]),
        }),
      )
      for (const answer of reads) await answer()
    })
    await readBoard(queryClient, {
      ...boardOf([inSix, two, rolled]),
      board: { ...SAVED, id: "other" },
    })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover only the issues of one side of nine reads on their way with the close, each with an issue of its own the close may have moved", async () => {
    // Round 195: as above, but each of the nine reads also lists an issue of a repository of its
    // own in Sprint 6 at revision 2, as a read since does, which the close moved only if that read
    // came after it, as api#1. The reads are alike to none, so there are 512 ways they came; in
    // each, api#1 and api#3 need every read on opposite sides, so the close moved at most api#1 and
    // the nine others: Sprint 6 holds the 189 it rolled over unnamed and the 11 the page names, it is
    // full, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const own = (index: number) => `own${index}`
    const ofOwn = (index: number, card: BoardCard): BoardCard => ({
      ...card,
      key: `acme/${own(index)}#1`,
      repo: own(index),
      repoId: testRepoId(own(index)),
    })
    const indexes = Array.from({ length: 9 }, (_, index) => index)
    const repos = ["api", ...indexes.map(own)]
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    const theirs = indexes.map((index) => ofOwn(index, issue(1, null)))
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three, ...theirs]),
        board: { ...SAVED, repos },
        readRepos: testReadRepos(repos),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const theirsInSix = theirs.map((card) => ({
      ...card,
      plan: { ...inSprint(2), sprint: 6, listChanges: 2 },
    }))

    await closeWhile(queryClient, async () => {
      const reads = indexes.map((index) =>
        sendRead(queryClient, {
          ...boardOf([inSix, two, inSeven, theirsInSix[index] as BoardCard]),
          board: { ...SAVED, id: `board${index}`, repos: ["api", own(index)] },
          readRepos: testReadRepos(["api", own(index)]),
        }),
      )
      for (const answer of reads) await answer()
    })
    await readBoard(queryClient, {
      ...boardOf([inSix, two, rolled, ...theirsInSix]),
      board: { ...SAVED, id: "other", repos },
      readRepos: testReadRepos(repos),
    })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).not.toContain("acme/api#2")
    expect(lists.planned[0]?.items).toHaveLength(11)
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover both of two issues of two repositories two reads on their way with the close, one with the other, showed", async () => {
    // Round 192: as above, but one read, of a board of api, shows api#1 in Sprint 6, and the other,
    // on its way with it, of a board of web, web#3 in Sprint 7: the first may have come after the
    // close and the second before it, so the close may have moved both, and the page cannot tell
    // Sprint 6 is full.
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const web = (card: BoardCard): BoardCard => ({
      ...card,
      key: `acme/web#${card.number}`,
      repo: "web",
      repoId: testRepoId("web"),
    })
    const [one, two, three] = [issue(1, null), issue(2, null), web(issue(3, null))]
    const both = { ...SAVED, repos: ["api", "web"] }
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        board: both,
        readRepos: testReadRepos(["api", "web"]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }

    await closeWhile(queryClient, async () => {
      const first = sendRead(queryClient, {
        ...boardOf([inSix, two]),
        board: { ...SAVED, id: "other" },
      })
      const second = sendRead(queryClient, {
        ...boardOf([inSeven]),
        board: { ...SAVED, id: "third", repos: ["web"] },
        readRepos: testReadRepos(["web"]),
      })
      await first()
      await second()
    })
    await readBoard(queryClient, {
      ...boardOf([inSix, two, rolled]),
      board: { ...both, id: "fourth" },
      readRepos: testReadRepos(["api", "web"]),
    })

    const lists = planLists(
      project(orgReads(queryClient, "acme"), NO_WRITES).plans.get("default") as Plan,
    )
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/web#3"])
    expect(lists.planned[0]?.leastUnlisted).toBe(197)
    expect(knownFull(lists, 6)).toBe(false)
  })

  it("counts in its rollover only one of two issues two reads on their way with the close showed on either side of it in turn", async () => {
    // Round 181: Sprint 5 holds 199 issues the plan leaves out, and the plan lists api#1 and api#3
    // without a plan. While a close of Sprint 5 into empty Sprint 6 is on its way, a read of another
    // board shows api#1 in Sprint 6 at revision 2 with two list changes, and after it came a read of
    // a third board shows api#3 in Sprint 7 at revision 1 with one; the close rolls all 199 over
    // without naming them. A read since shows api#1 as it was and api#3 in Sprint 6 at revision 3
    // with three. The close moved api#1 only if it came before the first read, and api#3 only if it
    // came after the second, which came after the first, so it moved at most one: Sprint 6 is full,
    // and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const other = { ...SAVED, id: "other" }

    await closeWhile(queryClient, async () => {
      await readBoard(queryClient, { ...boardOf([inSix, two]), board: other })
      await readBoard(queryClient, { ...boardOf([two, inSeven]), board: { ...SAVED, id: "third" } })
    })
    await readBoard(queryClient, { ...boardOf([inSix, two, rolled]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover an issue a plan read on its way with the close showed beside its rollover active", async () => {
    // Round 181: Sprint 6 holds api#4, Sprint 5 holds 198 issues the plan leaves out, and the plan
    // lists api#3 without a plan. While a close of Sprint 5 into Sprint 6 is on its way, someone
    // places api#3 in Sprint 7 and, once the close is saved, starts Sprint 6, where a read of another
    // board's plan shows api#4 beside Sprint 6 active and api#3 at revision 1 with one list change;
    // the close rolls all 198 over without naming them. Someone then moves api#3 through Sprint 8
    // into Sprint 6, which a read since shows at revision 3 with three. Sprint 5 was the board's
    // active sprint until the close, so the read came after it, which did not move api#3: Sprint 6
    // holds 200 issues, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [two, three] = [issue(2, null), issue(3, null)]
    const four = { ...issue(4, null), plan: { ...inSprint(1), sprint: 6 } }
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([two, three, four]),
        sprints: [
          sprintOf(5, "active"),
          sprintOf(6, "planned"),
          sprintOf(7, "planned"),
          sprintOf(8, "planned"),
        ],
        unlisted: { 5: 198, 6: 0, 7: 0, 8: 0 },
      },
      { updatedAt: 1 },
    )
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const moved = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const other = { ...SAVED, id: "other" }

    await closeWhile(
      queryClient,
      async () => {
        await readPlan(queryClient, {
          ...planOf([two, inSeven, four]),
          board: other,
          otherSprints: [
            { id: 6, board: "default", name: "Sprint 6", state: "active", version: 1 },
            { id: 7, board: "default", name: "Sprint 7", state: "planned", version: 1 },
          ],
        })
      },
      [],
      198,
    )
    await readBoard(queryClient, { ...boardOf([two, moved, four]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#3", "acme/api#4"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover an issue only a read on its way with the close showed there", async () => {
    // Round 182: Sprint 5 holds 199 issues the plan leaves out, and the plan lists api#1 without a
    // plan. While a close of Sprint 5 into empty Sprint 6 is on its way, someone moves api#1 through
    // Sprint 7 into Sprint 6, where a read of another board shows it at revision 2 with two list
    // changes; the close rolls all 199 over without naming them, and no read since shows api#1. The
    // page cannot tell that the close moved it, so it counts api#1 in full: Sprint 6 is full, and the
    // server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two] = [issue(1, null), issue(2, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }

    await closeWhile(queryClient, async () => {
      await readBoard(queryClient, { ...boardOf([inSix, two]), board: { ...SAVED, id: "other" } })
    })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover only one of two issues reads on their way with the close showed, one before a sprint started and one after", async () => {
    // Round 182: Sprint 5 holds 199 issues the plan leaves out, and the plan lists api#1 and api#3
    // without a plan. While a close of Sprint 5 into empty Sprint 6 is on its way, a read of another
    // board's plan shows api#1 in Sprint 6 at revision 2 with two list changes beside api#5 in Sprint
    // 9 of a third board, planned; a read of the third board, on its way with it, shows api#3 in
    // Sprint 7 at revision 1 with one beside Sprint 9 active. The close rolls all 199 over without
    // naming them, and a read since shows api#1 as it was and api#3 in Sprint 6 at revision 3 with
    // three. The close moved api#1 only if it came before the first read, and api#3 only if it came
    // after the second, which came after the first, since no write plans a sprint again: it moved
    // at most one, Sprint 6 is full, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const five = { ...issue(5, null), plan: { ...inSprint(1), sprint: 9 } }
    const other = { ...SAVED, id: "other" }
    const third = { ...SAVED, id: "third" }

    await closeWhile(queryClient, async () => {
      const first = sendRead(queryClient, {
        ...planOf([inSix, two, five]),
        board: other,
        otherSprints: [
          { id: 6, board: "default", name: "Sprint 6", state: "planned", version: 1 },
          { id: 9, board: "third", name: "Sprint 9", state: "planned", version: 1 },
        ],
      })
      await readBoard(queryClient, {
        ...boardOf([two, inSeven, five]),
        board: third,
        sprint: { ...sprintOf(9, "active"), board: "third" },
      })
      await first()
    })
    await readBoard(queryClient, { ...boardOf([inSix, two, rolled]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover an issue a plan read sent before the close showed beside its rollover active", async () => {
    // Round 182: Sprint 6 holds api#4, Sprint 5 holds 198 issues the plan leaves out, and the plan
    // lists api#3 without a plan. A read of another board's plan is sent, and then the member closes
    // Sprint 5 into Sprint 6; someone places api#3 in Sprint 7 and, once the close is saved, starts
    // Sprint 6, where the read, which comes while the close is on its way, shows api#4 beside Sprint 6
    // active and api#3 at revision 1 with one list change; the close rolls all 198 over without
    // naming them. Someone then moves api#3 through Sprint 8 into Sprint 6, which a read since shows
    // at revision 3 with three. The close found Sprint 6 planned, so the read came after it, which
    // did not move api#3: Sprint 6 holds 200 issues, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [two, three] = [issue(2, null), issue(3, null)]
    const four = { ...issue(4, null), plan: { ...inSprint(1), sprint: 6 } }
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([two, three, four]),
        sprints: [
          sprintOf(5, "active"),
          sprintOf(6, "planned"),
          sprintOf(7, "planned"),
          sprintOf(8, "planned"),
        ],
        unlisted: { 5: 198, 6: 0, 7: 0, 8: 0 },
      },
      { updatedAt: 1 },
    )
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const moved = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const other = { ...SAVED, id: "other" }

    const first = sendRead(queryClient, {
      ...planOf([two, inSeven, four]),
      board: other,
      otherSprints: [
        { id: 6, board: "default", name: "Sprint 6", state: "active", version: 1 },
        { id: 7, board: "default", name: "Sprint 7", state: "planned", version: 1 },
      ],
    })
    await closeWhile(
      queryClient,
      async () => {
        await first()
      },
      [],
      198,
    )
    await readBoard(queryClient, { ...boardOf([two, moved, four]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#3", "acme/api#4"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover only one of two issues reads on their way with the close showed, one beside a sprint its board had not started and one after it started", async () => {
    // Round 183: Sprint 5 holds 199 issues the plan leaves out, and the plan lists api#1 and api#3
    // without a plan. While a close of Sprint 5 into empty Sprint 6 is on its way, a read of a third
    // board, which has no active sprint, shows api#1 in Sprint 6 at revision 2 with two list changes
    // beside api#5 in Sprint 9; a read of another board's plan, on its way with it, shows api#3 in
    // Sprint 7 at revision 1 with one beside Sprint 9 active on the third board. The close rolls all
    // 199 over without naming them, and a read since shows api#1 as it was and api#3 in Sprint 6 at
    // revision 3 with three. Sprint 9 was planned when the first read found it open beside no active
    // sprint of its board, so the first came before the second: the close moved at most one of them,
    // Sprint 6 is full, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const five = { ...issue(5, null), plan: { ...inSprint(1), sprint: 9 } }
    const other = { ...SAVED, id: "other" }
    const third = { ...SAVED, id: "third" }

    await closeWhile(queryClient, async () => {
      const first = sendRead(queryClient, { ...boardOf([inSix, two, five]), board: third })
      await readPlan(queryClient, {
        ...planOf([two, inSeven, five]),
        board: other,
        otherSprints: [
          { id: 7, board: "default", name: "Sprint 7", state: "planned", version: 1 },
          { id: 9, board: "third", name: "Sprint 9", state: "active", version: 1 },
        ],
      })
      await first()
    })
    await readBoard(queryClient, { ...boardOf([inSix, two, rolled]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover an issue a read sent before the close showed beside a sprint the plan found planned active", async () => {
    // Round 183: Sprint 5 holds 199 issues the plan leaves out, and the plan lists api#3 without a
    // plan beside Sprint 5 active and Sprints 6, 7, and 9 planned. A read of the board is sent, and
    // then the member closes Sprint 5 into empty Sprint 6; someone places api#3 in Sprint 7 and, once
    // the close is saved, starts Sprint 9, where the read, which comes while the close is on its way,
    // shows api#3 at revision 1 with one list change beside Sprint 9 active; the close rolls all 199
    // over without naming them. Someone then moves api#3 through Sprint 8 into Sprint 6, which a read
    // since shows at revision 3 with three. Sprint 9 was planned while Sprint 5 was active, and could
    // start only once the close ended Sprint 5, so the read came after the close, which did not move
    // api#3: Sprint 6 holds 200 issues, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [two, three] = [issue(2, null), issue(3, null)]
    await readPlan(queryClient, {
      ...planOf([two, three]),
      sprints: [
        sprintOf(5, "active"),
        sprintOf(6, "planned"),
        sprintOf(7, "planned"),
        sprintOf(9, "planned"),
      ],
      unlisted: { 5: 199, 6: 0, 7: 0, 9: 0 },
    })
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const moved = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }

    const first = sendRead(queryClient, {
      ...boardOf([two, inSeven]),
      sprint: sprintOf(9, "active"),
    })
    await closeWhile(queryClient, async () => {
      await first()
    })
    await readBoard(queryClient, { ...boardOf([two, moved]), board: { ...SAVED, id: "other" } })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover an issue a read sent before the close, once the plan's read came, showed beside another sprint active", async () => {
    // Round 183: as above, but the plan, read before the read of the board was sent, lists no Sprint
    // 9, which someone adds and starts once the close is saved. The plan's read found Sprint 5 active
    // at the version the close named, so Sprint 5 was active from then until the close, and the read
    // of the board, sent after the plan's read came, found another sprint active only after the close.
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [two, three] = [issue(2, null), issue(3, null)]
    await readPlan(queryClient, {
      ...planOf([two, three]),
      sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
      unlisted: { 5: 199, 6: 0, 7: 0 },
    })
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const moved = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }

    const first = sendRead(queryClient, {
      ...boardOf([two, inSeven]),
      sprint: sprintOf(9, "active"),
    })
    await closeWhile(queryClient, async () => {
      await first()
    })
    await readBoard(queryClient, { ...boardOf([two, moved]), board: { ...SAVED, id: "other" } })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover only one of two issues reads on their way with the close showed, one while a sprint was active and one after it ended", async () => {
    // Round 184: Sprint 5 holds 199 issues the plan leaves out, and the plan lists api#1 and api#3
    // without a plan. While a close of Sprint 5 into empty Sprint 6 is on its way, a read of a third
    // board finds Sprint 9 active there; then a read of another board's plan shows api#1 in Sprint 6
    // at revision 2 with two list changes beside Sprint 9 active, and a read of the third board, on
    // its way with it, shows api#3 in Sprint 7 at revision 1 with one beside no active sprint. The
    // close rolls all 199 over without naming them, and a read since shows api#1 as it was and api#3
    // in Sprint 6 at revision 3 with three. Sprint 9 was active before the third read and is not
    // active there, so it had ended, and the plan's read, which found it active, came before: the
    // close moved at most one of them, Sprint 6 is full, and the server refuses api#2 (400
    // sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const five = { ...issue(5, null), plan: { ...inSprint(1), sprint: 9 } }
    const other = { ...SAVED, id: "other" }
    const third = { ...SAVED, id: "third" }

    await closeWhile(queryClient, async () => {
      await readBoard(queryClient, {
        ...boardOf([two, five]),
        board: third,
        sprint: { ...sprintOf(9, "active"), board: "third" },
      })
      const first = sendRead(queryClient, {
        ...planOf([inSix, two, five]),
        board: other,
        otherSprints: [
          { id: 6, board: "default", name: "Sprint 6", state: "planned", version: 1 },
          { id: 9, board: "third", name: "Sprint 9", state: "active", version: 1 },
        ],
      })
      await readBoard(queryClient, { ...boardOf([two, inSeven]), board: third })
      await first()
    })
    await readBoard(queryClient, { ...boardOf([inSix, two, rolled]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover only one of two issues reads on their way with the close showed, one while a sprint the member started before the close was active and one after it ended", async () => {
    // Round 194: as below, but what shows Sprint 9 active before the close is the member's own start
    // of it, saved, which no read confirms: the start's answer says Sprint 9 was active from then on
    // until it ended, so the third board's read on the close's way, which finds no active sprint,
    // came after the plan's read, which found it active, and the close moved at most one of api#1
    // and api#3: Sprint 6 is full, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const five = { ...issue(5, null), plan: { ...inSprint(1), sprint: 9 } }
    const other = { ...SAVED, id: "other" }
    const third = { ...SAVED, id: "third" }
    const started = { ...sprintOf(9, "active"), board: "third", version: 2 }

    const notSent = () => Promise.reject(new Error("not sent"))
    await new MutationObserver(queryClient, {
      ...sprintWrites(
        queryClient,
        "acme",
        {
          create: notSent,
          update: notSent,
          start: () => sentWrite(async () => started),
          delete: notSent,
          close: notSent,
        },
        { board: notSent, plan: notSent },
      ),
      onSuccess: (answer) => storeSprint(queryClient, "acme", answer as Sprint),
    }).mutate({ _tag: "SprintStart", org: "acme", board: "third", sprint: 9, version: 1 })
    await closeWhile(queryClient, async () => {
      const first = sendRead(queryClient, {
        ...planOf([inSix, two, five]),
        board: other,
        otherSprints: [
          { id: 6, board: "default", name: "Sprint 6", state: "planned", version: 1 },
          { id: 9, board: "third", name: "Sprint 9", state: "active", version: 2 },
        ],
      })
      await readBoard(queryClient, { ...boardOf([two, inSeven]), board: third })
      await first()
    })
    await readBoard(queryClient, { ...boardOf([inSix, two, rolled]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover only one of two issues reads on their way with the close showed, one while a sprint the member started before the close, and before 32 other reads, was active and one after it ended", async () => {
    // Round 195: as above, with 32 reads of a board of another repository, each finding its issue
    // at another revision, between the start and the close: the page keeps what the start's answer
    // found of Sprint 9 for the session, whatever other reads it keeps.
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const five = { ...issue(5, null), plan: { ...inSprint(1), sprint: 9 } }
    const other = { ...SAVED, id: "other" }
    const third = { ...SAVED, id: "third" }
    const started = { ...sprintOf(9, "active"), board: "third", version: 2 }

    const notSent = () => Promise.reject(new Error("not sent"))
    await new MutationObserver(queryClient, {
      ...sprintWrites(
        queryClient,
        "acme",
        {
          create: notSent,
          update: notSent,
          start: () => sentWrite(async () => started),
          delete: notSent,
          close: notSent,
        },
        { board: notSent, plan: notSent },
      ),
      onSuccess: (answer) => storeSprint(queryClient, "acme", answer as Sprint),
    }).mutate({ _tag: "SprintStart", org: "acme", board: "third", sprint: 9, version: 1 })
    for (let revision = 1; revision <= 32; revision += 1) {
      await readBoard(queryClient, {
        ...boardOf([
          {
            ...issue(1, "a0"),
            key: "acme/noise#1",
            repo: "noise",
            repoId: testRepoId("noise"),
            plan: { ...inSprint(revision), sprint: null },
          },
        ]),
        board: { ...SAVED, id: "noise", repos: ["noise"] },
        readRepos: testReadRepos(["noise"]),
      })
    }
    await closeWhile(queryClient, async () => {
      const first = sendRead(queryClient, {
        ...planOf([inSix, two, five]),
        board: other,
        otherSprints: [
          { id: 6, board: "default", name: "Sprint 6", state: "planned", version: 1 },
          { id: 9, board: "third", name: "Sprint 9", state: "active", version: 2 },
        ],
      })
      await readBoard(queryClient, { ...boardOf([two, inSeven]), board: third })
      await first()
    })
    await readBoard(queryClient, { ...boardOf([inSix, two, rolled]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover only one of two issues reads on their way with the close showed, one while a sprint the member added before the close was active and one a plan read found after it ended", async () => {
    // Round 194: the member adds Sprint 9 to the third board, saved, and then closes Sprint 5. On
    // the close's way, a read of another board's plan finds Sprint 9 active and api#1 in Sprint 6 at
    // revision 2, and a read of the third board's plan finds no open sprint on its board and then
    // api#3 in Sprint 7 at revision 1. Sprint 9 had been made when the add's answer came, so the
    // third board's read found it ended, after the other plan's read found it active: the close
    // moved at most one of api#1 and api#3, Sprint 6 is full, and the server refuses api#2.
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const five = { ...issue(5, null), plan: { ...inSprint(1), sprint: 9 } }
    const other = { ...SAVED, id: "other" }
    const third = { ...SAVED, id: "third" }
    const added = { ...sprintOf(9, "planned"), board: "third" }

    const notSent = () => Promise.reject(new Error("not sent"))
    await new MutationObserver(queryClient, {
      ...sprintWrites(
        queryClient,
        "acme",
        {
          create: () => sentWrite(async () => added),
          update: notSent,
          start: notSent,
          delete: notSent,
          close: notSent,
        },
        { board: notSent, plan: notSent },
      ),
      onSuccess: (answer) => storeSprint(queryClient, "acme", answer as Sprint),
    }).mutate({
      _tag: "SprintCreate",
      org: "acme",
      board: "third",
      sprint: -1,
      fields: { name: added.name, startsOn: added.startsOn, endsOn: added.endsOn },
      known: [],
    })
    await closeWhile(queryClient, async () => {
      const first = sendRead(queryClient, {
        ...planOf([inSix, two, five]),
        board: other,
        otherSprints: [
          { id: 6, board: "default", name: "Sprint 6", state: "planned", version: 1 },
          { id: 9, board: "third", name: "Sprint 9", state: "active", version: 2 },
        ],
      })
      await readPlan(queryClient, {
        ...planOf([two, inSeven]),
        board: third,
        otherSprints: [{ id: 7, board: "default", name: "Sprint 7", state: "planned", version: 1 }],
      })
      await first()
    })
    await readBoard(queryClient, { ...boardOf([inSix, two, rolled]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover none of an issue a read on its way with the close showed beside a sprint a History read before the close found closed", async () => {
    // Round 197: a read of another board is sent and finds api#1 in Sprint 6 at revision 2 and
    // api#5 in the third board's Sprint 9, so Sprint 9 open; before it comes, a read of the third
    // board's History, answered before the close was sent, lists Sprint 9 closed. The board read came
    // before Sprint 9 closed, so before the close, which did not move api#1: the close moved at most
    // api#3, which a read of the third board on its way shows in Sprint 7 at revision 1. Sprint 6 is
    // full, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const five = { ...issue(5, null), plan: { ...inSprint(1), sprint: 9 } }
    const other = { ...SAVED, id: "other" }
    const third = { ...SAVED, id: "third" }

    const first = sendRead(queryClient, { ...boardOf([inSix, two, five]), board: other })
    await queryClient.fetchQuery({
      queryKey: historyQueryKey("acme", "third"),
      queryFn: () =>
        sentRead(async () => ({
          sprints: [],
          closed: [
            {
              ...sprintOf(9, "closed"),
              board: "third",
              version: 2,
              done: { issues: 0, points: 0 },
            },
          ],
        })),
    })
    await closeWhile(queryClient, async () => {
      await readBoard(queryClient, { ...boardOf([two, inSeven]), board: third })
      await first()
    })
    await readBoard(queryClient, { ...boardOf([inSix, two, rolled]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover none of an issue a read on its way with the close showed beside a sprint a History read before the close left out of its board's open sprints", async () => {
    // Round 197: as above, but a read of the third board's plan found Sprint 9 planned, the other
    // board's plan read finds it active, and the History read lists it neither open nor closed:
    // History lists every open sprint of its board, so Sprint 9 had ended, and the other board's
    // read came before.
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const five = { ...issue(5, null), plan: { ...inSprint(1), sprint: 9 } }
    const other = { ...SAVED, id: "other" }
    const third = { ...SAVED, id: "third" }

    await readPlan(queryClient, {
      ...planOf([two]),
      board: third,
      sprints: [{ ...sprintOf(9, "planned"), board: "third" }],
    })
    const first = sendRead(queryClient, {
      ...planOf([inSix, two, five]),
      board: other,
      otherSprints: [
        { id: 6, board: "default", name: "Sprint 6", state: "planned", version: 1 },
        { id: 9, board: "third", name: "Sprint 9", state: "active", version: 2 },
      ],
    })
    await queryClient.fetchQuery({
      queryKey: historyQueryKey("acme", "third"),
      queryFn: () =>
        sentRead(async () => ({
          sprints: [],
          closed: [],
        })),
    })
    await closeWhile(queryClient, async () => {
      await readBoard(queryClient, { ...boardOf([two, inSeven]), board: third })
      await first()
    })
    await readBoard(queryClient, { ...boardOf([inSix, two, rolled]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover only one of two issues reads on their way with the close showed, one while a sprint a History read before the close found active was and one after it ended", async () => {
    // Round 197: as below, but what finds Sprint 9 active before the close is a read of the third
    // board's History, whose plan read failed: History lists every open sprint of its board, at
    // one moment, so the page takes Sprint 9 as active then, and the close moved at most one of
    // api#1 and api#3: Sprint 6 is full, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const five = { ...issue(5, null), plan: { ...inSprint(1), sprint: 9 } }
    const other = { ...SAVED, id: "other" }
    const third = { ...SAVED, id: "third" }

    await queryClient.fetchQuery({
      queryKey: historyQueryKey("acme", "third"),
      queryFn: () =>
        sentRead(async () => ({
          sprints: [{ ...sprintOf(9, "active"), board: "third" }],
          closed: [],
        })),
    })
    await closeWhile(queryClient, async () => {
      const first = sendRead(queryClient, {
        ...planOf([inSix, two, five]),
        board: other,
        otherSprints: [
          { id: 6, board: "default", name: "Sprint 6", state: "planned", version: 1 },
          { id: 9, board: "third", name: "Sprint 9", state: "active", version: 1 },
        ],
      })
      await readBoard(queryClient, { ...boardOf([two, inSeven]), board: third })
      await first()
    })
    await readBoard(queryClient, { ...boardOf([inSix, two, rolled]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover only one of two issues reads on their way with the close showed, one while a sprint a read before the close found active was and one after it ended", async () => {
    // Round 185: as above, but the read of the third board that finds Sprint 9 active comes before
    // the member closes Sprint 5. Sprint 9 was active then and is not active at the third board's
    // second read, so it had ended there, and the plan's read, which found it active, came before:
    // the close moved at most one of api#1 and api#3, Sprint 6 is full, and the server refuses api#2
    // (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const five = { ...issue(5, null), plan: { ...inSprint(1), sprint: 9 } }
    const other = { ...SAVED, id: "other" }
    const third = { ...SAVED, id: "third" }

    await readBoard(queryClient, {
      ...boardOf([two, five]),
      board: third,
      sprint: { ...sprintOf(9, "active"), board: "third" },
    })
    await closeWhile(queryClient, async () => {
      const first = sendRead(queryClient, {
        ...planOf([inSix, two, five]),
        board: other,
        otherSprints: [
          { id: 6, board: "default", name: "Sprint 6", state: "planned", version: 1 },
          { id: 9, board: "third", name: "Sprint 9", state: "active", version: 1 },
        ],
      })
      await readBoard(queryClient, { ...boardOf([two, inSeven]), board: third })
      await first()
    })
    await readBoard(queryClient, { ...boardOf([inSix, two, rolled]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover only one of two issues reads on their way with the close showed, one while a sprint a plan read before the close found its issue in active was and one after it ended", async () => {
    // Round 185: as above, but what finds Sprint 9 active before the member closes Sprint 5 is a
    // read of a fourth board's plan, which lists api#5 in it. Sprint 9 was active then and is not active at the third board's
    // second read, so it had ended there, and the plan's read, which found it active, came before:
    // the close moved at most one of api#1 and api#3, Sprint 6 is full, and the server refuses api#2
    // (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const five = { ...issue(5, null), plan: { ...inSprint(1), sprint: 9 } }
    const other = { ...SAVED, id: "other" }
    const third = { ...SAVED, id: "third" }

    await readPlan(queryClient, {
      ...planOf([two, five]),
      board: { ...SAVED, id: "fourth" },
      otherSprints: [{ id: 9, board: "third", name: "Sprint 9", state: "active", version: 1 }],
    })
    await closeWhile(queryClient, async () => {
      const first = sendRead(queryClient, {
        ...planOf([inSix, two, five]),
        board: other,
        otherSprints: [
          { id: 6, board: "default", name: "Sprint 6", state: "planned", version: 1 },
          { id: 9, board: "third", name: "Sprint 9", state: "active", version: 1 },
        ],
      })
      await readBoard(queryClient, { ...boardOf([two, inSeven]), board: third })
      await first()
    })
    await readBoard(queryClient, { ...boardOf([inSix, two, rolled]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover only one of two issues reads on their way with the close showed, one while a sprint a plan read before the close listed active was and one after it ended", async () => {
    // Round 185: as above, but what finds Sprint 9 active before the close is a read of the third
    // board's plan, which lists its open sprints apart from its issues, and another read of it, on
    // its way with the close, finds the same: Sprint 9 had ended at the third board's read on its way
    // with the close, which the other plan's read came before.
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const five = { ...issue(5, null), plan: { ...inSprint(1), sprint: 9 } }
    const other = { ...SAVED, id: "other" }
    const third = { ...SAVED, id: "third" }

    await readPlan(queryClient, {
      ...planOf([two]),
      board: third,
      sprints: [{ ...sprintOf(9, "active"), board: "third" }],
      unlisted: { 9: 1 },
    })
    await closeWhile(queryClient, async () => {
      const again = sendRead(queryClient, {
        ...planOf([two]),
        board: third,
        sprints: [{ ...sprintOf(9, "active"), board: "third" }],
        unlisted: { 9: 1 },
      })
      const first = sendRead(queryClient, {
        ...planOf([inSix, two, five]),
        board: other,
        otherSprints: [
          { id: 6, board: "default", name: "Sprint 6", state: "planned", version: 1 },
          { id: 9, board: "third", name: "Sprint 9", state: "active", version: 1 },
        ],
      })
      await readBoard(queryClient, { ...boardOf([two, inSeven]), board: third })
      await first()
      await again()
    })
    await readBoard(queryClient, { ...boardOf([inSix, two, rolled]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover only one of two issues reads on their way with the close showed, one while a sprint a plan read before the close listed active was and one after it ended, between plan reads that found as much of other boards' sprints", async () => {
    // Round 186: as above, with a read of a fourth board's plan before the third board's and one after
    // the close, which find no sprint of the other boards, as the third board's plan reads do, and
    // no active sprint on their own: the page keeps what the third board's read before the close
    // found of its own sprints, which alone orders the third board's read on the close's way.
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const five = { ...issue(5, null), plan: { ...inSprint(1), sprint: 9 } }
    const other = { ...SAVED, id: "other" }
    const third = { ...SAVED, id: "third" }
    const fourth = { ...SAVED, id: "fourth" }

    await readPlan(queryClient, { ...planOf([two]), board: fourth })
    await readPlan(queryClient, {
      ...planOf([two]),
      board: third,
      sprints: [{ ...sprintOf(9, "active"), board: "third" }],
      unlisted: { 9: 1 },
    })
    await closeWhile(queryClient, async () => {
      const again = sendRead(queryClient, {
        ...planOf([two]),
        board: third,
        sprints: [{ ...sprintOf(9, "active"), board: "third" }],
        unlisted: { 9: 1 },
      })
      const first = sendRead(queryClient, {
        ...planOf([inSix, two, five]),
        board: other,
        otherSprints: [
          { id: 6, board: "default", name: "Sprint 6", state: "planned", version: 1 },
          { id: 9, board: "third", name: "Sprint 9", state: "active", version: 1 },
        ],
      })
      await readBoard(queryClient, { ...boardOf([two, inSeven]), board: third })
      await first()
      await again()
    })
    await readPlan(queryClient, { ...planOf([two]), board: fourth })
    await readBoard(queryClient, { ...boardOf([inSix, two, rolled]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover only one of two issues reads on their way with the close showed, one while a sprint was active and one a plan read found after it read its board's sprints without it", async () => {
    // Round 186: as above, with a read of the third board before the close finding Sprint 9 active,
    // but what shows api#3 in Sprint 7 at revision 1 is a read of the third board's plan, on its way
    // with the other plan's read, which finds no active sprint on its board and then its items: the
    // plan read reads its board's open sprints before its items' plans (`loadPlan`), so Sprint 9 had
    // ended before it read api#3, and the other plan's read, which found Sprint 9 active, came
    // before: the close moved at most one of api#1 and api#3, Sprint 6 is full, and the server
    // refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const five = { ...issue(5, null), plan: { ...inSprint(1), sprint: 9 } }
    const other = { ...SAVED, id: "other" }
    const third = { ...SAVED, id: "third" }

    await readBoard(queryClient, {
      ...boardOf([two, five]),
      board: third,
      sprint: { ...sprintOf(9, "active"), board: "third" },
    })
    await closeWhile(queryClient, async () => {
      const first = sendRead(queryClient, {
        ...planOf([inSix, two, five]),
        board: other,
        otherSprints: [
          { id: 6, board: "default", name: "Sprint 6", state: "planned", version: 1 },
          { id: 9, board: "third", name: "Sprint 9", state: "active", version: 1 },
        ],
      })
      await readPlan(queryClient, {
        ...planOf([two, inSeven]),
        board: third,
        otherSprints: [{ id: 7, board: "default", name: "Sprint 7", state: "planned", version: 1 }],
      })
      await first()
    })
    await readBoard(queryClient, { ...boardOf([inSix, two, rolled]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover only one of two issues reads on their way with the close showed, one while a sprint a plan read before the close listed planned was active and one a plan read found after it read its board's sprints without it", async () => {
    // Round 187: as above, but what shows Sprint 9 before the close is a read of the third board's
    // plan that lists it planned. The third board's plan read on the close's way lists every open
    // sprint of its board and not Sprint 9, which had been made, so it had ended: the other plan's
    // read, which found it active, came before, the close moved at most one of api#1 and api#3,
    // Sprint 6 is full, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const five = { ...issue(5, null), plan: { ...inSprint(1), sprint: 9 } }
    const other = { ...SAVED, id: "other" }
    const third = { ...SAVED, id: "third" }

    await readPlan(queryClient, {
      ...planOf([two, five]),
      board: third,
      sprints: [{ ...sprintOf(9, "planned"), board: "third" }],
    })
    await closeWhile(queryClient, async () => {
      const first = sendRead(queryClient, {
        ...planOf([inSix, two, five]),
        board: other,
        otherSprints: [
          { id: 6, board: "default", name: "Sprint 6", state: "planned", version: 1 },
          { id: 9, board: "third", name: "Sprint 9", state: "active", version: 1 },
        ],
      })
      await readPlan(queryClient, {
        ...planOf([two, inSeven]),
        board: third,
        otherSprints: [{ id: 7, board: "default", name: "Sprint 7", state: "planned", version: 1 }],
      })
      await first()
    })
    await readBoard(queryClient, { ...boardOf([inSix, two, rolled]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover both of two issues reads on their way with the close showed when a plan read that left a sprint out may have read its board's sprints before it was made", async () => {
    // Round 187: as above, but the read before the close finds Sprint 8 active on the third board,
    // which says nothing of whether Sprint 9 had been made then. The third board's plan read on the
    // close's way, which lists no open sprint, may have read its board's sprints before Sprint 9 was
    // made, and the other plan's read, which found it active, after: the close may have moved both
    // api#1 and api#3, so the page cannot tell Sprint 6 is full.
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const five = { ...issue(5, null), plan: { ...inSprint(1), sprint: 9 } }
    const other = { ...SAVED, id: "other" }
    const third = { ...SAVED, id: "third" }

    await readBoard(queryClient, {
      ...boardOf([two]),
      board: third,
      sprint: { ...sprintOf(8, "active"), board: "third" },
    })
    await closeWhile(queryClient, async () => {
      const first = sendRead(queryClient, {
        ...planOf([inSix, two, five]),
        board: other,
        otherSprints: [
          { id: 6, board: "default", name: "Sprint 6", state: "planned", version: 1 },
          { id: 9, board: "third", name: "Sprint 9", state: "active", version: 1 },
        ],
      })
      await readPlan(queryClient, {
        ...planOf([two, inSeven]),
        board: third,
        otherSprints: [{ id: 7, board: "default", name: "Sprint 7", state: "planned", version: 1 }],
      })
      await first()
    })
    await readBoard(queryClient, { ...boardOf([inSix, two, rolled]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(false)
  })

  it("counts in its rollover both of two issues reads on their way with the close showed when only sprints that may not have been made yet have higher ids than one a read before the close did not find", async () => {
    // Round 188: as above, with a read after the close that finds Sprint 10 active on the third
    // board. The read before the close found Sprint 8 active, and Sprints 9 and 10 perhaps not made
    // yet: only a sprint it found made tells that each of a lower id had been made, so the page still
    // cannot tell Sprint 6 is full.
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const five = { ...issue(5, null), plan: { ...inSprint(1), sprint: 9 } }
    const other = { ...SAVED, id: "other" }
    const third = { ...SAVED, id: "third" }

    await readBoard(queryClient, {
      ...boardOf([two]),
      board: third,
      sprint: { ...sprintOf(8, "active"), board: "third" },
    })
    await closeWhile(queryClient, async () => {
      const first = sendRead(queryClient, {
        ...planOf([inSix, two, five]),
        board: other,
        otherSprints: [
          { id: 6, board: "default", name: "Sprint 6", state: "planned", version: 1 },
          { id: 9, board: "third", name: "Sprint 9", state: "active", version: 1 },
        ],
      })
      await readPlan(queryClient, {
        ...planOf([two, inSeven]),
        board: third,
        otherSprints: [{ id: 7, board: "default", name: "Sprint 7", state: "planned", version: 1 }],
      })
      await first()
    })
    await readBoard(queryClient, {
      ...boardOf([inSix, two, rolled]),
      board: third,
      sprint: { ...sprintOf(10, "active"), board: "third" },
    })
    await readBoard(queryClient, { ...boardOf([inSix, two, rolled]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(false)
  })

  it("counts in its rollover only one of two issues reads on their way with the close showed when a read before the close found a sprint of a higher id made than one a plan read then left out", async () => {
    // Round 188: as above, but the read before the close finds Sprint 10 active on the third board.
    // Sprint ids grow as sprints are made, so Sprint 9 had been made then too, and the third board's
    // plan read on the close's way, which lists no open sprint, found it ended: the other plan's
    // read, which found it active, came before, the close moved at most one of api#1 and api#3,
    // Sprint 6 is full, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const five = { ...issue(5, null), plan: { ...inSprint(1), sprint: 9 } }
    const other = { ...SAVED, id: "other" }
    const third = { ...SAVED, id: "third" }

    await readBoard(queryClient, {
      ...boardOf([two]),
      board: third,
      sprint: { ...sprintOf(10, "active"), board: "third" },
    })
    await closeWhile(queryClient, async () => {
      const first = sendRead(queryClient, {
        ...planOf([inSix, two, five]),
        board: other,
        otherSprints: [
          { id: 6, board: "default", name: "Sprint 6", state: "planned", version: 1 },
          { id: 9, board: "third", name: "Sprint 9", state: "active", version: 1 },
        ],
      })
      await readPlan(queryClient, {
        ...planOf([two, inSeven]),
        board: third,
        otherSprints: [{ id: 7, board: "default", name: "Sprint 7", state: "planned", version: 1 }],
      })
      await first()
    })
    await readBoard(queryClient, { ...boardOf([inSix, two, rolled]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover only one of two issues reads on their way with the close showed when a read before the close found a sprint of a higher id made on another board", async () => {
    // Round 188: as above, but the read before the close finds Sprint 12 active on a fourth board,
    // which says nothing else of the third board's sprints: Sprint 9 had been made then too.
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const five = { ...issue(5, null), plan: { ...inSprint(1), sprint: 9 } }
    const other = { ...SAVED, id: "other" }
    const third = { ...SAVED, id: "third" }

    await readBoard(queryClient, {
      ...boardOf([two]),
      board: { ...SAVED, id: "fourth" },
      sprint: { ...sprintOf(12, "active"), board: "fourth" },
    })
    await closeWhile(queryClient, async () => {
      const first = sendRead(queryClient, {
        ...planOf([inSix, two, five]),
        board: other,
        otherSprints: [
          { id: 6, board: "default", name: "Sprint 6", state: "planned", version: 1 },
          { id: 9, board: "third", name: "Sprint 9", state: "active", version: 1 },
        ],
      })
      await readPlan(queryClient, {
        ...planOf([two, inSeven]),
        board: third,
        otherSprints: [{ id: 7, board: "default", name: "Sprint 7", state: "planned", version: 1 }],
      })
      await first()
    })
    await readBoard(queryClient, { ...boardOf([inSix, two, rolled]), board: other })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover only one of two issues a board read and a plan read on their way with the close showed, which found a sprint at two versions", async () => {
    // Round 189: a read of the other board finds its Sprint 9 active at version 2 and api#1 in
    // Sprint 6 at revision 2, and a read of its plan, on its way with it, finds Sprint 9 at version 3
    // and then api#3 in Sprint 7 at revision 1. Every change of a sprint raises its version, so the
    // board read came first: the close moved api#1 only if it came before the board read, and
    // api#3 only if it came after the plan read, so it moved at most one of them, Sprint 6 is full,
    // and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const other = { ...SAVED, id: "other" }
    const nine = (version: number) => ({ ...sprintOf(9, "active"), board: "other", version })

    await closeWhile(queryClient, async () => {
      const boardRead = sendRead(queryClient, {
        ...boardOf([inSix, two]),
        board: other,
        sprint: nine(2),
      })
      const planRead = sendRead(queryClient, {
        ...planOf([two, inSeven]),
        board: other,
        sprints: [nine(3)],
        otherSprints: [{ id: 7, board: "default", name: "Sprint 7", state: "planned", version: 1 }],
      })
      await planRead()
      await boardRead()
    })
    await readBoard(queryClient, {
      ...boardOf([inSix, two, rolled]),
      board: other,
      sprint: nine(3),
    })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover both of two issues a board read and a plan read on their way with the close showed, which found a sprint at one version", async () => {
    // Round 189: as above, but both reads find Sprint 9 at version 2, so either may have come first,
    // the close may have moved both, and the page cannot tell Sprint 6 is full.
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const other = { ...SAVED, id: "other" }
    const nine = (version: number) => ({ ...sprintOf(9, "active"), board: "other", version })

    await closeWhile(queryClient, async () => {
      const boardRead = sendRead(queryClient, {
        ...boardOf([inSix, two]),
        board: other,
        sprint: nine(2),
      })
      const planRead = sendRead(queryClient, {
        ...planOf([two, inSeven]),
        board: other,
        sprints: [nine(2)],
        otherSprints: [{ id: 7, board: "default", name: "Sprint 7", state: "planned", version: 1 }],
      })
      await planRead()
      await boardRead()
    })
    await readBoard(queryClient, {
      ...boardOf([inSix, two, rolled]),
      board: other,
      sprint: nine(2),
    })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(false)
  })

  it("counts in its rollover only one of two issues reads on their way with the close showed, by a plan read before the close that found a sprint at a later version, between reads that found it at other versions", async () => {
    // Round 189: a read of the other board, sent before a read of its plan came that found its
    // Sprint 9 at version 3, finds Sprint 9 at version 2 and api#1 in Sprint 6 at revision 2, and is
    // answered on the close's way: it came before that plan read, so before the close, which did not
    // move api#1. Plan reads of the other board before and after find Sprint 9 at versions 1 and 4,
    // and as much else, so the page keeps each version apart: the close moved at most api#3, Sprint 6
    // is full, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two, three] = [issue(1, null), issue(2, null), issue(3, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two, three]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 199, 6: 0, 7: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inSeven = { ...three, plan: { ...inSprint(1), sprint: 7 } }
    const rolled = { ...three, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }
    const other = { ...SAVED, id: "other" }
    const third = { ...SAVED, id: "third" }
    const nine = (version: number) => ({ ...sprintOf(9, "active"), board: "other", version })
    const otherPlan = (version: number) => ({
      ...planOf([two]),
      board: other,
      sprints: [nine(version)],
    })

    await readPlan(queryClient, otherPlan(1))
    const boardRead = sendRead(queryClient, {
      ...boardOf([inSix, two]),
      board: other,
      sprint: nine(2),
    })
    await readPlan(queryClient, otherPlan(3))
    await closeWhile(queryClient, async () => {
      await readBoard(queryClient, { ...boardOf([two, inSeven]), board: third })
      await boardRead()
    })
    await readPlan(queryClient, otherPlan(4))
    await readBoard(queryClient, {
      ...boardOf([inSix, two, rolled]),
      board: other,
      sprint: nine(4),
    })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#3"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover none of an issue a board read on its way with the close showed before a plan read, answered before the close was sent, found its sprint at a later version", async () => {
    // Round 190: a read of the other board, sent before the close and answered on its way, finds
    // its Sprint 9 at version 2 and api#1 in Sprint 6 at revision 2. A read of the third board's
    // plan, answered before the close was sent, finds Sprint 9 at version 3 among its other
    // sprints: the board read came before it, so before the close, which did not move api#1. Sprint
    // 6 holds the 199 the close rolled over and api#1, it is full, and the server refuses api#2.
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two] = [issue(1, null), issue(2, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
        unlisted: { 5: 199, 6: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inNine = { ...issue(5, null), plan: { ...inSprint(1), sprint: 9 } }
    const other = { ...SAVED, id: "other" }
    const nine = (name: string, version: number) => ({
      ...sprintOf(9, "active"),
      board: "other",
      name,
      version,
    })

    const boardRead = sendRead(queryClient, {
      ...boardOf([inSix, two]),
      board: other,
      sprint: nine("Alpha", 2),
    })
    await readPlan(queryClient, {
      ...planOf([two, inNine]),
      board: { ...SAVED, id: "third" },
      otherSprints: [{ id: 9, board: "other", name: "Beta", state: "active", version: 3 }],
    })
    await closeWhile(queryClient, async () => {
      await boardRead()
    })
    await readBoard(queryClient, {
      ...boardOf([inSix, two]),
      board: other,
      sprint: nine("Beta", 3),
    })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover an issue a board read on its way with the close showed when a plan read before the close found its sprint at the same version", async () => {
    // Round 190: as above, but the plan read finds Sprint 9 at version 2 too, so the board read may
    // have read after the close, which may have moved api#1, and the page cannot tell Sprint 6 is
    // full.
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two] = [issue(1, null), issue(2, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
        unlisted: { 5: 199, 6: 0 },
      },
      { updatedAt: 1 },
    )
    const inSix = { ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }
    const inNine = { ...issue(5, null), plan: { ...inSprint(1), sprint: 9 } }
    const other = { ...SAVED, id: "other" }
    const nine = (name: string, version: number) => ({
      ...sprintOf(9, "active"),
      board: "other",
      name,
      version,
    })

    const boardRead = sendRead(queryClient, {
      ...boardOf([inSix, two]),
      board: other,
      sprint: nine("Alpha", 2),
    })
    await readPlan(queryClient, {
      ...planOf([two, inNine]),
      board: { ...SAVED, id: "third" },
      otherSprints: [{ id: 9, board: "other", name: "Beta", state: "active", version: 2 }],
    })
    await closeWhile(queryClient, async () => {
      await boardRead()
    })
    await readBoard(queryClient, {
      ...boardOf([inSix, two]),
      board: other,
      sprint: nine("Beta", 2),
    })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1"])
    expect(knownFull(lists, 6)).toBe(false)
  })

  it("counts in its rollover none of an issue a board read on its way with the close showed at a later revision than a plan read before the close that found the closed sprint active", async () => {
    // Round 191: a read of the board is sent, then a read of its plan, answered before the close
    // was sent, finds Sprint 5 active and api#1 without a plan. The board read, answered on the
    // close's way, finds no active sprint and api#1 in Sprint 7 at revision 1: it came after the
    // plan read, since every write of a plan raises its revision, so after Sprint 5 ended, after the
    // close, which did not move api#1. Sprint 6 holds the 199 the close rolled over and api#1, it is
    // full, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two] = [issue(1, null), issue(2, null)]
    const inSeven = { ...one, plan: { ...inSprint(1), sprint: 7 } }
    const inSix = { ...one, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }

    const boardRead = sendRead(queryClient, { ...boardOf([inSeven, two]), sprint: null })
    await readPlan(queryClient, {
      ...planOf([one, two]),
      sprints: [
        sprintOf(5, "active"),
        sprintOf(6, "planned"),
        sprintOf(7, "planned"),
        sprintOf(8, "planned"),
      ],
      unlisted: { 5: 199, 6: 0, 7: 0, 8: 0 },
    })
    await closeWhile(queryClient, async () => {
      await boardRead()
    })
    await readBoard(queryClient, { ...boardOf([inSix, two]), board: { ...SAVED, id: "other" } })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover an issue a board read on its way with the close showed at the revision a plan read before the close found it at", async () => {
    // Round 191: as above, but the plan read finds api#1 in Sprint 7 at revision 1 too, so the board
    // read may have come before Sprint 5 started, and the close may have moved api#1 from it: the
    // page cannot tell Sprint 6 is full, and shows api#2 placed there.
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two] = [issue(1, null), issue(2, null)]
    const inSeven = { ...one, plan: { ...inSprint(1), sprint: 7 } }
    const inSix = { ...one, plan: { ...inSprint(3), sprint: 6, listChanges: 3 } }

    const boardRead = sendRead(queryClient, { ...boardOf([inSeven, two]), sprint: null })
    await readPlan(queryClient, {
      ...planOf([inSeven, two]),
      sprints: [
        sprintOf(5, "active"),
        sprintOf(6, "planned"),
        sprintOf(7, "planned"),
        sprintOf(8, "planned"),
      ],
      unlisted: { 5: 199, 6: 0, 7: 0, 8: 0 },
    })
    await closeWhile(queryClient, async () => {
      await boardRead()
    })
    await readBoard(queryClient, { ...boardOf([inSix, two]), board: { ...SAVED, id: "other" } })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#2"])
  })

  it("counts in its rollover none of an issue first seen in it at one list change when the member made the closed sprint this session", async () => {
    // Round 198: the member adds Sprint 5, starts it, and closes it into empty Sprint 6, which rolls
    // its 199 issues over unnamed. A read since shows api#9, which the page never saw before, in
    // Sprint 6 at revision 2 with one list change: an issue came into Sprint 5, made since list
    // changes are counted, by one change of list, and the close made a second, so api#9 is not one
    // of the 199. Sprint 6 holds 200, it is full, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const two = issue(2, null)
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
        unlisted: { 5: 199, 6: 0 },
      },
      { updatedAt: 1 },
    )
    const placed = { ...issue(9, null), plan: { ...inSprint(2), sprint: 6, listChanges: 1 } }
    const notSent = () => Promise.reject(new Error("not sent"))
    await new MutationObserver(queryClient, {
      ...sprintWrites(
        queryClient,
        "acme",
        {
          create: () => sentWrite(async () => sprintOf(5, "planned")),
          update: notSent,
          start: notSent,
          delete: notSent,
          close: notSent,
        },
        { board: notSent, plan: notSent },
      ),
      onSuccess: (answer) => storeSprint(queryClient, "acme", answer as Sprint),
    }).mutate({
      _tag: "SprintCreate",
      org: "acme",
      board: "default",
      sprint: -1,
      fields: { name: "Sprint 5", startsOn: "2026-11-02", endsOn: "2026-11-13" },
      known: [],
    })
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
        unlisted: { 5: 199, 6: 0 },
      },
      { updatedAt: 1 },
    )
    await closeWhile(queryClient, async () => {})
    await readBoard(queryClient, { ...boardOf([two, placed]), board: { ...SAVED, id: "other" } })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#9"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover none of an issue first seen in it at one list change when a read this session found its board without the closed sprint", async () => {
    // Round 199: a read of the board's History finds no open sprint; another member then adds
    // Sprints 5 and 6 and starts 5, which a read of the plan finds, and the member closes 5 into
    // empty 6. Sprint 5 was not made at the History read, so it was made since list changes are
    // counted: api#9, first seen in Sprint 6 at one list change, is not one of the 199, Sprint 6 is
    // full, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const two = issue(2, null)
    const placed = { ...issue(9, null), plan: { ...inSprint(2), sprint: 6, listChanges: 1 } }
    await queryClient.fetchQuery({
      queryKey: historyQueryKey("acme", "default"),
      queryFn: () => sentRead(async () => ({ sprints: [], closed: [] })),
    })
    await readPlan(queryClient, {
      ...planOf([two]),
      sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
      unlisted: { 5: 199, 6: 0 },
    })
    await closeWhile(queryClient, async () => {})
    await readBoard(queryClient, { ...boardOf([two, placed]), board: { ...SAVED, id: "other" } })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#9"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover none of an issue first seen in it at one list change when the member made a sprint of a lower id in another organization", async () => {
    // Round 199: the member adds Sprint 4 to a board of another organization; sprints' ids grow
    // across organizations, so Sprint 5, which another member made, came later, since list changes
    // are counted: api#9, first seen in Sprint 6 at one list change, is not one of the 199.
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const two = issue(2, null)
    const placed = { ...issue(9, null), plan: { ...inSprint(2), sprint: 6, listChanges: 1 } }
    const notSent = () => Promise.reject(new Error("not sent"))
    await new MutationObserver(queryClient, {
      ...sprintWrites(
        queryClient,
        "beta",
        {
          create: () => sentWrite(async () => sprintOf(4, "planned")),
          update: notSent,
          start: notSent,
          delete: notSent,
          close: notSent,
        },
        { board: notSent, plan: notSent },
      ),
    }).mutate({
      _tag: "SprintCreate",
      org: "beta",
      board: "default",
      sprint: -1,
      fields: { name: "Sprint 4", startsOn: "2026-11-02", endsOn: "2026-11-13" },
      known: [],
    })
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
        unlisted: { 5: 199, 6: 0 },
      },
      { updatedAt: 1 },
    )
    await closeWhile(queryClient, async () => {})
    await readBoard(queryClient, { ...boardOf([two, placed]), board: { ...SAVED, id: "other" } })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#9"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover none of an issue first seen in it at one list change when a read the versions put after a listing of its board found a sprint that listing left out", async () => {
    // Round 200: a read of the third board's History, which finds only Sprint 2, planned at version
    // 1, and a read of its plan, which finds Sprint 2 at version 2 and Sprint 3 active, are on their
    // way together. The versions put the plan read after History, so Sprint 3 was made between, this
    // session: api#9, first seen in Sprint 6 at one list change, is not one of the 199, Sprint 6 is
    // full, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const two = issue(2, null)
    const placed = { ...issue(9, null), plan: { ...inSprint(2), sprint: 6, listChanges: 1 } }
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
        unlisted: { 5: 199, 6: 0 },
      },
      { updatedAt: 1 },
    )
    let answerHistory = () => {}
    const historyAnswered = new Promise<void>((resolve) => {
      answerHistory = resolve
    })
    const history = queryClient.fetchQuery({
      queryKey: historyQueryKey("acme", "third"),
      queryFn: () =>
        sentRead(async () => {
          await historyAnswered
          return { sprints: [{ ...sprintOf(2, "planned"), board: "third" }], closed: [] }
        }),
    })
    const planRead = sendRead(queryClient, {
      ...planOf([two]),
      board: { ...SAVED, id: "third" },
      sprints: [
        { ...sprintOf(2, "planned"), board: "third", version: 2 },
        { ...sprintOf(3, "active"), board: "third" },
      ],
    })
    answerHistory()
    await history
    await planRead()
    await closeWhile(queryClient, async () => {})
    await readBoard(queryClient, { ...boardOf([two, placed]), board: { ...SAVED, id: "fourth" } })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#9"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover none of an issue first seen in it at one list change when a read after a listing of its board found a sprint that listing left out by an issue's plan", async () => {
    // Round 200: a read of the third board's History finds no open sprint; a read of another board
    // since shows api#4 in Sprint 3, which no read names the board of until a later read of the
    // third board's History lists Sprint 3 closed. Sprint 3 was made after the first History read,
    // this session: api#9, first seen in Sprint 6 at one list change, is not one of the 199, Sprint
    // 6 is full, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const two = issue(2, null)
    const placed = { ...issue(9, null), plan: { ...inSprint(2), sprint: 6, listChanges: 1 } }
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
        unlisted: { 5: 199, 6: 0 },
      },
      { updatedAt: 1 },
    )
    const readHistory = (closed: ReadonlyArray<Sprint>) =>
      queryClient.fetchQuery({
        queryKey: historyQueryKey("acme", "third"),
        queryFn: () => sentRead(async () => ({ sprints: [], closed })),
      })
    await readHistory([])
    await readBoard(queryClient, {
      ...boardOf([two, { ...issue(4, null), plan: { ...inSprint(1), sprint: 3, rank: "a0" } }]),
      board: { ...SAVED, id: "other" },
    })
    await readHistory([
      { ...sprintOf(3, "closed"), board: "third", version: 3, done: { issues: 0, points: 0 } },
    ])
    await closeWhile(queryClient, async () => {})
    await readBoard(queryClient, { ...boardOf([two, placed]), board: { ...SAVED, id: "fourth" } })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#9"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover none of an issue first seen in it at one list change when reads of another organization show a sprint of a lower id made this session", async () => {
    // Round 200: a read of a board's History in another organization finds no open sprint, and a
    // read of its plan since finds Sprint 4 active. Sprints' ids grow across organizations, so
    // Sprint 5 came later, this session: api#9, first seen in Sprint 6 at one list change, is not
    // one of the 199.
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const two = issue(2, null)
    const placed = { ...issue(9, null), plan: { ...inSprint(2), sprint: 6, listChanges: 1 } }
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
        unlisted: { 5: 199, 6: 0 },
      },
      { updatedAt: 1 },
    )
    await queryClient.fetchQuery({
      queryKey: historyQueryKey("beta", "default"),
      queryFn: () => sentRead(async () => ({ sprints: [], closed: [] })),
    })
    await queryClient.fetchQuery({
      queryKey: planQueryKey("beta", "default"),
      queryFn: () =>
        sentRead(async () => ({ ...planOf([]), org: "beta", sprints: [sprintOf(4, "active")] })),
    })
    await closeWhile(queryClient, async () => {})
    await readBoard(queryClient, { ...boardOf([two, placed]), board: { ...SAVED, id: "other" } })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#9"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover none of an issue first seen in it at one list change when a plan read found an issue in a sprint of its board that it read after its board's open sprints", async () => {
    // Round 201: a read of the third board's plan finds no open sprint of it, then api#4 in Sprint 3,
    // which its other boards' sprints leave out, so Sprint 3 is the third board's and was made
    // between, this session: api#9, first seen in Sprint 6 at one list change, is not one of the
    // 199, Sprint 6 is full, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const two = issue(2, null)
    const placed = { ...issue(9, null), plan: { ...inSprint(2), sprint: 6, listChanges: 1 } }
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
        unlisted: { 5: 199, 6: 0 },
      },
      { updatedAt: 1 },
    )
    await readPlan(queryClient, {
      ...planOf([two, { ...issue(4, null), plan: { ...inSprint(1), sprint: 3, rank: "a0" } }]),
      board: { ...SAVED, id: "third" },
    })
    await closeWhile(queryClient, async () => {})
    await readBoard(queryClient, { ...boardOf([two, placed]), board: { ...SAVED, id: "fourth" } })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#9"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it("counts in its rollover none of an issue first seen in it at one list change when History listed every closed sprint of a board without one a later History lists closed", async () => {
    // Round 201: a read of the third board's History finds no open sprint and no closed one, which
    // is every closed sprint of it; a later read of it lists Sprint 3 closed. Sprint 3 was neither
    // open nor closed at the first, and a deleted sprint is never closed, so it was made since, this
    // session: api#9, first seen in Sprint 6 at one list change, is not one of the 199, Sprint 6 is
    // full, and the server refuses api#2 (400 sprint_full).
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const two = issue(2, null)
    const placed = { ...issue(9, null), plan: { ...inSprint(2), sprint: 6, listChanges: 1 } }
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
        unlisted: { 5: 199, 6: 0 },
      },
      { updatedAt: 1 },
    )
    const readHistory = (closed: ReadonlyArray<Sprint>) =>
      queryClient.fetchQuery({
        queryKey: historyQueryKey("acme", "third"),
        queryFn: () => sentRead(async () => ({ sprints: [], closed })),
      })
    await readHistory([])
    await readHistory([
      { ...sprintOf(3, "closed"), board: "third", version: 3, done: { issues: 0, points: 0 } },
    ])
    await closeWhile(queryClient, async () => {})
    await readBoard(queryClient, { ...boardOf([two, placed]), board: { ...SAVED, id: "fourth" } })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#9"])
    expect(knownFull(lists, 6)).toBe(true)
  })

  it.each([
    // Round 199: History lists Sprint 3 closed, so it ended after the plan read found it.
    {
      case: "closed",
      closed: [
        { ...sprintOf(3, "closed"), board: "third", version: 3, done: { issues: 0, points: 0 } },
      ],
    },
    // Round 200: History lists it nowhere, so it may have been made after History, or deleted.
    { case: "nowhere", closed: [] },
  ])(
    "counts in its rollover an issue first seen in it at one list change when only a read sent before a listing of its board came found a sprint that listing lists $case",
    async ({ closed }) => {
      // A read of another board's plan, which finds Sprint 3 of the third board active, is sent
      // before a read of the third board's History comes that lists no open sprint, and answers after:
      // Sprint 3 may have been made before History, so nothing shows it was made this session, and
      // api#9, first seen in Sprint 6 at one list change, may be one of the 199: the page shows api#2
      // placed.
      const queryClient = new QueryClient()
      keepBoardReads(queryClient)
      keepNewestPlans(queryClient)
      const two = issue(2, null)
      const placed = { ...issue(9, null), plan: { ...inSprint(2), sprint: 6, listChanges: 1 } }
      queryClient.setQueryData(
        planQueryKey("acme", "default"),
        {
          ...planOf([two]),
          sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
          unlisted: { 5: 199, 6: 0 },
        },
        { updatedAt: 1 },
      )
      const otherRead = sendRead(queryClient, {
        ...planOf([two, { ...issue(4, null), plan: { ...inSprint(1), sprint: 3, rank: "a0" } }]),
        board: { ...SAVED, id: "other" },
        otherSprints: [{ id: 3, board: "third", name: "Sprint 3", state: "active", version: 2 }],
      })
      await queryClient.fetchQuery({
        queryKey: historyQueryKey("acme", "third"),
        queryFn: () => sentRead(async () => ({ sprints: [], closed })),
      })
      await otherRead()
      await closeWhile(queryClient, async () => {})
      await readBoard(queryClient, { ...boardOf([two, placed]), board: { ...SAVED, id: "fourth" } })

      const shown = project(orgReads(queryClient, "acme"), {
        ...NO_WRITES,
        pending: [placing(queryClient, two, 6)],
      }).plans.get("default")
      const lists = planLists(shown as Plan)
      expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#9", "acme/api#2"])
    },
  )

  it("counts in its rollover an issue first seen in it at one list change when the closed sprint may be older than counted list changes", async () => {
    // Round 198: as above, but another member made Sprint 5, so it may hold an issue placed before
    // list changes were counted, at none, which the close moved at one: api#9 may be one of the 199,
    // and the page shows api#2 placed into Sprint 6.
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const two = issue(2, null)
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
        unlisted: { 5: 199, 6: 0 },
      },
      { updatedAt: 1 },
    )
    const placed = { ...issue(9, null), plan: { ...inSprint(2), sprint: 6, listChanges: 1 } }

    await closeWhile(queryClient, async () => {})
    await readBoard(queryClient, { ...boardOf([two, placed]), board: { ...SAVED, id: "other" } })

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#9", "acme/api#2"])
  })

  it("counts in its rollover once an issue a board read on its way with the close showed in the closed sprint", async () => {
    // Round 178: Sprint 5 holds 198 issues the plan leaves out, and the plan lists api#1 without a
    // plan. While a close of Sprint 5 into empty Sprint 6 is on its way, someone places api#1 in
    // Sprint 5, which a read of the closing board shows beside Sprint 5 active; the close rolls all
    // 199 over without naming them, and a read since shows api#1 in Sprint 6. The store takes the
    // closed sprint off that read, which says nothing of when the read was made. Sprint 6 holds 199
    // issues, and the server takes api#2.
    const queryClient = new QueryClient()
    keepBoardReads(queryClient)
    keepNewestPlans(queryClient)
    const [one, two] = [issue(1, null), issue(2, null)]
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
        unlisted: { 5: 198, 6: 0 },
      },
      { updatedAt: 1 },
    )

    await closeWhile(queryClient, async () => {
      await readBoard(queryClient, {
        ...boardOf([{ ...one, plan: inSprint(1) }, two]),
        sprint: sprintOf(5, "active"),
      })
    })
    queryClient.setQueryData(
      boardQueryKey("acme", "other"),
      {
        ...boardOf([{ ...one, plan: { ...inSprint(2), sprint: 6, listChanges: 2 } }, two]),
        board: { ...SAVED, id: "other" },
      },
      sentSince(),
    )

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#2"])
  })

  it("counts in its rollover once an issue it moved unnamed from before list changes were counted", () => {
    // Round 169: the plan lists api#1 in Sprint 5 with no list change, as the migration that
    // counts them left a plan already in a sprint, and Sprint 5 holds 198 issues more. A close of
    // Sprint 5 into empty Sprint 6 rolls all 199 over without naming them, and a newer read of
    // another board shows api#1 in Sprint 6 with one change, so it may be one of them. The member
    // places api#2, which has no plan, into Sprint 6, which holds 199 issues, and the server takes it.
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    const one = { ...issue(1, null), plan: { ...inSprint(1), listChanges: 0 } }
    const two = issue(2, null)
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([one, two]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned")],
        unlisted: { 5: 198, 6: 0 },
      },
      { updatedAt: 1 },
    )

    closeInto6(queryClient, 199, [])
    queryClient.setQueryData(
      boardQueryKey("acme", "other"),
      {
        ...boardOf([
          { ...one, plan: { ...one.plan, sprint: 6, listChanges: 1, revision: 2 } },
          two,
        ]),
        board: { ...SAVED, id: "other" },
      },
      sentSince(),
    )

    const shown = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [placing(queryClient, two, 6)],
    }).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#1", "acme/api#2"])
  })

  it("counts in its rollover once an issue one of two closes moved unnamed", () => {
    // Round 167: Sprint 6 holds 197 issues the plan leaves out, and the plan lists api#7 in Sprint 5.
    // A close of Sprint 5 into Sprint 6 rolls api#7 over without naming it, a newer read of another
    // board shows it there, and the member saves an estimate of it, whose answer the plan stores. A
    // close of Sprint 7 into Sprint 6 then rolls its one issue over without naming it. Sprint 6
    // holds 199 issues, and the server takes another.
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    const held = { ...issue(7, null), plan: inSprint(1) }
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      {
        ...planOf([held]),
        sprints: [sprintOf(5, "active"), sprintOf(6, "planned"), sprintOf(7, "planned")],
        unlisted: { 5: 0, 6: 197, 7: 1 },
      },
      { updatedAt: 1 },
    )

    closeInto6(queryClient, 1, [])
    const rolled = { ...held, plan: { ...inSprint(3), sprint: 6, listChanges: 2 } }
    queryClient.setQueryData(
      boardQueryKey("acme", "other"),
      { ...boardOf([rolled]), board: { ...SAVED, id: "other" } },
      sentSince(),
    )
    storePlan(queryClient, "acme", {
      key: "acme/api#7",
      repoId: testRepoId("api"),
      number: 7,
      plan: { ...rolled.plan, points: 3, revision: 4 },
    })
    closeInto6(queryClient, 1, [], 7)

    const shown = project(orgReads(queryClient, "acme"), NO_WRITES).plans.get("default")
    const lists = planLists(shown as Plan)
    expect(lists.planned[0]?.items.map((each) => each.key)).toEqual(["acme/api#7"])
    expect(knownFull(lists, 6)).toBe(false)
  })

  it("counts a comment on every cached board and plan, which show the newest read of an issue", () => {
    const queryClient = new QueryClient()
    const cards = [issue(1, "a1"), issue(2, null)]
    queryClient.setQueryData(boardQueryKey("acme", "default"), boardOf(cards), { updatedAt: 1 })
    queryClient.setQueryData(planQueryKey("acme", "default"), planOf(cards), { updatedAt: 2 })

    storeComment(queryClient, "acme", cards[0] as BoardCard)

    const shown = project(orgReads(queryClient, "acme"), NO_WRITES)
    const comments = (items: ReadonlyArray<ShownCard> | undefined) =>
      items?.map((card) => `${card.number}: ${card.comments}`)
    expect(comments(shown.boards.get("default")?.cards)).toEqual(["1: 1", "2: 0"])
    expect(comments(shown.plans.get("default")?.items)).toEqual(["1: 1", "2: 0"])
  })

  it("counts a comment on the issue as a read its board's newer read replaced has it", () => {
    // Round 141: Y's read lists api#1 with three comments, newer than X's read, which lists it with
    // none, and Y's next read failed to list api, so the session keeps Y's as the newest.
    const queryClient = new QueryClient()
    keepLastSeen(queryClient)
    const commented = issue(1, "a1")
    queryClient.setQueryData(boardQueryKey("acme", "x"), boardOf([commented]), { updatedAt: 1 })
    queryClient.setQueryData(boardQueryKey("acme", "y"), boardOf([{ ...commented, comments: 3 }]), {
      updatedAt: 2,
    })
    const failed = { ...boardOf([]), failedRepos: [{ repo: "api", message: "Forgejo failed" }] }
    queryClient.setQueryData(boardQueryKey("acme", "y"), failed, { updatedAt: 3 })
    const count = () =>
      project(orgReads(queryClient, "acme"), NO_WRITES).boards.get("x")?.cards[0]?.comments
    expect(count()).toBe(3)

    storeComment(queryClient, "acme", commented)

    expect(count()).toBe(4)
  })

  it("shows a comment on an issue only a read the cache replaced shows", () => {
    // Round 142: X's read lists nothing of api, Y's lists api#1, and Y's next read failed to list
    // api, so X shows api#1 as Y's read had it, which no cached read lists.
    const queryClient = new QueryClient()
    keepLastSeen(queryClient)
    const commented = issue(1, "a1")
    queryClient.setQueryData(boardQueryKey("acme", "x"), boardOf([]), { updatedAt: 1 })
    queryClient.setQueryData(boardQueryKey("acme", "y"), boardOf([commented]), { updatedAt: 2 })
    const failed = { ...boardOf([]), failedRepos: [{ repo: "api", message: "Forgejo failed" }] }
    queryClient.setQueryData(boardQueryKey("acme", "y"), failed, { updatedAt: 3 })
    const views = (last: OrgViewsSnapshot | null) =>
      nextOrgViews(last, orgReads(queryClient, "acme"), NO_WRITES)
    const count = (shown: OrgViewsSnapshot) => shown.views.boards.get("x")?.cards[0]?.comments
    const before = views(null)
    expect(count(before)).toBe(0)

    storeComment(queryClient, "acme", commented)

    expect(count(views(before))).toBe(1)
  })

  it("keeps an issue as a read on its way with one that left it out had it, past its next read's failure", async () => {
    // Round 142: X lists api#1. Y's read was sent, then Z's, which answered without it, then Y's
    // answered with it, which the views show, and Y's next read failed to list api.
    const queryClient = new QueryClient()
    keepLastSeen(queryClient)
    queryClient.setQueryData(boardQueryKey("acme", "x"), boardOf([issue(1, "a1")]), {
      updatedAt: 1,
    })
    const answer = deferred<Board>()
    const onItsWay = sentRead(() => answer.promise)
    const left = await sentRead(async () => boardOf([]))
    queryClient.setQueryData(boardQueryKey("acme", "z"), left)
    answer.resolve(boardOf([issue(1, "a1")]))
    queryClient.setQueryData(boardQueryKey("acme", "y"), await onItsWay)
    const shown = () =>
      project(orgReads(queryClient, "acme"), NO_WRITES)
        .boards.get("x")
        ?.cards.map(({ key }) => key)
    expect(shown()).toEqual(["acme/api#1"])
    const failed = { ...boardOf([]), failedRepos: [{ repo: "api", message: "Forgejo failed" }] }

    queryClient.setQueryData(boardQueryKey("acme", "y"), await sentRead(async () => failed))

    expect(shown()).toEqual(["acme/api#1"])
  })

  it("shows an issue as a read on its way with one that left it out had it, never as an older read that one left out", async () => {
    // Round 143: Y's read was sent, then X's, which answered api#1 titled X, then Z's, which
    // answered without it, then Y's answered it titled Y. Then Z's and X's next reads fail to list
    // api, one after the other.
    const queryClient = new QueryClient()
    keepLastSeen(queryClient)
    const answer = deferred<Board>()
    const onItsWay = sentRead(() => answer.promise)
    const x = await sentRead(async () => boardOf([{ ...issue(1, "a1"), title: "X" }]))
    queryClient.setQueryData(boardQueryKey("acme", "x"), x)
    queryClient.setQueryData(boardQueryKey("acme", "z"), await sentRead(async () => boardOf([])))
    answer.resolve(boardOf([{ ...issue(1, "a1"), title: "Y" }]))
    queryClient.setQueryData(boardQueryKey("acme", "y"), await onItsWay)
    const failed = { ...boardOf([]), failedRepos: [{ repo: "api", message: "Forgejo failed" }] }
    const titles = () => {
      const views = project(orgReads(queryClient, "acme"), NO_WRITES)
      return ["x", "y", "z"].map((board) =>
        views.boards.get(board)?.cards.map(({ title }) => title),
      )
    }
    expect(titles()).toEqual([["Y"], ["Y"], ["Y"]])

    queryClient.setQueryData(boardQueryKey("acme", "z"), await sentRead(async () => failed))
    expect(titles()).toEqual([["Y"], ["Y"], []])

    queryClient.setQueryData(boardQueryKey("acme", "x"), await sentRead(async () => failed))
    expect(titles()).toEqual([[], ["Y"], []])
  })

  it("keeps an issue as a read on its way had it, though one sent later left it out last", async () => {
    // Round 144: Y's read was sent, then X's, which answered api#1 titled X, then Z's; Y's answered
    // it titled Y, and then Z's without it. Then Y's next read fails to list api.
    const queryClient = new QueryClient()
    keepLastSeen(queryClient)
    keepBoardReads(queryClient)
    const answerY = deferred<Board>()
    const y = sentRead(() => answerY.promise)
    const x = await sentRead(async () => boardOf([{ ...issue(1, "a1"), title: "X" }]))
    queryClient.setQueryData(boardQueryKey("acme", "x"), x)
    const answerZ = deferred<Board>()
    const z = sentRead(() => answerZ.promise)
    answerY.resolve(boardOf([{ ...issue(1, "a1"), title: "Y" }]))
    queryClient.setQueryData(boardQueryKey("acme", "y"), await y)
    answerZ.resolve(boardOf([]))
    queryClient.setQueryData(boardQueryKey("acme", "z"), await z)
    const titles = () => {
      const views = project(orgReads(queryClient, "acme"), NO_WRITES)
      return ["x", "y", "z"].map((board) =>
        views.boards.get(board)?.cards.map(({ title }) => title),
      )
    }
    expect(titles()).toEqual([["Y"], ["Y"], ["Y"]])
    const failed = { ...boardOf([]), failedRepos: [{ repo: "api", message: "Forgejo failed" }] }

    queryClient.setQueryData(boardQueryKey("acme", "y"), await sentRead(async () => failed))

    expect(titles()).toEqual([["Y"], [], ["Y"]])
  })

  it("shows an issue as a read sent later had it, though its answer came first and a read since left out the other", async () => {
    // Round 144: R's read was sent, then C's, which answered api#1 in Blocked; then R's answered it
    // in Todo. Z's read, which hides Blocked, was sent after both came and lists nothing.
    const queryClient = new QueryClient()
    keepLastSeen(queryClient)
    keepBoardReads(queryClient)
    const answerR = deferred<Board>()
    const r = sentRead(() => answerR.promise)
    const blocked = { ...issue(1, "a1"), column: BLOCKED.key, labels: [BLOCKED_ON_CARD] }
    const c = await sentRead(async () => boardOf([blocked]))
    queryClient.setQueryData(boardQueryKey("acme", "c"), c)
    answerR.resolve(boardOf([issue(1, "a1")]))
    queryClient.setQueryData(boardQueryKey("acme", "r"), await r)
    const todoOnly = { ...boardOf([]), board: { ...SAVED, hidden: [BLOCKED.key] }, columns: [TODO] }

    queryClient.setQueryData(boardQueryKey("acme", "z"), await sentRead(async () => todoOnly))

    const shown = project(orgReads(queryClient, "acme"), NO_WRITES).boards.get("r")
    expect(shown?.cards.map((card) => card.column)).toEqual([BLOCKED.key])
  })

  it("shows an issue nowhere once a read leaves out its newest listing, though an older one had it where that read hides", async () => {
    // Round 145: R's read was sent, then C's, which answered api#1 in Blocked; then R's answered it
    // in Todo. Z's read, which hides Todo, was sent after both came and lists nothing: R's listing,
    // sent before C's, is older than the one Z left out.
    const queryClient = new QueryClient()
    keepLastSeen(queryClient)
    keepBoardReads(queryClient)
    const answerR = deferred<Board>()
    const r = sentRead(() => answerR.promise)
    const blocked = { ...issue(1, "a1"), column: BLOCKED.key, labels: [BLOCKED_ON_CARD] }
    queryClient.setQueryData(
      boardQueryKey("acme", "c"),
      await sentRead(async () => boardOf([blocked])),
    )
    answerR.resolve(boardOf([issue(1, "a1")]))
    queryClient.setQueryData(boardQueryKey("acme", "r"), await r)
    const shown = () => {
      const views = project(orgReads(queryClient, "acme"), NO_WRITES)
      return ["c", "r"].map((board) => views.boards.get(board)?.cards.map(({ column }) => column))
    }
    expect(shown()).toEqual([[BLOCKED.key], [BLOCKED.key]])
    const blockedOnly = {
      ...boardOf([]),
      board: { ...SAVED, hidden: ["todo"] },
      columns: [BLOCKED],
    }

    queryClient.setQueryData(boardQueryKey("acme", "z"), await sentRead(async () => blockedOnly))

    expect(shown()).toEqual([[], []])
  })

  it.each([
    ["the first", ["z1", "z2"]],
    ["the second", ["z2", "z1"]],
  ])(
    "shows an issue nowhere once two reads on their way together left out its newest listing, %s answering first",
    async (_, order) => {
      // Round 146: R's read was sent, then C's, which answered api#1 in Blocked; then Z1's was sent,
      // R's answered api#1 in Todo, and Z2's was sent. Both Zs hide Todo and list nothing. Z2's was
      // sent after R's answer came, so R's listing, sent before C's, is older than the one Z2 left
      // out, whichever Z answers first.
      const queryClient = new QueryClient()
      keepLastSeen(queryClient)
      keepBoardReads(queryClient)
      const answerR = deferred<Board>()
      const r = sentRead(() => answerR.promise)
      const blocked = { ...issue(1, "a1"), column: BLOCKED.key, labels: [BLOCKED_ON_CARD] }
      queryClient.setQueryData(
        boardQueryKey("acme", "c"),
        await sentRead(async () => boardOf([blocked])),
      )
      const answers = { z1: deferred<Board>(), z2: deferred<Board>() }
      const z1 = sentRead(() => answers.z1.promise)
      answerR.resolve(boardOf([issue(1, "a1")]))
      queryClient.setQueryData(boardQueryKey("acme", "r"), await r)
      const z2 = sentRead(() => answers.z2.promise)
      const blockedOnly = {
        ...boardOf([]),
        board: { ...SAVED, hidden: ["todo"] },
        columns: [BLOCKED],
      }
      const reads = { z1, z2 }

      for (const z of order as Array<"z1" | "z2">) {
        answers[z].resolve(blockedOnly)
        queryClient.setQueryData(boardQueryKey("acme", z), await reads[z])
      }

      const views = project(orgReads(queryClient, "acme"), NO_WRITES)
      expect(["c", "r"].map((board) => views.boards.get(board)?.cards)).toEqual([[], []])
    },
  )

  it("shows an issue nowhere once a read leaves out a card a listing had, though one sent later had another", async () => {
    // Round 146: K's read was sent, then C's, which answered api#1 in Blocked, then Y's, which
    // answered it in Todo. W's read, which shows only Todo, was sent; K's answered api#1 in Todo;
    // Z's read, which shows only Blocked, was sent. W lists nothing, which leaves K's listing, on
    // its way with W's; then Z lists nothing: K's listing, sent before C's, is older than C's.
    const queryClient = new QueryClient()
    keepLastSeen(queryClient)
    keepBoardReads(queryClient)
    const answerK = deferred<Board>()
    const k = sentRead(() => answerK.promise)
    const blocked = { ...issue(1, "a1"), column: BLOCKED.key, labels: [BLOCKED_ON_CARD] }
    queryClient.setQueryData(
      boardQueryKey("acme", "c"),
      await sentRead(async () => boardOf([blocked])),
    )
    queryClient.setQueryData(
      boardQueryKey("acme", "y"),
      await sentRead(async () => boardOf([issue(1, "a1")])),
    )
    const answerW = deferred<Board>()
    const w = sentRead(() => answerW.promise)
    answerK.resolve(boardOf([issue(1, "a1")]))
    queryClient.setQueryData(boardQueryKey("acme", "k"), await k)
    const answerZ = deferred<Board>()
    const z = sentRead(() => answerZ.promise)
    const shown = () => {
      const views = project(orgReads(queryClient, "acme"), NO_WRITES)
      return ["c", "y", "k"].map((board) =>
        views.boards.get(board)?.cards.map(({ column }) => column),
      )
    }
    answerW.resolve({ ...boardOf([]), board: { ...SAVED, hidden: [BLOCKED.key] }, columns: [TODO] })
    queryClient.setQueryData(boardQueryKey("acme", "w"), await w)
    expect(shown()).toEqual([["todo"], ["todo"], ["todo"]])
    answerZ.resolve({ ...boardOf([]), board: { ...SAVED, hidden: ["todo"] }, columns: [BLOCKED] })

    queryClient.setQueryData(boardQueryKey("acme", "z"), await z)

    expect(shown()).toEqual([[], [], []])
  })

  it.each([
    ["out of", 7, null, [["1 2"], ["1 2"]], [["1 2"], ["1 2"]]],
    ["into", null, 7, [[], []], [[], []]],
  ])(
    "takes a closed issue a later plan moved %s a sprint as that plan has it, when a plan read leaves it out",
    async (_, first, then, afterRead, afterFailure) => {
      // Round 147: R's read was sent, then C's, which answered closed api#1 in a list at revision 1;
      // then R's answered it in another at revision 2. A plan read, sent after both came, lists
      // sprint 7 and nothing: it would list the issue in sprint 7, closed since its window, and no
      // other way. Its next read fails to list api.
      const queryClient = new QueryClient()
      keepLastSeen(queryClient)
      keepBoardReads(queryClient)
      const closed = (sprint: number | null, revision: number): BoardCard => ({
        ...issue(1, "a1"),
        state: "closed",
        closedAt: "2026-11-02T00:00:00Z",
        plan: { rank: "a1", sprint, points: null, epic: null, listChanges: 1, revision },
      })
      const answerR = deferred<Board>()
      const r = sentRead(() => answerR.promise)
      queryClient.setQueryData(
        boardQueryKey("acme", "c"),
        await sentRead(async () => boardOf([closed(first, 1)])),
      )
      answerR.resolve(boardOf([closed(then, 2)]))
      queryClient.setQueryData(boardQueryKey("acme", "r"), await r)
      const seven = {
        id: 7,
        board: "default",
        name: "Sprint 7",
        startsOn: "2026-10-26",
        endsOn: "2026-11-08",
        state: "active" as const,
        version: 1,
        done: null,
      }
      const shown = () => {
        const views = project(orgReads(queryClient, "acme"), NO_WRITES)
        return ["c", "r"].map((board) =>
          views.boards.get(board)?.cards.map((card) => `${card.number} ${card.plan?.revision}`),
        )
      }
      const plan = planQueryKey("acme", "default")

      queryClient.setQueryData(
        plan,
        await sentRead(async () => ({ ...planOf([]), sprints: [seven] })),
      )
      expect(shown()).toEqual(afterRead)
      const failed = { ...planOf([]), failedRepos: [{ repo: "api", message: "Forgejo failed" }] }
      queryClient.setQueryData(plan, await sentRead(async () => ({ ...failed, sprints: [seven] })))
      expect(shown()).toEqual(afterFailure)
    },
  )

  it("shows a closed issue as a read on its way with a plan read had it, once its newer plan puts it in a sprint that read lists", async () => {
    // Round 148: R's read was sent, then C's, which answered closed api#1 in the backlog at revision
    // 1. A plan read listing sprint 7 then lists nothing, as it should of a closed backlog issue.
    // Then R's answers it in sprint 7 at revision 2: the plan read leaves out C's listing where it
    // would show it with that plan, and R's, on its way with the plan read, overlaps it. Then the
    // plan's next read fails to list api.
    const queryClient = new QueryClient()
    keepLastSeen(queryClient)
    keepBoardReads(queryClient)
    const closed = (sprint: number | null, revision: number): BoardCard => ({
      ...issue(1, "a1"),
      state: "closed",
      closedAt: "2026-11-02T00:00:00Z",
      plan: { rank: "a1", sprint, points: null, epic: null, listChanges: 1, revision },
      title: `Revision ${revision}`,
    })
    const answerR = deferred<Board>()
    const r = sentRead(() => answerR.promise)
    queryClient.setQueryData(
      boardQueryKey("acme", "c"),
      await sentRead(async () => boardOf([closed(null, 1)])),
    )
    const seven = {
      id: 7,
      board: "default",
      name: "Sprint 7",
      startsOn: "2026-10-26",
      endsOn: "2026-11-08",
      state: "active" as const,
      version: 1,
      done: null,
    }
    const plan = planQueryKey("acme", "default")
    queryClient.setQueryData(
      plan,
      await sentRead(async () => ({ ...planOf([]), sprints: [seven] })),
    )
    const shown = () => {
      const views = project(orgReads(queryClient, "acme"), NO_WRITES)
      return ["c", "r"].map((board) => views.boards.get(board)?.cards.map(({ title }) => title))
    }
    expect(shown()).toEqual([["Revision 1"], undefined])

    answerR.resolve(boardOf([closed(7, 2)]))
    queryClient.setQueryData(boardQueryKey("acme", "r"), await r)

    expect(shown()).toEqual([["Revision 2"], ["Revision 2"]])
    // R's read was on its way with C's, which has the issue otherwise, and with the plan's.
    expect(overlappingReads(orgReads(queryClient, "acme"))).toEqual(
      ["board:c", "plan:default"].map((ref) => {
        const [kind, board] = ref.split(":")
        return { key: "acme/api#1", other: { kind, board }, newest: { kind: "board", board: "r" } }
      }),
    )
    const failed = { ...planOf([]), failedRepos: [{ repo: "api", message: "Forgejo failed" }] }
    queryClient.setQueryData(plan, await sentRead(async () => ({ ...failed, sprints: [seven] })))
    expect(shown()).toEqual([["Revision 2"], ["Revision 2"]])
  })

  it("shows a closed issue as the newest read had it once a newer plan takes it out of the sprint a plan read left it out of", async () => {
    // Round 148: R's read was sent, then C's, which answered closed api#1 in sprint 7 at revision 1
    // and titled Revision 1. A plan read listing sprint 7 lists nothing, which leaves C's listing
    // out, and C's board's next read fails to list api. Then R's answers the issue in the backlog
    // at revision 2: the plan read would not list it so, so C's listing, sent later than R's, is
    // the newest read of it.
    const queryClient = new QueryClient()
    keepLastSeen(queryClient)
    keepBoardReads(queryClient)
    const closed = (sprint: number | null, revision: number): BoardCard => ({
      ...issue(1, "a1"),
      state: "closed",
      closedAt: "2026-11-02T00:00:00Z",
      plan: { rank: "a1", sprint, points: null, epic: null, listChanges: 1, revision },
      title: `Revision ${revision}`,
    })
    const answerR = deferred<Board>()
    const r = sentRead(() => answerR.promise)
    const c = boardQueryKey("acme", "c")
    queryClient.setQueryData(c, await sentRead(async () => boardOf([closed(7, 1)])))
    const seven = {
      id: 7,
      board: "default",
      name: "Sprint 7",
      startsOn: "2026-10-26",
      endsOn: "2026-11-08",
      state: "active" as const,
      version: 1,
      done: null,
    }
    const plan = planQueryKey("acme", "default")
    queryClient.setQueryData(
      plan,
      await sentRead(async () => ({ ...planOf([]), sprints: [seven] })),
    )
    const failed = { ...boardOf([]), failedRepos: [{ repo: "api", message: "Forgejo failed" }] }
    queryClient.setQueryData(c, await sentRead(async () => failed))

    answerR.resolve(boardOf([closed(null, 2)]))
    queryClient.setQueryData(boardQueryKey("acme", "r"), await r)

    const views = project(orgReads(queryClient, "acme"), NO_WRITES)
    expect(
      views.boards.get("r")?.cards.map((card) => `${card.title} ${card.plan?.revision}`),
    ).toEqual(["Revision 1 2"])
  })

  it("keeps a drop beside an issue a newer plan shows as a read on its way with a plan read has it", async () => {
    // Round 149: Y's read was sent, then X's, which answered closed api#1 in Done and the backlog at
    // revision 1. A plan read listing sprint 7 lists api#2 alone, as it should; then Y's answers
    // api#1 as X's did. The member moves api#2 into Done below api#1 on X, whose listing, sent later
    // than Y's, the drop keeps. Then an estimate's answer has api#1 in sprint 7 at revision 2: the
    // plan read leaves out X's listing where it would show it, and Y's, on its way with that read,
    // still shows it, so the drop goes beside it, as one made now does.
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    keepLastSeen(queryClient)
    keepBoardReads(queryClient)
    const closed = { ...inColumn(issue(1, "a1"), "done"), closedAt: "2026-11-02T00:00:00Z" }
    const cards = [closed, issue(2, "a2")]
    const answerY = deferred<Board>()
    const y = sentRead(() => answerY.promise)
    const x = boardQueryKey("acme", "x")
    const board = (id: string) => ({ ...fullBoard(cards), board: { ...fullBoard([]).board, id } })
    queryClient.setQueryData(x, await sentRead(async () => board("x")))
    const seven = {
      id: 7,
      board: "default",
      name: "Sprint 7",
      startsOn: "2026-10-26",
      endsOn: "2026-11-08",
      state: "active" as const,
      version: 1,
      done: null,
    }
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      await sentRead(async () => ({ ...planOf([issue(2, "a2")]), sprints: [seven] })),
    )
    answerY.resolve(board("y"))
    queryClient.setQueryData(boardQueryKey("acme", "y"), await y)
    const cardMove: CardMove = {
      key: "acme/api#2",
      toColumn: "done",
      target: {
        _tag: "Between",
        afterKey: "acme/api#1",
        afterRepoId: testRepoId("api"),
        beforeKey: null,
      },
    }
    const moveNow = () => {
      const shown = project(orgReads(queryClient, "acme"), NO_WRITES).boards.get("x")
      const move = shown === undefined ? undefined : boardMove(shown, cardMove)
      if (move === undefined) throw new Error("no card acme/api#2 on x")
      return madeMove(move, {
        ahead: writesAhead(queryClient, "acme"),
        origin: "board",
        madeAt: "2026-11-09T12:00:00Z",
      })
    }
    const made = moveNow()
    const doneWith = (move: MoveWrite) =>
      project(orgReads(queryClient, "acme"), { ...NO_WRITES, pending: [move] })
        .boards.get("x")
        ?.cards.filter(({ column }) => column === "done")
        .map(({ number }) => number)
    expect(doneWith(made)).toEqual([1, 2])

    const estimated = { rank: "a1", sprint: 7, points: 3, epic: null, listChanges: 1, revision: 2 }
    storePlan(queryClient, "acme", {
      key: "acme/api#1",
      repoId: testRepoId("api"),
      number: 1,
      plan: estimated,
    })

    expect(doneWith(moveNow())).toEqual([1, 2])
    expect(doneWith(made)).toEqual([1, 2])
  })

  it("leaves a drop beside an issue where the server refuses it once a newer plan shows a plan read did not leave out a later listing of it", async () => {
    // Round 150: R's read was sent, then C's, which answered closed api#1 in Done and sprint 7 at
    // revision 1. A plan read listing sprint 7 lists api#2 alone, and C's next read fails to list
    // api. R's answers api#1 open in Todo and sprint 7 at revision 2. The member moves blocked
    // api#2 into Todo below api#1. Then an estimate's answer has api#1 in the backlog at revision
    // 3: the plan read would not list C's listing so, which shows the issue in Done, where the
    // server finds it, so the drop is refused there, as one made now is.
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    keepLastSeen(queryClient)
    keepBoardReads(queryClient)
    const planned = (sprint: number | null, revision: number): CardPlan => ({
      rank: "a1",
      sprint,
      points: null,
      epic: null,
      listChanges: 1,
      revision,
    })
    const blocked = { ...issue(2, "a2"), column: BLOCKED.key, labels: [BLOCKED_ON_CARD] }
    const board = (id: string, cards: ReadonlyArray<BoardCard>) => ({
      ...fullBoard(cards),
      board: { ...fullBoard([]).board, id },
    })
    const answerR = deferred<Board>()
    const r = sentRead(() => answerR.promise)
    const c = boardQueryKey("acme", "c")
    const closed = {
      ...inColumn(issue(1, "a1"), "done"),
      closedAt: "2026-11-02T00:00:00Z",
      plan: planned(7, 1),
    }
    queryClient.setQueryData(c, await sentRead(async () => board("c", [closed, blocked])))
    const seven = {
      id: 7,
      board: "default",
      name: "Sprint 7",
      startsOn: "2026-10-26",
      endsOn: "2026-11-08",
      state: "active" as const,
      version: 1,
      done: null,
    }
    queryClient.setQueryData(
      planQueryKey("acme", "default"),
      await sentRead(async () => ({ ...planOf([blocked]), sprints: [seven] })),
    )
    const failed = {
      ...board("c", []),
      failedRepos: [{ repo: "api", message: "Forgejo failed" }],
    }
    queryClient.setQueryData(c, await sentRead(async () => failed))
    answerR.resolve(board("r", [{ ...issue(1, "a1"), plan: planned(7, 2) }, blocked]))
    queryClient.setQueryData(boardQueryKey("acme", "r"), await r)
    const cardMove: CardMove = {
      key: "acme/api#2",
      toColumn: "todo",
      target: {
        _tag: "Between",
        afterKey: "acme/api#1",
        afterRepoId: testRepoId("api"),
        beforeKey: null,
      },
    }
    const moveNow = () => {
      const shown = project(orgReads(queryClient, "acme"), NO_WRITES).boards.get("r")
      const move = shown === undefined ? undefined : boardMove(shown, cardMove)
      if (move === undefined) throw new Error("no card acme/api#2 on r")
      return madeMove(move, {
        ahead: writesAhead(queryClient, "acme"),
        origin: "board",
        madeAt: "2026-11-09T12:00:00Z",
      })
    }
    const made = moveNow()
    const columnsWith = (move: MoveWrite) =>
      project(orgReads(queryClient, "acme"), { ...NO_WRITES, pending: [move] })
        .boards.get("r")
        ?.cards.map(({ number, column }) => `${number} ${column}`)
        .sort()
    expect(columnsWith(made)).toEqual(["1 todo", "2 todo"])

    storePlan(queryClient, "acme", {
      key: "acme/api#1",
      repoId: testRepoId("api"),
      number: 1,
      plan: { ...planned(null, 3), points: 3 },
    })

    expect(columnsWith(moveNow())).toEqual(["1 done", "2 Status/Blocked"])
    expect(columnsWith(made)).toEqual(["1 done", "2 Status/Blocked"])
  })

  it("keeps a Retry beside the issue it names, not another repository's that had its key when it was made", async () => {
    // Round 151: the member moves web#2 into Todo below api#1, of repository api, and the server
    // refuses it. A read lists another repository's #1 under api#1, as once it took the name, and
    // the member retries. A newer read lists api's #1 there again, so the Retry goes below it, as
    // one made now does.
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    keepLastSeen(queryClient)
    keepBoardReads(queryClient)
    const ours = issue(1, "a1")
    const theirs = { ...issue(1, "a5"), repoId: testRepoId("next"), title: "Another repository's" }
    const web = {
      ...issue(2, "a2"),
      key: "acme/web#2",
      repo: "web",
      repoId: testRepoId("web"),
      column: BLOCKED.key,
      labels: [BLOCKED_ON_CARD],
    }
    const read = (first: BoardCard) => ({
      ...boardOf([first, web]),
      board: { ...SAVED, repos: ["api", "web"] },
      readRepos: [
        { repo: "api", repoId: first.repoId },
        { repo: "web", repoId: testRepoId("web") },
      ],
    })
    const key = boardQueryKey("acme", "default")
    queryClient.setQueryData(key, await sentRead(async () => read(ours)))
    const cardMove: CardMove = {
      key: "acme/web#2",
      toColumn: "todo",
      target: {
        _tag: "Between",
        afterKey: "acme/api#1",
        afterRepoId: testRepoId("api"),
        beforeKey: null,
      },
    }
    const shown = project(orgReads(queryClient, "acme"), NO_WRITES).boards.get("default")
    const move = shown === undefined ? undefined : boardMove(shown, cardMove)
    if (move === undefined) throw new Error("no card acme/web#2")
    const made = madeMove(move, {
      ahead: writesAhead(queryClient, "acme"),
      origin: "board",
      madeAt: "2026-11-09T12:00:00Z",
    })
    const refused = new RequestFailed("The board changed", 409, "board_changed")
    const retryNow = () =>
      madeMove(retryMove(made, refused, new Map()), {
        ahead: writesAhead(queryClient, "acme"),
        origin: "retry",
        madeAt: "2026-11-09T12:01:00Z",
      })
    const webWith = (retry: MoveWrite) => {
      const card = project(orgReads(queryClient, "acme"), { ...NO_WRITES, pending: [retry] })
        .boards.get("default")
        ?.cards.find(({ key }) => key === "acme/web#2")
      return { column: card?.column, rank: card?.plan?.rank }
    }
    queryClient.setQueryData(key, await sentRead(async () => read(theirs)))
    const retried = retryNow()
    expect(webWith(retried)).toEqual({ column: BLOCKED.key, rank: "a2" })

    queryClient.setQueryData(key, await sentRead(async () => read(ours)))

    const fresh = webWith(retryNow())
    expect(fresh.column).toBe("todo")
    expect(webWith(retried)).toEqual(fresh)
  })

  it("finds a Retry's neighbour under its repository's new name, though no read listed it when the Retry was made", async () => {
    // Round 152: the member moves web#2 into Todo below api#1, and the server refuses it. A read
    // under settings that hide Blocked lists neither, as once api#1 went there, and the member
    // retries. A newer read lists api#1 in Todo again as backend#1, its repository renamed, whose
    // old name Forgejo redirects, so the Retry goes below it, as one made now does.
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    keepLastSeen(queryClient)
    keepBoardReads(queryClient)
    const web = {
      ...issue(2, "a2"),
      key: "acme/web#2",
      repo: "web",
      repoId: testRepoId("web"),
      column: BLOCKED.key,
      labels: [BLOCKED_ON_CARD],
    }
    const read = (cards: ReadonlyArray<BoardCard>, api: string, hidden: ReadonlyArray<string>) => ({
      ...boardOf(cards),
      board: { ...SAVED, repos: ["api", "web"], hidden },
      columns: hidden.length === 0 ? [TODO, BLOCKED] : [TODO],
      readRepos: [
        { repo: api, repoId: testRepoId("api") },
        { repo: "web", repoId: testRepoId("web") },
      ],
    })
    const key = boardQueryKey("acme", "default")
    queryClient.setQueryData(
      key,
      await sentRead(async () => read([issue(1, "a1"), web], "api", [])),
    )
    const cardMove: CardMove = {
      key: "acme/web#2",
      toColumn: "todo",
      target: {
        _tag: "Between",
        afterKey: "acme/api#1",
        afterRepoId: testRepoId("api"),
        beforeKey: null,
      },
    }
    const shown = project(orgReads(queryClient, "acme"), NO_WRITES).boards.get("default")
    const move = shown === undefined ? undefined : boardMove(shown, cardMove)
    if (move === undefined) throw new Error("no card acme/web#2")
    const made = madeMove(move, {
      ahead: writesAhead(queryClient, "acme"),
      origin: "board",
      madeAt: "2026-11-09T12:00:00Z",
    })
    const refused = new RequestFailed("Forbidden", 403, "forbidden")
    const retryNow = () =>
      madeMove(retryMove(made, refused, new Map()), {
        ahead: writesAhead(queryClient, "acme"),
        origin: "retry",
        madeAt: "2026-11-09T12:01:00Z",
      })
    queryClient.setQueryData(key, await sentRead(async () => read([], "api", [BLOCKED.key])))
    const retried = retryNow()
    const renamed = {
      ...issue(1, "a1"),
      key: "acme/backend#1",
      repo: "backend",
      title: "Renamed",
    }

    queryClient.setQueryData(key, await sentRead(async () => read([renamed, web], "backend", [])))

    const webWith = (retry: MoveWrite) => {
      const card = project(orgReads(queryClient, "acme"), { ...NO_WRITES, pending: [retry] })
        .boards.get("default")
        ?.cards.find(({ key }) => key === "acme/web#2")
      return { column: card?.column, rank: card?.plan?.rank }
    }
    const fresh = webWith(retryNow())
    expect(fresh.column).toBe("todo")
    expect(webWith(retried)).toEqual(fresh)
  })

  it("shows a Retry nowhere beside a neighbour of a repository the member can no longer read, though it kept no copy of it", async () => {
    // Round 153: the member moves web#3 into Todo below api#1, and the server refuses it. A read
    // under settings that hide Blocked lists neither, and the member retries. Another board lists
    // api#1 in Todo; then the first board, under the settings the Retry saw, no longer reads api,
    // as once the member lost access to it, so the server cannot read the neighbour.
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    keepLastSeen(queryClient)
    keepBoardReads(queryClient)
    const webIssue = (number: number, rank: string) => ({
      ...issue(number, rank),
      key: `acme/web#${number}`,
      repo: "web",
      repoId: testRepoId("web"),
      column: BLOCKED.key,
      labels: [BLOCKED_ON_CARD],
    })
    const web = webIssue(3, "a3")
    const read = (
      id: string,
      cards: ReadonlyArray<BoardCard>,
      repos: ReadonlyArray<string>,
      hidden: ReadonlyArray<string>,
    ) => ({
      ...boardOf(cards),
      board: { ...SAVED, id, repos, hidden, unreadableRepos: 2 - repos.length },
      columns: hidden.length === 0 ? [TODO, BLOCKED] : [TODO],
      readRepos: testReadRepos(repos),
    })
    const key = boardQueryKey("acme", "default")
    queryClient.setQueryData(
      key,
      await sentRead(async () => read("default", [issue(1, "a1"), web], ["api", "web"], [])),
    )
    const cardMove: CardMove = {
      key: "acme/web#3",
      toColumn: "todo",
      target: {
        _tag: "Between",
        afterKey: "acme/api#1",
        afterRepoId: testRepoId("api"),
        beforeKey: null,
      },
    }
    const shown = project(orgReads(queryClient, "acme"), NO_WRITES).boards.get("default")
    const move = shown === undefined ? undefined : boardMove(shown, cardMove)
    if (move === undefined) throw new Error("no card acme/web#3")
    const made = madeMove(move, {
      ahead: writesAhead(queryClient, "acme"),
      origin: "board",
      madeAt: "2026-11-09T12:00:00Z",
    })
    const refused = new RequestFailed("Forbidden", 403, "forbidden")
    queryClient.setQueryData(
      key,
      await sentRead(async () => read("default", [], ["api", "web"], [BLOCKED.key])),
    )
    const retried = madeMove(retryMove(made, refused, new Map()), {
      ahead: writesAhead(queryClient, "acme"),
      origin: "retry",
      madeAt: "2026-11-09T12:01:00Z",
    })
    expect(retried.beside).toEqual([])
    queryClient.setQueryData(
      boardQueryKey("acme", "other"),
      await sentRead(async () => read("other", [issue(1, "a1")], ["api"], [])),
    )
    const webWith = () =>
      project(orgReads(queryClient, "acme"), { ...NO_WRITES, pending: [retried] })
        .boards.get("default")
        ?.cards.find(({ key }) => key === "acme/web#3")?.column
    expect(webWith()).toBe("todo")

    queryClient.setQueryData(key, await sentRead(async () => read("default", [web], ["web"], [])))

    expect(webWith()).toBe(BLOCKED.key)
  })

  it("ranks a move after a drop that kept a renamed neighbour under its old name by that neighbour's newest rank", async () => {
    // Round 153: api#1 and web#2 share rank a1 in Todo, below them web#5 at a2. The member moves
    // web#3 into Todo below api#1, and the server refuses it. api is renamed backend, and a read
    // lists backend#1. The member moves backend#1 below web#5, retries web#3 below api#1, which
    // keeps backend#1 under api#1, and moves web#4 to the top of Todo, which the server takes,
    // since the first move left web#2 alone at a1.
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    keepNameOwners(queryClient)
    keepLastSeen(queryClient)
    keepBoardReads(queryClient)
    const webIssue = (number: number, rank: string, column: string) => ({
      ...issue(number, rank),
      key: `acme/web#${number}`,
      repo: "web",
      repoId: testRepoId("web"),
      column,
      labels: column === BLOCKED.key ? [BLOCKED_ON_CARD] : [],
    })
    const others = [
      webIssue(2, "a1", "todo"),
      webIssue(5, "a2", "todo"),
      webIssue(3, "a3", BLOCKED.key),
      webIssue(4, "a4", BLOCKED.key),
    ]
    const read = (first: BoardCard) => ({
      ...boardOf([first, ...others]),
      board: { ...SAVED, repos: [first.repo, "web"] },
      readRepos: [
        { repo: first.repo, repoId: testRepoId("api") },
        { repo: "web", repoId: testRepoId("web") },
      ],
    })
    const key = boardQueryKey("acme", "default")
    queryClient.setQueryData(key, await sentRead(async () => read(issue(1, "a1"))))
    const view = () => {
      const shown = project(orgReads(queryClient, "acme"), NO_WRITES).boards.get("default")
      if (shown === undefined) throw new Error("no board")
      return shown
    }
    const moveOf = (cardMove: CardMove, origin: "board" | "retry" = "board") => {
      const move = boardMove(view(), cardMove)
      if (move === undefined) throw new Error(`no card ${cardMove.key}`)
      return madeMove(move, {
        ahead: writesAhead(queryClient, "acme"),
        origin,
        madeAt: "2026-11-09T12:00:00Z",
      })
    }
    const made = moveOf({
      key: "acme/web#3",
      toColumn: "todo",
      target: {
        _tag: "Between",
        afterKey: "acme/api#1",
        afterRepoId: testRepoId("api"),
        beforeKey: null,
      },
    })
    const renamed = { ...issue(1, "a1"), key: "acme/backend#1", repo: "backend" }
    queryClient.setQueryData(key, await sentRead(async () => read(renamed)))
    const below = moveOf({
      key: "acme/backend#1",
      toColumn: "todo",
      target: {
        _tag: "Between",
        afterKey: "acme/web#5",
        afterRepoId: testRepoId("web"),
        beforeKey: null,
      },
    })
    const retried = madeMove(
      retryMove(made, new RequestFailed("The board changed", 409, "board_changed"), new Map()),
      { ahead: writesAhead(queryClient, "acme"), origin: "retry", madeAt: "2026-11-09T12:01:00Z" },
    )
    const top = moveOf({ key: "acme/web#4", toColumn: "todo", target: { _tag: "End", end: "top" } })

    const cards = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [below, retried, top],
    }).boards.get("default")?.cards

    expect(cards?.find(({ key }) => key === "acme/web#4")?.column).toBe("todo")
  })

  it("ranks a move among the plan of an issue no read lists any more", async () => {
    // Round 154: api#1 and web#2 share rank a1 in Todo, and web#4 is in Blocked. api#1 is closed,
    // and the board, which has no Done, reads again without it. Its plan stays, so the server
    // finds no rank above web#2 for web#4 at the top of Todo (409 `rank_tie`).
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    keepLastSeen(queryClient)
    keepBoardReads(queryClient)
    const webIssue = (number: number, rank: string, column: string) => ({
      ...issue(number, rank),
      key: `acme/web#${number}`,
      repo: "web",
      repoId: testRepoId("web"),
      column,
      labels: column === BLOCKED.key ? [BLOCKED_ON_CARD] : [],
    })
    const read = (cards: ReadonlyArray<BoardCard>) => ({
      ...boardOf(cards),
      board: { ...SAVED, repos: ["api", "web"] },
      readRepos: testReadRepos(["api", "web"]),
    })
    const others = [webIssue(2, "a1", "todo"), webIssue(4, "a4", BLOCKED.key)]
    const key = boardQueryKey("acme", "default")
    queryClient.setQueryData(key, await sentRead(async () => read([issue(1, "a1"), ...others])))
    queryClient.setQueryData(key, await sentRead(async () => read(others)))
    const shown = project(orgReads(queryClient, "acme"), NO_WRITES).boards.get("default")
    if (shown === undefined) throw new Error("no board")
    const move = boardMove(shown, {
      key: "acme/web#4",
      toColumn: "todo",
      target: { _tag: "End", end: "top" },
    })
    if (move === undefined) throw new Error("no card acme/web#4")
    const top = madeMove(move, {
      ahead: writesAhead(queryClient, "acme"),
      origin: "board",
      madeAt: "2026-11-09T12:00:00Z",
    })

    const cards = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [top],
    }).boards.get("default")?.cards

    expect(shown.cards.map((card) => card.key)).toEqual(["acme/web#2", "acme/web#4"])
    expect(cards?.find((card) => card.key === "acme/web#4")?.column).toBe(BLOCKED.key)
  })

  it("ranks a move among a kept neighbour's newest plan, not the one the drop saw", async () => {
    // Round 155: api#1 at a2 and api#2 at a1 in Todo, api#3 and api#4 in Blocked. The member moves
    // api#3 below api#1 and api#4 to the top of Todo. A read then lists api#1 at a1, and another,
    // once api#1 is closed, leaves it out. The server finds api#1 at a1 beside api#2 at the top of
    // Todo, and refuses api#4 (409 `rank_tie`).
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    keepLastSeen(queryClient)
    keepBoardReads(queryClient)
    const blocked = (number: number, rank: string) => ({
      ...issue(number, rank),
      column: BLOCKED.key,
      labels: [BLOCKED_ON_CARD],
    })
    const others = [issue(2, "a1"), blocked(3, "a3"), blocked(4, "a4")]
    const key = boardQueryKey("acme", "default")
    queryClient.setQueryData(key, await sentRead(async () => boardOf([issue(1, "a2"), ...others])))
    const moveOf = (cardMove: CardMove) => {
      const shown = project(orgReads(queryClient, "acme"), NO_WRITES).boards.get("default")
      const move = shown === undefined ? undefined : boardMove(shown, cardMove)
      if (move === undefined) throw new Error(`no card ${cardMove.key}`)
      return madeMove(move, {
        ahead: writesAhead(queryClient, "acme"),
        origin: "board",
        madeAt: "2026-11-09T12:00:00Z",
      })
    }
    const below = moveOf({
      key: "acme/api#3",
      toColumn: "todo",
      target: {
        _tag: "Between",
        afterKey: "acme/api#1",
        afterRepoId: testRepoId("api"),
        beforeKey: null,
      },
    })
    const top = moveOf({ key: "acme/api#4", toColumn: "todo", target: { _tag: "End", end: "top" } })
    const first = issue(1, "a1")
    const reranked = { ...first, plan: first.plan === null ? null : { ...first.plan, revision: 2 } }
    queryClient.setQueryData(key, await sentRead(async () => boardOf([reranked, ...others])))
    queryClient.setQueryData(key, await sentRead(async () => boardOf(others)))

    const cards = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [below, top],
    }).boards.get("default")?.cards

    expect(cards?.find((card) => card.key === "acme/api#4")?.column).toBe(BLOCKED.key)
  })

  it("shows a new issue without a plan when no rank fits above its column's first card", async () => {
    // Round 155: api#1 and api#2 share rank a1 in Todo. api#1 is closed, and the board, which has
    // no Done, reads again without it. A new issue in Todo finds no rank above api#2, so the server
    // creates it with no plan (`orderSaved: false`).
    const queryClient = new QueryClient()
    keepNewestPlans(queryClient)
    keepLastSeen(queryClient)
    keepBoardReads(queryClient)
    const key = boardQueryKey("acme", "default")
    queryClient.setQueryData(
      key,
      await sentRead(async () => boardOf([issue(1, "a1"), issue(2, "a1")])),
    )
    queryClient.setQueryData(key, await sentRead(async () => boardOf([issue(2, "a1")])))
    const created = madeCreate(
      { org: "acme", board: "default" },
      { repo: "api", repoId: testRepoId("api"), title: "New", column: "todo" },
      "2026-11-09T12:00:00Z",
    )

    const cards = project(orgReads(queryClient, "acme"), {
      ...NO_WRITES,
      pending: [created],
    }).boards.get("default")?.cards

    expect(cards?.map(({ key, plan }) => [key, plan?.rank ?? null])).toEqual([
      ["acme/api#2", "a1"],
      [created.key, null],
    ])
  })

  it("counts a comment on each listing the session keeps of the issue", async () => {
    // Round 144: R's read was sent, then C's, which answered api#1 in Blocked; then Z's, which hides
    // Todo, was sent, and R's answered api#1 in Todo, and R's next read failed to list api. The member
    // comments on api#1; then Z's read lists nothing, so the page shows the issue as R's read, on its
    // way with Z's, had it.
    const queryClient = new QueryClient()
    keepLastSeen(queryClient)
    keepBoardReads(queryClient)
    const answerR = deferred<Board>()
    const onItsWay = sentRead(() => answerR.promise)
    const blocked = { ...issue(1, "a1"), column: BLOCKED.key, labels: [BLOCKED_ON_CARD] }
    const c = await sentRead(async () => boardOf([blocked]))
    queryClient.setQueryData(boardQueryKey("acme", "c"), c)
    const answerZ = deferred<Board>()
    const z = sentRead(() => answerZ.promise)
    answerR.resolve(boardOf([issue(1, "a1")]))
    const r = boardQueryKey("acme", "r")
    queryClient.setQueryData(r, await onItsWay)
    const failed = { ...boardOf([]), failedRepos: [{ repo: "api", message: "Forgejo failed" }] }
    queryClient.setQueryData(r, await sentRead(async () => failed))
    storeComment(queryClient, "acme", blocked)
    answerZ.resolve({ ...boardOf([]), board: { ...SAVED, hidden: ["todo"] }, columns: [BLOCKED] })

    queryClient.setQueryData(boardQueryKey("acme", "z"), await z)

    const shown = project(orgReads(queryClient, "acme"), NO_WRITES).boards.get("c")
    expect(shown?.cards.map((card) => `${card.column} ${card.comments}`)).toEqual(["todo 1"])
  })

  it("shows a move the server confirmed of an issue only a read the cache replaced shows", async () => {
    // Round 144: X lists api#1 in Todo. Z's read leaves it out, Z's next lists it again, and Z's
    // next fails to list api; then the server confirms a move of api#1 to Blocked.
    const queryClient = new QueryClient()
    keepLastSeen(queryClient)
    keepBoardReads(queryClient)
    const todo = issue(1, "a1")
    queryClient.setQueryData(
      boardQueryKey("acme", "x"),
      await sentRead(async () => boardOf([todo])),
    )
    const z = boardQueryKey("acme", "z")
    queryClient.setQueryData(z, await sentRead(async () => boardOf([])))
    queryClient.setQueryData(z, await sentRead(async () => boardOf([todo])))
    const failed = { ...boardOf([]), failedRepos: [{ repo: "api", message: "Forgejo failed" }] }
    queryClient.setQueryData(z, await sentRead(async () => failed))
    const columns = () =>
      project(orgReads(queryClient, "acme"), NO_WRITES)
        .boards.get("x")
        ?.cards.map((card) => `${card.key} ${card.column}`)
    expect(columns()).toEqual(["acme/api#1 todo"])

    storeBoardCard(queryClient, "acme", {
      card: { ...todo, column: BLOCKED.key, labels: [BLOCKED_ON_CARD] },
    })

    expect(columns()).toEqual(["acme/api#1 Status/Blocked"])
  })

  it("counts a comment on no card of its key that another repository's issue holds", () => {
    const queryClient = new QueryClient()
    const commented = issue(1, "a1")
    // A read of the side board shows, under api#1, the issue of a repository that took api's name.
    const replaced = { ...commented, repoId: commented.repoId + 1 }
    queryClient.setQueryData(boardQueryKey("acme", "default"), boardOf([commented]))
    queryClient.setQueryData(boardQueryKey("acme", "side"), boardOf([replaced]))

    storeComment(queryClient, "acme", commented)

    const count = (board: string) =>
      queryClient.getQueryData<Board>(boardQueryKey("acme", board))?.cards[0]?.comments
    expect([count("default"), count("side")]).toEqual([1, 0])
  })

  it("counts a comment on the issue as a read lists it under its repository's new name", () => {
    const queryClient = new QueryClient()
    // The member commented on api#1 from a preview held since api was renamed core, which a read
    // of the side board and its plan list it under.
    const commented = issue(1, "a1")
    const renamed = { ...commented, key: "acme/core#1", repo: "core" }
    queryClient.setQueryData(boardQueryKey("acme", "side"), boardOf([renamed]))
    queryClient.setQueryData(planQueryKey("acme", "side"), planOf([renamed]))

    storeComment(queryClient, "acme", commented)

    expect(queryClient.getQueryData<Board>(boardQueryKey("acme", "side"))?.cards[0]?.comments).toBe(
      1,
    )
    expect(queryClient.getQueryData<Plan>(planQueryKey("acme", "side"))?.items[0]?.comments).toBe(1)
  })
})

const DONE = { _tag: "Done", key: "done", title: "Done" } as const
const BLOCKED_LABEL = BLOCKED_ON_CARD

/** A board with Todo, Blocked, and Done. */
const fullBoard = (cards: ReadonlyArray<BoardCard>): Board => ({
  ...boardOf(cards),
  board: { ...SAVED, columns: ["todo", "Status/Blocked", "done"] },
  columns: [TODO, BLOCKED, DONE],
  allColumns: [TODO, BLOCKED, DONE],
})

const inColumn = (card: BoardCard, column: string): BoardCard => ({
  ...card,
  column,
  state: column === "done" ? "closed" : "open",
  closedAt: column === "done" ? "2026-11-08T00:00:00Z" : null,
})

describe("a move that Forgejo applied only in part", () => {
  it("reads the boards and plans a page shows, a write was made on, or that list the card, before a new issue queued behind it, past a write that starts meanwhile", async () => {
    const queryClient = new QueryClient()
    syncBoardsWithWrites(queryClient)
    const cards = [
      inColumn(issue(57, "a5"), "done"),
      inColumn(issue(63, "a1"), "Status/Blocked"),
      inColumn(issue(64, "a2"), "Status/Blocked"),
    ]
    const board = fullBoard(cards)
    queryClient.setQueryData(boardQueryKey("acme", "default"), board)
    queryClient.setQueryData(planQueryKey("acme", "default"), planOf(cards.slice(1)))
    // The Plan page shows the plan. No page shows the side board, which lists #57, nor the other,
    // which does not, and no write was made on either.
    new QueryObserver(queryClient, {
      queryKey: planQueryKey("acme", "default"),
      queryFn: () => planOf(cards.slice(1)),
      staleTime: Number.POSITIVE_INFINITY,
    }).subscribe(() => {})
    queryClient.setQueryData(boardQueryKey("acme", "side"), board)
    queryClient.setQueryData(boardQueryKey("acme", "other"), fullBoard(cards.slice(1)))
    // Forgejo added Blocked to #57, then refused to reopen it, so #57 stays in Done.
    const now = replaceCard(board, "acme/api#57", (card) => ({ ...card, labels: [BLOCKED_LABEL] }))
    const read = deferred<Board>()
    const happened: Array<string> = []
    const reads: BoardReads = {
      board: (org, id) => {
        happened.push(`read board ${org} ${id}`)
        return read.promise
      },
      plan: (org, id) => {
        happened.push(`read plan ${org} ${id}`)
        return Promise.resolve(planOf(cards.slice(1)))
      },
    }

    // Offline, #57 goes to the top of Blocked; then a new issue goes to the top of Blocked, which
    // shows #57 first.
    const move = new MutationObserver(
      queryClient,
      moveWrites(
        queryClient,
        "acme",
        () =>
          Promise.reject(
            new RequestFailed(
              "Forgejo applied part of the move, then failed (Forgejo answered 403)",
              502,
              "move_partly_applied",
            ),
          ),
        reads,
      ),
    ).mutate(
      moveOn(board, {
        key: "acme/api#57",
        toColumn: "Status/Blocked",
        target: { _tag: "End", end: "top" },
      }),
    )
    const create = new MutationObserver(
      queryClient,
      createWrites(queryClient, "acme", (request) => {
        happened.push(`create in ${request.column}`)
        return Promise.resolve({
          card: inColumn(issue(90, "a0"), request.column),
          orderSaved: true,
          planSaved: true,
          sprintState: null,
          activeSprint: null,
        })
      }),
    ).mutate(
      madeCreate(
        { org: "acme", board: "default" },
        { repo: "api", repoId: testRepoId("api"), title: "New", column: "Status/Blocked" },
        "2026-11-09T12:00:00Z",
      ),
    )
    await vi.waitFor(() => expect(happened).toContain("read board acme default"))
    // A write that starts now stops the organization's board reads.
    const saving = deferred<void>()
    const saved = new MutationObserver(queryClient, {
      mutationKey: [...boardWriteKey("acme"), "settings"],
      mutationFn: () => saving.promise,
    }).mutate()
    read.resolve(now)
    await expect(move).rejects.toThrow("Forgejo applied part of the move")
    await create
    saving.resolve()
    await saved

    // The board the new issue was made on and the plan the page shows first, then the side board.
    expect(happened).toEqual([
      "read board acme default",
      "read plan acme default",
      "read board acme side",
      "create in Status/Blocked",
    ])
    const stored = queryClient.getQueryData<Board>(boardQueryKey("acme", "default"))
    expect(stored?.cards.find((card) => card.number === 57)).toMatchObject({
      column: "done",
      labels: [BLOCKED_LABEL],
    })
  })
})

describe("a move that Forgejo applied only in part, of an issue a read lists under its repository's new name", () => {
  it("reads again a plan that lists the issue under that name, which no page shows", async () => {
    const queryClient = new QueryClient()
    syncBoardsWithWrites(queryClient)
    const card = inColumn(issue(57, "a5"), "done")
    const board = fullBoard([card])
    queryClient.setQueryData(boardQueryKey("acme", "default"), board)
    // api was renamed core since; the side board's plan, which no page shows, lists the issue so.
    const renamed = { ...card, key: "acme/core#57", repo: "core" }
    queryClient.setQueryData(planQueryKey("acme", "side"), planOf([renamed]))
    const happened: Array<string> = []
    const reads: BoardReads = {
      board: (org, id) => {
        happened.push(`read board ${org} ${id}`)
        return Promise.resolve(board)
      },
      plan: (org, id) => {
        happened.push(`read plan ${org} ${id}`)
        return Promise.resolve(planOf([renamed]))
      },
    }

    const move = new MutationObserver(
      queryClient,
      moveWrites(
        queryClient,
        "acme",
        () =>
          Promise.reject(
            new RequestFailed("Forgejo applied part of the move", 502, "move_partly_applied"),
          ),
        reads,
      ),
    ).mutate(
      moveOn(board, {
        key: "acme/api#57",
        toColumn: "Status/Blocked",
        target: { _tag: "End", end: "top" },
      }),
    )
    await expect(move).rejects.toThrow("Forgejo applied part of the move")

    expect(happened).toContain("read plan acme side")
  })
})

describe("a move that failed", () => {
  const cards = [issue(81, "a1"), issue(82, "a2")]
  /** Runs every promise callback queued so far and those they queue, with no timer. */
  const settled = async () => {
    for (let turn = 0; turn < 100; turn += 1) await Promise.resolve()
  }
  const board = fullBoard(cards)

  /**
   * Sends a move of #81 that fails with `error`, then a new issue behind it. `happened` lists what
   * happened in turn; a board read answers once `read` resolves.
   */
  const failThenCreate = (error: unknown) => {
    const queryClient = new QueryClient()
    syncBoardsWithWrites(queryClient)
    queryClient.setQueryData(boardQueryKey("acme", "default"), board)
    const happened: Array<string> = []
    const read = deferred<Board>()
    const reading = deferred<void>()
    const reads: BoardReads = {
      board: (org, id) => {
        happened.push(`read board ${org} ${id}`)
        reading.resolve()
        return read.promise
      },
      plan: (org, id) => {
        happened.push(`read plan ${org} ${id}`)
        return Promise.resolve(planOf(cards))
      },
    }
    const move = new MutationObserver(
      queryClient,
      moveWrites(queryClient, "acme", () => Promise.reject(error), reads),
    ).mutate(
      moveOn(board, { key: "acme/api#81", toColumn: "done", target: { _tag: "End", end: "top" } }),
    )
    const create = new MutationObserver(
      queryClient,
      createWrites(queryClient, "acme", (request) => {
        happened.push(`create in ${request.column}`)
        return Promise.resolve({
          card: inColumn(issue(90, "a0"), request.column),
          orderSaved: true,
          planSaved: true,
          sprintState: null,
          activeSprint: null,
        })
      }),
    ).mutate(
      madeCreate(
        { org: "acme", board: "default" },
        { repo: "api", repoId: testRepoId("api"), title: "New", column: "todo" },
        "2026-11-09T12:00:00Z",
      ),
    )
    return {
      queryClient,
      happened,
      read,
      reading: reading.promise,
      done: Promise.allSettled([move, create]),
    }
  }

  it.each([
    ["a gateway lost its answer", new RequestFailed("Upstream response lost", 502, undefined)],
    [
      "Tabulo answered 503",
      new RequestFailed("A repository failed to list", 503, "board_read_failed"),
    ],
    [
      "a gateway answered 502 with a gone board's code",
      new RequestFailed("There is no such board", 502, "board_not_found"),
    ],
    ["the network failed", new TypeError("Failed to fetch")],
  ])(
    "reads the board again before the write behind it when %s, since it may have been saved",
    async (_, error) => {
      const { happened, read, reading, done } = failThenCreate(error)
      await reading
      await settled()
      expect(happened).toEqual(["read board acme default"])

      read.resolve(board)
      await done
      expect(happened).toEqual(["read board acme default", "create in todo"])
    },
  )

  it.each([
    ["keeps", 502, true],
    ["lets go of", 404, false],
  ])(
    "%s the board's cached read when reading it again answers %i board_not_found",
    async (_, status, kept) => {
      const lost = new RequestFailed("Upstream response lost", 502, undefined)
      const { queryClient, read, reading, done } = failThenCreate(lost)
      await reading

      read.reject(new RequestFailed("There is no such board", status, "board_not_found"))
      await done
      expect(queryClient.getQueryData(boardQueryKey("acme", "default")) !== undefined).toBe(kept)
    },
  )

  it("reads nothing again when the server refused it below 500", async () => {
    const refusal = new RequestFailed("Forgejo did not let you change this issue", 403, "forbidden")

    const { happened, done } = failThenCreate(refusal)
    await done
    expect(happened).toEqual(["create in todo"])
  })
})

describe("a move made on top of an earlier move of the same card", () => {
  const cards = [issue(71, "a1"), issue(72, "a2")]
  const board = fullBoard(cards)
  // Offline, #71 goes from Todo to Blocked; then, as the board shows it in Blocked, to Done.
  const toBlocked = moveOn(board, {
    key: "acme/api#71",
    toColumn: "Status/Blocked",
    target: { _tag: "End", end: "top" },
  })
  const toDone = moveOn(
    shownWith(board, [toBlocked]),
    { key: "acme/api#71", toColumn: "done", target: { _tag: "End", end: "top" } },
    [toBlocked],
  )

  /** Sends `writes` in turn as the board does, with `answer` as the server. */
  const sendAll = (
    answer: (request: MoveCardRequest) => Promise<MoveCardResult>,
    writes: ReadonlyArray<MoveWrite>,
  ) => {
    const queryClient = new QueryClient()
    queryClient.setQueryData(boardQueryKey("acme", "default"), board)
    const sent: Array<MoveCardRequest> = []
    const options = {
      ...moveWrites(
        queryClient,
        "acme",
        (request: MoveCardRequest) => {
          sent.push(request)
          return answer(request)
        },
        NO_READS,
      ),
      onSuccess: (answer: MoveCardResult) => storeBoardCard(queryClient, "acme", answer),
    }
    const results = writes.map((write) => new MutationObserver(queryClient, options).mutate(write))
    return { sent, results: Promise.allSettled(results) }
  }

  it("goes from the column the server has once the earlier one is saved", async () => {
    const { sent, results } = sendAll(
      (request) =>
        Promise.resolve({
          card: inColumn(issue(request.number, "a1"), request.toColumn),
          orderSaved: true,
          was: { column: request.fromColumn, rank: "a1" },
        }),
      [toBlocked, toDone],
    )
    await results

    expect(sent.map(({ fromColumn, toColumn }) => [fromColumn, toColumn])).toEqual([
      ["todo", "Status/Blocked"],
      ["Status/Blocked", "done"],
    ])
  })

  it("is not sent once the earlier one failed, and names it, also through a move skipped in turn", async () => {
    const refused = new RequestFailed(
      "Tabulo did not get an answer; try again in a moment",
      500,
      undefined,
    )
    // Made once the move to Blocked had failed, as the board showed #71 in Done.
    const back = moveOn(
      shownWith(board, [toDone]),
      { key: "acme/api#71", toColumn: "todo", target: { _tag: "End", end: "top" } },
      [toDone],
    )
    const { sent, results } = sendAll(() => Promise.reject(refused), [toBlocked, toDone, back])
    const [first, second, third] = await results

    expect(sent).toHaveLength(1)
    expect(first).toEqual({ status: "rejected", reason: refused })
    for (const skipped of [second, third]) {
      expect(skipped).toMatchObject({ status: "rejected", reason: expect.any(MoveSkipped) })
      expect(skipped).toMatchObject({ reason: { after: toBlocked, reason: refused } })
    }
  })
})

describe("Undo", () => {
  it("waits while a write of the organization is pending, and goes once none is", async () => {
    const queryClient = new QueryClient()
    const saving = deferred<void>()
    const write = new MutationObserver(queryClient, {
      mutationKey: [...boardWriteKey("acme"), "move"],
      mutationFn: () => saving.promise,
    }).mutate()
    const undone: Array<string> = []
    const offered: Array<() => void> = []

    undoWhenSaved(
      queryClient,
      "Acme",
      () => undone.push("undo"),
      (again) => offered.push(again),
    )
    expect(undone).toEqual([])
    expect(offered).toHaveLength(1)
    // Offered again while the write still waits, it waits again.
    offered[0]?.()
    expect(undone).toEqual([])
    expect(offered).toHaveLength(2)

    saving.resolve()
    await write
    offered[1]?.()
    expect(undone).toEqual(["undo"])
  })
})

describe("a confirmed write", () => {
  it("keeps when each board and plan was read, so the newest read still says whose plans win", () => {
    const queryClient = new QueryClient()
    const cards = [issue(1, "a1"), issue(2, "a2")]
    queryClient.setQueryData(boardQueryKey("acme", "default"), boardOf(cards), { updatedAt: 10 })
    queryClient.setQueryData(planQueryKey("acme", "default"), planOf(cards), { updatedAt: 20 })

    storeBoardCard(queryClient, "acme", { card: issue(1, "a3") })
    storePlan(queryClient, "acme", {
      key: "acme/api#2",
      repoId: testRepoId("api"),
      number: 2,
      plan: { rank: "a0", sprint: null, points: null, epic: null, listChanges: 0, revision: 1 },
    })

    const { boards, plans } = orgReads(queryClient, "acme")
    expect(boards.get("default")?.readAt).toBe(10)
    expect(plans.get("default")?.readAt).toBe(20)
    expect(rankIn(boards.get("default")?.data.cards, 1)).toBe("a3")
    expect(rankIn(plans.get("default")?.data.items, 2)).toBe("a0")
  })
})

describe("what a write sends", () => {
  it("comes from the write and the keys new issues got, and from no board or plan", () => {
    expectTypeOf(sentMove).parameters.toEqualTypeOf<[MoveWrite, Created]>()
    expectTypeOf(sentCreate).parameters.toEqualTypeOf<[CreateWrite]>()
    expectTypeOf(sentPlacement).parameters.toEqualTypeOf<
      [PlaceWrite, Pick<OrgQueue, "created" | "answers" | "failed" | "endings" | "unsettled">]
    >()
    expectTypeOf(sentEstimate).parameters.toEqualTypeOf<[PointsWrite]>()
  })
})

describe("two reads on their way together that both list an issue", () => {
  /** A board read and a plan read of `board` sent at 1 and 2 that both landed at 3. */
  const overlapping = (
    boards: ReadonlyArray<readonly [string, Board]>,
    plans: ReadonlyArray<readonly [string, Plan]>,
  ) =>
    overlappingReads({
      boards: new Map(boards.map(([id, data]) => [id, { data, readAt: 1, landedAt: 3 }])),
      plans: new Map(plans.map(([id, data]) => [id, { data, readAt: 2, landedAt: 3 }])),
      saved: new Map(),
      known: new Map(),
      history: new Map(),
      batches: [],
      sprintsSeen: [],
      seen: new Map(),
      dead: new Map(),
      archived: new Map(),
      states: new Map(),
      owners: NO_NAME_CLAIMS,
      knownSprints: new Map(),
      listed: new Map(),
      replaced: new Map(),
    })
  const other = { ...SAVED, id: "other" }
  const blocked = { ...issue(1, "a1"), column: "Status/Blocked" }

  it("overlap when they say otherwise of what Forgejo decides", () => {
    const closed = { ...issue(1, "a1"), state: "closed" as const, closedAt: "2026-11-02T00:00:00Z" }
    expect(
      overlapping([["default", boardOf([issue(1, "a1")])]], [["default", planOf([closed])]]),
    ).toEqual([
      {
        key: "acme/api#1",
        other: { kind: "board", board: "default" },
        newest: { kind: "plan", board: "default" },
      },
    ])
  })

  it("overlap when a board and its own plan put it in other columns", () => {
    expect(
      overlapping([["default", boardOf([blocked])]], [["default", planOf([issue(1, "a1")])]]),
    ).toHaveLength(1)
  })

  it("do not overlap when two boards put it in other columns, as each lays out its own", () => {
    expect(
      overlapping(
        [["default", boardOf([blocked])]],
        [["other", { ...planOf([issue(1, "a1")]), board: other }]],
      ),
    ).toEqual([])
  })

  it("overlap when they list it under other names, its repository renamed between them", () => {
    // Neither board reads the other's name: api's, and service's, which api took.
    const renamed = { ...issue(1, "a1"), key: "acme/service#1", repo: "service" }
    const service = { ...SAVED, id: "service", repos: ["service"] }
    expect(
      overlapping(
        [["default", boardOf([issue(1, "a1")])]],
        [["service", { ...planOf([renamed]), board: service }]],
      ),
    ).toEqual([
      {
        key: "acme/service#1",
        other: { kind: "board", board: "default" },
        newest: { kind: "plan", board: "service" },
      },
    ])
  })

  it("overlap when one lists another repository's issue under the name", () => {
    const other = { ...issue(1, "a1"), repoId: testRepoId("api") + 100, title: "Another" }
    expect(
      overlapping([["default", boardOf([issue(1, "a1")])]], [["default", planOf([other])]]),
    ).toEqual([
      {
        key: "acme/api#1",
        other: { kind: "board", board: "default" },
        newest: { kind: "plan", board: "default" },
      },
    ])
  })

  it("do not overlap when they say the same", () => {
    expect(
      overlapping(
        [["default", boardOf([issue(1, "a1")])]],
        [["default", planOf([issue(1, "a1")])]],
      ),
    ).toEqual([])
  })

  it.each([
    ["the repository's label in place of the organization's", { id: 77, org: false }],
    ["the label made nonexclusive", { exclusive: false }],
  ])("overlap when one lists %s, of one name and color", (_, changed) => {
    const atOrg = { ...blocked, labels: [BLOCKED_ON_CARD] }
    const changedLabel = { ...atOrg, labels: [{ ...BLOCKED_ON_CARD, ...changed }] }
    expect(
      overlapping([["default", boardOf([changedLabel])]], [["default", planOf([atOrg])]]),
    ).toEqual([
      {
        key: "acme/api#1",
        other: { kind: "board", board: "default" },
        newest: { kind: "plan", board: "default" },
      },
    ])
  })
})

describe("two reads on their way together that read a repository's name otherwise", () => {
  const api = testRepoId("api")
  /** The board's read of `default`, sent at 1, and its plan's, sent at `planSent`, each landing 2 later. */
  const overlapping = (planRepos: Plan["readRepos"], planSent = 2) =>
    overlappingReads({
      boards: new Map([["default", { data: boardOf([]), readAt: 1, landedAt: 3 }]]),
      plans: new Map([
        [
          "default",
          {
            data: { ...planOf([]), readRepos: planRepos },
            readAt: planSent,
            landedAt: planSent + 2,
          },
        ],
      ]),
      saved: new Map(),
      known: new Map(),
      history: new Map(),
      batches: [],
      sprintsSeen: [],
      seen: new Map(),
      dead: new Map(),
      archived: new Map(),
      states: new Map(),
      owners: NO_NAME_CLAIMS,
      knownSprints: new Map(),
      listed: new Map(),
      replaced: new Map(),
    })
  const pair = {
    other: { kind: "board", board: "default" },
    newest: { kind: "plan", board: "default" },
  }

  it("overlap when they read one name as two repositories, though neither lists an issue", () => {
    expect(overlapping([{ repo: "API", repoId: api + 100 }])).toEqual([{ name: "api", ...pair }])
  })

  it("overlap when they read one repository under two names, though neither lists an issue", () => {
    expect(overlapping([{ repo: "service", repoId: api }])).toEqual([{ repoId: api, ...pair }])
  })

  it("do not overlap when one was sent after the other's answer came", () => {
    expect(overlapping([{ repo: "api", repoId: api + 100 }], 4)).toEqual([])
  })

  it("do not overlap when they read each name as one repository", () => {
    expect(overlapping([{ repo: "API", repoId: api }])).toEqual([])
  })
})
