import { describe, expect, it } from "vitest"
import { withColumnOrder } from "../src/client/board/board-settings.ts"
import {
  type CardMove,
  cardLanding,
  columnCards,
  movePlace,
  replaceCard,
  withCard,
  withCardPlan,
} from "../src/client/board/board-view.ts"
import { project } from "../src/client/board/projection.ts"
import {
  type MoveSkipped,
  type MoveWrite,
  madeCreate,
  madeMove,
  movedAgain,
  NO_WRITES,
  type OrgWrite,
  refusal,
  sentCreate,
  sentMove,
  undoMove,
} from "../src/client/board/writes.ts"
import { withBoardCard } from "../src/client/plan/plan-view.ts"
import type { Board, BoardCard, BoardColumn, Plan } from "../src/shared/api.ts"

const TODO: BoardColumn = { _tag: "Todo", key: "todo", title: "Todo" }
const REVIEW: BoardColumn = {
  _tag: "Status",
  key: "Status/Review",
  title: "Review",
  label: { id: 2, name: "Status/Review", color: "8b5cf6" },
}
const DONE: BoardColumn = { _tag: "Done", key: "done", title: "Done" }
const NOW = "2026-11-09T12:00:00Z"

const card = (number: number, column: string, rank: string): BoardCard => ({
  key: `acme/api#${number}`,
  repo: "api",
  number,
  title: `Issue ${number}`,
  url: `https://forgejo.example/acme/api/issues/${number}`,
  state: column === "done" ? "closed" : "open",
  labels: [],
  assignees: [],
  milestone: null,
  author: { login: "ada", avatarUrl: "" },
  comments: 0,
  createdAt: "2026-10-01T00:00:00Z",
  updatedAt: "2026-11-01T00:00:00Z",
  closedAt: column === "done" ? "2026-11-08T00:00:00Z" : null,
  column,
  plan: { rank, sprint: null, points: null, epic: null },
  readOnlyReason: null,
})

const planned = (rank: string) => ({ rank, sprint: null, points: null, epic: null })

const loaded: Board = {
  org: "acme",
  board: {
    id: "k3x9q2m7",
    name: "Design",
    repos: ["api"],
    unreadableRepos: 0,
    columns: ["todo", "Status/Review", "done"],
    hidden: [],
    version: 4,
  },
  viewerCanArrange: true,
  columns: [TODO, REVIEW, DONE],
  allColumns: [TODO, REVIEW, DONE],
  cards: [
    card(1, "todo", "a0"),
    card(2, "todo", "a1"),
    card(3, "Status/Review", "a2"),
    card(4, "done", "a3"),
  ],
  failedRepos: [],
}

const find = (board: Board | undefined, number: number) => {
  const found = board?.cards.find((each) => each.number === number)
  if (found === undefined) throw new Error(`no card ${number}`)
  return found
}
const original = (number: number) => find(loaded, number)
const rankOf = (board: Board | undefined, number: number) => find(board, number).plan?.rank ?? ""

/** A move as the board makes it when the member makes it on `board`, which shows `ahead`. */
const writeOn = (
  board: Board,
  cardMove: CardMove,
  made: { readonly ahead?: ReadonlyArray<OrgWrite>; readonly undoing?: boolean } = {},
): MoveWrite => {
  const write = madeMove(board, cardMove, {
    ahead: made.ahead ?? [],
    undoing: made.undoing ?? false,
    madeAt: NOW,
  })
  if (write === undefined) throw new Error(`${board.board.id} does not show ${cardMove.key}`)
  return write
}

/** `board` as it shows with `writes`, made on it, on their way. */
const shownWith = (board: Board, writes: ReadonlyArray<OrgWrite>) =>
  project(
    {
      boards: new Map([[board.board.id, { data: board, readAt: 1 }]]),
      plans: new Map(),
      saved: new Map(),
    },
    { ...NO_WRITES, pending: writes },
  ).boards.get(board.board.id)

const between = (number: number, toColumn: string, after: number | null, before: number | null) =>
  writeOn(loaded, {
    key: `acme/api#${number}`,
    toColumn,
    target: {
      _tag: "Between",
      afterKey: after === null ? null : `acme/api#${after}`,
      beforeKey: before === null ? null : `acme/api#${before}`,
    },
  })

describe("a move on its way ranks the card as the server will", () => {
  it("ranks it after the card above and before the next rank of the organization", () => {
    const moved = shownWith(loaded, [between(4, "todo", 1, 2)])
    expect(rankOf(moved, 4) > "a0" && rankOf(moved, 4) < "a1").toBe(true)
    expect(find(moved, 4)).toMatchObject({ column: "todo", state: "open", closedAt: null })
  })

  it("ranks it at the top of a column before the card below and after the next rank below", () => {
    const moved = shownWith(loaded, [between(2, "Status/Review", null, 3)])
    expect(rankOf(moved, 2) > "a0" && rankOf(moved, 2) < "a2").toBe(true)
  })

  it("gives a card without a plan a plan after every other rank, and keeps a planned card's", () => {
    const fresh = replaceCard(loaded, "acme/api#2", (each) => ({ ...each, plan: null }))
    const moved = shownWith(fresh, [
      writeOn(fresh, {
        key: "acme/api#2",
        toColumn: "Status/Review",
        target: { _tag: "Between", afterKey: null, beforeKey: null },
      }),
    ])
    expect(find(moved, 2).plan).toEqual({
      rank: expect.any(String),
      sprint: null,
      points: null,
      epic: null,
    })
    expect(rankOf(moved, 2) > "a3").toBe(true)
    expect(rankOf(shownWith(loaded, [between(1, "Status/Review", null, null)]), 1)).toBe("a0")
  })

  it("leaves the board as it is when the server will refuse the move", () => {
    const fresh = replaceCard(loaded, "acme/api#2", (each) => ({ ...each, plan: null }))
    const into = (board: Board, after: number | null, before: number | null) =>
      shownWith(board, [
        writeOn(board, {
          key: "acme/api#4",
          toColumn: "todo",
          target: {
            _tag: "Between",
            afterKey: after === null ? null : `acme/api#${after}`,
            beforeKey: before === null ? null : `acme/api#${before}`,
          },
        }),
      ])
    expect(into(fresh, 2, null)).toBe(fresh)
    expect(into(loaded, 3, null)).toBe(loaded)
    expect(into(loaded, 2, 1)).toBe(loaded)
    // api#3 shares api#1's rank, which leaves no rank directly after api#1.
    const tied = replaceCard(loaded, "acme/api#3", (each) => ({ ...each, plan: planned("a0") }))
    expect(into(tied, 1, 2)).toBe(tied)
  })
})

describe("Undo after a move", () => {
  it("puts a planned card back at its place in the order, not only in its column", () => {
    // #3 is Review's only card and third in the plan; a move takes it to the top of Todo.
    const top = shownWith(loaded, [between(3, "todo", null, 1)])
    if (top === undefined) throw new Error("no board")
    expect(rankOf(top, 3) < rankOf(top, 1)).toBe(true)
    const undone = shownWith(top, [writeOn(top, undoMove(original(3)), { undoing: true })])
    expect(find(undone, 3)).toMatchObject({ column: "Status/Review" })
    expect(
      [...(undone?.cards ?? [])]
        .sort((a, b) => (rankOf(undone, a.number) < rankOf(undone, b.number) ? -1 : 1))
        .map((each) => each.number),
    ).toEqual([1, 2, 3, 4])
  })

  it("is refused alike when another plan holds the rank it names", () => {
    // The server ranks Undo between the plans at or below and at or above the rank, and answers
    // 409 when one holds the rank itself: no rank is left between them.
    const tied = replaceCard(loaded, "acme/api#1", (each) => ({ ...each, plan: planned("a2") }))
    const undo = writeOn(tied, undoMove(original(3)), { undoing: true })
    expect(shownWith(tied, [undo])).toBe(tied)
  })
})

const toTop = (number: number, toColumn: string): CardMove => ({
  key: `acme/api#${number}`,
  toColumn,
  target: { _tag: "End", end: "top" },
})

const newIssue = { repo: "api", title: "New", column: "todo" }

describe("a queued move or new issue at the top of a column", () => {
  it("names the column's first planned card as the writes stored before it left it", () => {
    // Made offline: #3 to the top of Todo, which names #1, and a new issue at the top of Todo.
    const write = writeOn(loaded, toTop(3, "todo"))
    expect(write.request.beforeKey).toBe("acme/api#1")
    const created = madeCreate(loaded, newIssue, NOW)
    expect(created.request.beforeKey).toBe("acme/api#1")
    // Back online, a placement made before them stores #2 first in the plan.
    const stored = withCardPlan(loaded, "acme/api#2", planned("Zz"))

    expect(sentMove(stored, write, new Map()).request).toMatchObject({
      afterKey: null,
      beforeKey: "acme/api#2",
      rank: null,
    })
    expect(sentCreate(stored, created, new Map()).beforeKey).toBe("acme/api#2")
  })

  it("sends as the board showed it, without an Undo, once the board has no card to send from", () => {
    const write = writeOn(loaded, toTop(3, "todo"))
    const created = madeCreate(loaded, newIssue, NOW)

    expect(sentMove(undefined, write, new Map())).toEqual({ request: write.request, undo: null })
    expect(sentMove({ ...loaded, cards: [original(1)] }, write, new Map())).toEqual({
      request: write.request,
      undo: null,
    })
    expect(sentCreate(undefined, created, new Map())).toEqual(created.request)
  })

  it("puts a card without a plan back after the column's planned cards as they are when sent", () => {
    const fresh = replaceCard(loaded, "acme/api#2", (each) => ({ ...each, plan: null }))
    const undo = undoMove(find(fresh, 2))
    expect(movePlace(fresh.cards, undo)).toEqual({
      afterKey: "acme/api#1",
      beforeKey: null,
      rank: null,
    })
    // #4 joins Todo's planned cards before the Undo is sent.
    const joined = replaceCard(fresh, "acme/api#4", (each) => ({ ...each, column: "todo" }))
    expect(movePlace(joined.cards, undo).afterKey).toBe("acme/api#4")
  })

  it("means the top of the board it was made on as the server has it when it is sent", () => {
    // Made on a board of api and web, while a settings save that drops web waits before it.
    const web = { ...card(57, "todo", "Zz"), key: "acme/web#57", repo: "web" }
    const both = {
      ...loaded,
      board: { ...loaded.board, repos: ["api", "web"] },
      cards: [web, ...loaded.cards],
    }
    const write = writeOn(both, toTop(3, "todo"))
    expect(write.request.beforeKey).toBe("acme/web#57")
    const saved = {
      ...both,
      board: { ...both.board, repos: ["api"], version: 5 },
      cards: both.cards.filter((each) => each.repo === "api"),
    }

    expect(sentMove(saved, write, new Map()).request).toMatchObject({
      afterKey: null,
      beforeKey: "acme/api#1",
    })
  })
})

describe("a drop above the column's first planned card", () => {
  const drop = (cards: ReadonlyArray<BoardCard>, visible: (card: BoardCard) => boolean) =>
    cardLanding(cards, visible, {
      key: "acme/api#3",
      toColumn: "todo",
      afterKey: null,
      beforeKey: "acme/api#2",
    }).move

  it("goes to the top of the column, which it names when it is sent", () => {
    // Nothing that the filters hide is above api#2 once api#1 leaves Todo.
    const cards = loaded.cards.map((each) =>
      each.number === 1 ? { ...each, column: "done" } : each,
    )
    expect(drop(cards, () => true)?.target).toEqual({ _tag: "End", end: "top" })
  })

  it("stays a drop before that card when a card the filters hide is above it", () => {
    expect(drop(loaded.cards, (each) => each.number !== 1)?.target).toEqual({
      _tag: "Between",
      afterKey: null,
      beforeKey: "acme/api#2",
    })
  })
})

describe("the Undo a queued move offers", () => {
  it("takes the card back to the column and rank the server has when the move is sent", () => {
    // Offline, a placement puts #2 first in the plan, then a move takes #2 from Todo to Review.
    const write = writeOn(loaded, toTop(2, "Status/Review"))
    // Back online, the placement is stored before the move is sent.
    const stored = withCardPlan(loaded, "acme/api#2", planned("Zz"))

    expect(sentMove(stored, write, new Map()).undo).toEqual({
      key: "acme/api#2",
      toColumn: "todo",
      target: { _tag: "Rank", rank: "Zz" },
    })
  })

  it("offers none for a move that is an Undo", () => {
    const write = writeOn(loaded, toTop(2, "Status/Review"), { undoing: true })
    expect(sentMove(loaded, write, new Map()).undo).toBeNull()
  })
})

describe("the column a queued move says the card is in", () => {
  it("is the one the server has once the member's earlier moves of the card are saved", () => {
    const earlier = writeOn(loaded, toTop(1, "Status/Review"))
    const write = writeOn(loaded, toTop(1, "done"), { ahead: [earlier] })
    const stored = replaceCard(loaded, "acme/api#1", (each) => ({
      ...each,
      column: "Status/Review",
    }))

    expect(sentMove(stored, write, new Map()).request.fromColumn).toBe("Status/Review")
  })

  it("stays the one the board showed when other writes went before it", () => {
    // The server already had #1 in Review, but the board held it in Todo while the member used it.
    const read = replaceCard(loaded, "acme/api#1", (each) => ({ ...each, column: "Status/Review" }))
    const other = writeOn(loaded, toTop(2, "done"))
    const write = writeOn(loaded, toTop(1, "done"), { ahead: [other] })

    expect(sentMove(read, write, new Map()).request.fromColumn).toBe("todo")
  })
})

describe("a move made on top of the member's earlier moves of the card", () => {
  // Offline, #1 goes to Review, then Done, then back to Todo; #2 goes to Done meanwhile.
  const toReview = writeOn(loaded, toTop(1, "Status/Review"))
  const other = writeOn(loaded, toTop(2, "done"), { ahead: [toReview] })
  const toDone = writeOn(shownWith(loaded, [toReview]) ?? loaded, toTop(1, "done"), {
    ahead: [toReview, other],
  })
  const back = writeOn(loaded, toTop(1, "todo"), { ahead: [toReview, other, toDone] })

  it("is not sent after the first of them that the server did not save", () => {
    const failing = (...writes: ReadonlyArray<OrgWrite>) => ({
      ...NO_WRITES,
      failed: new Map(writes.map((write) => [write, new Error("Forgejo answered 500")] as const)),
    })
    const skippedAfter = (write: MoveWrite, failed: ReadonlyArray<OrgWrite>) =>
      (refusal(write, failing(...failed), new Map()) as MoveSkipped | undefined)?.after
    expect(skippedAfter(toDone, [other, toReview])).toBe(toReview)
    expect(skippedAfter(back, [toDone, toReview])).toBe(toReview)
    expect(refusal(back, failing(other), new Map())).toBeUndefined()
    expect(refusal(other, failing(toReview), new Map())).toBeUndefined()
  })

  it("tells how an earlier move went in place of that move's own notice", () => {
    expect(movedAgain(toReview, [toReview, other, toDone, back])).toBe(true)
    expect(movedAgain(toDone, [toDone, back])).toBe(true)
    expect(movedAgain(toDone, [toDone, other])).toBe(false)
    expect(movedAgain(back, [toReview, toDone, back])).toBe(false)
  })
})

describe("the board with its moves on their way", () => {
  it("shows each over what the server stored since it was made", () => {
    const write = writeOn(loaded, toTop(1, "Status/Review"))
    // A read since, of settings that renamed the board and moved Done first.
    const saved = withColumnOrder(
      {
        ...loaded,
        board: {
          ...loaded.board,
          name: "Product",
          columns: ["done", "todo", "Status/Review"],
          version: 5,
        },
      },
      ["done", "todo", "Status/Review"],
    )
    const stored = replaceCard(saved, "acme/api#1", (each) => ({
      ...each,
      assignees: [{ login: "grace", avatarUrl: "" }],
    }))

    const shown = shownWith(stored, [write])

    expect(shown?.board).toEqual(stored.board)
    expect(shown?.allColumns).toEqual([DONE, TODO, REVIEW])
    expect(find(shown, 1)).toMatchObject({
      column: "Status/Review",
      assignees: [{ login: "grace", avatarUrl: "" }],
    })
  })

  it("leaves a card where it was while the board its move was made on is not at hand", () => {
    const elsewhere = { ...writeOn(loaded, toTop(1, "Status/Review")), board: "default" }
    expect(shownWith(loaded, [elsewhere])).toBe(loaded)
  })

  it("shows a card moved twice where the later move puts it, and the board itself without moves", () => {
    const first = writeOn(loaded, toTop(4, "todo"))
    const shown = shownWith(loaded, [
      first,
      writeOn(shownWith(loaded, [first]) ?? loaded, toTop(4, "Status/Review"), { ahead: [first] }),
    ])

    expect(find(shown, 4)).toMatchObject({ column: "Status/Review", state: "open", closedAt: null })
    expect(shownWith(loaded, [])).toBe(loaded)
  })
})

describe("a card the server answers, or a move on its way places", () => {
  const web = { ...card(57, "todo", "a5"), key: "acme/web#57", repo: "web" }
  const both = { ...loaded, board: { ...loaded.board, repos: ["api", "web"] } }

  it("joins a board that shows its repository and column", () => {
    expect(withCard(both, web).cards).toContain(web)
  })

  it("does not join a board whose read of its repository failed", () => {
    const failed = { ...both, failedRepos: [{ repo: "web", message: "Forgejo answered 500" }] }
    expect(withCard(failed, web)).toBe(failed)
    const plan: Plan = {
      org: "acme",
      board: both.board,
      viewerCanArrange: true,
      columns: both.allColumns,
      sprints: [],
      items: [],
      unlisted: {},
      failedRepos: failed.failedRepos,
    }
    expect(withBoardCard(plan, web)).toBe(plan)
    expect(withBoardCard({ ...plan, failedRepos: [] }, web).items).toEqual([web])
  })
})

describe("two reads that disagree on a card's plan", () => {
  it("show the plan of the newer read on every board and plan", () => {
    // The plan was read after api#1 went below api#2; the board was read before.
    const later = replaceCard(loaded, "acme/api#1", (each) => ({ ...each, plan: planned("a15") }))
    const plan: Plan = {
      org: "acme",
      board: { ...loaded.board, id: "default" },
      viewerCanArrange: true,
      columns: loaded.allColumns,
      sprints: [],
      items: later.cards.filter((each) => each.state === "open"),
      unlisted: {},
      failedRepos: [],
    }
    const reads = (boardReadAt: number) => ({
      boards: new Map([[loaded.board.id, { data: loaded, readAt: boardReadAt }]]),
      plans: new Map([["default", { data: plan, readAt: 2 }]]),
      saved: new Map(),
    })
    const todo = (views: ReturnType<typeof project>) =>
      columnCards(views.boards.get(loaded.board.id)?.cards ?? [], "todo").map((each) => each.number)

    expect(todo(project(reads(1), NO_WRITES))).toEqual([2, 1])
    expect(rankOf(project(reads(1), NO_WRITES).boards.get(loaded.board.id), 1)).toBe("a15")
    // Read again later, the board's own read wins.
    expect(todo(project(reads(3), NO_WRITES))).toEqual([1, 2])
    expect(project(reads(3), NO_WRITES).boards.get(loaded.board.id)).toBe(loaded)
  })

  it("show a move on its way with the card as the newer read has it", () => {
    // The plan was read after someone retitled api#1 and labelled it; the board was read before.
    const later = replaceCard(loaded, "acme/api#1", (each) => ({
      ...each,
      title: "Retitled",
      labels: [{ id: 3, name: "Kind/Bug", color: "#ee0701" }],
    }))
    const plan: Plan = {
      org: "acme",
      board: { ...loaded.board, id: "default" },
      viewerCanArrange: true,
      columns: loaded.allColumns,
      sprints: [],
      items: later.cards.filter((each) => each.state === "open"),
      unlisted: {},
      failedRepos: [],
    }
    const reads = {
      boards: new Map([[loaded.board.id, { data: loaded, readAt: 1 }]]),
      plans: new Map([["default", { data: plan, readAt: 2 }]]),
      saved: new Map(),
    }
    const write = writeOn(loaded, {
      key: "acme/api#1",
      toColumn: "Status/Review",
      target: { _tag: "End", end: "top" },
    })

    const views = project(reads, { ...NO_WRITES, pending: [write] })
    const moved = [
      find(views.boards.get(loaded.board.id), 1),
      views.plans.get("default")?.items.find((each) => each.number === 1),
    ]
    for (const each of moved) {
      expect(each).toMatchObject({
        title: "Retitled",
        labels: [{ name: "Kind/Bug" }],
        column: "Status/Review",
      })
    }
  })
})
