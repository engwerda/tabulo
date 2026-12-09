import { describe, expect, it } from "vitest"
import { applySavedBoard } from "../src/client/board/board-settings.ts"
import {
  applyMove,
  type CardMove,
  movePlace,
  plannedEnd,
  replaceCard,
  revertMove,
  storedBoard,
  undoMove,
  withCardPlan,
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

describe("a queued move or new issue at the top of a column", () => {
  const toTop = (number: number, toColumn: string): CardMove => ({
    key: `acme/api#${number}`,
    toColumn,
    target: { _tag: "End", end: "top" },
  })

  it("names the column's first planned card as the writes stored before it left it", () => {
    // Made offline: #3 to the top of Todo, which names #1, and a new issue at the top of Todo.
    expect(movePlace(loaded.cards, toTop(3, "todo")).beforeKey).toBe("acme/api#1")
    expect(plannedEnd(loaded.cards, "todo", "top")).toBe("acme/api#1")
    // Back online, a placement made before them stores #2 first in the plan.
    const placed = withCardPlan(loaded, "acme/api#2", planned("Zz"))

    expect(movePlace(storedBoard(placed, []).cards, toTop(3, "todo"))).toEqual({
      afterKey: null,
      beforeKey: "acme/api#2",
      rank: null,
    })
    expect(plannedEnd(storedBoard(placed, []).cards, "todo", "top")).toBe("acme/api#2")
  })

  it("leaves out the moves made after it, which the board shows before the server has them", () => {
    // A new issue waits to be sent; meanwhile #4 goes to the top of Todo, and #3 to Done.
    const shown = move(applyMove(loaded, toTop(4, "todo"), NOW), 3, "done")
    expect(plannedEnd(shown.cards, "todo", "top")).toBe("acme/api#4")

    const stored = storedBoard(shown, [original(4), original(3)])

    expect(stored).toEqual(loaded)
    expect(plannedEnd(stored.cards, "todo", "top")).toBe("acme/api#1")
  })

  it("takes the card as it was before the first of its moves that wait", () => {
    const once = applyMove(loaded, toTop(4, "todo"), NOW)
    const twice = move(once, 4, "Status/Review")

    expect(storedBoard(twice, [original(4), find(once, 4)])).toEqual(loaded)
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

describe("revertMove after a move failed", () => {
  it("puts the card back in its column and place", () => {
    const moved = move(loaded, 1, "Status/Review")
    expect(find(moved, 1).column).toBe("Status/Review")
    expect(revertMove(moved, original(1))).toEqual(loaded)
  })

  it("takes back the plan a card without one got", () => {
    const fresh = replaceCard(loaded, "acme/api#2", (each) => ({ ...each, plan: null }))
    const moved = move(fresh, 2, "Status/Review")
    expect(find(moved, 2).plan).not.toBeNull()
    expect(revertMove(moved, find(fresh, 2))).toEqual(fresh)
  })

  it("closes a card again whose move out of Done failed", () => {
    const moved = move(loaded, 4, "todo")
    expect(find(moved, 4)).toMatchObject({ state: "open", closedAt: null })
    expect(find(revertMove(moved, original(4)), 4)).toEqual(original(4))
  })

  it("keeps the settings saved after the move started", () => {
    const moved = move(loaded, 1, "Status/Review")
    const saved = applySavedBoard(
      moved,
      { ...loaded.board, name: "Product", columns: ["done", "todo", "Status/Review"], version: 5 },
      ["done", "todo", "Status/Review"],
    )
    const reverted = revertMove(saved, original(1))
    expect(reverted.board).toEqual(saved.board)
    expect(reverted.allColumns).toEqual([DONE, TODO, REVIEW])
    expect(find(reverted, 1)).toEqual(original(1))
  })

  it("keeps another card's move and what else changed on the card meanwhile", () => {
    const both = move(move(loaded, 1, "Status/Review"), 2, "done")
    const assigned = replaceCard(both, "acme/api#1", (each) => ({
      ...each,
      assignees: [{ login: "grace", avatarUrl: "" }],
    }))
    const reverted = revertMove(assigned, original(1))
    expect(find(reverted, 1)).toEqual({
      ...original(1),
      assignees: [{ login: "grace", avatarUrl: "" }],
    })
    expect(find(reverted, 2)).toEqual(find(both, 2))
  })

  it("leaves the card off when its column is now hidden, and off when it is gone", () => {
    const moved = move(loaded, 1, "Status/Review")
    const hidingTodo = applySavedBoard(moved, { ...loaded.board, hidden: ["todo"], version: 5 })
    expect(revertMove(hidingTodo, original(1)).cards.map((each) => each.number)).toEqual([3, 4])
    const gone = { ...moved, cards: moved.cards.filter((each) => each.number !== 1) }
    expect(revertMove(gone, original(1))).toEqual(gone)
  })
})
