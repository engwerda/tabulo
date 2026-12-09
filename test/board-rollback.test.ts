import { describe, expect, it } from "vitest"
import { applySavedBoard } from "../src/client/board/board-settings.ts"
import {
  applyMove,
  type CardMove,
  type MoveWrite,
  movedAgain,
  movePlace,
  plannedEnd,
  replaceCard,
  sentCreate,
  sentMove,
  undoMove,
  unsavedBasis,
  withCardPlan,
  withMoves,
} from "../src/client/board/board-view.ts"
import type { Board, BoardCard, BoardColumn } from "../src/shared/api.ts"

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

const find = (board: Board, number: number) => {
  const found = board.cards.find((each) => each.number === number)
  if (found === undefined) throw new Error(`no card ${number}`)
  return found
}
const original = (number: number) => find(loaded, number)
const move = (board: Board, number: number, toColumn: string) =>
  applyMove(
    board,
    {
      key: `acme/api#${number}`,
      toColumn,
      target: { _tag: "Between", afterKey: null, beforeKey: null },
    },
    NOW,
  )

const rankOf = (board: Board, number: number) => find(board, number).plan?.rank ?? ""
const between = (
  board: Board,
  number: number,
  toColumn: string,
  after: number | null,
  before: number | null,
) =>
  applyMove(
    board,
    {
      key: `acme/api#${number}`,
      toColumn,
      target: {
        _tag: "Between",
        afterKey: after === null ? null : `acme/api#${after}`,
        beforeKey: before === null ? null : `acme/api#${before}`,
      },
    },
    NOW,
  )

describe("applyMove ranks the card as the server will", () => {
  it("ranks it after the card above and before the next rank of the organization", () => {
    const moved = between(loaded, 4, "todo", 1, 2)
    expect(rankOf(moved, 4) > "a0" && rankOf(moved, 4) < "a1").toBe(true)
    expect(find(moved, 4)).toMatchObject({ column: "todo", state: "open", closedAt: null })
  })

  it("ranks it at the top of a column before the card below and after the next rank below", () => {
    const moved = between(loaded, 2, "Status/Review", null, 3)
    expect(rankOf(moved, 2) > "a0" && rankOf(moved, 2) < "a2").toBe(true)
  })

  it("gives a card without a plan a plan after every other rank, and keeps a planned card's", () => {
    const fresh = replaceCard(loaded, "acme/api#2", (each) => ({ ...each, plan: null }))
    const moved = between(fresh, 2, "Status/Review", null, null)
    expect(find(moved, 2).plan).toEqual({
      rank: expect.any(String),
      sprint: null,
      points: null,
      epic: null,
    })
    expect(rankOf(moved, 2) > "a3").toBe(true)
    expect(rankOf(between(loaded, 1, "Status/Review", null, null), 1)).toBe("a0")
  })

  it("leaves the board as it is when the server will refuse the move", () => {
    const fresh = replaceCard(loaded, "acme/api#2", (each) => ({ ...each, plan: null }))
    expect(between(fresh, 4, "todo", 2, null)).toBe(fresh)
    expect(between(loaded, 4, "todo", 3, null)).toBe(loaded)
    expect(between(loaded, 4, "todo", 2, 1)).toBe(loaded)
    // api#3 shares api#1's rank, which leaves no rank directly after api#1.
    const tied = replaceCard(loaded, "acme/api#3", (each) => ({ ...each, plan: planned("a0") }))
    expect(between(tied, 4, "todo", 1, 2)).toBe(tied)
  })
})

describe("Undo after a move", () => {
  it("puts a planned card back at its place in the order, not only in its column", () => {
    // #3 is Review's only card and third in the plan; a move takes it to the top of Todo.
    const top = between(loaded, 3, "todo", null, 1)
    expect(rankOf(top, 3) < rankOf(top, 1)).toBe(true)
    const undone = applyMove(top, undoMove(original(3)), NOW)
    expect(find(undone, 3)).toEqual(original(3))
    expect(
      [...undone.cards]
        .sort((a, b) => (rankOf(undone, a.number) < rankOf(undone, b.number) ? -1 : 1))
        .map((each) => each.number),
    ).toEqual([1, 2, 3, 4])
  })
})

/** A move as the board makes it when the member makes it on `board`. */
const writeOn = (board: Board, cardMove: CardMove): MoveWrite => {
  const moved = find(board, Number(cardMove.key.split("#")[1]))
  return {
    board: board.board.id,
    cardMove,
    madeAt: NOW,
    ahead: [],
    shown: {
      request: {
        org: board.org,
        repo: moved.repo,
        number: moved.number,
        fromColumn: moved.column,
        toColumn: cardMove.toColumn,
        ...movePlace(board.cards, cardMove),
      },
      undo: undoMove(moved),
    },
  }
}

const toTop = (number: number, toColumn: string): CardMove => ({
  key: `acme/api#${number}`,
  toColumn,
  target: { _tag: "End", end: "top" },
})

const newIssue = { org: "acme", repo: "api", title: "New", column: "todo" }

describe("a queued move or new issue at the top of a column", () => {
  it("names the column's first planned card as the writes stored before it left it", () => {
    // Made offline: #3 to the top of Todo, which names #1, and a new issue at the top of Todo.
    const write = writeOn(loaded, toTop(3, "todo"))
    expect(write.shown.request.beforeKey).toBe("acme/api#1")
    const created = { ...newIssue, beforeKey: plannedEnd(loaded.cards, "todo", "top") }
    expect(created.beforeKey).toBe("acme/api#1")
    // Back online, a placement made before them stores #2 first in the plan.
    const stored = withCardPlan(loaded, "acme/api#2", planned("Zz"))

    expect(sentMove(stored, write).request).toMatchObject({
      afterKey: null,
      beforeKey: "acme/api#2",
      rank: null,
    })
    expect(sentCreate(stored, created).beforeKey).toBe("acme/api#2")
  })

  it("sends as the board showed it once the board has no card to send from", () => {
    const write = writeOn(loaded, toTop(3, "todo"))
    const created = { ...newIssue, beforeKey: "acme/api#1" }

    expect(sentMove(undefined, write)).toBe(write.shown)
    expect(sentMove({ ...loaded, cards: [original(1)] }, write)).toBe(write.shown)
    expect(sentCreate(undefined, created)).toBe(created)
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
    const joined = move(fresh, 4, "todo")
    expect(movePlace(joined.cards, undo).afterKey).toBe("acme/api#4")
  })
})

describe("the Undo a queued move offers", () => {
  it("takes the card back to the column and rank the server has when the move is sent", () => {
    // Offline, a placement puts #2 first in the plan, then a move takes #2 from Todo to Review.
    const write = writeOn(loaded, toTop(2, "Status/Review"))
    expect(write.shown.undo).toMatchObject({ target: { _tag: "Rank", rank: "a1" } })
    // Back online, the placement is stored before the move is sent.
    const stored = withCardPlan(loaded, "acme/api#2", planned("Zz"))

    const { undo } = sentMove(stored, write)

    expect(undo).toEqual({
      key: "acme/api#2",
      toColumn: "todo",
      target: { _tag: "Rank", rank: "Zz" },
    })
    const moved = applyMove(stored, write.cardMove, NOW)
    const undone = undo === null ? moved : applyMove(moved, undo, NOW)
    expect(find(undone, 2).column).toBe("todo")
    expect(rankOf(undone, 2) < rankOf(undone, 1)).toBe(true)
  })

  it("offers none for a move that is an Undo", () => {
    const write = writeOn(loaded, toTop(2, "Status/Review"))
    expect(sentMove(loaded, { ...write, shown: { ...write.shown, undo: null } }).undo).toBeNull()
  })
})

describe("the column a queued move says the card is in", () => {
  it("is the one the server has once the member's earlier moves of the card are saved", () => {
    // #1 shows in Todo here while a move made on another board, which this board does not fit,
    // takes it to Review.
    const earlier = writeOn(loaded, toTop(1, "Status/Review"))
    const write = { ...writeOn(loaded, toTop(1, "done")), ahead: [earlier] }
    const stored = replaceCard(loaded, "acme/api#1", (each) => ({
      ...each,
      column: "Status/Review",
    }))

    expect(sentMove(stored, write).request.fromColumn).toBe("Status/Review")
  })

  it("stays the one the board showed when someone else moved the card before the move was made", () => {
    // The server already had #1 in Review, but the board held it in Todo while the member used it.
    const read = replaceCard(loaded, "acme/api#1", (each) => ({ ...each, column: "Status/Review" }))
    const write = writeOn(loaded, toTop(1, "done"))

    expect(sentMove(read, write).request.fromColumn).toBe("todo")
  })
})

describe("a move made on top of the member's earlier moves of the card", () => {
  // Offline, #1 goes to Review, then Done, then back to Todo; #2 goes to Done meanwhile.
  const toReview = writeOn(loaded, toTop(1, "Status/Review"))
  const other = writeOn(loaded, toTop(2, "done"))
  const toDone = { ...writeOn(withMoves(loaded, [toReview]), toTop(1, "done")), ahead: [toReview] }
  const back = { ...writeOn(loaded, toTop(1, "todo")), ahead: [toReview, toDone] }

  it("rests on the first of them that the server did not save", () => {
    expect(unsavedBasis(toDone, [other, toReview])).toBe(toReview)
    expect(unsavedBasis(back, [toDone, toReview])).toBe(toReview)
    expect(unsavedBasis(back, [other])).toBeUndefined()
    expect(unsavedBasis(other, [toReview])).toBeUndefined()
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
    const saved = applySavedBoard(
      loaded,
      { ...loaded.board, name: "Product", columns: ["done", "todo", "Status/Review"], version: 5 },
      ["done", "todo", "Status/Review"],
    )
    const stored = replaceCard(saved, "acme/api#1", (each) => ({
      ...each,
      assignees: [{ login: "grace", avatarUrl: "" }],
    }))

    const shown = withMoves(stored, [write])

    expect(shown.board).toEqual(stored.board)
    expect(shown.allColumns).toEqual([DONE, TODO, REVIEW])
    expect(find(shown, 1)).toMatchObject({
      column: "Status/Review",
      assignees: [{ login: "grace", avatarUrl: "" }],
    })
  })

  it("shows a move made on another board that fits it, and leaves out one that does not", () => {
    const elsewhere = { ...writeOn(loaded, toTop(1, "Status/Review")), board: "default" }
    const absent = { ...writeOn(loaded, toTop(4, "Status/Review")), board: "default" }

    const shown = withMoves(
      { ...loaded, cards: loaded.cards.filter((each) => each.number !== 4) },
      [elsewhere, absent],
    )

    expect(find(shown, 1).column).toBe("Status/Review")
    expect(shown.cards.some((each) => each.number === 4)).toBe(false)
  })

  it("shows a card moved twice where the later move puts it, and the board itself without moves", () => {
    const shown = withMoves(loaded, [
      writeOn(loaded, toTop(4, "todo")),
      writeOn(loaded, toTop(4, "Status/Review")),
    ])

    expect(find(shown, 4)).toMatchObject({ column: "Status/Review", state: "open", closedAt: null })
    expect(withMoves(loaded, [])).toBe(loaded)
  })
})
