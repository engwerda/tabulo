import { describe, expect, it } from "vitest"
import {
  type CardMove,
  neighboursAfterDrop,
  plannedMove,
  previewKeys,
  undoMove,
} from "../src/client/board/board-view.ts"
import type { BoardCard } from "../src/shared/api.ts"

describe("dragging a card between columns", () => {
  it("shows the dragged card in the column it is over, and nowhere else", () => {
    const preview = { key: "a", column: "review", index: 1 }
    expect(previewKeys(["x", "y", "z"], "review", preview)).toEqual(["x", "a", "y", "z"])
    expect(previewKeys(["a", "b"], "todo", preview)).toEqual(["b"])
    expect(previewKeys(["a", "b"], "todo", null)).toEqual(["a", "b"])
  })

  it("drops a card where the gap is when it lands on empty column space", () => {
    expect(neighboursAfterDrop(["x", "a", "y"], "a", null)).toEqual({
      afterKey: "x",
      beforeKey: "y",
    })
  })

  it("lets the card take the place of the card it is over, in either direction", () => {
    expect(neighboursAfterDrop(["a", "b", "c", "d"], "a", "c")).toEqual({
      afterKey: "c",
      beforeKey: "d",
    })
    expect(neighboursAfterDrop(["a", "b", "c", "d"], "d", "b")).toEqual({
      afterKey: "a",
      beforeKey: "b",
    })
  })

  it("puts a card that the column does not show yet at the end", () => {
    expect(neighboursAfterDrop(["x", "y"], "a", null)).toEqual({ afterKey: "y", beforeKey: null })
    expect(neighboursAfterDrop([], "a", null)).toEqual({ afterKey: null, beforeKey: null })
  })
})

const card = (key: string, column: string, rank: string | null): BoardCard => ({
  key,
  repo: "api",
  number: 1,
  title: key,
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
  column,
  plan: rank === null ? null : { rank, sprint: null, points: null, epic: null },
  readOnlyReason: null,
})

// Todo shows planned a and b, then x and y without a plan; Review shows only z without a plan.
const cards = [
  card("a", "todo", "a0"),
  card("b", "todo", "a1"),
  card("x", "todo", null),
  card("y", "todo", null),
  card("z", "review", null),
]

const drop = (key: string, toColumn: string, afterKey: string | null, beforeKey: string | null) =>
  ({ key, toColumn, afterKey, beforeKey }) satisfies CardMove

describe("the neighbours a card drop names", () => {
  it("names the planned cards around a drop between them", () => {
    expect(plannedMove(cards, drop("z", "todo", "a", "b"))).toEqual(drop("z", "todo", "a", "b"))
    expect(plannedMove(cards, drop("z", "todo", null, "a"))).toEqual(drop("z", "todo", null, "a"))
  })

  it("names no card below the drop when the card below has no plan", () => {
    expect(plannedMove(cards, drop("z", "todo", "b", "x"))).toEqual(drop("z", "todo", "b", null))
  })

  it("lands a drop among the cards without a plan after the column's last planned card", () => {
    expect(plannedMove(cards, drop("z", "todo", "x", "y"))).toEqual(drop("z", "todo", "b", null))
    expect(plannedMove(cards, drop("z", "todo", "y", null))).toEqual(drop("z", "todo", "b", null))
  })

  it("never names the dragged card as the column's last planned card", () => {
    expect(plannedMove(cards, drop("b", "todo", "x", "y"))).toEqual(drop("b", "todo", "a", null))
  })

  it("names no neighbour in a column without planned cards", () => {
    expect(plannedMove(cards, drop("a", "review", null, "z"))).toEqual(
      drop("a", "review", null, null),
    )
    expect(plannedMove(cards, drop("a", "review", "z", null))).toEqual(
      drop("a", "review", null, null),
    )
  })
})

describe("the move Undo makes", () => {
  it("puts a planned card back at its rank in its column", () => {
    const [a] = cards
    if (a === undefined) throw new Error("no card a")
    expect(undoMove(cards, { ...a, column: "review" })).toEqual({
      ...drop("a", "review", null, null),
      rank: "a0",
    })
  })

  it("puts a card without a plan directly after its column's last planned card", () => {
    const y = cards.find((each) => each.key === "y")
    if (y === undefined) throw new Error("no card y")
    expect(undoMove(cards, y)).toEqual(drop("y", "todo", "b", null))
  })
})
