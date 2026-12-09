import { describe, expect, it } from "vitest"
import {
  applyPlace,
  dropIndex,
  dropNeighbours,
  findPlanPreview,
  type PlannedPlace,
  placedPlan,
  planLists,
  planPreviewMiss,
  revertPlace,
} from "../src/client/plan/plan-view.ts"
import type { CardPlan, Plan, PlanItem } from "../src/shared/api.ts"

const planned = (rank: string, rest: Partial<CardPlan> = {}): CardPlan => ({
  rank,
  sprint: null,
  points: null,
  epic: null,
  ...rest,
})

const item = (number: number, plan: CardPlan | null, createdAt = "2026-10-01T08:00:00Z") =>
  ({
    key: `acme/api#${number}`,
    repo: "api",
    number,
    title: `Issue ${number}`,
    url: `https://forgejo.example/acme/api/issues/${number}`,
    state: "open",
    labels: [],
    assignees: [],
    milestone: null,
    author: { login: "ada", avatarUrl: "" },
    comments: 0,
    createdAt,
    updatedAt: "2026-11-01T08:00:00Z",
    closedAt: null,
    column: "todo",
    readOnlyReason: null,
    plan,
  }) satisfies PlanItem

const planOf = (items: ReadonlyArray<PlanItem>): Plan => ({
  org: "acme",
  board: {
    id: "default",
    name: "Board",
    repos: ["api"],
    unreadableRepos: 0,
    columns: ["todo", "done"],
    hidden: [],
    version: 1,
  },
  viewerCanArrange: true,
  columns: [
    { _tag: "Todo", key: "todo", title: "Todo" },
    { _tag: "Done", key: "done", title: "Done" },
  ],
  sprints: [],
  items,
  unlisted: {},
  failedRepos: [],
})

const keys = (items: ReadonlyArray<{ readonly key: string }>) => items.map((each) => each.key)
const numbers = (items: ReadonlyArray<{ readonly number: number }>) =>
  items.map((each) => each.number)

/** The backlog in plan order, as the page shows it. */
const backlogOf = (plan: Plan) => numbers(planLists(plan).backlog)

const rankOf = (plan: Plan, number: number) =>
  plan.items.find((each) => each.number === number)?.plan?.rank

// Backlog A (#1), B (#2), C (#3); #4 sits in another board's sprint; #5 and #6 are New.
const backlog = planOf([
  item(2, planned("a2")),
  item(5, null, "2026-10-03T08:00:00Z"),
  item(1, planned("a1")),
  item(4, planned("a15", { sprint: 7 })),
  item(3, planned("a3", { points: 5 })),
  item(6, null, "2026-10-05T08:00:00Z"),
])

const place = (key: number, afterKey: number | null, beforeKey: number | null): PlannedPlace => ({
  key: `acme/api#${key}`,
  afterKey: afterKey === null ? null : `acme/api#${afterKey}`,
  beforeKey: beforeKey === null ? null : `acme/api#${beforeKey}`,
})

describe("planLists", () => {
  it("lists the backlog in plan order and New newest first, leaving out issues in a sprint", () => {
    const lists = planLists(backlog)
    expect(numbers(lists.backlog)).toEqual([1, 2, 3])
    expect(numbers(lists.fresh)).toEqual([6, 5])
  })

  it("orders equal ranks by key and issues created at once by key", () => {
    const lists = planLists(
      planOf([
        item(9, planned("a1")),
        item(8, planned("a1")),
        item(12, null, "2026-10-01T08:00:00Z"),
        item(11, null, "2026-10-01T08:00:00Z"),
      ]),
    )
    expect(numbers(lists.backlog)).toEqual([8, 9])
    expect(numbers(lists.fresh)).toEqual([11, 12])
  })
})

describe("dropIndex and dropNeighbours", () => {
  const list = [item(1, null), item(2, null), item(3, null), item(4, null)]

  it("names the issues shown above and below the drop, without the dragged one", () => {
    expect(dropNeighbours(list, "acme/api#9", 0)).toEqual({
      afterKey: null,
      beforeKey: "acme/api#1",
    })
    expect(dropNeighbours(list, "acme/api#9", 2)).toEqual({
      afterKey: "acme/api#2",
      beforeKey: "acme/api#3",
    })
    expect(dropNeighbours(list, "acme/api#9", 4)).toEqual({
      afterKey: "acme/api#4",
      beforeKey: null,
    })
    expect(dropNeighbours(list, "acme/api#2", 1)).toEqual({
      afterKey: "acme/api#1",
      beforeKey: "acme/api#3",
    })
    expect(dropNeighbours([], "acme/api#9", 0)).toEqual({ afterKey: null, beforeKey: null })
  })

  it("puts a dragged issue in the place of the one it is over, as a sortable list shows it", () => {
    const shown = keys(list)
    // #1 dropped on #3 lands where #3 was, between #3 and #4.
    const down = dropIndex(shown, "acme/api#1", "acme/api#3")
    expect(dropNeighbours(list, "acme/api#1", down)).toEqual({
      afterKey: "acme/api#3",
      beforeKey: "acme/api#4",
    })
    // #4 dropped on #2 lands where #2 was, between #1 and #2.
    const up = dropIndex(shown, "acme/api#4", "acme/api#2")
    expect(dropNeighbours(list, "acme/api#4", up)).toEqual({
      afterKey: "acme/api#1",
      beforeKey: "acme/api#2",
    })
  })

  it("keeps the place shown on a drop on the list, and the end for an issue it does not show", () => {
    expect(dropIndex(keys(list), "acme/api#3", null)).toBe(2)
    expect(dropIndex(keys(list), "acme/api#9", null)).toBe(4)
    expect(dropIndex(keys(list), "acme/api#9", "acme/api#2")).toBe(1)
  })
})

describe("applyPlace", () => {
  it("ranks a New issue between its neighbours, as the server will", () => {
    const placed = applyPlace(backlog, place(5, 1, 2))
    expect(backlogOf(placed)).toEqual([1, 5, 2, 3])
    expect(planLists(placed).fresh.map((each) => each.number)).toEqual([6])
    const rank = rankOf(placed, 5) ?? ""
    expect(rank > "a1" && rank < "a15").toBe(true)
    expect(placed.items.find((each) => each.number === 5)?.plan).toEqual({
      rank,
      sprint: null,
      points: null,
      epic: null,
    })
  })

  it("ranks after the issue above and before the next rank in the organization, a sprint's too", () => {
    const placed = applyPlace(backlog, place(3, 1, 2))
    const rank = rankOf(placed, 3) ?? ""
    expect(backlogOf(placed)).toEqual([1, 3, 2])
    expect(rank > "a1" && rank < "a15").toBe(true)
    expect(placed.items.find((each) => each.number === 3)?.plan?.points).toBe(5)
  })

  it("ranks at the top directly before the issue below", () => {
    const placed = applyPlace(backlog, place(6, null, 1))
    expect(backlogOf(placed)).toEqual([6, 1, 2, 3])
    expect((rankOf(placed, 6) ?? "") < "a1").toBe(true)
  })

  it("ranks a New issue after every other without neighbours, and keeps a planned one's rank", () => {
    const placed = applyPlace(backlog, place(6, null, null))
    expect(backlogOf(placed)).toEqual([1, 2, 3, 6])
    expect(applyPlace(backlog, place(2, null, null))).toEqual(backlog)
  })

  it("ranks after the last issue of the backlog when the drop has no issue below", () => {
    const placed = applyPlace(backlog, place(1, 3, null))
    expect(backlogOf(placed)).toEqual([2, 3, 1])
  })

  it("changes nothing when the server would refuse the placement", () => {
    // A neighbour that is New, or in a sprint, is not in the backlog.
    expect(applyPlace(backlog, place(5, 6, null))).toBe(backlog)
    expect(applyPlace(backlog, place(5, 4, null))).toBe(backlog)
    // `beforeKey` sorts before `afterKey`.
    expect(applyPlace(backlog, place(5, 3, 1))).toBe(backlog)
    // An issue the plan does not list.
    expect(applyPlace(backlog, place(42, 1, 2))).toBe(backlog)
  })

  it("changes nothing beside a neighbour that shares its rank, as no rank fits between them", () => {
    const tied = planOf([
      item(1, planned("a1")),
      item(2, planned("a1")),
      item(3, planned("a3")),
      item(5, null),
    ])
    expect(applyPlace(tied, place(5, 1, 2))).toBe(tied)
    expect(applyPlace(tied, place(5, 1, null))).toBe(tied)
  })
})

describe("revertPlace and placedPlan", () => {
  it("puts the issue back where it was after a failed placement", () => {
    const before = backlog.items.find((each) => each.number === 5)
    if (before === undefined) throw new Error("no #5")
    const placed = applyPlace(backlog, place(5, 1, 2))
    expect(revertPlace(placed, before)).toEqual(backlog)
  })

  it("keeps what else changed meanwhile, and leaves out an issue the plan no longer lists", () => {
    const before = backlog.items.find((each) => each.number === 1)
    if (before === undefined) throw new Error("no #1")
    const placed = applyPlace(backlog, place(1, 3, null))
    const reloaded = {
      ...placed,
      items: placed.items
        .filter((each) => each.number !== 6)
        .map((each) => (each.number === 2 ? { ...each, title: "Renamed" } : each)),
    }
    const reverted = revertPlace(reloaded, before)
    expect(backlogOf(reverted)).toEqual([1, 2, 3])
    expect(reverted.items.find((each) => each.number === 2)?.title).toBe("Renamed")
    expect(reverted.items.some((each) => each.number === 6)).toBe(false)
    const gone = revertPlace({ ...backlog, items: [] }, before)
    expect(gone.items).toEqual([])
  })

  it("replaces the optimistic rank with the server's", () => {
    const placed = applyPlace(backlog, place(5, 1, 2))
    const answered = placedPlan(placed, { key: "acme/api#5", plan: planned("a1Gz4BC2") })
    expect(rankOf(answered, 5)).toBe("a1Gz4BC2")
    expect(backlogOf(answered)).toEqual([1, 5, 2, 3])
  })
})

describe("findPlanPreview and planPreviewMiss", () => {
  it("finds an issue in its list whatever the case, with its place", () => {
    const lists = planLists(backlog)
    expect(findPlanPreview("acme", lists, "ACME/Api#2")).toMatchObject({
      issue: { key: "acme/api#2", owner: "acme", repo: "api", number: 2, kind: "issue" },
      list: "backlog",
      index: 1,
      count: 3,
    })
    expect(findPlanPreview("acme", lists, "acme/api#5")).toMatchObject({
      list: "fresh",
      index: 1,
      count: 2,
    })
    // An issue in another board's sprint is in neither list.
    expect(findPlanPreview("acme", lists, "acme/api#4")).toBeUndefined()
  })

  it("closes a preview the plan does not list, unless a repository failed to load", () => {
    expect(planPreviewMiss(backlog, "acme/api#77")).toEqual({
      title: "acme/api#77 is not in this plan",
      detail: "It may be closed, a pull request, or in a repository the board does not show.",
    })
    expect(
      planPreviewMiss({ ...backlog, failedRepos: [{ repo: "api", message: "down" }] }, "x"),
    ).toBeNull()
  })
})
