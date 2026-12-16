import { describe, expect, it } from "vitest"
import {
  type CardDrop,
  type CardMove,
  cardLanding,
  columnCards,
  columnItems,
  composerRepo,
  dragLandings,
  landingSlot,
  moveNeighbours,
  neighboursAfterDrop,
  plannedMove,
  previewKeys,
  type ShownCard,
  sameLanding,
} from "../src/client/board/board-view.ts"
import { undoMove } from "../src/client/board/writes.ts"
import type { BoardCard } from "../src/shared/api.ts"
import { rankBetween } from "../src/shared/card-order.ts"
import { testRepoId } from "./fixtures.ts"

describe("dragging a card between columns", () => {
  it("shows the dragged card in the column it is over, and nowhere else", () => {
    const preview = { key: "a", column: "review", index: 1 }
    expect(previewKeys(["x", "y", "z"], "review", preview)).toEqual(["x", "a", "y", "z"])
    expect(previewKeys(["a", "b"], "todo", preview)).toEqual(["b"])
    expect(previewKeys(["a", "b"], "todo", null)).toEqual(["a", "b"])
  })

  it("drops a card where the gap is when it lands on empty column space", () => {
    expect(neighboursAfterDrop(["x", "a", "y"], "a")(null)).toEqual({
      afterKey: "x",
      beforeKey: "y",
    })
  })

  it("lets the card take the place of the card it is over, in either direction", () => {
    expect(neighboursAfterDrop(["a", "b", "c", "d"], "a")("c")).toEqual({
      afterKey: "c",
      beforeKey: "d",
    })
    expect(neighboursAfterDrop(["a", "b", "c", "d"], "d")("b")).toEqual({
      afterKey: "a",
      beforeKey: "b",
    })
  })

  it("puts a card that the column does not show yet at the end", () => {
    expect(neighboursAfterDrop(["x", "y"], "a")(null)).toEqual({ afterKey: "y", beforeKey: null })
    expect(neighboursAfterDrop([], "a")(null)).toEqual({ afterKey: null, beforeKey: null })
  })
})

const card = (key: string, column: string, rank: string | null): BoardCard => ({
  key,
  repo: "api",
  repoId: testRepoId("api"),
  number: 1,
  title: key,
  url: "",
  state: "open",
  labels:
    column === "todo" || column === "done"
      ? []
      : [{ id: 1, name: column, color: "#5319e7", exclusive: true, org: true, column: true }],
  assignees: [],
  milestone: null,
  author: { login: "ada", avatarUrl: "" },
  comments: 0,
  createdAt: "2026-10-01T00:00:00Z",
  updatedAt: "2026-11-01T00:00:00Z",
  closedAt: null,
  column,
  plan:
    rank === null
      ? null
      : { rank, sprint: null, points: null, epic: null, listChanges: 0, revision: 1 },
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
  ({ key, toColumn, afterKey, beforeKey }) satisfies CardDrop

const planned = (key: string) => cards.some((each) => each.key === key && each.plan !== null)

const between = (
  key: string,
  toColumn: string,
  afterKey: string | null,
  beforeKey: string | null,
) => ({ key, toColumn, target: { _tag: "Between", afterKey, beforeKey } }) satisfies CardMove

/** A move after the column's last planned card, which it names when it is sent. */
const afterPlanned = (key: string, toColumn: string) =>
  ({ key, toColumn, target: { _tag: "End", end: "bottom" } }) satisfies CardMove

describe("the neighbours a card drop names", () => {
  it("names the planned cards around a drop between them", () => {
    expect(plannedMove(planned, drop("z", "todo", "a", "b"))).toEqual(
      between("z", "todo", "a", "b"),
    )
    expect(plannedMove(planned, drop("z", "todo", null, "a"))).toEqual(
      between("z", "todo", null, "a"),
    )
  })

  it("names no card below the drop when the card below has no plan", () => {
    expect(plannedMove(planned, drop("z", "todo", "b", "x"))).toEqual(
      between("z", "todo", "b", null),
    )
  })

  it("lands a drop among the cards without a plan at the bottom of the column's planned cards", () => {
    const move = plannedMove(planned, drop("z", "todo", "x", "y"))
    expect(move).toEqual(afterPlanned("z", "todo"))
    expect(plannedMove(planned, drop("z", "todo", "y", null))).toEqual(afterPlanned("z", "todo"))
    // The board shows it below the last planned card until the server answers.
    expect(moveNeighbours(cards, move)).toEqual({
      after: { key: "b", rank: "a1" },
      before: null,
      at: null,
    })
  })

  it("never shows the dragged card as the column's last planned card", () => {
    const move = plannedMove(planned, drop("b", "todo", "x", "y"))
    expect(move).toEqual(afterPlanned("b", "todo"))
    expect(moveNeighbours(cards, move)?.after?.key).toBe("a")
  })

  it("sends a drop at the top of a column with no planned card to the top, as the member saw it", () => {
    // Round 15: the member saw and heard the top, and the move named the bottom.
    expect(plannedMove(planned, drop("a", "review", null, "z"))).toEqual({
      key: "a",
      toColumn: "review",
      target: { _tag: "End", end: "top" },
    })
    expect(plannedMove(planned, drop("a", "review", null, null))).toMatchObject({
      target: { _tag: "End", end: "top" },
    })
    const below = plannedMove(planned, drop("a", "review", "z", null))
    expect(below).toEqual(afterPlanned("a", "review"))
    expect(moveNeighbours(cards, below)).toEqual({ after: null, before: null, at: null })
  })
})

const anyCard = () => true
const land = (
  key: string,
  toColumn: string,
  afterKey: string | null,
  beforeKey: string | null,
  visible: (card: ShownCard) => boolean = anyCard,
  list: ReadonlyArray<BoardCard> = cards,
) => cardLanding(list, visible, drop(key, toColumn, afterKey, beforeKey))

describe("where a dropped card lands", () => {
  it("snaps a drop among the cards without a plan to directly after the column's last planned card", () => {
    expect(land("z", "todo", "x", "y")).toEqual({
      move: afterPlanned("z", "todo"),
      index: 2,
      above: "b",
    })
  })

  it("leaves the column's last planned card where it is when it is dropped among the cards without a plan", () => {
    expect(land("b", "todo", "x", "y")).toEqual({ move: null, index: 1, above: "a" })
    expect(land("b", "todo", "y", null)).toEqual({ move: null, index: 1, above: "a" })
  })

  it("moves an earlier planned card dropped there to directly after the last planned card", () => {
    expect(land("a", "todo", "x", "y")).toEqual({
      move: afterPlanned("a", "todo"),
      index: 1,
      above: "b",
    })
  })

  it("leaves a card dropped in its own place where it is", () => {
    expect(land("a", "todo", null, "b").move).toBeNull()
    expect(land("x", "todo", "b", "y").move).toBeNull()
    expect(land("y", "todo", "x", null).move).toBeNull()
  })

  it("plans a card without a plan dropped elsewhere among them, directly after the last planned card", () => {
    expect(land("y", "todo", "b", "x")).toEqual({
      move: between("y", "todo", "b", null),
      index: 2,
      above: "b",
    })
    expect(land("x", "todo", "y", null)).toEqual({
      move: afterPlanned("x", "todo"),
      index: 2,
      above: "b",
    })
  })

  it("judges a planned card's place by every planned card, also those the filters hide", () => {
    const hidingA = (each: ShownCard) => each.key !== "a"
    // b already follows a, which the filters hide, so nothing moves.
    expect(land("b", "todo", "y", null, hidingA)).toEqual({ move: null, index: 0, above: null })
    const hidingB = (each: ShownCard) => each.key !== "b"
    // a goes after b, which the filters hide, so it shows where it was.
    expect(land("a", "todo", "y", null, hidingB)).toEqual({
      move: afterPlanned("a", "todo"),
      index: 0,
      above: null,
    })
  })

  it("lands a card in an empty column or one without planned cards at its top", () => {
    expect(land("a", "review", "z", null)).toEqual({
      move: afterPlanned("a", "review"),
      index: 0,
      above: null,
    })
    expect(land("x", "done", null, null)).toEqual({
      move: { key: "x", toColumn: "done", target: { _tag: "End", end: "top" } },
      index: 0,
      above: null,
    })
  })

  it("shows the pointer's place for a move the server will refuse, as with tied ranks", () => {
    const tied = [card("a", "todo", "a0"), card("b", "todo", "a0"), card("z", "review", null)]
    expect(land("z", "todo", "a", "b", anyCard, tied)).toEqual({
      move: between("z", "todo", "a", "b"),
      index: 1,
      above: "a",
    })
  })
})

const arrayMove = (items: ReadonlyArray<string>, from: number, to: number) => {
  const moved = items.filter((_, index) => index !== from)
  return [...moved.slice(0, to), items[from] ?? "", ...moved.slice(to)]
}

describe("where a dragged card lands over each place of a long column", () => {
  // Planned cards, one sharing a rank, cards without a plan, a card in Review, and a filter.
  const ranks = Array.from({ length: 40 }).reduce<Array<string>>(
    (made) => [...made, rankBetween(made.at(-1) ?? null, null, "V") ?? ""],
    [],
  )
  const long = [
    ...ranks.map((rank, index) => card(`p${index}`, "todo", rank)),
    card("tie", "todo", ranks[5] ?? ""),
    ...Array.from({ length: 30 }, (_, index) => ({
      ...card(`n${index}`, "todo", null),
      createdAt: `2026-10-${String(1 + (index % 28)).padStart(2, "0")}T00:00:00Z`,
    })),
    card("r", "review", null),
  ]
  const visible = (each: ShownCard) => !each.key.endsWith("3")
  const shown = columnCards(long, "todo")
    .filter(visible)
    .map((each) => each.key)

  it.each([
    ["a planned card", "p7", shown],
    ["a card without a plan", "n9", shown],
    ["a card from another column", "r", [...shown.slice(0, 12), "r", ...shown.slice(12)]],
  ])(
    "answers for %s as a drop at each place does, however often and in whatever order it is asked",
    (_, key, keys) => {
      const landings = dragLandings(long, visible, key, "todo", keys)
      const places = [null, ...keys, ...[...keys].reverse(), "divider:todo"]

      for (const over of places) {
        const drop = { key, toColumn: "todo", ...neighboursAfterDrop(keys, key)(over) }
        expect(landings(over)).toEqual(cardLanding(long, visible, drop))
      }
    },
  )
})

describe("the divider above a column's cards without a plan", () => {
  it("sits above the first card without a plan when a planned card is above it", () => {
    expect(columnItems("todo", ["a", "b", "x", "y"], planned, null)).toEqual([
      "a",
      "b",
      "divider:todo",
      "x",
      "y",
    ])
  })

  it("stays out of a column with only one kind of card", () => {
    expect(columnItems("todo", ["a", "b"], planned, null)).toEqual(["a", "b"])
    expect(columnItems("review", ["x", "z"], planned, null)).toEqual(["x", "z"])
  })

  it("counts a card dragged into the column as planned, and one dragged in its own as it is", () => {
    const fromReview = { key: "z", from: "review" }
    expect(columnItems("todo", ["a", "z", "x"], planned, fromReview)).toEqual([
      "a",
      "z",
      "divider:todo",
      "x",
    ])
    expect(columnItems("todo", ["a", "x", "y"], planned, { key: "x", from: "todo" })).toEqual([
      "a",
      "divider:todo",
      "x",
      "y",
    ])
  })

  it("moves along with the gap, so the dragged card shows above it where it lands", () => {
    const items = columnItems("todo", ["a", "b", "x", "y"], planned, null)
    const show = (key: string, afterKey: string | null, beforeKey: string | null) =>
      arrayMove(
        items,
        items.indexOf(key),
        landingSlot(items, key, land(key, "todo", afterKey, beforeKey)),
      )
    expect(show("y", "b", "x")).toEqual(["a", "b", "y", "divider:todo", "x"])
    expect(show("x", "a", "b")).toEqual(["a", "x", "b", "divider:todo", "y"])
    expect(show("a", "x", "y")).toEqual(["b", "a", "divider:todo", "x", "y"])
    expect(show("b", "x", "y")).toEqual(items)
  })
})

describe("the places a keyboard move counts as one", () => {
  it("counts every place that puts a card directly after the column's last planned card", () => {
    const overB = land("a", "todo", "b", "x")
    expect(overB.move).toEqual(between("a", "todo", "b", null))
    expect(sameLanding(overB, land("a", "todo", "x", "y"))).toBe(true)
    expect(sameLanding(overB, land("a", "todo", "y", null))).toBe(true)
    expect(sameLanding(overB, land("a", "todo", null, "b"))).toBe(false)
  })

  it("tells a card that stays apart from one that joins the plan where it shows", () => {
    const stays = land("x", "todo", "b", "y")
    const joins = land("x", "todo", "y", null)
    expect(stays).toMatchObject({ move: null, index: 2 })
    expect(joins).toMatchObject({ move: afterPlanned("x", "todo"), index: 2 })
    expect(sameLanding(stays, joins)).toBe(false)
  })
})

describe("the move Undo makes from where the server says the card was", () => {
  it("puts a planned card back at its rank in its column", () => {
    expect(undoMove("a", { column: "review", rank: "a0" })).toEqual({
      key: "a",
      toColumn: "review",
      target: { _tag: "Rank", rank: "a0" },
    })
  })

  it("puts a card that had no plan at the bottom of its column's planned cards", () => {
    const undo = undoMove("y", { column: "todo", rank: null })
    expect(undo).toEqual({ key: "y", toColumn: "todo", target: { _tag: "End", end: "bottom" } })
    expect(moveNeighbours(cards, undo)?.after?.key).toBe("b")
  })
})

describe("the repository a new issue goes to", () => {
  const [api, web, mobile] = [
    { name: "api", repoId: 11 },
    { name: "web", repoId: 13 },
    { name: "mobile", repoId: 12 },
  ]
  const creatable = [api, web]

  it("is the member's choice on the page while the board takes it, and asks once it leaves", () => {
    expect(composerRepo(creatable, null, null)).toEqual(api)
    expect(composerRepo(creatable, null, web)).toEqual(web)
    expect(composerRepo(creatable, null, mobile)).toEqual(api)
    expect(composerRepo(creatable, web, api)).toEqual(web)
    // Round 15: a settings save took mobile off the board, and the next Add went to api.
    expect(composerRepo(creatable, mobile, mobile)).toBeUndefined()
  })

  it("asks once the board has its name under another id, or its id under another name", () => {
    // api was renamed legacy, and the repository 14 took its name.
    const taken = [{ name: "api", repoId: 14 }, web]
    const renamed = [{ name: "legacy", repoId: 11 }, web]

    for (const now of [taken, renamed]) {
      expect(composerRepo(now, api, null)).toBeUndefined()
      expect(composerRepo(now, null, api)).toBeUndefined()
    }
    expect(composerRepo(taken, null, null)).toEqual({ name: "api", repoId: 14 })
  })

  it("asks once the organization's listing renamed the remembered one the board still names so", () => {
    // Round 108: api was renamed legacy, which the board, still naming api, does not offer, and the
    // next Add after a reload went to web.
    const listed = [{ name: "legacy", repoId: 11 }, web]
    expect(composerRepo([web], null, api, listed)).toBeUndefined()
    // Remembered from a repository the board does not read: the first it offers.
    expect(composerRepo([web], null, mobile, [api, web, mobile])).toEqual(web)
  })

  it("asks when a listing read across a rename names the repository under two names", () => {
    // Round 109: api was renamed between the listing's pages, so it lists api and legacy, both
    // 11, and the composer held api by its old name.
    const listed = [api, { name: "legacy", repoId: 11 }, web]
    expect(composerRepo(creatable, api, null, listed)).toBeUndefined()
    expect(composerRepo(creatable, null, api, listed)).toBeUndefined()
    expect(composerRepo(creatable, null, null, listed)).toEqual(web)
    expect(composerRepo([api], null, null, listed)).toBeUndefined()
  })

  it("asks once another repository has its name in another case, and keeps it through a case rename", () => {
    // Api was renamed away, and the repository 14 took the name as api.
    const remembered = { name: "Api", repoId: 11 }
    const taken = [{ name: "api", repoId: 14 }]
    expect(composerRepo(taken, null, remembered)).toBeUndefined()
    expect(composerRepo(taken, remembered, null)).toBeUndefined()
    // Api was renamed api, and is still the repository 11.
    const recased = [{ name: "api", repoId: 11 }, web]
    expect(composerRepo(recased, null, remembered)).toEqual({ name: "api", repoId: 11 })
    expect(composerRepo(recased, remembered, null)).toEqual({ name: "api", repoId: 11 })
  })
})
