import { QueryClient } from "@tanstack/react-query"
import { describe, expect, it } from "vitest"
import { askedIn, failedRequestAs, heardWrite, RequestFailed } from "../src/client/api.ts"
import { keepNameOwners, sightsAhead } from "../src/client/board/board-sync.ts"
import { columnCards, unloadedColumns } from "../src/client/board/board-view.ts"
import {
  identityOf,
  type NameOwners,
  NO_NAME_CLAIMS,
  type OrgReads,
  project,
} from "../src/client/board/projection.ts"
import {
  type Ahead,
  type IssuePlacement,
  itemEstimate,
  madeCreate,
  madeEstimate,
  madeMove,
  madePlacement,
  madeSprint,
  NeighbourNotSaved,
  NOTHING_AHEAD,
  notSavedBeside,
  type OrgQueue,
  type OrgWrite,
  type PlaceWrite,
  placedAgain,
  planPlacement,
  refusal,
  type SprintClose,
  type SprintWrite,
  sentPlacement,
} from "../src/client/board/writes.ts"
import { refusalsOf } from "../src/client/issue/panel-issue.ts"
import {
  addedAs,
  addsAgain,
  COMMON_POINTS,
  closeFinishedNote,
  closePreview,
  closeUnfinishedNote,
  dayRange,
  daysLeft,
  daysLeftLabel,
  dropIndex,
  dropNeighbours,
  dropPlace,
  type EstimateNews,
  enteringIndex,
  enteringRow,
  estimateSaid,
  findPlanPreview,
  historyEmptyNote,
  historyNote,
  historyRefreshFailedNote,
  historyView,
  isNewSprint,
  listedForAnotherAdd,
  listName,
  localDay,
  moveEnd,
  newsAsRead,
  nextSprintDraft,
  type Placement,
  type PlanListId,
  type PlannedPlace,
  parsePoints,
  pickIssue,
  placedPlan,
  placeScope,
  planLists,
  planPreviewMiss,
  planSectionId,
  pointsChoice,
  pointsLabel,
  pointsProgress,
  pointsStep,
  resolvePlace,
  rolloverChoice,
  rolloverFallbackNote,
  rolloverMayOverflow,
  rowMoves,
  type ShownPlan,
  savedAsRead,
  settledAsRead,
  sprintClosedNotice,
  sprintDeletedNotice,
  sprintDraftErrors,
  sprintEndAsRead,
  sprintEndedNotice,
  sprintFailedNotice,
  sprintFullNote,
  sprintHints,
  sprintIssues,
  sprintListId,
  sprintProgress,
  startsLater,
  tabStop,
  unconfirmedAdd,
  unestimatedNote,
  velocity,
  withBoardCard,
} from "../src/client/plan/plan-view.ts"
import {
  type BacklogPlace,
  type Board,
  type BoardCard,
  type CardPlan,
  type IdentityKey,
  type InList,
  identityKey,
  MAX_SPRINT_HISTORY,
  MAX_SPRINT_ISSUES,
  type Plan,
  type PlanItem,
  PlanResult,
  type Sprint,
} from "../src/shared/api.ts"
import { rankBetween } from "../src/shared/card-order.ts"
import { testReadRepos, testRepoId } from "./fixtures.ts"
import { NO_WRITES } from "./org-queue.ts"

/** No sprint taken by another add of the member's (`settledAsRead`). */
const NONE: ReadonlySet<number> = new Set()

const planned = (rank: string, rest: Partial<CardPlan> = {}): CardPlan => ({
  rank,
  sprint: null,
  points: null,
  epic: null,
  listChanges: rest.sprint === undefined || rest.sprint === null ? 0 : 1,
  revision: 1,
  ...rest,
})

const item = (number: number, plan: CardPlan | null, createdAt = "2026-10-01T08:00:00Z") =>
  ({
    key: `acme/api#${number}`,
    repo: "api",
    repoId: testRepoId("api"),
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
    columnLabels: [],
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
  otherSprints: [],
  failedRepos: [],
  readRepos: testReadRepos(["api"]),
  closedSince: "2026-10-24T09:00:00.000Z",
  doneSince: "2026-10-24T09:00:00.000Z",
  sprintLimit: "2026-08-09T09:00:00.000Z",
})

const keys = (items: ReadonlyArray<{ readonly key: string }>) => items.map((each) => each.key)
const numbers = (items: ReadonlyArray<{ readonly number: number }>) =>
  items.map((each) => each.number)

/** The backlog in plan order, as the page shows it. */
const backlogOf = (plan: ShownPlan) => numbers(planLists(plan).backlog)

const rankOf = (plan: ShownPlan, number: number) =>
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

/** `plans` and what puts each issue where they show it, with `writes` on their way, in order. */
const queuedViews = (plans: ReadonlyMap<string, Plan>, writes: ReadonlyArray<PlaceWrite>) =>
  project(
    {
      boards: new Map(),
      plans: new Map([...plans].map(([id, plan]) => [id, { data: plan, readAt: 1 }] as const)),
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

/** `plans` as they show with `writes` on their way, in order. */
const queuedPlans = (plans: ReadonlyMap<string, Plan>, writes: ReadonlyArray<PlaceWrite>) =>
  queuedViews(plans, writes).plans

/**
 * A placement made on the plan of `board`, which shows `backlog` with the placements `ahead` on
 * their way. Only what the page shows it with and what it sends when its turn comes read the
 * issue as the member saw it, which this leaves New.
 */
const placeWrite = (
  board: string,
  placement: Placement,
  ahead: ReadonlyArray<PlaceWrite> = [],
): PlaceWrite =>
  madePlacement(
    {
      org: "acme",
      board,
      placement,
      shown: item(Number(placement.key.split("#")[1]), null),
      sprints: [],
      from: [{ sprint: null, listChanges: 0 }],
    },
    {
      ...NOTHING_AHEAD,
      writes: ahead,
      placedBy: queuedViews(new Map([[board, backlog]]), ahead).placedBy,
    },
  )

/** `plan` as it shows once the placement `drop`, made on it, is on its way. */
const applyPlace = (plan: Plan, drop: PlannedPlace) =>
  queuedPlans(new Map([[plan.board.id, plan]]), [
    placeWrite(plan.board.id, {
      key: drop.key,
      toSprint: null,
      target: { _tag: "Between", afterKey: drop.afterKey, beforeKey: drop.beforeKey },
    }),
  ]).get(plan.board.id) as Plan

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

describe("sprintIssues", () => {
  const sprint: Sprint = {
    id: 4,
    board: "default",
    name: "Sprint 4",
    startsOn: "2026-12-01",
    endsOn: "2026-12-14",
    state: "planned",
    version: 1,
    done: null,
  }
  const plan = { ...planOf([item(1, planned("a1", { sprint: 4 }))]), sprints: [sprint] }

  it("counts the issues the plan lists in the sprint and those it leaves out", () => {
    expect(sprintIssues(planLists({ ...plan, unlisted: { 4: 2 } }), 4)).toBe(3)
    expect(sprintIssues(planLists({ ...plan, items: [], unlisted: { 4: 0 } }), 4)).toBe(0)
  })

  it("cannot count them while the plan leaves the sprint's count out", () => {
    expect(planLists(plan).planned[0]?.unlisted).toBeNull()
    expect(sprintIssues(planLists(plan), 4)).toBeNull()
  })

  it("counts none of a sprint the page does not list", () => {
    expect(sprintIssues(planLists(plan), 5)).toBe(0)
    expect(sprintIssues(undefined, 4)).toBe(0)
  })

  it("says a sprint the page knows is full takes no issue until one leaves it, and no other does", () => {
    const listOf = (unlisted: Record<number, number>) => {
      const list = planLists({ ...plan, unlisted }).planned[0]
      if (list === undefined) throw new Error("the plan lists no sprint")
      return list
    }
    expect(sprintFullNote(listOf({ 4: 199 }))).toBe(
      "Sprint 4 is full: a sprint holds at most 200 issues, so an issue must leave it before another can join.",
    )
    expect(sprintFullNote(listOf({ 4: 198 }))).toBeUndefined()
    // The page cannot count the issues it leaves out.
    expect(sprintFullNote(listOf({}))).toBeUndefined()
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

describe("dropPlace", () => {
  const list = [item(1, null), item(2, null), item(3, null)]
  const placeAt = (index: number) => dropPlace(dropNeighbours(list, "acme/api#9", index))

  it("names the issues around a drop between two of them", () => {
    expect(placeAt(1)).toEqual({
      _tag: "Between",
      afterKey: "acme/api#1",
      beforeKey: "acme/api#2",
    })
  })

  it("sends a drop at the top or the bottom of the backlog as that end, which the server finds", () => {
    expect(placeAt(0)).toEqual({ _tag: "End", end: "top" })
    expect(placeAt(3)).toEqual({ _tag: "End", end: "bottom" })
    expect(dropPlace(dropNeighbours([], "acme/api#9", 0))).toEqual({ _tag: "End", end: "bottom" })
  })
})

describe("tabStop", () => {
  it("stops at the row focused last, or at the first while the list no longer shows it", () => {
    const list = ["acme/api#1", "acme/api#2", "acme/api#3"]
    expect(tabStop(list, "acme/api#3")).toBe("acme/api#3")
    expect(tabStop(list, null)).toBe("acme/api#1")
    expect(tabStop(list, "acme/api#9")).toBe("acme/api#1")
    expect(tabStop([], "acme/api#9")).toBeUndefined()
  })
})

describe("enteringIndex and enteringRow", () => {
  // Backlog rows 40 high from 100: middles at 120, 160, 200.
  const rows = [0, 1, 2].map((index) => ({ top: 100 + index * 40, height: 40 }))
  const row = (top: number) => ({ top, height: 52 })

  it("puts a New issue on the side of the row it is over that its own row is on", () => {
    expect(enteringIndex(row(130), { top: 100, height: 40 }, 0)).toBe(1)
    expect(enteringIndex(row(110), { top: 100, height: 40 }, 0)).toBe(0)
    expect(enteringIndex(row(400), { top: 180, height: 40 }, 2)).toBe(3)
  })

  it("moves a New issue by keyboard into the backlog beside where its row was", () => {
    // Beside the first row, between the second and third, and below the last.
    expect(enteringRow(rows, row(100))).toBe(0)
    expect(enteringRow(rows, row(170))).toBe(2)
    expect(enteringRow(rows, row(400))).toBe(3)
    expect(enteringRow([], row(100))).toBe(0)
  })
})

describe("a placement on its way", () => {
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
      listChanges: 0,
      revision: 1,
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
    const kept = applyPlace(backlog, place(2, null, null))
    expect(backlogOf(kept)).toEqual(backlogOf(backlog))
    expect(rankOf(kept, 2)).toBe(rankOf(backlog, 2))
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
    // The issue above shares its rank with the next plan of the organization.
    const tied = planOf([...backlog.items, item(7, planned("a1"), "2026-10-02T08:00:00Z")])
    expect(applyPlace(tied, place(5, 1, null))).toBe(tied)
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

describe("placedPlan", () => {
  it("replaces the optimistic rank with the server's", () => {
    const placed = applyPlace(backlog, place(5, 1, 2))
    const answered = placedPlan(placed, { key: "acme/api#5", plan: planned("a1Gz4BC2") })
    expect(rankOf(answered, 5)).toBe("a1Gz4BC2")
    expect(backlogOf(answered)).toEqual([1, 5, 2, 3])
  })
})

describe("withBoardCard", () => {
  const top = (number: number): Placement => ({
    key: `acme/api#${number}`,
    toSprint: null,
    target: { _tag: "End", end: "top" },
  })

  it("shows a placement queued behind a board move among the order the move stored", () => {
    // A move on the board put #3 first; Move to top on #2 waited behind it.
    const moved = withBoardCard(backlog, item(3, planned("a0V", { points: 5 })))
    expect(backlogOf(moved)).toEqual([3, 1, 2])
    expect(resolvePlace(moved, top(2))).toMatchObject({ afterKey: null, beforeKey: "acme/api#3" })
  })

  it("lists a new issue of the board's repositories, and drops an issue a move closed", () => {
    const created = withBoardCard(backlog, item(7, planned("a0V")))
    expect(backlogOf(created)).toEqual([7, 1, 2, 3])
    const elsewhere = withBoardCard(backlog, { ...item(7, planned("a0V")), repo: "web" })
    expect(elsewhere).toBe(backlog)
    const closed = withBoardCard(backlog, { ...item(1, planned("a1")), state: "closed" })
    expect(backlogOf(closed)).toEqual([2, 3])
  })
})

describe("queuedPlans and resolvePlace", () => {
  const atEnd = (key: number, end: "top" | "bottom"): Placement => ({
    key: `acme/api#${key}`,
    toSprint: null,
    target: { _tag: "End", end },
  })
  const between = (key: number, afterKey: number | null, beforeKey: number | null): Placement => {
    const { afterKey: after, beforeKey: before } = place(key, afterKey, beforeKey)
    return {
      key: `acme/api#${key}`,
      toSprint: null,
      target: { _tag: "Between", afterKey: after, beforeKey: before },
    }
  }
  /** What the server answers once it stores `placement` in `plan`. */
  const store = (plan: Plan, placement: Placement, rank: string) => {
    if (resolvePlace(plan, placement) === undefined) throw new Error("the server answers 409")
    return placedPlan(plan, { key: placement.key, plan: planned(rank) })
  }
  /** The neighbours `plan` shows the placement between. */
  const neighbours = (plan: Plan, placement: Placement) => {
    const place = resolvePlace(plan, placement)
    return place && { afterKey: place.afterKey, beforeKey: place.beforeKey }
  }
  /** `plan` as the page shows it with `placements`, all made on its board, on their way. */
  const queuedPlan = (plan: Plan, placements: ReadonlyArray<Placement>) => {
    const writes: Array<PlaceWrite> = []
    for (const placement of placements) writes.push(placeWrite("default", placement, [...writes]))
    return queuedPlans(new Map([["default", plan]]), writes).get("default") as Plan
  }

  it("shows a later move of an issue over an earlier one still saving, and last once both are stored", () => {
    // #2 goes to the top, then to the bottom, while the first save is slow.
    const first = atEnd(2, "top")
    const second = atEnd(2, "bottom")
    expect(backlogOf(queuedPlan(backlog, [first]))).toEqual([2, 1, 3])
    expect(backlogOf(queuedPlan(backlog, [first, second]))).toEqual([1, 3, 2])
    // The first answer comes; the second, still queued, keeps the issue at the bottom.
    const stored = store(backlog, first, "a0V")
    expect(backlogOf(stored)).toEqual([2, 1, 3])
    expect(backlogOf(queuedPlan(stored, [second]))).toEqual([1, 3, 2])
    // Then the second goes, below the issues the first left.
    expect(neighbours(stored, second)).toEqual({ afterKey: "acme/api#3", beforeKey: null })
    expect(backlogOf(store(stored, second, "a4V"))).toEqual([1, 3, 2])
  })

  it("shows a placement that names an issue the one before it adds, also once that one is stored", () => {
    const empty = planOf([
      item(5, null, "2026-10-03T08:00:00Z"),
      item(6, null, "2026-10-05T08:00:00Z"),
    ])
    // Triage: #5, then #6, to the bottom of an empty backlog, by menu and by drag.
    const first = atEnd(5, "bottom")
    for (const second of [atEnd(6, "bottom"), between(6, 5, null)]) {
      expect(backlogOf(queuedPlan(empty, [first, second]))).toEqual([5, 6])
      const stored = store(empty, first, "a0V")
      expect(neighbours(stored, second)).toEqual({ afterKey: "acme/api#5", beforeKey: null })
      expect(backlogOf(store(stored, second, "a1V"))).toEqual([5, 6])
    }
    // Without #5's placement, a drop after #5 names an issue the plan does not plan.
    expect(resolvePlace(empty, between(6, 5, null))).toBeUndefined()
  })

  it("puts a failed placement back, keeps an end, and drops a later drop that named its issue", () => {
    // #5 is added after #3; then #6 is dropped after #5, and #1 moved to the bottom.
    const failed = between(5, 3, null)
    const dropped = between(6, 5, null)
    const moved = atEnd(1, "bottom")
    expect(backlogOf(queuedPlan(backlog, [failed, dropped, moved]))).toEqual([2, 3, 5, 6, 1])
    // #5 fails: it goes back to New, #6 with it, and #1 still goes to the bottom.
    const shown = queuedPlan(backlog, [dropped, moved])
    expect(backlogOf(shown)).toEqual([2, 3, 1])
    expect(numbers(planLists(shown).fresh)).toEqual([6, 5])
    expect(resolvePlace(backlog, dropped)).toBeUndefined()
    expect(neighbours(backlog, moved)).toEqual({ afterKey: "acme/api#3", beforeKey: null })
  })

  it("leaves a failed placement's notice to a later placement of the same issue on its way", () => {
    // #2 goes to the top while the first save is slow, then to the bottom; the first fails.
    const first = placeWrite("default", atEnd(2, "top"))
    const second = placeWrite("default", atEnd(2, "bottom"), [first])
    const other = placeWrite("default", atEnd(3, "top"), [first])
    expect(placedAgain(first, [first, second])).toBe(true)
    expect(placedAgain(first, [first, other])).toBe(false)
    expect(placedAgain(second, [second])).toBe(false)
  })

  it("names the neighbour whose placement before it was not saved as why a drop did not move", () => {
    const failed = placeWrite("default", between(5, 3, null))
    const other = placeWrite("default", between(1, 3, null))
    const dropped = placeWrite("default", between(6, 5, null), [failed, other])
    const failing = (...writes: ReadonlyArray<OrgWrite>) => ({
      ...NO_WRITES,
      failed: new Map(writes.map((write) => [write, new Error("Forgejo answered 500")] as const)),
    })
    const beside = (write: PlaceWrite, failed: ReadonlyArray<OrgWrite>) =>
      (refusal(write, failing(...failed)) as NeighbourNotSaved | undefined)?.neighbour
    expect(beside(dropped, [failed])).toBe(failed)
    // A drop after #6, which in turn did not move, names #6.
    const after = placeWrite("default", between(2, 6, null), [failed, other, dropped])
    expect(beside(after, [failed, dropped])).toBe(dropped)
    expect(beside(dropped, [other])).toBeUndefined()
    // An end goes as an end, which the server finds, so no failure before it refuses it.
    const end = placeWrite("default", atEnd(6, "bottom"), [failed])
    expect(beside(end, [failed])).toBeUndefined()
  })

  it("says whether the neighbour's write that a drop rests on was refused or may have been saved", () => {
    const first = placeWrite("default", between(5, 3, null))
    const dropped = placeWrite("default", between(6, 5, null), [first])
    const outcome = (error: Error) =>
      (
        refusal(dropped, { ...NO_WRITES, failed: new Map([[first as OrgWrite, error]]) }) as
          | NeighbourNotSaved
          | undefined
      )?.outcome

    expect(outcome(new RequestFailed("Forgejo did not allow this", 403, "forbidden"))).toBe(
      "failed",
    )
    expect(outcome(new RequestFailed("Upstream response lost", 502, undefined))).toBe("unconfirmed")
    expect(outcome(new TypeError("Failed to fetch"))).toBe("unconfirmed")
    // A neighbour's write that was itself not sent was not saved.
    expect(outcome(new NeighbourNotSaved(first, "unconfirmed"))).toBe("failed")
    const unconfirmed = new NeighbourNotSaved(first, "unconfirmed")
    expect(notSavedBeside(unconfirmed)).toBe(
      "It was placed next to api#5, whose move could not be confirmed.",
    )
  })

  describe("on two boards", () => {
    const inRepo = (repo: string, number: number, plan: CardPlan | null): PlanItem => ({
      ...item(number, plan),
      key: `acme/${repo}#${number}`,
      repo,
      url: `https://forgejo.example/acme/${repo}/issues/${number}`,
    })
    // The api board lists api's issues. The default board lists mobile's too, and mobile#53
    // ranks after every api issue.
    const onApi = planOf([
      inRepo("api", 1, planned("a1")),
      inRepo("api", 2, planned("a3")),
      inRepo("api", 64, null),
    ])
    const listed = planOf([
      ...onApi.items,
      inRepo("mobile", 53, planned("a5")),
      inRepo("mobile", 54, null),
    ])
    const onDefault = { ...listed, board: { ...listed.board, repos: ["api", "mobile"] } }
    const plans = new Map([
      ["api", onApi],
      ["default", onDefault],
    ])
    const backlogKeys = (plan: ShownPlan | undefined) =>
      plan === undefined ? undefined : keys(planLists(plan).backlog)
    const toBottomOnApi = placeWrite("api", {
      key: "acme/api#64",
      toSprint: null,
      target: { _tag: "End", end: "bottom" },
    })

    it("shows a placement on another board between the neighbours that board shows", () => {
      const shown = queuedPlans(plans, [toBottomOnApi])
      expect(backlogKeys(shown.get("api"))).toEqual(["acme/api#1", "acme/api#2", "acme/api#64"])
      expect(neighbours(onApi, toBottomOnApi.placement)).toEqual({
        afterKey: "acme/api#2",
        beforeKey: null,
      })
      // Directly after api#2 in the organization's order is before mobile#53, where the server's
      // answer keeps it.
      const order = ["acme/api#1", "acme/api#2", "acme/api#64", "acme/mobile#53"]
      expect(backlogKeys(shown.get("default"))).toEqual(order)
      const answered = placedPlan(onDefault, { key: "acme/api#64", plan: planned("a4") })
      expect(backlogKeys(answered)).toEqual(order)
      // A drop on the default board right below it, made while it is saving, stacks on it.
      const below = placeWrite(
        "default",
        {
          key: "acme/mobile#54",
          toSprint: null,
          target: { _tag: "Between", afterKey: "acme/api#64", beforeKey: "acme/mobile#53" },
        },
        [toBottomOnApi],
      )
      expect(backlogKeys(queuedPlans(plans, [toBottomOnApi, below]).get("default"))).toEqual([
        "acme/api#1",
        "acme/api#2",
        "acme/api#64",
        "acme/mobile#54",
        "acme/mobile#53",
      ])
    })

    it("shows an issue where its rank sorts on a plan that does not list its neighbours", () => {
      const afterMobile = placeWrite("default", {
        key: "acme/api#64",
        toSprint: null,
        target: { _tag: "Between", afterKey: "acme/mobile#53", beforeKey: null },
      })
      const shown = queuedPlans(plans, [afterMobile])
      expect(backlogKeys(shown.get("default"))).toEqual([
        "acme/api#1",
        "acme/api#2",
        "acme/mobile#53",
        "acme/api#64",
      ])
      expect(backlogKeys(shown.get("api"))).toEqual(["acme/api#1", "acme/api#2", "acme/api#64"])
    })

    it("leaves an issue in place while the plan it was placed on is not at hand", () => {
      const withoutApi = new Map([["default", onDefault]])
      expect(queuedPlans(withoutApi, [toBottomOnApi]).get("default")).toBe(onDefault)
    })
  })

  it("shows an end against the backlog without the issue, and an issue the plan lost nowhere", () => {
    expect(neighbours(backlog, atEnd(1, "top"))).toEqual({
      afterKey: null,
      beforeKey: "acme/api#2",
    })
    expect(neighbours(backlog, atEnd(5, "top"))).toEqual({
      afterKey: null,
      beforeKey: "acme/api#1",
    })
    expect(resolvePlace(backlog, atEnd(42, "top"))).toBeUndefined()
    expect(neighbours(backlog, atEnd(5, "bottom"))).toEqual({
      afterKey: "acme/api#3",
      beforeKey: null,
    })
  })
})

describe("a placement into a sprint the page counts full", () => {
  const SPRINT: Sprint = {
    id: 7,
    board: "default",
    name: "Sprint 7",
    startsOn: "2026-11-02",
    endsOn: "2026-11-13",
    state: "planned",
    version: 1,
    done: null,
  }
  // Sprint 7 holds as many issues as a sprint holds, all of them listed; api#1 and api#2 are in
  // the backlog.
  const ranks: Array<string> = []
  for (let index = 0; index < MAX_SPRINT_ISSUES; index++) {
    ranks.push(rankBetween(ranks.at(-1) ?? "a3", null, "V") ?? "")
  }
  const inSprint = ranks.map((rank, index) => item(100 + index, planned(rank, { sprint: 7 })))
  const base = planOf([item(1, planned("a1")), item(2, planned("a2")), ...inSprint])
  const read = { data: { ...base, sprints: [SPRINT], unlisted: { 7: 0 } }, readAt: 1 }
  const visible = new Map(
    read.data.items.map((each) => [each.key, { data: each, readAt: 1, landedAt: 1 }]),
  )
  const placementOf = (
    number: number,
    from: InList,
    target: BacklogPlace,
    ahead: Ahead = { ...NOTHING_AHEAD, read: visible },
  ) =>
    madePlacement(
      {
        org: "acme",
        board: "default",
        shown: read.data.items.find((each) => each.number === number) as PlanItem,
        sprints: [],
        from: [from],
        placement: { key: `acme/api#${number}`, toSprint: 7, target },
      },
      ahead,
    )
  const viewsOf = (pending: ReadonlyArray<PlaceWrite>) =>
    project(
      {
        boards: new Map(),
        plans: new Map([["default", read]]),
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
      { ...NO_WRITES, pending },
    )

  it("shows nowhere one from the backlog, nor a drop that rests on it", () => {
    // Round 128: the server answers 400 sprint_full, and the page then does not send the drop
    // beside the issue (`NeighbourNotSaved`).
    const first = placementOf(2, { sprint: null, listChanges: 0 }, { _tag: "End", end: "top" })
    const resting = placementOf(
      1,
      { sprint: null, listChanges: 0 },
      { _tag: "Between", afterKey: "acme/api#2", beforeKey: null, afterRepoId: testRepoId("api") },
      {
        ...NOTHING_AHEAD,
        writes: [first],
        placedBy: new Map([["acme/api#2", { rank: first }]]),
        read: visible,
      },
    )
    const views = viewsOf([first, resting])

    expect(views.placedBy.get("acme/api#2")).toBeUndefined()
    expect(views.placedBy.get("acme/api#1")).toBeUndefined()
  })

  it("shows one of its own issues moving within it", () => {
    const within = placementOf(100, { sprint: 7, listChanges: 1 }, { _tag: "End", end: "bottom" })
    const views = viewsOf([within])

    expect(views.placedBy.get("acme/api#100")?.rank).toBe(within)
    expect(keys(planLists(views.plans.get("default") as Plan).planned[0]?.items ?? []).at(-1)).toBe(
      "acme/api#100",
    )
  })
})

describe("a placement into a sprint whose count holds an issue the plan does not list", () => {
  const SPRINT: Sprint = {
    id: 7,
    board: "default",
    name: "Sprint 7",
    startsOn: "2026-11-02",
    endsOn: "2026-11-13",
    state: "planned",
    version: 1,
    done: null,
  }
  /** `count` issues of api in Sprint 7, api#100 and on, in rank order. */
  const apiInSprint = (count: number) => {
    const ranks: Array<string> = []
    for (let index = 0; index < count; index++) {
      ranks.push(rankBetween(ranks.at(-1) ?? "a3", null, "V") ?? "")
    }
    return ranks.map((rank, index) => item(100 + index, planned(rank, { sprint: 7 })))
  }
  const webIssue = (plan: CardPlan | null): PlanItem => ({
    ...item(1, plan),
    key: "acme/web#1",
    repo: "web",
    repoId: testRepoId("web"),
    url: "https://forgejo.example/acme/web/issues/1",
  })
  const backlogApi = item(1, planned("a1"))
  /** The default board's plan over api and web, listing `items`, with `rest` of its own. */
  const readOf = (items: ReadonlyArray<PlanItem>, rest: Partial<Plan>) => {
    const base = planOf(items)
    return {
      data: {
        ...base,
        board: { ...base.board, repos: ["api", "web"] },
        sprints: [SPRINT],
        readRepos: testReadRepos(["api", "web"]),
        unlisted: { 7: 0 },
        ...rest,
      },
      readAt: 1,
    }
  }
  const seenOf = (reads: ReadonlyArray<{ data: Plan }>) =>
    new Map(
      reads.flatMap(({ data }) =>
        data.items.map((each) => [each.key, { data: each, readAt: 1, landedAt: 1 }] as const),
      ),
    )
  /** api#1 placed from the backlog to the bottom of Sprint 7, as the member saw `reads`. */
  const intoSprint = (reads: ReadonlyArray<{ data: Plan }>, ahead: Partial<Ahead> = {}) =>
    madePlacement(
      {
        org: "acme",
        board: "default",
        shown: backlogApi,
        sprints: [],
        from: [{ sprint: null, listChanges: 0 }],
        placement: { key: "acme/api#1", toSprint: 7, target: { _tag: "End", end: "bottom" } },
      },
      { ...NOTHING_AHEAD, read: seenOf(reads), ...ahead },
    )
  const viewsOf = (
    plans: ReadonlyArray<readonly [string, { data: Plan; readAt: number }]>,
    pending: ReadonlyArray<PlaceWrite>,
    owners: NameOwners = NO_NAME_CLAIMS,
    changing: OrgQueue["changing"] = [],
  ) =>
    project(
      {
        boards: new Map(),
        plans: new Map(plans),
        saved: new Map(),
        known: new Map(),
        history: new Map(),
        batches: [],
        sprintsSeen: [],
        seen: new Map(),
        dead: new Map(),
        archived: new Map(),
        states: new Map(),
        owners,
        knownSprints: new Map(),
        listed: new Map(),
        replaced: new Map(),
      },
      { ...NO_WRITES, pending, changing },
    )
  /** The newest claims say web's repository is named site. */
  const renamed: NameOwners = {
    byName: new Map([["site", { name: "site", repoId: testRepoId("web"), at: 2 }]]),
    byRepo: new Map([[testRepoId("web"), { name: "site", repoId: testRepoId("web"), at: 2 }]]),
    contested: new Map(),
  }
  const heldIn = (views: ReturnType<typeof viewsOf>) =>
    sprintIssues(planLists(views.plans.get("default") as Plan), 7)

  it("shows nowhere one that a renamed repository's issue the sprint holds makes overflow", () => {
    // Round 129: Sprint 7 holds 199 issues of api and web#1, which shows under no key once the
    // claims rename web to site. The page counts it among the issues the plan leaves out, so the
    // sprint is full and the server refuses the placement (400 sprint_full).
    const read = readOf(
      [backlogApi, ...apiInSprint(MAX_SPRINT_ISSUES - 1), webIssue(planned("a0", { sprint: 7 }))],
      {},
    )
    const views = viewsOf([["default", read]], [intoSprint([read])], renamed)

    expect(views.placedBy.get("acme/api#1")).toBeUndefined()
    expect(heldIn(views)).toBe(MAX_SPRINT_ISSUES)
  })

  it("shows one that a renamed repository's issue the sprint holds leaves room for", () => {
    const read = readOf(
      [backlogApi, ...apiInSprint(MAX_SPRINT_ISSUES - 2), webIssue(planned("a0", { sprint: 7 }))],
      {},
    )
    const placed = intoSprint([read])
    const views = viewsOf([["default", read]], [placed], renamed)

    expect(views.placedBy.get("acme/api#1")?.rank).toBe(placed)
    expect(heldIn(views)).toBe(MAX_SPRINT_ISSUES)
  })

  // The default board's read of web failed, so it counts web#1, in Sprint 7, without naming it;
  // another board's plan reads web and lists web#1.
  const failedWeb = readOf([backlogApi, ...apiInSprint(MAX_SPRINT_ISSUES - 1)], {
    failedRepos: [{ repo: "web", message: "Forgejo failed" }],
    readRepos: testReadRepos(["api"]),
    unlisted: { 7: 1 },
  })
  const otherBase = planOf([webIssue(planned("a0", { sprint: 7 }))])
  const other = {
    data: {
      ...otherBase,
      board: { ...otherBase.board, id: "other", repos: ["web"] },
      readRepos: testReadRepos(["web"]),
    },
    readAt: 1,
  }

  it("counts an issue a newer read shows in the sprint, though the read that failed to list it counted none there", () => {
    // Round 157: the default board's read of web failed when no issue of Sprint 7 was unnamed.
    // Another member then put web#1 in Sprint 7, as the other board's newer plan shows, so the
    // sprint holds 200 issues and the server refuses api#1 (400 sprint_full).
    const read = { ...failedWeb, data: { ...failedWeb.data, unlisted: { 7: 0 } } }
    const newer = { ...other, readAt: 2 }
    const views = viewsOf(
      [
        ["default", read],
        ["other", newer],
      ],
      [intoSprint([read, newer])],
    )

    expect(views.placedBy.get("acme/api#1")).toBeUndefined()
    expect(heldIn(views)).toBe(MAX_SPRINT_ISSUES)
  })

  it("counts an issue the page knows in the sprint only by its newest plan, once no read lists it", () => {
    // Round 158: as above, but web#1 has closed since, and the other board's plan, which reads no
    // Sprint 7 of its own, reads again without it. Its plan still has it in Sprint 7, so the
    // sprint holds 200 issues and the server refuses api#1 (400 sprint_full).
    const read = { ...failedWeb, data: { ...failedWeb.data, unlisted: { 7: 0 } } }
    const newer = { data: { ...other.data, items: [] }, readAt: 3 }
    const views = project(
      {
        boards: new Map(),
        plans: new Map<string, { data: Plan; readAt: number }>([
          ["default", read],
          ["other", newer],
        ]),
        saved: new Map(),
        known: new Map([
          [identityOf(webIssue(null)), { ...planned("a0", { sprint: 7 }), revision: 2 }],
        ]),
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
      { ...NO_WRITES, pending: [intoSprint([read, newer])] },
    )

    expect(views.placedBy.get("acme/api#1")).toBeUndefined()
    expect(heldIn(views)).toBe(MAX_SPRINT_ISSUES)
  })

  it("counts an issue the view lists nowhere apart from one a newer read shows in the sprint", () => {
    // Round 159: Sprint 7 lists 198 issues of api and web#1, and the read of docs failed when no
    // issue of Sprint 7 was unnamed. web is renamed site, so web#1 shows under no key; another
    // board's newer plan shows docs#1, put in Sprint 7 since. The sprint holds 200 issues, and the
    // server refuses api#1 (400 sprint_full).
    const docs: PlanItem = {
      ...item(1, planned("a5", { sprint: 7 })),
      key: "acme/docs#1",
      repo: "docs",
      repoId: testRepoId("docs"),
      url: "https://forgejo.example/acme/docs/issues/1",
    }
    const read = readOf(
      [backlogApi, ...apiInSprint(MAX_SPRINT_ISSUES - 2), webIssue(planned("a0", { sprint: 7 }))],
      {
        board: { ...planOf([]).board, repos: ["api", "web", "docs"] },
        failedRepos: [{ repo: "docs", message: "Forgejo failed" }],
      },
    )
    const docsBase = planOf([docs])
    const newer = {
      data: {
        ...docsBase,
        board: { ...docsBase.board, id: "other", repos: ["docs"] },
        readRepos: testReadRepos(["docs"]),
      },
      readAt: 2,
    }
    const views = viewsOf(
      [
        ["default", read],
        ["other", newer],
      ],
      [intoSprint([read, newer])],
      renamed,
    )

    expect(views.placedBy.get("acme/api#1")).toBeUndefined()
    expect(heldIn(views)).toBe(MAX_SPRINT_ISSUES)
  })

  it("knows a sprint full of the issues the page knows in it, once a save leaves its count unknown", () => {
    // Round 160: Sprint 7 lists 199 issues of api, and the read counted web#1 there without naming
    // it, since its read of web failed; another board's plan shows web#1 in Sprint 7. A save on its
    // way adds docs to the board, so the page cannot tell Sprint 7's count, but it knows the 200
    // issues there, and the server refuses api#1 (400 sprint_full).
    const docsOn: OrgQueue["changing"] = [
      {
        _tag: "Settings",
        after: 0,
        request: {
          org: "acme",
          board: "default",
          version: failedWeb.data.board.version,
          name: failedWeb.data.board.name,
          repos: ["api", "web", "docs"],
          columns: failedWeb.data.board.columns,
          hidden: [],
          dropUnreadable: false,
        },
      },
    ]
    const views = viewsOf(
      [
        ["default", failedWeb],
        ["other", other],
      ],
      [intoSprint([failedWeb, other])],
      NO_NAME_CLAIMS,
      docsOn,
    )
    const lists = planLists(views.plans.get("default") as Plan)

    expect(views.placedBy.get("acme/api#1")).toBeUndefined()
    expect(sprintIssues(lists, 7)).toBeNull()
    expect(lists.planned[0] && sprintFullNote(lists.planned[0])).toBe(
      "Sprint 7 is full: a sprint holds at most 200 issues, so an issue must leave it before another can join.",
    )
  })

  it("counts once an issue a newer read shows in the sprint that the read counted there unnamed", () => {
    // Sprint 7 holds 198 issues of api and web#1, which the read counted without naming it, so
    // api#1 makes 200, which the server takes.
    const read = readOf([backlogApi, ...apiInSprint(MAX_SPRINT_ISSUES - 2)], {
      failedRepos: [{ repo: "web", message: "Forgejo failed" }],
      readRepos: testReadRepos(["api"]),
      unlisted: { 7: 1 },
    })
    const newer = { ...other, readAt: 2 }
    const placed = intoSprint([read, newer])
    const views = viewsOf(
      [
        ["default", read],
        ["other", newer],
      ],
      [placed],
    )

    expect(views.placedBy.get("acme/api#1")?.rank).toBe(placed)
    expect(heldIn(views)).toBe(MAX_SPRINT_ISSUES)
  })

  it("shows one into a sprint that a placement before it takes the unnamed issue out of", () => {
    // Round 129: web#1 goes from Sprint 7 to the backlog, as the other board's plan shows it, so
    // Sprint 7 holds 199 issues when api#1 goes in, which the server takes.
    const out = madePlacement(
      {
        org: "acme",
        board: "default",
        shown: webIssue(planned("a0", { sprint: 7 })),
        sprints: [],
        from: [{ sprint: 7, listChanges: 1 }],
        placement: { key: "acme/web#1", toSprint: null, target: { _tag: "End", end: "top" } },
      },
      { ...NOTHING_AHEAD, read: seenOf([failedWeb, other]) },
    )
    const placed = intoSprint([failedWeb, other], { writes: [out] })
    const views = viewsOf(
      [
        ["default", failedWeb],
        ["other", other],
      ],
      [out, placed],
    )

    expect(views.placedBy.get("acme/web#1")?.rank).toBe(out)
    expect(views.placedBy.get("acme/api#1")?.rank).toBe(placed)
    expect(heldIn(views)).toBe(MAX_SPRINT_ISSUES)
  })

  it("counts the unnamed issue in the sprint a placement takes it to, while the read's other counts are unknown", () => {
    // An answer stored on the read lists web#2, of the repository the read counted without naming,
    // so the page cannot tell Sprint 7's count, which counted web#1 when the read was made. Sprint 8
    // counted none, and holds api#100 and web#1 once web#1 goes there.
    const eight: Sprint = { ...SPRINT, id: 8, name: "Sprint 8" }
    const stored = { ...webIssue(planned("a1")), key: "acme/web#2", number: 2 }
    const read = readOf([backlogApi, stored, item(100, planned("a2", { sprint: 8 }))], {
      sprints: [SPRINT, eight],
      failedRepos: [{ repo: "web", message: "Forgejo failed" }],
      readRepos: testReadRepos(["api"]),
      unlisted: { 7: 1, 8: 0 },
    })
    const to8 = madePlacement(
      {
        org: "acme",
        board: "default",
        shown: webIssue(planned("a0", { sprint: 7 })),
        sprints: [],
        from: [{ sprint: 7, listChanges: 1 }],
        placement: { key: "acme/web#1", toSprint: 8, target: { _tag: "End", end: "top" } },
      },
      { ...NOTHING_AHEAD, read: seenOf([read, other]) },
    )
    const views = viewsOf(
      [
        ["default", read],
        ["other", other],
      ],
      [to8],
    )
    const lists = planLists(views.plans.get("default") as Plan)

    expect(views.placedBy.get("acme/web#1")?.rank).toBe(to8)
    expect(sprintIssues(lists, 7)).toBeNull()
    expect(sprintIssues(lists, 8)).toBe(2)
  })

  it("shows nowhere one into a sprint whose listed issues fill it, though the page cannot count those it leaves out", () => {
    // Round 130: a newer read of the default board lists web#1 in Sprint 7, so the plan lists 200
    // issues there, and the page cannot tell whether the plan's count of one holds web#1. The
    // sprint is full all the same, and the server refuses api#1 (400 sprint_full).
    const board: Board = {
      org: "acme",
      board: { ...failedWeb.data.board },
      viewerCanArrange: true,
      columns: failedWeb.data.columns,
      allColumns: failedWeb.data.columns,
      cards: [...failedWeb.data.items, webIssue(planned("a0", { sprint: 7 }))],
      failedRepos: [],
      readRepos: testReadRepos(["api", "web"]),
      closedSince: "2026-10-24T09:00:00.000Z",
      sprint: null,
      sprintSince: null,
      sprintLimit: "2026-08-09T09:00:00.000Z",
    }
    const views = project(
      {
        boards: new Map([["default", { data: board, readAt: 2 }]]),
        plans: new Map([["default", failedWeb]]),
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
      { ...NO_WRITES, pending: [intoSprint([failedWeb])] },
    )
    const lists = planLists(views.plans.get("default") as Plan)

    expect(views.placedBy.get("acme/api#1")).toBeUndefined()
    expect(sprintIssues(lists, 7)).toBeNull()
    expect(lists.planned[0]?.items).toHaveLength(MAX_SPRINT_ISSUES)
    expect(lists.planned[0] && sprintFullNote(lists.planned[0])).toBe(
      "Sprint 7 is full: a sprint holds at most 200 issues, so an issue must leave it before another can join.",
    )
  })

  it("counts a new issue on its way of the repository it counts without naming in the sprint it joins", () => {
    // Round 130: the server counts the new issue of web in Sprint 7, which the plan does not list,
    // so the sprint is full, and the server refuses api#1 (400 sprint_full).
    const twoLeft = readOf([backlogApi, ...apiInSprint(MAX_SPRINT_ISSUES - 2)], {
      failedRepos: [{ repo: "web", message: "Forgejo failed" }],
      readRepos: testReadRepos(["api"]),
      unlisted: { 7: 1 },
    })
    const board: Board = {
      org: "acme",
      board: twoLeft.data.board,
      viewerCanArrange: true,
      columns: twoLeft.data.columns,
      allColumns: twoLeft.data.columns,
      cards: twoLeft.data.items,
      failedRepos: [],
      readRepos: testReadRepos(["api", "web"]),
      closedSince: "2026-10-24T09:00:00.000Z",
      sprint: null,
      sprintSince: null,
      sprintLimit: "2026-08-09T09:00:00.000Z",
    }
    const created = madeCreate(
      { org: "acme", board: "default" },
      { repo: "web", repoId: testRepoId("web"), title: "New", column: "todo", sprint: 7 },
      "2026-11-03T08:00:00Z",
    )
    const viewsWith = (pending: ReadonlyArray<OrgWrite>) =>
      project(
        {
          boards: new Map([["default", { data: board, readAt: 0 }]]),
          plans: new Map([["default", twoLeft]]),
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
        { ...NO_WRITES, pending },
      )
    const placed = intoSprint([twoLeft], { writes: [created] })

    expect(heldIn(viewsWith([placed]))).toBe(MAX_SPRINT_ISSUES)
    const views = viewsWith([created, placed])
    expect(views.placedBy.get("acme/api#1")).toBeUndefined()
    expect(heldIn(views)).toBe(MAX_SPRINT_ISSUES)
  })

  /** The default board's read of `read`'s issues, which reads api and web. */
  const boardOf = (read: { data: Plan }): Board => ({
    org: "acme",
    board: read.data.board,
    viewerCanArrange: true,
    columns: read.data.columns,
    allColumns: read.data.columns,
    cards: read.data.items,
    failedRepos: [],
    readRepos: testReadRepos(["api", "web"]),
    closedSince: "2026-10-24T09:00:00.000Z",
    sprint: null,
    sprintSince: null,
    sprintLimit: "2026-08-09T09:00:00.000Z",
  })
  const webInto7 = madeCreate(
    { org: "acme", board: "default" },
    { repo: "web", repoId: testRepoId("web"), title: "New", column: "todo", sprint: 7 },
    "2026-11-03T08:00:00Z",
  )
  const viewsWithChanges = (
    read: { data: Plan; readAt: number },
    pending: ReadonlyArray<OrgWrite>,
    changing: OrgQueue["changing"] = [],
  ) =>
    project(
      {
        boards: new Map([["default", { data: boardOf(read), readAt: 0 }]]),
        plans: new Map([["default", read]]),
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
      { ...NO_WRITES, pending, changing },
    )

  it("counts a new issue on its way in its sprint once a save takes its repository off the board", () => {
    // Round 131: the new issue of web joins Sprint 7, which then holds 200 issues. A save then
    // takes web off the board, so the plan lists the new issue nowhere, but the server still
    // counts it in Sprint 7, and refuses api#1 (400 sprint_full).
    const read = readOf([backlogApi, ...apiInSprint(MAX_SPRINT_ISSUES - 1)], {})
    const webOff: OrgQueue["changing"] = [
      {
        _tag: "Settings",
        after: 1,
        request: {
          org: "acme",
          board: "default",
          version: read.data.board.version,
          name: read.data.board.name,
          repos: ["api"],
          columns: read.data.board.columns,
          hidden: [],
          dropUnreadable: false,
        },
      },
    ]
    const placed = intoSprint([read], { writes: [webInto7] })
    const views = viewsWithChanges(read, [webInto7, placed], webOff)

    expect(views.plans.get("default")?.items.map((each) => each.key)).not.toContain(webInto7.key)
    expect(views.placedBy.get("acme/api#1")).toBeUndefined()
    expect(heldIn(views)).toBe(MAX_SPRINT_ISSUES)
  })

  describe("a new issue on its way into a sprint already full", () => {
    // Round 131: Sprint 7 holds 200 issues when the new issue of web goes in, so the server
    // saves it in the backlog, though the page shows it in Sprint 7 until the answer comes.
    const full = readOf([backlogApi, ...apiInSprint(MAX_SPRINT_ISSUES)], {})
    const [first] = apiInSprint(1)
    const out = madePlacement(
      {
        org: "acme",
        board: "default",
        shown: first as PlanItem,
        sprints: [],
        from: [{ sprint: 7, listChanges: 1 }],
        placement: { key: "acme/api#100", toSprint: null, target: { _tag: "End", end: "top" } },
      },
      { ...NOTHING_AHEAD, read: seenOf([full]) },
    )
    const newIssueIn = (views: ReturnType<typeof viewsWithChanges>) =>
      views.plans.get("default")?.items.find((each) => each.key === webInto7.key)?.plan?.sprint

    it("leaves room for an issue placed once another left the sprint", () => {
      // api#100 leaves Sprint 7, so it holds 199 issues, and the server takes api#1.
      const placed = intoSprint([full], { writes: [webInto7, out] })
      const views = viewsWithChanges(full, [webInto7, out, placed])

      expect(views.placedBy.get("acme/api#1")?.rank).toBe(placed)
      expect(newIssueIn(views)).toBe(7)
    })

    it("leaves no room while the sprint is still full", () => {
      const placed = intoSprint([full], { writes: [webInto7] })
      const views = viewsWithChanges(full, [webInto7, placed])

      expect(views.placedBy.get("acme/api#1")).toBeUndefined()
      expect(newIssueIn(views)).toBe(7)
    })

    /** api#101 dropped in Sprint 7 after `afterKey` and before api#102, beside the new issue. */
    const reorder = (afterKey: string) =>
      madePlacement(
        {
          org: "acme",
          board: "default",
          shown: apiInSprint(2)[1] as PlanItem,
          sprints: [],
          from: [{ sprint: 7, listChanges: 1 }],
          placement: {
            key: "acme/api#101",
            toSprint: 7,
            target: { _tag: "Between", afterKey, beforeKey: "acme/api#102" },
          },
        },
        {
          ...NOTHING_AHEAD,
          read: seenOf([full]),
          writes: [webInto7],
          placedBy: new Map([[webInto7.key, { column: webInto7, rank: webInto7 }]]),
        },
      )

    it("shows nowhere a drop beside it in the sprint, where the server does not have it", () => {
      // Round 132: the server saved the new issue in the backlog, so the drop's neighbour is in
      // another list (409 neighbour_moved).
      const beside = reorder(webInto7.key)
      const views = viewsWithChanges(full, [webInto7, beside])

      expect(views.placedBy.get("acme/api#101")).toBeUndefined()
      expect(newIssueIn(views)).toBe(7)
    })

    it("shows a drop between two issues the sprint holds", () => {
      const between = reorder("acme/api#100")
      const views = viewsWithChanges(full, [webInto7, between])

      expect(views.placedBy.get("acme/api#101")?.rank).toBe(between)
    })
  })

  describe("a new issue on its way of a repository a read shows archived", () => {
    // Round 132: Sprint 7 holds 199 issues. A read of the board shows web archived, so the server
    // refuses the new issue of web (403), which takes no room, and takes api#1.
    const read = readOf([backlogApi, webIssue(null), ...apiInSprint(MAX_SPRINT_ISSUES - 1)], {})
    const archived: PlanItem = { ...webIssue(null), readOnlyReason: "archived" }
    // The board read lists web#2 too, which the plan read does not: the newest read of any issue
    // of web decides.
    const board: Board = {
      ...boardOf(read),
      cards: [
        { ...archived, key: "acme/web#2", number: 2 },
        ...read.data.items.map((each) => (each.key === archived.key ? archived : each)),
      ],
    }
    const placed = intoSprint([read], { writes: [webInto7] })
    /** The views with the board read sent at `boardAt`, and the plan read at 1. */
    const viewsAt = (boardAt: number) =>
      project(
        {
          boards: new Map([["default", { data: board, readAt: boardAt }]]),
          plans: new Map([["default", read]]),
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
        { ...NO_WRITES, pending: [webInto7, placed] },
      )

    it("shows the new issue nowhere once the newest read shows its repository archived", () => {
      const views = viewsAt(2)

      expect(views.plans.get("default")?.items.map((each) => each.key)).not.toContain(webInto7.key)
      expect(views.placedBy.get("acme/api#1")?.rank).toBe(placed)
    })

    it("shows the new issue while a newer read shows its repository open", () => {
      const views = viewsAt(0)

      expect(
        views.plans.get("default")?.items.find((each) => each.key === webInto7.key)?.plan?.sprint,
      ).toBe(7)
      expect(views.placedBy.get("acme/api#1")).toBeUndefined()
    })
  })

  it("counts an issue no read shows in the sprint a placement before it puts it in", () => {
    // Round 134: the plan's read of web failed, and no read shows web#1, which goes from the
    // backlog into Sprint 7, so Sprint 7 holds 200 issues, and the server refuses api#1.
    const read = readOf([backlogApi, ...apiInSprint(MAX_SPRINT_ISSUES - 1)], {
      failedRepos: [{ repo: "web", message: "Forgejo failed" }],
      readRepos: testReadRepos(["api"]),
    })
    const web = madePlacement(
      {
        org: "acme",
        board: "default",
        shown: webIssue(planned("a0")),
        sprints: [],
        from: [{ sprint: null, listChanges: 0 }],
        placement: { key: "acme/web#1", toSprint: 7, target: { _tag: "End", end: "bottom" } },
      },
      { ...NOTHING_AHEAD, read: seenOf([read]) },
    )
    const placed = intoSprint([read], { writes: [web] })

    expect(viewsOf([["default", read]], [placed]).placedBy.get("acme/api#1")?.rank).toBe(placed)
    const views = viewsOf([["default", read]], [web, placed])
    expect(views.placedBy.get("acme/api#1")).toBeUndefined()
    expect(heldIn(views)).toBe(MAX_SPRINT_ISSUES)
  })

  it("shows nowhere one into a sprint that still holds the unnamed issue", () => {
    const views = viewsOf(
      [
        ["default", failedWeb],
        ["other", other],
      ],
      [intoSprint([failedWeb, other])],
    )

    expect(views.placedBy.get("acme/api#1")).toBeUndefined()
    expect(heldIn(views)).toBe(MAX_SPRINT_ISSUES)
  })
})

describe("a drop beside an issue that no read lists any more", () => {
  const SPRINT: Sprint = {
    id: 7,
    board: "default",
    name: "Sprint 7",
    startsOn: "2026-11-02",
    endsOn: "2026-11-13",
    state: "planned",
    version: 1,
    done: null,
  }
  const web = (plan: CardPlan | null): PlanItem => ({
    ...item(9, plan),
    key: "acme/web#9",
    repo: "web",
    repoId: testRepoId("web"),
    url: "https://forgejo.example/acme/web/issues/9",
  })
  const inSprint = planned("a2", { sprint: 7 })
  /** The plan of a board that reads `repos`, listing `items`, read at `readAt`. */
  const readOf = (repos: ReadonlyArray<string>, items: ReadonlyArray<PlanItem>, readAt: number) => {
    const base = planOf(items)
    return { data: { ...base, board: { ...base.board, repos }, sprints: [SPRINT] }, readAt }
  }
  // The member saw web#9 and api#1 in Sprint 7, and api#2 in the backlog, on a board that read
  // api and web, and dropped api#2 between them.
  const seen = readOf(
    ["api", "web"],
    [web(planned("a1", { sprint: 7 })), item(1, inSprint), item(2, planned("a3"))],
    1,
  )
  const dropBy = (read: typeof seen, landedAt = read.readAt) =>
    madePlacement(
      {
        org: "acme",
        board: "default",
        shown: item(2, planned("a3")),
        sprints: [],
        from: [{ sprint: null, listChanges: 0 }],
        placement: {
          key: "acme/api#2",
          toSprint: 7,
          target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/api#1" },
        },
      },
      {
        ...NOTHING_AHEAD,
        read: new Map(
          read.data.items.map((each) => [each.key, { data: each, readAt: read.readAt, landedAt }]),
        ),
      },
    )
  const drop = dropBy(seen)
  const viewsOf = (read: typeof seen, write = drop) =>
    project(
      {
        boards: new Map(),
        plans: new Map([["default", read]]),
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
      { ...NO_WRITES, pending: [write] },
    )
  const sprintOf = (views: ReturnType<typeof viewsOf>) =>
    keys(planLists(views.plans.get("default") as Plan).planned[0]?.items ?? [])

  it("shows it beside the issue as the drop kept it, once a read under settings without its repository replaced the only one that listed it", () => {
    const views = viewsOf(readOf(["api"], [item(1, inSprint), item(2, planned("a3"))], 2))
    expect(sprintOf(views)).toEqual(["acme/api#2", "acme/api#1"])
    expect(views.placedBy.get("acme/api#2")?.rank).toBe(drop)
    // The issue it was dropped beside shows on no plan.
    expect(views.plans.get("default")?.items.map((each) => each.key)).not.toContain("acme/web#9")
  })

  it("shows it nowhere once a newer read that reads the issue's repository leaves the issue out", () => {
    const views = viewsOf(readOf(["api", "web"], [item(1, inSprint), item(2, planned("a3"))], 2))
    expect(sprintOf(views)).toEqual(["acme/api#1"])
    expect(views.placedBy.get("acme/api#2")).toBeUndefined()
  })

  it("shows it beside the issue as the drop kept it, though a read on its way with the drop's own leaves the issue out", () => {
    // The read the drop saw web#9 in was sent at 1 and came at 3; the plan's read, sent at 2, reads
    // web and lists no web#9, but may have reached the server first.
    const overlapped = dropBy(seen, 3)
    const views = viewsOf(
      readOf(["api", "web"], [item(1, inSprint), item(2, planned("a3"))], 2),
      overlapped,
    )

    expect(sprintOf(views)).toEqual(["acme/api#2", "acme/api#1"])
    expect(views.placedBy.get("acme/api#2")?.rank).toBe(overlapped)
  })

  it("shows it nowhere once a newer board leaves out the issue as the drop kept it, though an older read lists it in a column that board hides", () => {
    // Another board's plan, read before the drop, has web#9 in Review; the drop kept it in Todo.
    const review = { ...web(planned("a1", { sprint: 7 })), column: "Status/Review" }
    const older = readOf(["api", "web"], [review], 0)
    const other = { ...older, data: { ...older.data, board: { ...older.data.board, id: "other" } } }
    // The drop's board, read since, shows Todo and hides Review, and lists no web#9.
    const board: Board = {
      org: "acme",
      board: { ...backlog.board, repos: ["api", "web"] },
      viewerCanArrange: true,
      columns: [{ _tag: "Todo", key: "todo", title: "Todo" }],
      allColumns: backlog.columns,
      cards: [item(1, inSprint), item(2, planned("a3"))],
      failedRepos: [],
      readRepos: [
        { repo: "api", repoId: testRepoId("api") },
        { repo: "web", repoId: testRepoId("api") },
      ],
      closedSince: "2026-10-24T09:00:00.000Z",
      sprint: null,
      sprintSince: null,
      sprintLimit: "2026-08-09T09:00:00.000Z",
    }
    const views = project(
      {
        boards: new Map([["default", { data: board, readAt: 2 }]]),
        plans: new Map([
          ["other", other],
          ["default", readOf(["api"], [item(1, inSprint), item(2, planned("a3"))], 1)],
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
      },
      { ...NO_WRITES, pending: [drop] },
    )

    expect(sprintOf(views)).not.toContain("acme/api#2")
    expect(views.placedBy.get("acme/api#2")).toBeUndefined()
  })

  it("shows it nowhere once a newer board lists another repository's issue under the name the drop kept, though it hides the issue's column", () => {
    // The drop kept web#9 in Review; the board, read since, hides Review and lists another
    // repository's web#9 in Todo.
    const review = { ...web(planned("a1", { sprint: 7 })), column: "Status/Review" }
    const kept = dropBy(
      readOf(["api", "web"], [review, item(1, inSprint), item(2, planned("a3"))], 1),
    )
    const taken = { ...web(planned("a0")), repoId: testRepoId("site") }
    const board: Board = {
      org: "acme",
      board: { ...backlog.board, repos: ["api", "web"] },
      viewerCanArrange: true,
      columns: [{ _tag: "Todo", key: "todo", title: "Todo" }],
      allColumns: backlog.columns,
      cards: [taken, item(1, inSprint), item(2, planned("a3"))],
      failedRepos: [],
      readRepos: [
        { repo: "api", repoId: testRepoId("api") },
        { repo: "web", repoId: testRepoId("site") },
      ],
      closedSince: "2026-10-24T09:00:00.000Z",
      sprint: null,
      sprintSince: null,
      sprintLimit: "2026-08-09T09:00:00.000Z",
    }
    const views = project(
      {
        boards: new Map([["default", { data: board, readAt: 2 }]]),
        plans: new Map([
          ["default", readOf(["api"], [item(1, inSprint), item(2, planned("a3"))], 1)],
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
      },
      { ...NO_WRITES, pending: [kept] },
    )

    expect(sprintOf(views)).toEqual(["acme/api#1"])
    expect(views.placedBy.get("acme/api#2")).toBeUndefined()
  })

  for (const back of [true, false]) {
    it(`takes the issue as a newer read lists it under the name its repository took since, ${back ? "back in the backlog" : "still in the sprint"}`, () => {
      // web was renamed site; someone put web#9 back in the backlog since the drop, or did not.
      const site = {
        ...web(back ? planned("a1") : planned("a1", { sprint: 7 })),
        key: "acme/site#9",
        repo: "site",
        url: "https://forgejo.example/acme/site/issues/9",
      }
      const views = viewsOf(
        readOf(["api", "site"], [site, item(1, inSprint), item(2, planned("a3"))], 2),
      )

      expect(sprintOf(views)).toEqual(
        back ? ["acme/api#1"] : ["acme/site#9", "acme/api#2", "acme/api#1"],
      )
      expect(views.placedBy.get("acme/api#2")?.rank).toBe(back ? undefined : drop)
    })
  }

  it("shows it nowhere once a newer read lists another repository's issue under the name the drop kept", () => {
    const taken = { ...web(planned("a1", { sprint: 7 })), repoId: testRepoId("site") }
    const views = viewsOf(
      readOf(["api", "web"], [taken, item(1, inSprint), item(2, planned("a3"))], 2),
    )

    expect(sprintOf(views)).toEqual(["acme/web#9", "acme/api#1"])
    expect(views.placedBy.get("acme/api#2")).toBeUndefined()
  })

  it("shows it nowhere once a newer read lists another repository's issue under the name the drop kept, though a read before it lists the issue there", () => {
    // Another board's plan, read since the drop, lists web#9 still in the sprint; the drop's board's
    // plan, read later still, lists another repository's issue under the name.
    const listed = readOf(["api", "web"], [web(planned("a1", { sprint: 7 }))], 2)
    const other = {
      ...listed,
      data: { ...listed.data, board: { ...listed.data.board, id: "other" } },
    }
    const taken = { ...web(planned("a1", { sprint: 7 })), repoId: testRepoId("site") }
    const views = project(
      {
        boards: new Map(),
        plans: new Map([
          ["other", other],
          [
            "default",
            readOf(["api", "web"], [taken, item(1, inSprint), item(2, planned("a3"))], 3),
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
      },
      { ...NO_WRITES, pending: [drop] },
    )

    expect(sprintOf(views)).toEqual(["acme/web#9", "acme/api#1"])
    expect(views.placedBy.get("acme/api#2")).toBeUndefined()
  })

  const siteOf = (plan: CardPlan | null) => ({
    ...web(plan),
    key: "acme/site#9",
    repo: "site",
    url: "https://forgejo.example/acme/site/issues/9",
  })

  // As the page makes it, the drop names each neighbour's repository id (`namedBetween`).
  const namedDrop: IssuePlacement = {
    org: "acme",
    board: "default",
    shown: item(2, planned("a3")),
    sprints: [],
    from: [{ sprint: null, listChanges: 0 }],
    placement: {
      key: "acme/api#2",
      toSprint: 7,
      target: {
        _tag: "Between",
        afterKey: "acme/web#9",
        beforeKey: "acme/api#1",
        afterRepoId: web(null).repoId,
        beforeRepoId: item(1, inSprint).repoId,
      },
    },
  }
  const named = madePlacement(namedDrop, {
    ...NOTHING_AHEAD,
    read: new Map(
      seen.data.items.map((each) => [each.key, { data: each, readAt: 1, landedAt: 1 }]),
    ),
  })
  /** The newest claims: each repository's name, by its id, said at 2. */
  const claimsOf = (names: ReadonlyArray<readonly [string | null, number]>): NameOwners => ({
    byName: new Map(
      names.flatMap(([name, repoId]) => (name === null ? [] : [[name, { name, repoId, at: 2 }]])),
    ),
    byRepo: new Map(names.map(([name, repoId]) => [repoId, { name, repoId, at: 2 }])),
    contested: new Map(),
  })
  /** What the page has ahead of a write made on `reads` with no write on its way (`writesAhead`). */
  const aheadOf = (reads: OrgReads): Ahead => ({ ...NOTHING_AHEAD, ...sightsAhead(reads) })
  const namedViewsOf = (
    read: typeof seen,
    owners: NameOwners,
    replaced: ReadonlyMap<string, number> = new Map(),
  ) =>
    project(
      {
        boards: new Map(),
        plans: new Map([["default", read]]),
        saved: new Map(),
        known: new Map(),
        history: new Map(),
        batches: [],
        sprintsSeen: [],
        seen: new Map(),
        dead: new Map(),
        archived: new Map(),
        states: new Map(),
        owners,
        knownSprints: new Map(),
        listed: new Map(),
        replaced,
      },
      { ...NO_WRITES, pending: [named] },
    )

  it("shows it nowhere once a newer read lists another repository's issue under the name the drop kept, though it lists the issue under its repository's new name", () => {
    // The merge with #58: web was renamed site and another repository took web. The drop names
    // web#9, which the server reads as the other repository's issue and refuses, so the drop's own
    // copy of the issue, site#9 now, does not stand in for it.
    const taken = { ...web(planned("a0")), repoId: testRepoId("next") }
    const site = siteOf(planned("a1", { sprint: 7 }))
    const views = viewsOf(
      readOf(["api", "site", "web"], [taken, site, item(1, inSprint), item(2, planned("a3"))], 2),
      named,
    )

    expect(sprintOf(views)).toEqual(["acme/site#9", "acme/api#1"])
    expect(views.placedBy.get("acme/api#2")).toBeUndefined()
  })

  it("shows it beside the issue under its repository's new name while no repository took the old one", () => {
    // web was renamed site; the server reads web#9 at the old name, which Forgejo redirects.
    const site = siteOf(planned("a1", { sprint: 7 }))
    const views = namedViewsOf(
      readOf(["api", "site"], [site, item(1, inSprint), item(2, planned("a3"))], 2),
      claimsOf([["site", web(null).repoId]]),
    )

    expect(sprintOf(views)).toEqual(["acme/site#9", "acme/api#2", "acme/api#1"])
    expect(views.placedBy.get("acme/api#2")?.rank).toBe(named)
  })

  it("shows it nowhere once the newest claims give the old name to another repository, though no read lists an issue under it", () => {
    // web was renamed site and another repository, with no issue 9, took web: the server reads web#9
    // as that one's and refuses the drop.
    const site = siteOf(planned("a1", { sprint: 7 }))
    const views = namedViewsOf(
      readOf(["api", "site", "web"], [site, item(1, inSprint), item(2, planned("a3"))], 2),
      claimsOf([
        ["site", web(null).repoId],
        ["web", testRepoId("next")],
      ]),
    )

    expect(sprintOf(views)).toEqual(["acme/site#9", "acme/api#1"])
    expect(views.placedBy.get("acme/api#2")).toBeUndefined()
  })

  it("shows it nowhere once the newest claims put the issue's repository in another organization", () => {
    // web went to another organization, which the server takes as off this one's boards.
    // The board's settings, read since, no longer read web, so the drop's own copy of web#9 would
    // stand in for it.
    const views = namedViewsOf(
      readOf(["api"], [item(1, inSprint), item(2, planned("a3"))], 2),
      claimsOf([[null, web(null).repoId]]),
    )

    expect(sprintOf(views)).toEqual(["acme/api#1"])
    expect(views.placedBy.get("acme/api#2")).toBeUndefined()
  })

  it("shows it nowhere after a refusal said another repository has the key's name, until the answer to a request sent after it says the name is the issue's repository's", async () => {
    // An estimate of web#8 came back 409 issue_replaced while an earlier one was on its way. The
    // earlier one's answer, which came last, names web#8 under web's own repository, as the claims
    // do since, but the server read it before the refusal; an estimate sent after the refusal
    // gives the name back.
    const queryClient = new QueryClient()
    keepNameOwners(queryClient)
    const estimate = { org: "acme", repo: "web", repoId: web(null).repoId, number: 8 }
    const answer = { key: "acme/web#8", repoId: web(null).repoId, number: 8, plan: null }
    const estimated = (send: () => Promise<typeof answer>) =>
      heardWrite(queryClient, "acme", PlanResult, send, askedIn(estimate))
    let land = (_: typeof answer) => {}
    const earlier = estimated(() => new Promise((resolve) => (land = resolve)))
    const refusal = new RequestFailed("Another issue", 409, "issue_replaced")
    await expect(estimated(() => Promise.reject(refusal))).rejects.toBe(refusal)
    land(answer)
    await earlier
    const viewsNow = () =>
      namedViewsOf(seen, claimsOf([["web", web(null).repoId]]), refusalsOf(queryClient).names)

    expect(viewsNow().placedBy.get("acme/api#2")).toBeUndefined()

    await estimated(() => Promise.resolve(answer))

    expect(viewsNow().placedBy.get("acme/api#2")?.rank).toBe(named)
  })

  it("shows it beside the issue as the read it was made on has it once the newest claims put the issue under no key", () => {
    // An answer to another write said web is site now; no read lists site#9 yet, and the read the
    // drop was made on, which lists web#9, shows it under no key. The server reads web#9 at the old
    // name, which Forgejo redirects.
    const views = namedViewsOf(seen, claimsOf([["site", web(null).repoId]]))

    expect(sprintOf(views)).toEqual(["acme/api#2", "acme/api#1"])
    expect(views.placedBy.get("acme/api#2")?.rank).toBe(named)
  })

  it("shows a Retry beside the issue under its repository's new name, which the read it was made after lists", () => {
    // The drop beside web#9 failed; a read since lists the issue as site#9, and the Retry sends the
    // failed request again, which names web#9 and web's id.
    const site = siteOf(planned("a1", { sprint: 7 }))
    const after = readOf(["api", "site"], [site, item(1, inSprint), item(2, planned("a3"))], 2)
    const reads: OrgReads = {
      boards: new Map(),
      plans: new Map([["default", after]]),
      saved: new Map(),
      known: new Map(),
      history: new Map(),
      batches: [],
      sprintsSeen: [],
      seen: new Map(),
      dead: new Map(),
      archived: new Map(),
      states: new Map(),
      owners: claimsOf([
        ["api", item(1, null).repoId],
        ["site", web(null).repoId],
      ]),
      knownSprints: new Map(),
      listed: new Map(),
      replaced: new Map(),
    }
    const retry = madePlacement(namedDrop, aheadOf(reads), "retry")
    const views = project(reads, { ...NO_WRITES, pending: [retry] })

    expect(sprintOf(views)).toEqual(["acme/site#9", "acme/api#2", "acme/api#1"])
    expect(views.placedBy.get("acme/api#2")?.rank).toBe(retry)
  })

  it("shows a Retry beside the issue as the read it was made after has it once the newest claims put the issue under no key", () => {
    // The drop beside web#9 failed; an answer to another write said web is site since, and no read
    // lists site#9 yet. The Retry sends the failed request again, which the server takes.
    const reads: OrgReads = {
      boards: new Map(),
      plans: new Map([["default", seen]]),
      saved: new Map(),
      known: new Map(),
      history: new Map(),
      batches: [],
      sprintsSeen: [],
      seen: new Map(),
      dead: new Map(),
      archived: new Map(),
      states: new Map(),
      owners: claimsOf([["site", web(null).repoId]]),
      knownSprints: new Map(),
      listed: new Map(),
      replaced: new Map(),
    }
    const retry = madePlacement(namedDrop, aheadOf(reads), "retry")
    const views = project(reads, { ...NO_WRITES, pending: [retry] })

    expect(sprintOf(views)).toEqual(["acme/api#2", "acme/api#1"])
    expect(views.placedBy.get("acme/api#2")?.rank).toBe(retry)
  })

  it("shows a Retry nowhere beside the issue under no key whose newest plan left the drop's list, once no read lists it", () => {
    // Round 125: the read lists web#9 in Sprint 7 at revision 1, the server answered it in the
    // backlog at revision 2, and an answer said web is site since. The Retry kept web#9 as that
    // read has it; once a read under settings without web replaced it, the copy stood in with its
    // first plan, though the server reads web#9 in the backlog and refuses the drop.
    const known = new Map([[identityOf(web(null)), planned("a1", { revision: 2 })]])
    const readsOf = (read: typeof seen): OrgReads => ({
      boards: new Map(),
      plans: new Map([["default", read]]),
      saved: new Map(),
      known,
      history: new Map(),
      batches: [],
      sprintsSeen: [],
      seen: new Map(),
      dead: new Map(),
      archived: new Map(),
      states: new Map(),
      owners: claimsOf([["site", web(null).repoId]]),
      knownSprints: new Map(),
      listed: new Map(),
      replaced: new Map(),
    })
    const retry = madePlacement(namedDrop, aheadOf(readsOf(seen)), "retry")
    const viewsAfter = (read: typeof seen) =>
      project(readsOf(read), { ...NO_WRITES, pending: [retry] })

    expect(viewsAfter(seen).placedBy.get("acme/api#2")).toBeUndefined()
    const later = viewsAfter(readOf(["api"], [item(1, inSprint), item(2, planned("a3"))], 2))
    expect(sprintOf(later)).toEqual(["acme/api#1"])
    expect(later.placedBy.get("acme/api#2")).toBeUndefined()
  })

  it("shows nowhere a placement that rests on a drop the server refuses, beside a name the newest claims give to another repository or an issue a newer read lists in another list", () => {
    // Round 125: a drop of api#2 beside api#1 rests on the drop of api#1 above web#9 in Sprint 7,
    // which the server refuses, since it reads web#9 as the issue of the repository that took the
    // name; the page then does not send the drop of api#2 (`NeighbourNotSaved`), though api#1 is in
    // Sprint 7 either way.
    const visible = new Map(
      seen.data.items.map((each) => [each.key, { data: each, readAt: 1, landedAt: 1 }]),
    )
    const first = madePlacement(
      {
        org: "acme",
        board: "default",
        shown: item(1, inSprint),
        sprints: [],
        from: [{ sprint: 7, listChanges: 1 }],
        placement: {
          key: "acme/api#1",
          toSprint: 7,
          target: {
            _tag: "Between",
            afterKey: null,
            beforeKey: "acme/web#9",
            beforeRepoId: web(null).repoId,
          },
        },
      },
      { ...NOTHING_AHEAD, read: visible },
    )
    const resting = madePlacement(
      {
        org: "acme",
        board: "default",
        shown: item(2, planned("a3")),
        sprints: [],
        from: [{ sprint: null, listChanges: 0 }],
        placement: {
          key: "acme/api#2",
          toSprint: 7,
          target: {
            _tag: "Between",
            afterKey: "acme/api#1",
            beforeKey: null,
            afterRepoId: item(1, null).repoId,
          },
        },
      },
      {
        ...NOTHING_AHEAD,
        writes: [first],
        placedBy: new Map([["acme/api#1", { rank: first }]]),
        read: visible,
      },
    )
    const viewsWith = (owners: NameOwners, read = seen) =>
      project(
        {
          boards: new Map(),
          plans: new Map([["default", read]]),
          saved: new Map(),
          known: new Map(),
          history: new Map(),
          batches: [],
          sprintsSeen: [],
          seen: new Map(),
          dead: new Map(),
          archived: new Map(),
          states: new Map(),
          owners,
          knownSprints: new Map(),
          listed: new Map(),
          replaced: new Map(),
        },
        { ...NO_WRITES, pending: [first, resting] },
      )

    expect(viewsWith(NO_NAME_CLAIMS).placedBy.get("acme/api#2")?.rank).toBe(resting)
    const taken = viewsWith(claimsOf([["web", testRepoId("next")]]))
    expect(taken.placedBy.get("acme/api#1")).toBeUndefined()
    expect(taken.placedBy.get("acme/api#2")).toBeUndefined()
    expect(sprintOf(taken)).toEqual(["acme/api#1"])
    // Round 126: a newer read lists web#9 in the backlog, so the server refuses the drop of api#1
    // above it (409 neighbour_moved), and the page then does not send the drop of api#2.
    const left = viewsWith(
      NO_NAME_CLAIMS,
      readOf(
        ["api", "web"],
        [web(planned("a1", { revision: 2 })), item(1, inSprint), item(2, planned("a3"))],
        2,
      ),
    )
    expect(left.placedBy.get("acme/api#1")).toBeUndefined()
    expect(left.placedBy.get("acme/api#2")).toBeUndefined()
    expect(sprintOf(left)).toEqual(["acme/api#1"])
  })

  it("shows it nowhere once a newer read lists the issue under its repository's new name, whatever the answer to the write the drop rests on", () => {
    // The drop rests on the member's move of web#9, saved in Sprint 7 at revision 2. web was renamed
    // site since, and a newer read lists the issue back in the backlog at revision 3.
    const keptWeb = web(planned("a1", { sprint: 7 }))
    const move = madeMove(
      {
        org: "acme",
        board: "other",
        repo: "web",
        repoId: testRepoId("web"),
        number: 9,
        fromColumn: "todo",
        cardMove: { key: "acme/web#9", toColumn: "todo", target: { _tag: "End", end: "top" } },
      },
      { ahead: NOTHING_AHEAD, origin: "board", madeAt: "2026-11-09T12:00:00Z" },
    )
    const resting = madePlacement(
      {
        org: "acme",
        board: "default",
        shown: item(2, planned("a3")),
        sprints: [],
        from: [{ sprint: null, listChanges: 0 }],
        placement: {
          key: "acme/api#2",
          toSprint: 7,
          target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/api#1" },
        },
      },
      {
        ...NOTHING_AHEAD,
        writes: [move],
        placedBy: new Map([["acme/web#9", { rank: move }]]),
        read: new Map([["acme/web#9", { data: keptWeb, readAt: 1 }]]),
      },
    )
    const answer = { card: { ...keptWeb, plan: planned("a1", { sprint: 7, revision: 2 }) } }
    const views = project(
      {
        boards: new Map(),
        plans: new Map([
          [
            "default",
            readOf(
              ["api", "site"],
              [siteOf(planned("a1", { revision: 3 })), item(1, inSprint), item(2, planned("a3"))],
              2,
            ),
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
      },
      { ...NO_WRITES, pending: [resting], answers: new Map([[move, answer]]) },
    )

    expect(sprintOf(views)).toEqual(["acme/api#1"])
    expect(views.placedBy.get("acme/api#2")).toBeUndefined()
  })

  it("shows it nowhere once a read lists another repository's issue under the name a newer read lists the issue under, though the drop took the later answer to the write it rests on", () => {
    // The drop rests on the member's move of web#9, saved in Sprint 7 at revision 2. A board read
    // before the save but listed after web was renamed site has site#9 in the sprint at revision
    // 1; a read later still lists another repository's issue under site#9.
    const keptWeb = web(planned("a1", { sprint: 7 }))
    const move = madeMove(
      {
        org: "acme",
        board: "other",
        repo: "web",
        repoId: testRepoId("web"),
        number: 9,
        fromColumn: "todo",
        cardMove: { key: "acme/web#9", toColumn: "todo", target: { _tag: "End", end: "top" } },
      },
      { ahead: NOTHING_AHEAD, origin: "board", madeAt: "2026-11-09T12:00:00Z" },
    )
    const resting = madePlacement(
      {
        org: "acme",
        board: "default",
        shown: item(2, planned("a3")),
        sprints: [],
        from: [{ sprint: null, listChanges: 0 }],
        placement: {
          key: "acme/api#2",
          toSprint: 7,
          target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/api#1" },
        },
      },
      {
        ...NOTHING_AHEAD,
        writes: [move],
        placedBy: new Map([["acme/web#9", { rank: move }]]),
        read: new Map([["acme/web#9", { data: keptWeb, readAt: 1 }]]),
      },
    )
    const answer = { card: { ...keptWeb, plan: planned("a1", { sprint: 7, revision: 2 }) } }
    const listed = readOf(["site"], [siteOf(planned("a1", { sprint: 7 }))], 2)
    const other = {
      ...listed,
      data: { ...listed.data, board: { ...listed.data.board, id: "other" } },
    }
    const taken = { ...siteOf(planned("a0")), repoId: testRepoId("next") }
    const views = project(
      {
        boards: new Map(),
        plans: new Map([
          ["other", other],
          [
            "default",
            readOf(["api", "site"], [taken, item(1, inSprint), item(2, planned("a3"))], 3),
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
      },
      { ...NO_WRITES, pending: [resting], answers: new Map([[move, answer]]) },
    )

    expect(sprintOf(views)).toEqual(["acme/api#1"])
    expect(views.placedBy.get("acme/api#2")).toBeUndefined()
  })

  it("takes the issue as a newer read lists it under its repository's new name over the answer of the same revision to the write the drop rests on", () => {
    // The drop rests on the member's move of web#9, saved open in the backlog at revision 2. web was
    // renamed site since, and someone closed the issue, which a newer board lists at revision 2.
    const keptWeb = web(planned("a5"))
    const move = madeMove(
      {
        org: "acme",
        board: "other",
        repo: "web",
        repoId: testRepoId("web"),
        number: 9,
        fromColumn: "todo",
        cardMove: { key: "acme/web#9", toColumn: "todo", target: { _tag: "End", end: "top" } },
      },
      { ahead: NOTHING_AHEAD, origin: "board", madeAt: "2026-11-09T12:00:00Z" },
    )
    const resting = madePlacement(
      {
        org: "acme",
        board: "default",
        shown: item(2, planned("a3")),
        sprints: [],
        from: [{ sprint: null, listChanges: 0 }],
        placement: {
          key: "acme/api#2",
          toSprint: null,
          target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/api#4" },
        },
      },
      {
        ...NOTHING_AHEAD,
        writes: [move],
        placedBy: new Map([["acme/web#9", { rank: move }]]),
        read: new Map([["acme/web#9", { data: keptWeb, readAt: 1 }]]),
      },
    )
    const answer = { card: { ...keptWeb, plan: planned("a5", { revision: 2 }) } }
    const closed = {
      ...siteOf(planned("a5", { revision: 2 })),
      state: "closed" as const,
      closedAt: "2026-11-10T09:00:00Z",
    }
    const board: Board = {
      org: "acme",
      board: { ...backlog.board, id: "other", repos: ["site"] },
      viewerCanArrange: true,
      columns: backlog.columns,
      allColumns: backlog.columns,
      cards: [closed],
      failedRepos: [],
      readRepos: [{ repo: "site", repoId: testRepoId("api") }],
      closedSince: "2026-10-24T09:00:00.000Z",
      sprint: null,
      sprintSince: null,
      sprintLimit: "2026-08-09T09:00:00.000Z",
    }
    const views = project(
      {
        boards: new Map([["other", { data: board, readAt: 2 }]]),
        plans: new Map([
          ["default", readOf(["api", "web"], [item(2, planned("a3")), item(4, planned("a7"))], 1)],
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
      },
      { ...NO_WRITES, pending: [resting], answers: new Map([[move, answer]]) },
    )
    expect(views.placedBy.get("acme/api#2")).toBeUndefined()
  })

  it("takes the issue as the answer to the write the drop rests on has it under the old name, though a newer read lists it closed under its repository's new name", () => {
    // The drop rests on the member's move of web#9, which reopened it in the backlog at revision 2,
    // as the session knows. web was renamed site, and a board read before the move was saved lists
    // the issue closed at revision 1.
    const keptWeb = web(planned("a5"))
    const move = madeMove(
      {
        org: "acme",
        board: "other",
        repo: "web",
        repoId: testRepoId("web"),
        number: 9,
        fromColumn: "done",
        cardMove: { key: "acme/web#9", toColumn: "todo", target: { _tag: "End", end: "top" } },
      },
      { ahead: NOTHING_AHEAD, origin: "board", madeAt: "2026-11-09T12:00:00Z" },
    )
    const resting = madePlacement(
      {
        org: "acme",
        board: "default",
        shown: item(2, planned("a3")),
        sprints: [],
        from: [{ sprint: null, listChanges: 0 }],
        placement: {
          key: "acme/api#2",
          toSprint: null,
          target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/api#4" },
        },
      },
      {
        ...NOTHING_AHEAD,
        writes: [move],
        placedBy: new Map([["acme/web#9", { rank: move }]]),
        read: new Map([["acme/web#9", { data: keptWeb, readAt: 1 }]]),
      },
    )
    const reopened = planned("a5", { revision: 2 })
    const closed = {
      ...siteOf(planned("a5")),
      state: "closed" as const,
      closedAt: "2026-11-10T09:00:00Z",
    }
    const board: Board = {
      org: "acme",
      board: { ...backlog.board, id: "other", repos: ["site"] },
      viewerCanArrange: true,
      columns: backlog.columns,
      allColumns: backlog.columns,
      cards: [closed],
      failedRepos: [],
      readRepos: [{ repo: "site", repoId: testRepoId("api") }],
      closedSince: "2026-10-24T09:00:00.000Z",
      sprint: null,
      sprintSince: null,
      sprintLimit: "2026-08-09T09:00:00.000Z",
    }
    const views = project(
      {
        boards: new Map([["other", { data: board, readAt: 2 }]]),
        plans: new Map([
          ["default", readOf(["api", "web"], [item(2, planned("a3")), item(4, planned("a7"))], 1)],
        ]),
        saved: new Map(),
        known: new Map([[identityOf(keptWeb), reopened]]),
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
      {
        ...NO_WRITES,
        pending: [resting],
        answers: new Map([[move, { card: { ...keptWeb, plan: reopened } }]]),
      },
    )

    // The server takes a neighbour under the name its repository had, which Forgejo redirects, and
    // finds it where the move's answer left it, open in the backlog, so api#2 goes between it and
    // api#4.
    expect(views.placedBy.get("acme/api#2")).toBeDefined()
    const shown = planLists(views.plans.get("default") as Plan).backlog
    expect(keys(shown)).toEqual(["acme/api#2", "acme/api#4"])
    const rank = shown[0]?.plan?.rank ?? ""
    expect(rank > "a5" && rank < "a7").toBe(true)
  })

  it("takes a new issue the drop rests on as a read since lists it under its repository's new name", () => {
    // The member dropped api#2 beside a new issue on its way, which the server saved as web#9 in
    // Sprint 7; web was renamed site since, and a newer read lists the issue in the backlog.
    const create = madeCreate(
      { org: "acme", board: "default" },
      { repo: "web", repoId: testRepoId("api"), title: "New", column: "todo", sprint: 7 },
      "2026-11-09T12:00:00Z",
    )
    const resting = madePlacement(
      {
        org: "acme",
        board: "default",
        shown: item(2, planned("a3")),
        sprints: [],
        from: [{ sprint: null, listChanges: 0 }],
        placement: {
          key: "acme/api#2",
          toSprint: 7,
          target: { _tag: "Between", afterKey: create.key, beforeKey: "acme/api#1" },
        },
      },
      {
        ...NOTHING_AHEAD,
        writes: [create],
        placedBy: new Map([[create.key, { column: create, rank: create }]]),
      },
    )
    const answer = { card: web(planned("a1", { sprint: 7 })) }
    const viewsWith = (items: ReadonlyArray<PlanItem>) =>
      project(
        {
          boards: new Map(),
          plans: new Map([["default", readOf(["api", "site", "web"], items, 2)]]),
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
        {
          ...NO_WRITES,
          pending: [resting],
          answers: new Map([[create, answer]]),
          created: new Map([[create.key, { key: "acme/web#9", repoId: testRepoId("api") }]]),
        },
      )
    const issues = [
      siteOf(planned("a1", { revision: 2 })),
      item(1, inSprint),
      item(2, planned("a3")),
    ]

    const renamed = viewsWith(issues)
    expect(sprintOf(renamed)).toEqual(["acme/api#1"])
    expect(renamed.placedBy.get("acme/api#2")).toBeUndefined()
    // A repository that took the name web since has an issue 9 in the sprint, which is not the one.
    const taken = { ...web(planned("a0", { sprint: 7 })), repoId: testRepoId("next") }
    const replaced = viewsWith([taken, ...issues])
    expect(sprintOf(replaced)).toEqual(["acme/web#9", "acme/api#1"])
    expect(replaced.placedBy.get("acme/api#2")).toBeUndefined()
  })

  it("shows it beside a new issue the drop rests on as the plan the answer went on lists it, once the newest claims put that under no key", () => {
    // The member dropped api#2 beside a new issue on its way, which the server saved as web#9 in
    // Sprint 7, and the answer went on the cached plan. An answer to another write said web is site
    // since, and no read lists site#9 yet; the server reads web#9 at the old name.
    const create = madeCreate(
      { org: "acme", board: "default" },
      { repo: "web", repoId: web(null).repoId, title: "New", column: "todo", sprint: 7 },
      "2026-11-09T12:00:00Z",
    )
    const resting = madePlacement(
      {
        org: "acme",
        board: "default",
        shown: item(2, planned("a3")),
        sprints: [],
        from: [{ sprint: null, listChanges: 0 }],
        placement: {
          key: "acme/api#2",
          toSprint: 7,
          target: { _tag: "Between", afterKey: create.key, beforeKey: "acme/api#1" },
        },
      },
      {
        ...NOTHING_AHEAD,
        writes: [create],
        placedBy: new Map([[create.key, { column: create, rank: create }]]),
      },
    )
    const saved = web(planned("a1", { sprint: 7 }))
    const views = project(
      {
        boards: new Map(),
        plans: new Map([
          [
            "default",
            readOf(["api", "web"], [saved, item(1, inSprint), item(2, planned("a3"))], 2),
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
        owners: claimsOf([["site", web(null).repoId]]),
        knownSprints: new Map(),
        listed: new Map(),
        replaced: new Map(),
      },
      {
        ...NO_WRITES,
        pending: [resting],
        answers: new Map([[create, { card: saved }]]),
        created: new Map([[create.key, { key: "acme/web#9", repoId: web(null).repoId }]]),
      },
    )

    expect(sprintOf(views)).toEqual(["acme/api#2", "acme/api#1"])
    expect(views.placedBy.get("acme/api#2")?.rank).toBe(resting)
  })

  it("shows it nowhere once a read lists another repository's issue under the name a read since lists the new issue the drop rests on under, though the drop took the answer's later plan", () => {
    // The member dropped api#2 beside a new issue on its way, which the server saved as web#9 in
    // Sprint 7. Another board's read, listed after web was renamed site, has site#9 without its
    // plan yet; a read later still lists another repository's issue under site#9.
    const create = madeCreate(
      { org: "acme", board: "default" },
      { repo: "web", repoId: testRepoId("api"), title: "New", column: "todo", sprint: 7 },
      "2026-11-09T12:00:00Z",
    )
    const resting = madePlacement(
      {
        org: "acme",
        board: "default",
        shown: item(2, planned("a3")),
        sprints: [],
        from: [{ sprint: null, listChanges: 0 }],
        placement: {
          key: "acme/api#2",
          toSprint: 7,
          target: { _tag: "Between", afterKey: create.key, beforeKey: "acme/api#1" },
        },
      },
      {
        ...NOTHING_AHEAD,
        writes: [create],
        placedBy: new Map([[create.key, { column: create, rank: create }]]),
      },
    )
    const answer = { card: web(planned("a1", { sprint: 7 })) }
    const listed = readOf(["site"], [siteOf(null)], 2)
    const other = {
      ...listed,
      data: { ...listed.data, board: { ...listed.data.board, id: "other" } },
    }
    const taken = { ...siteOf(planned("a0")), repoId: testRepoId("next") }
    const views = project(
      {
        boards: new Map(),
        plans: new Map([
          ["other", other],
          [
            "default",
            readOf(["api", "site"], [taken, item(1, inSprint), item(2, planned("a3"))], 3),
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
      },
      {
        ...NO_WRITES,
        pending: [resting],
        answers: new Map([[create, answer]]),
        created: new Map([[create.key, { key: "acme/web#9", repoId: testRepoId("api") }]]),
      },
    )

    expect(sprintOf(views)).toEqual(["acme/api#1"])
    expect(views.placedBy.get("acme/api#2")).toBeUndefined()
  })

  it("takes a new issue the drop rests on as a newer board lists it under its repository's new name, though an older plan lists it under the name it was saved under", () => {
    // The member dropped api#2 in the backlog below a new issue on its way, saved as web#9. The
    // plan, read before web was renamed site, lists it open; another board, read since, lists it
    // closed at the same revision.
    const create = madeCreate(
      { org: "acme", board: "default" },
      { repo: "web", repoId: testRepoId("api"), title: "New", column: "todo" },
      "2026-11-09T12:00:00Z",
    )
    const resting = madePlacement(
      {
        org: "acme",
        board: "default",
        shown: item(2, planned("a3")),
        sprints: [],
        from: [{ sprint: null, listChanges: 0 }],
        placement: {
          key: "acme/api#2",
          toSprint: null,
          target: { _tag: "Between", afterKey: create.key, beforeKey: "acme/api#4" },
        },
      },
      {
        ...NOTHING_AHEAD,
        writes: [create],
        placedBy: new Map([[create.key, { column: create, rank: create }]]),
      },
    )
    const closed = {
      ...siteOf(planned("a1")),
      state: "closed" as const,
      closedAt: "2026-11-10T09:00:00Z",
    }
    const board: Board = {
      org: "acme",
      board: { ...backlog.board, id: "other", repos: ["site"] },
      viewerCanArrange: true,
      columns: backlog.columns,
      allColumns: backlog.columns,
      cards: [closed],
      failedRepos: [],
      readRepos: [{ repo: "site", repoId: testRepoId("api") }],
      closedSince: "2026-10-24T09:00:00.000Z",
      sprint: null,
      sprintSince: null,
      sprintLimit: "2026-08-09T09:00:00.000Z",
    }
    const views = project(
      {
        boards: new Map([["other", { data: board, readAt: 2 }]]),
        plans: new Map([
          [
            "default",
            readOf(
              ["api", "web"],
              [web(planned("a1")), item(2, planned("a3")), item(4, planned("a7"))],
              1,
            ),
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
      },
      {
        ...NO_WRITES,
        pending: [resting],
        answers: new Map([[create, { card: web(planned("a1")) }]]),
        created: new Map([[create.key, { key: "acme/web#9", repoId: testRepoId("api") }]]),
      },
    )

    expect(views.placedBy.get("acme/api#2")).toBeUndefined()
  })

  it("shows a drop beside a saved new issue nowhere once a read of its board under the settings it showed no longer names the issue's repository, though another board lists the issue", () => {
    // The member dropped api#2 in Sprint 7 below a new issue on its way, saved as web#9 there.
    // Another board lists the issue; the drop's board, read since under the same settings, no
    // longer names web.
    const create = madeCreate(
      { org: "acme", board: "default" },
      { repo: "web", repoId: testRepoId("api"), title: "New", column: "todo", sprint: 7 },
      "2026-11-09T12:00:00Z",
    )
    const resting = madePlacement(
      {
        org: "acme",
        board: "default",
        shown: item(2, planned("a3")),
        sprints: [],
        from: [{ sprint: null, listChanges: 0 }],
        placement: {
          key: "acme/api#2",
          toSprint: 7,
          target: { _tag: "Between", afterKey: create.key, beforeKey: "acme/api#1" },
        },
      },
      {
        ...NOTHING_AHEAD,
        writes: [create],
        placedBy: new Map([[create.key, { column: create, rank: create }]]),
        settings: new Map([["default", { version: 1, repos: ["api", "web"] }]]),
      },
    )
    const listed = readOf(["web"], [web(planned("a1", { sprint: 7 }))], 1)
    const other = {
      ...listed,
      data: { ...listed.data, board: { ...listed.data.board, id: "other" } },
    }
    const views = project(
      {
        boards: new Map(),
        plans: new Map([
          ["other", other],
          ["default", readOf(["api"], [item(1, inSprint), item(2, planned("a3"))], 2)],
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
      },
      {
        ...NO_WRITES,
        pending: [resting],
        answers: new Map([[create, { card: web(planned("a1", { sprint: 7 })) }]]),
        created: new Map([[create.key, { key: "acme/web#9", repoId: testRepoId("api") }]]),
      },
    )

    expect(sprintOf(views)).toEqual(["acme/api#1"])
    expect(views.placedBy.get("acme/api#2")).toBeUndefined()
  })

  it("takes the issue as a newer read lists it under its repository's new name, though a later read lists another repository's issue under that name", () => {
    // web was renamed site; another board's plan lists the issue back in the backlog, and the
    // drop's board's later plan lists the issue of a repository that took the name site since.
    const listed = readOf(["api", "site"], [siteOf(planned("a0"))], 2)
    const other = {
      ...listed,
      data: { ...listed.data, board: { ...listed.data.board, id: "other" } },
    }
    const taken = { ...siteOf(planned("a5", { sprint: 7 })), repoId: testRepoId("next") }
    const views = project(
      {
        boards: new Map(),
        plans: new Map([
          ["other", other],
          [
            "default",
            readOf(["api", "site"], [taken, item(1, inSprint), item(2, planned("a3"))], 3),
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
      },
      { ...NO_WRITES, pending: [drop] },
    )

    expect(sprintOf(views)).toEqual(["acme/api#1", "acme/site#9"])
    expect(views.placedBy.get("acme/api#2")).toBeUndefined()
  })

  it("takes the issue as a read that lists it has it over what the drop kept", () => {
    // The member saw web#9 in the backlog; a read since lists it in the sprint.
    const before = readOf(
      ["api", "web"],
      [web(planned("a0")), item(1, inSprint), item(2, planned("a3"))],
      1,
    )
    const views = viewsOf(
      readOf(
        ["api", "web"],
        [web(planned("a1", { sprint: 7 })), item(1, inSprint), item(2, planned("a3"))],
        2,
      ),
      dropBy(before),
    )
    expect(sprintOf(views)).toEqual(["acme/web#9", "acme/api#2", "acme/api#1"])
    // Kept alone, the issue would be in the backlog, and the drop shows nowhere.
    const lost = viewsOf(
      readOf(["api"], [item(1, inSprint), item(2, planned("a3"))], 2),
      dropBy(before),
    )
    expect(sprintOf(lost)).toEqual(["acme/api#1"])
  })

  it("takes the issue as the drop kept it over an older read that lists it, which shows it as it has it", () => {
    // Another board's plan, read before web#9 went into the sprint, lists it in the backlog; the
    // drop saw it in the sprint, at the revision that move gave it.
    const older = readOf(["api", "web"], [web(planned("a0"))], 0)
    const other = { ...older, data: { ...older.data, board: { ...older.data.board, id: "other" } } }
    const drop = dropBy(
      readOf(
        ["api", "web"],
        [web(planned("a1", { sprint: 7, revision: 2 })), item(1, inSprint), item(2, planned("a3"))],
        1,
      ),
    )
    const views = project(
      {
        boards: new Map(),
        plans: new Map([
          ["other", other],
          ["default", readOf(["api"], [item(1, inSprint), item(2, planned("a3"))], 2)],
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
      },
      { ...NO_WRITES, pending: [drop] },
    )
    expect(sprintOf(views)).toEqual(["acme/api#2", "acme/api#1"])
    expect(views.placedBy.get("acme/api#2")?.rank).toBe(drop)
    const shown = views.plans.get("other")?.items.find((each) => each.key === "acme/web#9")
    expect(shown?.plan).toEqual(planned("a0"))
  })

  it("places a drop by its own copy of an issue, never by an older copy another drop kept", () => {
    // Another board's plan, read first, lists web#9 in the sprint. The first drop kept web#9 from a
    // read sent later that had it in the backlog, as before the member's own saved write of it.
    const listed = readOf(["api", "web"], [web(planned("a1", { sprint: 7 }))], 1)
    const other = {
      ...listed,
      data: { ...listed.data, board: { ...listed.data.board, id: "other" } },
    }
    const stale = new Map([["acme/web#9", { data: web(planned("a0")), readAt: 2 }]])
    const place = (key: string, toSprint: number | null, beforeKey: string | null) =>
      ({ key, toSprint, target: { _tag: "Between", afterKey: "acme/web#9", beforeKey } }) as const
    const first = madePlacement(
      {
        org: "acme",
        board: "default",
        shown: item(2, planned("a3")),
        sprints: [],
        from: [{ sprint: null, listChanges: 0 }],
        placement: place("acme/api#2", null, null),
      },
      { ...NOTHING_AHEAD, read: stale },
    )
    const second = madePlacement(
      {
        org: "acme",
        board: "default",
        shown: item(3, planned("a4")),
        sprints: [],
        from: [{ sprint: null, listChanges: 0 }],
        placement: place("acme/api#3", 7, "acme/api#1"),
      },
      {
        ...NOTHING_AHEAD,
        read: new Map([["acme/web#9", { data: web(planned("a1", { sprint: 7 })), readAt: 1 }]]),
      },
    )
    const views = project(
      {
        boards: new Map(),
        plans: new Map([
          ["other", other],
          [
            "default",
            readOf(["api"], [item(1, inSprint), item(2, planned("a3")), item(3, planned("a4"))], 3),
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
      },
      { ...NO_WRITES, pending: [first, second] },
    )

    expect(sprintOf(views)).toEqual(["acme/api#3", "acme/api#1"])
    expect(views.placedBy.get("acme/api#3")?.rank).toBe(second)
  })

  it("rolls an issue two drops kept over a close between them, closed in one copy, as the server rolls over every issue of a repository its board does not read", () => {
    // No read lists web#9. The first drop kept it closed in Sprint 7 from a read sent later than the
    // one the second drop kept it open from. A close of Sprint 7 into Sprint 8 comes between them;
    // the board does not read web, so the close rolls web#9's one plan over, whatever its state, and
    // the second drop goes into Sprint 8 beside it.
    const next: Sprint = { ...SPRINT, id: 8, name: "Sprint 8", startsOn: "2026-11-16" }
    const base = planOf([item(1, inSprint), item(2, planned("a3")), item(3, planned("a4"))])
    const read = {
      data: { ...base, sprints: [{ ...SPRINT, state: "active" as const }, next] },
      readAt: 3,
    }
    const keptWeb = (state: "open" | "closed", readAt: number) =>
      new Map([["acme/web#9", { data: { ...web(planned("a1", { sprint: 7 })), state }, readAt }]])
    const place = (shown: PlanItem, toSprint: number) =>
      madePlacement(
        {
          org: "acme",
          board: "default",
          shown,
          sprints: [],
          from: [{ sprint: null, listChanges: 0 }],
          placement: {
            key: shown.key,
            toSprint,
            target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/api#1" },
          },
        },
        {
          ...NOTHING_AHEAD,
          read: keptWeb(toSprint === 7 ? "closed" : "open", toSprint === 7 ? 2 : 1),
        },
      )
    const first = place(item(2, planned("a3")), 7)
    const second = place(item(3, planned("a4")), 8)
    const close: SprintClose = {
      _tag: "SprintClose",
      org: "acme",
      board: "default",
      sprint: 7,
      version: 1,
      rollover: 8,
    }
    const viewsWith = (pending: ReadonlyArray<OrgWrite>) =>
      project(
        {
          boards: new Map(),
          plans: new Map([["default", read]]),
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
        {
          ...NO_WRITES,
          pending,
          changing: [{ _tag: "Sprint", write: close, after: pending.length - 1 }],
        },
      )

    for (const views of [viewsWith([second]), viewsWith([first, second])]) {
      const into = planLists(views.plans.get("default") as Plan).planned[0]
      expect(into?.sprint.id).toBe(8)
      expect(keys(into?.items ?? []).filter((key) => key !== "acme/api#2")).toEqual([
        "acme/api#3",
        "acme/api#1",
      ])
      expect(views.placedBy.get("acme/api#3")?.rank).toBe(second)
    }
  })

  for (const renamed of [false, true]) {
    it(`shows a drop beside an issue as the member's saved close of its sprint answered it${renamed ? ", under the name its repository took since" : ""}`, () => {
      // The member closed Sprint 7 into Sprint 8 and dropped api#3 between web#9 and api#1 there
      // while the close was on its way. The close is saved and answered both rolled over; no read
      // lists web#9, which the drop kept in Sprint 7.
      const next: Sprint = { ...SPRINT, id: 8, name: "Sprint 8", startsOn: "2026-11-16" }
      const rolled = (rank: string) => planned(rank, { sprint: 8, listChanges: 2, revision: 2 })
      const base = planOf([item(1, rolled("a2")), item(3, planned("a4"))])
      const read = { data: { ...base, sprints: [next] }, readAt: 3 }
      const keptWeb = web(planned("a1", { sprint: 7 }))
      const drop = madePlacement(
        {
          org: "acme",
          board: "default",
          shown: item(3, planned("a4")),
          sprints: [],
          from: [{ sprint: null, listChanges: 0 }],
          placement: {
            key: "acme/api#3",
            toSprint: 8,
            target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/api#1" },
          },
        },
        { ...NOTHING_AHEAD, read: new Map([["acme/web#9", { data: keptWeb, readAt: 2 }]]) },
      )
      const close: SprintClose = {
        _tag: "SprintClose",
        org: "acme",
        board: "default",
        sprint: 7,
        version: 1,
        rollover: 8,
      }
      const closed = {
        sprint: { ...SPRINT, state: "closed" as const, version: 2 },
        rolledOver: 2,
        kept: 0,
        moved: [
          {
            key: renamed ? "acme/site#9" : "acme/web#9",
            repoId: keptWeb.repoId,
            number: 9,
            plan: rolled("a1"),
          },
          { key: "acme/api#1", repoId: testRepoId("api"), number: 1, plan: rolled("a2") },
        ],
      }
      const views = project(
        {
          boards: new Map(),
          plans: new Map([["default", read]]),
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
        { ...NO_WRITES, pending: [drop], endings: new Map([[close, closed]]) },
      )

      expect(sprintOf(views)).toEqual(["acme/api#3", "acme/api#1"])
      expect(views.placedBy.get("acme/api#3")?.rank).toBe(drop)
    })
  }

  it("keeps a drop's own copy of an issue where a close rolled it over when an estimate of the issue follows", () => {
    // Another board's older read has web#9 closed in Sprint 7; the drop kept it open from a later
    // read. The close rolls the drop's copy into Sprint 8, and the estimate moves it nowhere.
    const next: Sprint = { ...SPRINT, id: 8, name: "Sprint 8", startsOn: "2026-11-16" }
    const closedWeb = { ...web(planned("a1", { sprint: 7 })), state: "closed" as const }
    const listed = readOf(["api", "web"], [closedWeb], 1)
    const other = {
      ...listed,
      data: { ...listed.data, board: { ...listed.data.board, id: "other" } },
    }
    const base = planOf([item(1, inSprint), item(3, planned("a4"))])
    const read = {
      data: { ...base, sprints: [{ ...SPRINT, state: "active" as const }, next] },
      readAt: 3,
    }
    const estimate = madeEstimate(itemEstimate("acme", closedWeb, 5))
    const drop = madePlacement(
      {
        org: "acme",
        board: "default",
        shown: item(3, planned("a4")),
        sprints: [],
        from: [{ sprint: null, listChanges: 0 }],
        placement: {
          key: "acme/api#3",
          toSprint: 8,
          target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/api#1" },
        },
      },
      {
        ...NOTHING_AHEAD,
        read: new Map([["acme/web#9", { data: web(planned("a1", { sprint: 7 })), readAt: 2 }]]),
      },
    )
    const close: SprintClose = {
      _tag: "SprintClose",
      org: "acme",
      board: "default",
      sprint: 7,
      version: 1,
      rollover: 8,
    }
    const views = project(
      {
        boards: new Map(),
        plans: new Map([
          ["other", other],
          ["default", read],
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
      },
      {
        ...NO_WRITES,
        pending: [estimate, drop],
        changing: [{ _tag: "Sprint", write: close, after: 0 }],
      },
    )

    const into = planLists(views.plans.get("default") as Plan).planned[0]
    expect(into?.sprint.id).toBe(8)
    expect(keys(into?.items ?? [])).toEqual(["acme/api#3", "acme/api#1"])
    expect(views.placedBy.get("acme/api#3")?.rank).toBe(drop)
  })

  for (const otherLists of ["it", "another repository's issue under its key", null] as const) {
    it(`shows a drop beside a New issue an estimate on its way ranked, though a settings save took the issue's repository off the drop's board${otherLists === null ? " and no read lists it" : ` and another board's older read lists ${otherLists}`}`, () => {
      // The drop's board listed web#9 in New when the member dropped api#2 out of Sprint 7 between
      // api#1 and web#9, which the estimate put in the backlog.
      const taken = { ...web(null), repoId: testRepoId("site") }
      const listed = readOf(["api", "web"], [otherLists === "it" ? web(null) : taken], 1)
      const other = {
        ...listed,
        data: { ...listed.data, board: { ...listed.data.board, id: "other" } },
      }
      const estimate = madeEstimate(itemEstimate("acme", web(null), 5))
      const drop = madePlacement(
        {
          org: "acme",
          board: "default",
          shown: item(2, inSprint),
          sprints: [],
          from: [{ sprint: 7, listChanges: 1 }],
          placement: {
            key: "acme/api#2",
            toSprint: null,
            target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/web#9" },
          },
        },
        {
          ...NOTHING_AHEAD,
          read: new Map([["acme/web#9", { data: web(null), readAt: 2 }]]),
          settings: new Map([["default", { version: 1, repos: ["api", "web"] }]]),
        },
      )
      // A save took web off the drop's board; its read since names api alone.
      const saved = readOf(["api"], [item(1, planned("a1")), item(2, inSprint)], 3)
      const read = {
        ...saved,
        data: { ...saved.data, board: { ...saved.data.board, version: 2 } },
      }
      const views = project(
        {
          boards: new Map(),
          plans: new Map([
            ...(otherLists === null ? [] : [["other", other] as const]),
            ["default", read],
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
        },
        { ...NO_WRITES, pending: [estimate, drop] },
      )

      expect(keys(planLists(views.plans.get("default") as Plan).backlog)).toEqual([
        "acme/api#1",
        "acme/api#2",
      ])
      expect(sprintOf(views)).toEqual([])
      expect(views.placedBy.get("acme/api#2")?.rank).toBe(drop)
      // The estimate shows the issue on no plan.
      expect(views.plans.get("default")?.items.map((each) => each.key)).not.toContain("acme/web#9")
      if (otherLists === "another repository's issue under its key") {
        expect(views.plans.get("other")?.items.find((each) => each.key === "acme/web#9")).toEqual(
          taken,
        )
      }
    })
  }

  for (const renamed of [false, true]) {
    it(`${renamed ? "shows nowhere" : "shows"} a drop beside a New issue an estimate on its way ranks${renamed ? ", once an answer said the issue's repository was renamed" : ""}`, () => {
      // The member estimated web#9, which had no plan, and dropped api#2 directly below it. With
      // web renamed site, the server refuses the estimate under web, and skips the drop.
      const estimate = madeEstimate(itemEstimate("acme", web(null), 5))
      const drop = madePlacement(
        {
          org: "acme",
          board: "default",
          shown: item(2, planned("a3")),
          sprints: [],
          from: [{ sprint: null, listChanges: 0 }],
          placement: {
            key: "acme/api#2",
            toSprint: null,
            target: {
              _tag: "Between",
              afterKey: "acme/web#9",
              beforeKey: null,
              afterRepoId: web(null).repoId,
            },
          },
        },
        {
          ...NOTHING_AHEAD,
          writes: [estimate],
          placedBy: new Map([["acme/web#9", { rank: estimate }]]),
          read: new Map([["acme/web#9", { data: web(null), readAt: 1 }]]),
        },
      )
      const views = project(
        {
          boards: new Map(),
          plans: new Map([
            [
              "default",
              readOf(
                ["api", "web"],
                [item(1, planned("a1")), item(2, planned("a3")), web(null)],
                1,
              ),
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
          owners: renamed ? claimsOf([["site", web(null).repoId]]) : NO_NAME_CLAIMS,
          knownSprints: new Map(),
          listed: new Map(),
          replaced: new Map(),
        },
        { ...NO_WRITES, pending: [estimate, drop] },
      )

      expect(views.placedBy.get("acme/api#2")?.rank).toBe(renamed ? undefined : drop)
    })
  }

  it("gives a New issue an estimate on its way ranks after every plan, a drop's copy of another repository's issue under its key included", () => {
    // A drop kept web#9 of the repository that took the name since, at a9.
    const taken = { ...web(planned("a9")), repoId: testRepoId("site") }
    const estimate = madeEstimate(itemEstimate("acme", web(null), 5))
    const drop = madePlacement(
      {
        org: "acme",
        board: "default",
        shown: item(2, planned("a3")),
        sprints: [],
        from: [{ sprint: null, listChanges: 0 }],
        placement: {
          key: "acme/api#2",
          toSprint: null,
          target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/web#9" },
        },
      },
      { ...NOTHING_AHEAD, read: new Map([["acme/web#9", { data: taken, readAt: 2 }]]) },
    )
    const views = project(
      {
        boards: new Map(),
        plans: new Map([
          [
            "default",
            readOf(["api", "web"], [item(1, planned("a1")), item(2, planned("a3")), web(null)], 1),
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
      },
      { ...NO_WRITES, pending: [estimate, drop] },
    )

    expect((rankOf(views.plans.get("default") as ShownPlan, 9) ?? "") > "a9").toBe(true)
  })

  it("keeps a drop's own copy of an issue where a close rolled it over when a board move of the issue follows", () => {
    // Another board's older read has web#9 closed in Sprint 7; the drop kept it open from a later
    // read. The close rolls the drop's copy into Sprint 8, and the member's board move of web#9
    // reopens it there, as the server keeps a moved issue in its list.
    const next: Sprint = { ...SPRINT, id: 8, name: "Sprint 8", startsOn: "2026-11-16" }
    const closedWeb = { ...web(planned("a1", { sprint: 7 })), state: "closed" as const }
    const otherBoard: Board = {
      org: "acme",
      board: { ...backlog.board, id: "other", repos: ["web"] },
      viewerCanArrange: true,
      columns: backlog.columns,
      allColumns: backlog.columns,
      cards: [{ ...closedWeb, column: "done" }],
      failedRepos: [],
      readRepos: [{ repo: "web", repoId: testRepoId("api") }],
      closedSince: "2026-10-24T09:00:00.000Z",
      sprint: null,
      sprintSince: null,
      sprintLimit: "2026-08-09T09:00:00.000Z",
    }
    const base = planOf([item(1, inSprint), item(3, planned("a4"))])
    const read = {
      data: { ...base, sprints: [{ ...SPRINT, state: "active" as const }, next] },
      readAt: 3,
    }
    const move = madeMove(
      {
        org: "acme",
        board: "other",
        repo: "web",
        repoId: testRepoId("web"),
        number: 9,
        fromColumn: "done",
        cardMove: { key: "acme/web#9", toColumn: "todo", target: { _tag: "End", end: "top" } },
      },
      { ahead: NOTHING_AHEAD, origin: "board", madeAt: "2026-11-09T12:00:00Z" },
    )
    const drop = madePlacement(
      {
        org: "acme",
        board: "default",
        shown: item(3, planned("a4")),
        sprints: [],
        from: [{ sprint: null, listChanges: 0 }],
        placement: {
          key: "acme/api#3",
          toSprint: 8,
          target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/api#1" },
        },
      },
      {
        ...NOTHING_AHEAD,
        read: new Map([["acme/web#9", { data: web(planned("a1", { sprint: 7 })), readAt: 2 }]]),
      },
    )
    const close: SprintClose = {
      _tag: "SprintClose",
      org: "acme",
      board: "default",
      sprint: 7,
      version: 1,
      rollover: 8,
    }
    const views = project(
      {
        boards: new Map([["other", { data: otherBoard, readAt: 1 }]]),
        plans: new Map([["default", read]]),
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
      {
        ...NO_WRITES,
        pending: [move, drop],
        changing: [{ _tag: "Sprint", write: close, after: 0 }],
      },
    )

    const into = planLists(views.plans.get("default") as Plan).planned[0]
    expect(into?.sprint.id).toBe(8)
    expect(keys(into?.items ?? [])).toEqual(["acme/api#3", "acme/api#1"])
    expect(views.placedBy.get("acme/api#3")?.rank).toBe(drop)
  })

  it("keeps a drop's copy of the issue that took a name where it was when a placement of the issue that had the name follows", () => {
    // The drop kept web#9 of the repository that took the name in Sprint 7; another board lists the
    // first repository's web#9 in its backlog, which the member then placed at its top.
    const taken = { ...web(planned("a1", { sprint: 7 })), repoId: testRepoId("site") }
    const first = web(planned("a0"))
    const listed = readOf(["web"], [first], 1)
    const other = {
      ...listed,
      data: { ...listed.data, board: { ...listed.data.board, id: "other" } },
    }
    const placement = madePlacement(
      {
        org: "acme",
        board: "other",
        shown: first,
        sprints: [],
        from: [{ sprint: null, listChanges: 0 }],
        placement: { key: "acme/web#9", toSprint: null, target: { _tag: "End", end: "top" } },
      },
      NOTHING_AHEAD,
    )
    const kept = madePlacement(
      {
        org: "acme",
        board: "default",
        shown: item(2, planned("a3")),
        sprints: [],
        from: [{ sprint: null, listChanges: 0 }],
        placement: {
          key: "acme/api#2",
          toSprint: 7,
          target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/api#1" },
        },
      },
      { ...NOTHING_AHEAD, read: new Map([["acme/web#9", { data: taken, readAt: 2 }]]) },
    )
    const views = project(
      {
        boards: new Map(),
        plans: new Map([
          ["other", other],
          ["default", readOf(["api"], [item(1, inSprint), item(2, planned("a3"))], 3)],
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
      },
      { ...NO_WRITES, pending: [placement, kept] },
    )

    expect(sprintOf(views)).toEqual(["acme/api#2", "acme/api#1"])
    expect(views.placedBy.get("acme/api#2")?.rank).toBe(kept)
  })

  for (const renamed of [false, true]) {
    it(`shows a drop beside an issue as the member's saved placement of it answered${renamed ? ", under the name its repository took since" : ""}`, () => {
      // The member placed web#9 from Sprint 7 into Sprint 8, which is saved, and dropped api#3
      // between web#9 and api#1 there; the drop kept web#9 in Sprint 7, and no read lists it.
      const next: Sprint = { ...SPRINT, id: 8, name: "Sprint 8", startsOn: "2026-11-16" }
      const keptWeb = web(planned("a1", { sprint: 7 }))
      const base = planOf([item(1, planned("a2", { sprint: 8 })), item(3, planned("a4"))])
      const read = { data: { ...base, sprints: [SPRINT, next] }, readAt: 3 }
      const placed = madePlacement(
        {
          org: "acme",
          board: "default",
          shown: keptWeb,
          sprints: [],
          from: [{ sprint: 7, listChanges: 1 }],
          placement: { key: "acme/web#9", toSprint: 8, target: { _tag: "End", end: "top" } },
        },
        NOTHING_AHEAD,
      )
      const drop = madePlacement(
        {
          org: "acme",
          board: "default",
          shown: item(3, planned("a4")),
          sprints: [],
          from: [{ sprint: null, listChanges: 0 }],
          placement: {
            key: "acme/api#3",
            toSprint: 8,
            target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/api#1" },
          },
        },
        { ...NOTHING_AHEAD, read: new Map([["acme/web#9", { data: keptWeb, readAt: 2 }]]) },
      )
      const answer = {
        key: renamed ? "acme/site#9" : "acme/web#9",
        plan: planned("a1", { sprint: 8, listChanges: 2, revision: 2 }),
      }
      const views = project(
        {
          boards: new Map(),
          plans: new Map([["default", read]]),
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
        { ...NO_WRITES, pending: [drop], answers: new Map([[placed, answer]]) },
      )

      const into = planLists(views.plans.get("default") as Plan).planned.find(
        (list) => list.sprint.id === 8,
      )
      expect(keys(into?.items ?? [])).toEqual(["acme/api#3", "acme/api#1"])
      expect(views.placedBy.get("acme/api#3")?.rank).toBe(drop)
    })
  }

  for (const renamed of [false, true]) {
    it(`shows a drop beside an issue that a newer plan lists as the member's saved move of it answered${renamed ? ", under the name its repository took since" : ""}`, () => {
      // The drop put api#3 between web#9 and api#1 in Sprint 8, keeping web#9 as it was. The
      // member's move of web#9 on another board is saved since, and a newer plan lists the issue
      // as the move answered it.
      const next: Sprint = { ...SPRINT, id: 8, name: "Sprint 8", startsOn: "2026-11-16" }
      const keptWeb = web(planned("a1", { sprint: 8 }))
      const moved = {
        ...keptWeb,
        ...(renamed
          ? { key: "acme/site#9", repo: "site", url: "https://forgejo.example/acme/site/issues/9" }
          : {}),
        column: "done",
        plan: planned("a1", { sprint: 8, revision: 2 }),
      }
      const base = planOf([moved, item(1, planned("a2", { sprint: 8 })), item(3, planned("a4"))])
      const read = {
        data: {
          ...base,
          board: { ...base.board, repos: ["api", moved.repo] },
          sprints: [SPRINT, next],
        },
        readAt: 3,
      }
      const move = madeMove(
        {
          org: "acme",
          board: "other",
          repo: "web",
          repoId: testRepoId("web"),
          number: 9,
          fromColumn: "todo",
          cardMove: { key: "acme/web#9", toColumn: "done", target: { _tag: "End", end: "top" } },
        },
        { ahead: NOTHING_AHEAD, origin: "board", madeAt: "2026-11-09T12:00:00Z" },
      )
      const drop = madePlacement(
        {
          org: "acme",
          board: "default",
          shown: item(3, planned("a4")),
          sprints: [],
          from: [{ sprint: null, listChanges: 0 }],
          placement: {
            key: "acme/api#3",
            toSprint: 8,
            target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/api#1" },
          },
        },
        { ...NOTHING_AHEAD, read: new Map([["acme/web#9", { data: keptWeb, readAt: 2 }]]) },
      )
      const views = project(
        {
          boards: new Map(),
          plans: new Map([["default", read]]),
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
        { ...NO_WRITES, pending: [drop], answers: new Map([[move, { card: moved }]]) },
      )

      const into = planLists(views.plans.get("default") as Plan).planned.find(
        (list) => list.sprint.id === 8,
      )
      expect(keys(into?.items ?? [])).toEqual([moved.key, "acme/api#3", "acme/api#1"])
      expect(views.placedBy.get("acme/api#3")?.rank).toBe(drop)
    })
  }

  for (const earlier of [false, true]) {
    it(`ranks a drop beside an issue as one plan, though ${earlier ? "an earlier drop kept it under the name its repository had" : "no other drop kept it"}`, () => {
      // web was renamed site. The first drop kept web#9 as it was, at its rank; the second drop
      // put api#3 between site#9 and api#1.
      const kept = web(planned("a1"))
      const renamed = {
        ...kept,
        key: "acme/site#9",
        repo: "site",
        url: "https://forgejo.example/acme/site/issues/9",
      }
      const read = readOf(
        ["api", "site"],
        [renamed, item(1, planned("a3")), item(2, planned("a5")), item(3, planned("a7"))],
        2,
      )
      const place = (shown: PlanItem, afterKey: string) =>
        madePlacement(
          {
            org: "acme",
            board: "default",
            shown,
            sprints: [],
            from: [{ sprint: null, listChanges: 0 }],
            placement: {
              key: shown.key,
              toSprint: null,
              target: { _tag: "Between", afterKey, beforeKey: "acme/api#1" },
            },
          },
          {
            ...NOTHING_AHEAD,
            read: new Map([
              [afterKey, { data: afterKey === kept.key ? kept : renamed, readAt: 1 }],
            ]),
          },
        )
      const first = place(item(2, planned("a5")), kept.key)
      const second = place(item(3, planned("a7")), renamed.key)
      const views = project(
        {
          boards: new Map(),
          plans: new Map([["default", read]]),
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
        { ...NO_WRITES, pending: earlier ? [first, second] : [second] },
      )

      const backlog = keys(planLists(views.plans.get("default") as Plan).backlog)
      expect(backlog.slice(0, 2)).toEqual(["acme/site#9", "acme/api#3"])
      expect(views.placedBy.get("acme/api#3")?.rank).toBe(second)
      if (earlier) {
        expect(backlog.slice(2, 4)).toEqual(["acme/api#2", "acme/api#1"])
        expect(views.placedBy.get("acme/api#2")?.rank).toBe(first)
      }
    })
  }

  for (const nextNew of [false, true]) {
    it(`shows nowhere a drop into the backlog beside an issue its copy saw New, once another drop's newer copy has the issue in a sprint, which an estimate leaves it in${nextNew ? ", and ranks the next New issue an estimate plans after every plan" : ""}`, () => {
      // The first drop saw web#9 in New, and put api#2 in the backlog beside it: before api#5, which
      // the next estimate ranks there, or else after api#1. The second drop saw web#9 in Sprint 7
      // since, so the issue has a plan there, which the estimate keeps, as the server keeps one plan
      // per issue and deletes none: it refuses the first drop (neighbour_moved), and api#2 stays in
      // Sprint 7. No read lists web#9.
      const estimate = madeEstimate(itemEstimate("acme", web(null), 5))
      const next = madeEstimate(itemEstimate("acme", item(5, null), 3))
      const first = madePlacement(
        {
          org: "acme",
          board: "default",
          shown: item(2, inSprint),
          sprints: [],
          from: [{ sprint: 7, listChanges: 1 }],
          placement: {
            key: "acme/api#2",
            toSprint: null,
            target: nextNew
              ? { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/api#5" }
              : { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/web#9" },
          },
        },
        { ...NOTHING_AHEAD, read: new Map([["acme/web#9", { data: web(null), readAt: 2 }]]) },
      )
      const second = madePlacement(
        {
          org: "acme",
          board: "default",
          shown: item(3, planned("a4")),
          sprints: [],
          from: [{ sprint: null, listChanges: 0 }],
          placement: {
            key: "acme/api#3",
            toSprint: 7,
            target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/api#4" },
          },
        },
        {
          ...NOTHING_AHEAD,
          read: new Map([["acme/web#9", { data: web(planned("a5", { sprint: 7 })), readAt: 3 }]]),
        },
      )
      const read = readOf(
        ["api"],
        [
          item(1, planned("a1")),
          item(2, inSprint),
          item(3, planned("a4")),
          item(4, planned("a6", { sprint: 7 })),
          item(5, null),
        ],
        4,
      )
      const views = project(
        {
          boards: new Map(),
          plans: new Map([["default", read]]),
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
        {
          ...NO_WRITES,
          pending: nextNew ? [estimate, next, first, second] : [estimate, first, second],
        },
      )

      expect(keys(planLists(views.plans.get("default") as Plan).backlog)).toEqual(
        nextNew ? ["acme/api#1", "acme/api#5"] : ["acme/api#1"],
      )
      expect(sprintOf(views)).toEqual(["acme/api#2", "acme/api#3", "acme/api#4"])
      expect(views.placedBy.get("acme/api#2")).toBeUndefined()
      expect(views.placedBy.get("acme/api#3")?.rank).toBe(second)
    })
  }

  for (const otherAt of [1, 3, 5]) {
    it(`shows nowhere a drop beside an issue of a repository the member can no longer read, though another board's ${otherAt === 1 ? "older read than the drop's copy" : otherAt === 3 ? "read newer than the drop's copy" : "read newer than the drop's board's that left it out"} lists it`, () => {
      // The other board reads web alone, so it says nothing of the api issues.
      const listed = readOf(["web"], [web(planned("a1", { sprint: 7 }))], otherAt)
      const other = {
        ...listed,
        data: { ...listed.data, board: { ...listed.data.board, id: "other" } },
      }
      const drop = madePlacement(
        {
          org: "acme",
          board: "default",
          shown: item(2, planned("a3")),
          sprints: [],
          from: [{ sprint: null, listChanges: 0 }],
          placement: {
            key: "acme/api#2",
            toSprint: 7,
            target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/api#1" },
          },
        },
        {
          ...NOTHING_AHEAD,
          read: new Map([["acme/web#9", { data: web(planned("a1", { sprint: 7 })), readAt: 2 }]]),
          settings: new Map([["default", { version: 1, repos: ["api", "web"] }]]),
        },
      )
      // The drop's board's newer read, under the settings the page showed, names api alone.
      const lost = readOf(["api"], [item(1, inSprint), item(2, planned("a3"))], 4)
      const views = project(
        {
          boards: new Map(),
          plans: new Map([
            ["other", other],
            ["default", lost],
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
        },
        { ...NO_WRITES, pending: [drop] },
      )

      expect(sprintOf(views)).toEqual(["acme/api#1"])
    })
  }

  it("resolves a board move beside the card as the move kept it", () => {
    const card = (number: number, rank: string, column: string): BoardCard => ({
      ...item(number, planned(rank)),
      column,
    })
    const webCard = { ...web(planned("a1")), column: "todo" }
    const boardRead = (repos: ReadonlyArray<string>, cards: ReadonlyArray<BoardCard>): Board => ({
      org: "acme",
      board: { ...backlog.board, repos },
      viewerCanArrange: true,
      columns: backlog.columns,
      allColumns: backlog.columns,
      cards,
      failedRepos: [],
      readRepos: testReadRepos(repos),
      closedSince: "2026-10-24T09:00:00.000Z",
      sprint: null,
      sprintSince: null,
      sprintLimit: "2026-08-09T09:00:00.000Z",
    })
    const move = madeMove(
      {
        org: "acme",
        board: "default",
        repo: "api",
        repoId: testRepoId("api"),
        number: 3,
        fromColumn: "done",
        cardMove: {
          key: "acme/api#3",
          toColumn: "todo",
          target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/api#1" },
        },
      },
      {
        ahead: { ...NOTHING_AHEAD, read: new Map([["acme/web#9", { data: webCard, readAt: 1 }]]) },
        origin: "board",
        madeAt: "2026-11-09T12:00:00Z",
      },
    )
    const views = project(
      {
        boards: new Map([
          [
            "default",
            { data: boardRead(["api"], [card(1, "a2", "todo"), card(3, "a5", "done")]), readAt: 2 },
          ],
        ]),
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
      { ...NO_WRITES, pending: [move] },
    )
    const todo = columnCards(views.boards.get("default")?.cards ?? [], "todo")
    expect(todo.map((each) => each.key)).toEqual(["acme/api#3", "acme/api#1"])
    expect(views.placedBy.get("acme/api#3")?.rank).toBe(move)
  })
})

describe("a placement beside an issue the member saw of another repository than the one under its key", () => {
  // The member dropped New #5 between #1 and #2 of the backlog, #1 as the repository renamed away
  // had it; the plan now shows api's #1 under the key.
  const between = (afterRepoId: number) =>
    placeWrite("default", {
      key: "acme/api#5",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#2", afterRepoId },
    })
  const shown = (write: PlaceWrite) =>
    queuedPlans(new Map([["default", backlog]]), [write]).get("default") as ShownPlan

  it("shows nowhere, as the server refuses it", () => {
    expect(backlogOf(shown(between(testRepoId("api") + 1)))).toEqual(backlogOf(backlog))
    expect(backlogOf(shown(between(testRepoId("api"))))).toEqual([1, 5, 2, 3])
  })

  it("names the repository each issue showed with on the plan the member saw", () => {
    const renamedAway = planOf(
      backlog.items.map((each) =>
        each.number === 1 ? { ...each, repoId: testRepoId("api") + 1 } : each,
      ),
    )
    const made = planPlacement(
      renamedAway,
      {
        key: "acme/api#5",
        toSprint: null,
        target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#2" },
      },
      item(5, null, "2026-10-03T08:00:00Z"),
    )

    expect(made?.placement.target).toEqual({
      _tag: "Between",
      afterKey: "acme/api#1",
      afterRepoId: testRepoId("api") + 1,
      beforeKey: "acme/api#2",
      beforeRepoId: testRepoId("api"),
    })
  })
})

describe("sentPlacement", () => {
  it("sends an end of the backlog as an end, which the server finds on the board's plan", () => {
    const write = placeWrite("default", {
      key: "acme/api#3",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })

    expect(sentPlacement(write, NO_WRITES)).toEqual({
      org: "acme",
      board: "default",
      repo: "api",
      number: 3,
      repoId: testRepoId("api"),
      from: [{ sprint: null, listChanges: 0 }],
      toSprint: null,
      place: { _tag: "End", end: "top" },
    })
  })

  it("names the number a new issue got, where a drop named it before it had one", () => {
    const write = placeWrite("default", {
      key: "acme/api#3",
      toSprint: null,
      target: {
        _tag: "Between",
        afterKey: "new:1",
        beforeKey: "acme/api#1",
        beforeRepoId: testRepoId("api"),
      },
    })

    expect(
      sentPlacement(write, {
        ...NO_WRITES,
        created: new Map([["new:1", { key: "acme/api#9", repoId: testRepoId("api") }]]),
      }).place,
    ).toEqual({
      _tag: "Between",
      afterKey: "acme/api#9",
      afterRepoId: testRepoId("api"),
      beforeKey: "acme/api#1",
      beforeRepoId: testRepoId("api"),
    })
  })
})

describe("the issue a drag picks up", () => {
  it("keeps the issue picked up at the press once a read lists another under its key", () => {
    const shown = item(3, null)
    const replacement = { ...item(3, null), repoId: testRepoId("api") + 1, title: "Replacement" }
    // The member presses api#3; a read replaces it before the pointer moves far enough to start
    // the drag, and again during it.
    const pressed = pickIssue(null, shown.key, shown)
    const started = pickIssue(pressed, shown.key, replacement)

    expect(started).toMatchObject({ key: "acme/api#3", repoId: testRepoId("api") })
    // A press that started no drag let its pick go, so the next press picks up the issue listed
    // now, as does a press of another issue.
    expect(pickIssue(null, shown.key, replacement)).toMatchObject({ repoId: testRepoId("api") + 1 })
    expect(pickIssue(pressed, "acme/api#4", item(4, null))).toMatchObject({ key: "acme/api#4" })
  })
})

describe("placeScope", () => {
  it("queues an organization's placements together however the address spells its name", () => {
    expect(placeScope("ACME")).toEqual(placeScope("acme"))
    expect(placeScope("acme")).not.toEqual(placeScope("acme-labs"))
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

  it("finds the issue of the repository of the row that opened the preview", () => {
    const lists = planLists(backlog)
    const shown = findPlanPreview("acme", lists, "acme/api#2")
    if (shown === undefined) throw new Error("the plan does not list api#2")

    expect(findPlanPreview("acme", lists, "acme/api#2", shown.issue.repoId)?.item).toBe(shown.item)
    // A read after another repository took api's name lists its #2 under the same key.
    expect(findPlanPreview("acme", lists, "acme/api#2", shown.issue.repoId + 1)).toBeUndefined()
  })

  it("finds the row's issue under its repository's new name once another took the old one", () => {
    // A read after api was renamed core, and another repository took api's name, lists the issue
    // as core#2 and the other's #2 as api#2.
    const shown = findPlanPreview("acme", planLists(backlog), "acme/api#2")
    if (shown === undefined) throw new Error("the plan does not list api#2")
    const { repoId } = shown.issue
    const read = {
      ...backlog,
      items: backlog.items.flatMap((each) =>
        each.number === 2
          ? [
              { ...each, key: "acme/core#2", repo: "core" },
              { ...each, key: "acme/api#2", repoId: repoId + 1, title: "Another" },
            ]
          : [each],
      ),
    }

    const found = findPlanPreview("acme", planLists(read), "acme/api#2", repoId)
    expect(found?.issue).toMatchObject({ key: "acme/core#2", repoId })
    expect(found?.item.title).toBe(shown.item.title)
    // A link, which names no row, finds the issue under the name.
    expect(findPlanPreview("acme", planLists(read), "acme/api#2")?.item.title).toBe("Another")
  })

  it("closes a preview the plan does not list, unless a repository failed to load", () => {
    expect(planPreviewMiss(backlog, "acme/api#77")).toEqual({
      title: "acme/api#77 is not in this plan",
      detail:
        "It may be closed, a pull request, in another board's sprint, or in a repository the board does not show.",
    })
    expect(
      planPreviewMiss({ ...backlog, failedRepos: [{ repo: "api", message: "down" }] }, "x"),
    ).toBeNull()
  })
})

describe("the estimate a member types", () => {
  it.each([
    ["", null],
    [" ", null],
    ["0", 0],
    ["5", 5],
    [" 5 ", 5],
    ["05", 5],
    ["100", 100],
    ["101", undefined],
    ["1000", undefined],
    ["2.5", undefined],
    ["2,5", undefined],
    ["-1", undefined],
    ["1e2", undefined],
    ["abc", undefined],
  ])("reads %j as %j", (typed, points) => {
    expect(parsePoints(typed)).toBe(points)
  })

  it.each(["2.5", "101", "-1", "abc"])(
    "sends nothing for %j and stays open, whatever the estimate",
    (typed) => {
      for (const points of [null, 2, 5, 25]) {
        expect(pointsChoice(parsePoints(typed), points)).toEqual({ _tag: "Invalid" })
      }
    },
  )

  it("sets a new estimate, clears with nothing typed, and closes on the estimate it has", () => {
    expect(pointsChoice(parsePoints("8"), 5)).toEqual({ _tag: "Set", points: 8 })
    expect(pointsChoice(parsePoints("0"), null)).toEqual({ _tag: "Set", points: 0 })
    expect(pointsChoice(parsePoints(""), 5)).toEqual({ _tag: "Set", points: null })
    expect(pointsChoice(parsePoints("5"), 5)).toEqual({ _tag: "Unchanged" })
    expect(pointsChoice(parsePoints(""), null)).toEqual({ _tag: "Unchanged" })
  })

  it("says one point and any other number of points", () => {
    expect([0, 1, 2].map(pointsLabel)).toEqual(["0 points", "1 point", "2 points"])
  })

  it("tells a screen reader how an estimate went, naming the points only once they are saved", () => {
    expect(estimateSaid({ points: 8, outcome: "saving" }, 8)).toBe("Saving the estimate")
    expect(estimateSaid({ points: 8, outcome: "saved" }, 8)).toBe("8 points saved")
    expect(estimateSaid({ points: 1, outcome: "saved" }, 1)).toBe("1 point saved")
    expect(estimateSaid({ points: null, outcome: "saved" }, null)).toBe("Estimate cleared")
    expect(estimateSaid({ points: 8, outcome: "failed" }, 5)).toBe("Estimate not saved")
    expect(estimateSaid(undefined, 5)).toBe("")
  })

  it("says an estimate whose answer was lost could not be confirmed until the issue shows its points, then saved", () => {
    expect(estimateSaid({ points: 8, outcome: "unknown" }, 5)).toBe(
      "Estimate could not be confirmed",
    )
    expect(estimateSaid({ points: null, outcome: "unknown" }, 5)).toBe(
      "Estimate could not be confirmed",
    )
    expect(estimateSaid({ points: 8, outcome: "unknown" }, 8)).toBe("8 points saved")
    expect(estimateSaid({ points: null, outcome: "unknown" }, null)).toBe("Estimate cleared")
  })

  it("says nothing of a saved estimate once the issue shows another, as someone else saved", () => {
    expect(estimateSaid({ points: 20, outcome: "saved" }, 5)).toBe("")
    expect(estimateSaid({ points: null, outcome: "saved" }, 5)).toBe("")
    expect(estimateSaid({ points: 20, outcome: "saved" }, null)).toBe("")
  })

  /** Issue `number` of the repository `repoId`, by its identity. */
  const issue = (number: number, repoId = 1) => identityKey("acme", { repoId, number })
  /** Issue `number` of the repository `repoId`, listed under `name`, with `points`. */
  const item = (number: number, points: number | null, repoId = 1, name = "api") => ({
    key: `acme/${name}#${number}`,
    repoId,
    number,
    plan: { points },
  })
  const plan = (...items: ReturnType<typeof item>[]) => ({ org: "acme", items }) as unknown as Plan

  it("forgets a saved estimate once the plan shows its issue with other points", () => {
    const news = new Map<IdentityKey, EstimateNews>([
      [issue(1), { points: 20, outcome: "saved" }],
      [issue(2), { points: 8, outcome: "saved" }],
      [issue(3), { points: 3, outcome: "failed" }],
      [issue(4), { points: 5, outcome: "saved" }],
    ])
    const kept = newsAsRead(news, plan(item(1, 5), item(2, 8), item(3, 1)))
    expect([...kept.keys()]).toEqual([issue(2), issue(3), issue(4)])
    expect(estimateSaid(kept.get(issue(1)), 20)).toBe("")
    expect(newsAsRead(kept, plan(item(2, 8)))).toBe(kept)
  })

  it("takes an estimate that could not be confirmed as saved once the plan shows its points, so another's change since silences it", () => {
    const news = new Map<IdentityKey, EstimateNews>([
      [issue(1), { points: 8, outcome: "unknown" }],
      [issue(2), { points: 3, outcome: "unknown" }],
    ])
    const read = newsAsRead(news, plan(item(1, 8), item(2, 1)))
    expect(read.get(issue(1))).toEqual({ points: 8, outcome: "saved" })
    expect(read.get(issue(2))).toEqual({ points: 3, outcome: "unknown" })
    expect(estimateSaid(read.get(issue(1)), 8)).toBe("8 points saved")
    // Someone else then sets 5: the member's estimate goes unsaid.
    const changed = newsAsRead(read, plan(item(1, 5)))
    expect(estimateSaid(changed.get(issue(1)), 5)).toBe("")
  })

  it("takes no estimate as saved by the points of another issue that took its name", () => {
    // web#9 of repository 2 was estimated at 5, with its answer lost; then web was renamed away and
    // next, whose #9 has 5 points, renamed to web.
    const news = new Map<IdentityKey, EstimateNews>([
      [issue(9, 2), { points: 5, outcome: "unknown" }],
    ])
    const read = newsAsRead(news, plan(item(9, 5, 4, "web"), item(9, null, 2, "legacy")))
    expect(read).toBe(news)
    expect(read.get(issue(9, 4))).toBeUndefined()
  })

  it("offers a planning-poker deck that ends at the most an estimate takes", () => {
    expect(COMMON_POINTS).toEqual([0, 1, 2, 3, 5, 8, 13, 20, 40, 100])
    expect(COMMON_POINTS.every((points) => parsePoints(String(points)) === points)).toBe(true)
  })
})

describe("arrow keys among the common estimates", () => {
  // Two rows of five: 0 1 2 3 5 / 8 13 20 40 100.
  it.each([
    [0, "ArrowRight", { to: "pick", index: 1 }],
    [4, "ArrowRight", { to: "pick", index: 5 }],
    [9, "ArrowRight", undefined],
    [0, "ArrowLeft", undefined],
    [5, "ArrowLeft", { to: "pick", index: 4 }],
    [2, "ArrowDown", { to: "pick", index: 7 }],
    [7, "ArrowDown", { to: "clear" }],
    [7, "ArrowUp", { to: "pick", index: 2 }],
    [2, "ArrowUp", { to: "field" }],
    [6, "Home", { to: "pick", index: 0 }],
    [3, "End", { to: "pick", index: 9 }],
    [3, "Enter", undefined],
  ] as const)("move from %i on %s to %j", (index, key, step) => {
    expect(pointsStep(index, key, true)).toEqual(step)
  })

  it("stays on the last row going down when there is no estimate to clear", () => {
    expect(pointsStep(7, "ArrowDown", false)).toEqual({ to: "pick", index: 7 })
    expect(pointsStep(2, "ArrowDown", false)).toEqual({ to: "pick", index: 7 })
    expect(pointsStep(2, "ArrowUp", false)).toEqual({ to: "field" })
  })
})

describe("sprints on the Plan page", () => {
  const sprint = (id: number, rest: Partial<Sprint> = {}): Sprint => ({
    id,
    board: "default",
    name: `Sprint ${id}`,
    startsOn: "2026-12-01",
    endsOn: "2026-12-14",
    state: "planned",
    version: 1,
    done: null,
    ...rest,
  })
  const closed = (number: number, plan: CardPlan) => ({
    ...item(number, plan),
    state: "closed" as const,
    closedAt: "2026-11-06T09:00:00Z",
    column: "done",
  })
  // Sprint 1 is active and holds #1 and the closed #7; sprint 2 is planned and holds #2; #4 sits
  // in sprint 9 of another board; #3 is in the backlog and #5 is New.
  const sprinted: Plan = {
    ...planOf([
      item(1, planned("a1", { sprint: 1, points: 3 })),
      closed(7, planned("a0", { sprint: 1, points: 2 })),
      item(2, planned("a2", { sprint: 2 })),
      item(3, planned("a3")),
      item(4, planned("a4", { sprint: 9 })),
      item(5, null),
    ]),
    sprints: [sprint(2, { startsOn: "2027-01-04" }), sprint(1, { state: "active" })],
    unlisted: { 1: 2, 2: 0 },
  }
  const plans = new Map([["default", sprinted]])
  const sprintWrites = (writes: ReadonlyArray<SprintWrite>) =>
    project(
      {
        boards: new Map(),
        plans: new Map([["default", { data: sprinted, readAt: 1 }]]),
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
      {
        ...NO_WRITES,
        changing: writes.map((write) => ({ _tag: "Sprint" as const, write, after: 0 })),
      },
    ).plans.get("default") as Plan

  it("names each list, and moves an issue from a menu to the other sprints the server has", () => {
    const shown = [...sprinted.sprints, sprint(-1, { name: "Sprint 3" })].map(({ id, name }) => ({
      id,
      name,
      hint: null,
    }))
    const moves = (list: PlanListId) =>
      rowMoves(list, { first: false, last: false }, shown).map((move) => move.label)

    expect(
      ["backlog", "fresh", sprintListId(2)].map((list) => planSectionId(list as never)),
    ).toEqual(["backlog", "new", "sprint-2"])
    expect([null, 2, 8].map((id) => listName(sprinted.sprints, id))).toEqual([
      "the backlog",
      "Sprint 2",
      "a sprint",
    ])
    // A sprint on its way takes no issue until the server gives it an id.
    expect(moves(sprintListId(1))).toEqual([
      "Move to top",
      "Move to bottom",
      "Move to top of backlog",
      "Move to Sprint 2",
    ])
    expect(moves("backlog")).toEqual([
      "Move to top",
      "Move to bottom",
      "Move to Sprint 2",
      "Move to Sprint 1",
    ])
    expect(moves("fresh")).toEqual([
      "Add to top of backlog",
      "Add to bottom of backlog",
      "Add to Sprint 2",
      "Add to Sprint 1",
    ])
    expect([moveEnd(null), moveEnd(2)]).toEqual(["top", "bottom"])
  })

  it("keys each move of a row's menu by where it goes, so two sprints of one name stay apart while it is open", () => {
    const menu = (names: ReadonlyArray<string>) =>
      rowMoves(
        "backlog",
        { first: true, last: true },
        names.map((name, index) => ({ id: index + 3, name, hint: null })),
      )
    // Two planned sprints share a name, and the menu is open on a backlog issue.
    const before = menu(["Sprint A", "Sprint A"])
    expect(before.map((move) => move.label)).toEqual(["Move to Sprint A", "Move to Sprint A"])
    expect(new Set(before.map((move) => move.key)).size).toBe(2)
    // Grace renames the first to Sprint B, and the plan's refresh renders the open menu again: the
    // Sprint A that remains keeps its key, so the menu's button for it still moves to its sprint.
    const after = menu(["Sprint B", "Sprint A"])
    const stays = after.find((move) => move.label === "Move to Sprint A")
    expect(stays).toMatchObject({ toSprint: 4, end: "bottom" })
    expect(stays?.key).toBe(before.find((move) => move.toSprint === 4)?.key)
    expect(after.find((move) => move.key === before[0]?.key)).toMatchObject({
      toSprint: 3,
      label: "Move to Sprint B",
    })
    // Every move of a menu has a key of its own, also its own list's ends beside another's.
    const own = rowMoves(sprintListId(3), { first: false, last: false }, [
      { id: 3, name: "Sprint A", hint: null },
      { id: 4, name: "Sprint A", hint: null },
    ])
    expect(new Set(own.map((move) => move.key)).size).toBe(own.length)
  })

  it("tells apart in a menu the sprints that share a name, by their days and then their order", () => {
    const today = "2026-12-11"
    const hints = sprintHints(
      [
        sprint(1, { name: "Sprint A", startsOn: "2026-12-01", endsOn: "2026-12-14" }),
        sprint(2, { name: "Sprint A", startsOn: "2026-12-15", endsOn: "2026-12-28" }),
        sprint(3, { name: "Sprint A", startsOn: "2026-12-15", endsOn: "2026-12-28" }),
        sprint(4, { name: "Sprint B" }),
        // On its way: no menu offers it, so it tells nothing apart and needs no hint.
        sprint(-1, { name: "Sprint B", startsOn: "2026-12-15", endsOn: "2026-12-28" }),
        sprint(-2, { name: "Sprint A", startsOn: "2026-12-15", endsOn: "2026-12-28" }),
      ],
      today,
    )
    const days = (startsOn: string, endsOn: string) => dayRange({ startsOn, endsOn }, today)
    expect(Object.fromEntries(hints)).toEqual({
      1: days("2026-12-01", "2026-12-14"),
      2: `1 of 2 · ${days("2026-12-15", "2026-12-28")}`,
      3: `2 of 2 · ${days("2026-12-15", "2026-12-28")}`,
    })
  })

  it("shows a sprint's days with the years only when they are not this year's", () => {
    expect(dayRange({ startsOn: "2026-12-01", endsOn: "2026-12-14" }, "2026-12-11")).toMatch(
      /^Dec 1\s*–\s*14$/,
    )
    expect(dayRange({ startsOn: "2026-12-28", endsOn: "2027-01-08" }, "2026-12-11")).toMatch(
      /2026.*2027/,
    )
  })

  it("asks before it starts a sprint whose first day has not come", () => {
    expect(startsLater({ startsOn: "2026-12-20" }, "2026-12-11")).toMatch(/^Dec 20$/)
    expect(startsLater({ startsOn: "2027-01-08" }, "2026-12-11")).toMatch(/Jan 8.*2027/)
    expect(startsLater({ startsOn: "2026-12-11" }, "2026-12-11")).toBeUndefined()
    expect(startsLater({ startsOn: "2026-11-30" }, "2026-12-11")).toBeUndefined()
  })

  it("lists the active sprint, then the planned ones, each in plan order, and counts the others", () => {
    const lists = planLists(sprinted)

    expect(lists.active?.sprint.id).toBe(1)
    expect(numbers(lists.active?.items ?? [])).toEqual([7, 1])
    expect(lists.active?.unlisted).toBe(2)
    expect(lists.planned.map((list) => [list.sprint.id, numbers(list.items)])).toEqual([[2, [2]]])
    expect(numbers(lists.backlog)).toEqual([3])
    expect(numbers(lists.fresh)).toEqual([5])
    expect(lists.elsewhere).toBe(1)
    expect(findPlanPreview("acme", lists, "acme/api#4")).toBeUndefined()
    expect(findPlanPreview("acme", lists, "acme/api#2")).toMatchObject({
      list: sprintListId(2),
      index: 0,
      count: 1,
    })
  })

  it("places an issue between the issues of the sprint shown around the drop, closed ones too", () => {
    const into = (target: Placement["target"], toSprint: number | null = 1): Placement => ({
      key: "acme/api#3",
      toSprint,
      target,
    })
    const between = into({ _tag: "Between", afterKey: "acme/api#7", beforeKey: "acme/api#1" })

    expect(resolvePlace(sprinted, between)).toEqual(place(3, 7, 1))
    expect(resolvePlace(sprinted, into({ _tag: "End", end: "top" }))).toEqual(place(3, null, 7))
    expect(resolvePlace(sprinted, into({ _tag: "End", end: "bottom" }, 2))).toEqual(
      place(3, 2, null),
    )
    // #2 is in sprint 2, and sprint 9 is another board's.
    expect(
      resolvePlace(sprinted, into({ _tag: "Between", afterKey: "acme/api#2", beforeKey: null })),
    ).toBeUndefined()
    expect(resolvePlace(sprinted, into({ _tag: "End", end: "top" }, 9))).toBeUndefined()

    const shown = queuedPlans(plans, [placeWrite("default", between)]).get("default") as Plan
    expect(numbers(planLists(shown).active?.items ?? [])).toEqual([7, 3, 1])
    const named = into({
      _tag: "Between",
      afterKey: "acme/api#7",
      afterRepoId: testRepoId("api"),
      beforeKey: "acme/api#1",
      beforeRepoId: testRepoId("api"),
    })
    expect(sentPlacement(placeWrite("default", named), NO_WRITES)).toMatchObject({
      from: [{ sprint: null, listChanges: 0 }],
      toSprint: 1,
      place: named.target,
    })
  })

  it("finds the issues a drop names as it is told, as the server does, a closed one only in a sprint whose plan lists it", () => {
    const into = (afterKey: string, toSprint: number | null): Placement => ({
      key: "acme/api#3",
      toSprint,
      target: { _tag: "Between", afterKey, beforeKey: null },
    })
    // web#9 is in sprint 1, of a repository the plan does not list; #8 closed before the window
    // of the plan's closed issues, and #6, in the backlog, closed within it.
    const web: PlanItem = {
      ...item(9, planned("a05", { sprint: 1 })),
      key: "acme/web#9",
      repo: "web",
    }
    const old = { ...closed(8, planned("a06", { sprint: 1 })), closedAt: "2026-10-01T09:00:00Z" }
    const shown = new Map<string, PlanItem>(
      [...sprinted.items, web, old, closed(6, planned("a35"))].map((each) => [each.key, each]),
    )
    const find = (key: string) => shown.get(key)

    expect(resolvePlace(sprinted, into("acme/web#9", 1))).toBeUndefined()
    expect(resolvePlace(sprinted, into("acme/web#9", 1), find)).toEqual({
      key: "acme/api#3",
      afterKey: "acme/web#9",
      beforeKey: null,
    })
    expect(resolvePlace(sprinted, into("acme/api#7", 1), find)).toEqual(place(3, 7, null))
    expect(resolvePlace(sprinted, into("acme/api#8", 1), find)).toBeUndefined()
    expect(resolvePlace(sprinted, into("acme/api#6", null), find)).toBeUndefined()
    expect(resolvePlace(sprinted, into("acme/web#9", 2), find)).toBeUndefined()
  })

  it("lists a closed card a board answers only in a sprint of the plan's board", () => {
    const card = (sprintId: number | null) => closed(3, planned("a3", { sprint: sprintId }))

    expect(numbers(withBoardCard(sprinted, card(2)).items)).toContain(3)
    expect(numbers(withBoardCard(sprinted, card(null)).items)).not.toContain(3)
    expect(numbers(withBoardCard(sprinted, card(9)).items)).not.toContain(3)
  })

  it("shows a new sprint at once, planned under an id below 0 that takes no issue", () => {
    const write = madeSprint(
      "acme",
      "default",
      { name: "Sprint 3", startsOn: "2027-02-01", endsOn: "2027-02-14" },
      sprinted.sprints,
    )

    const shown = sprintWrites([write])

    expect(isNewSprint(write.sprint)).toBe(true)
    expect(shown.sprints.map((each) => each.id)).toEqual([1, 2, write.sprint])
    expect(shown.sprints.at(-1)).toMatchObject({ name: "Sprint 3", state: "planned", version: 1 })
    expect(
      resolvePlace(shown, {
        key: "acme/api#3",
        toSprint: write.sprint,
        target: { _tag: "End", end: "top" },
      }),
    ).toBeUndefined()
  })

  it("shows a rename and a start at the version the member saw, and nothing at another", () => {
    const fields = { name: "Launch", startsOn: "2026-12-01", endsOn: "2026-12-20" }
    const base = { org: "acme", board: "default" } as const

    const renamed = sprintWrites([{ ...base, _tag: "SprintUpdate", sprint: 2, version: 1, fields }])
    const stale = sprintWrites([{ ...base, _tag: "SprintUpdate", sprint: 2, version: 2, fields }])
    // The board's sprint 1 is active, so the server refuses a second start.
    const started = sprintWrites([{ ...base, _tag: "SprintStart", sprint: 2, version: 1 }])

    expect(renamed.sprints.find((each) => each.id === 2)).toMatchObject({ ...fields, version: 2 })
    expect(stale).toEqual(sprinted)
    expect(started).toEqual(sprinted)
  })

  it("shows an issue the active sprint closed before the board's Done window on the plan, and in Done, which its board's read did not list", () => {
    // The plan lists closed sprint issues back to the active sprint's first day, and a board read
    // whose listing of them did not reach back that far, as when the sprint started while it read,
    // only those of its Done window, so a newer board read that leaves #7 out does not mean it went.
    // The server's Done shows the sprint's closed issues since its first day, so the board shows #7
    // there too, and says Done has not loaded whole.
    const active = sprint(1, { state: "active", startsOn: "2026-10-18" })
    const early = { ...closed(7, planned("a0", { sprint: 1 })), closedAt: "2026-10-20T09:00:00Z" }
    const read: Plan = {
      ...sprinted,
      sprints: sprinted.sprints.map((each) => (each.id === 1 ? active : each)),
      items: sprinted.items.map((each) => (each.number === 7 ? early : each)),
      closedSince: "2026-10-18T00:00:00.000Z",
    }
    const board: Board = {
      org: "acme",
      board: read.board,
      viewerCanArrange: true,
      columns: read.columns,
      allColumns: read.columns,
      cards: read.items.filter((each) => each.number !== 7 && each.number !== 4),
      failedRepos: [],
      readRepos: read.readRepos,
      closedSince: "2026-10-24T09:00:00.000Z",
      sprint: active,
      sprintSince: "2026-10-24T09:00:00.000Z",
      sprintLimit: "2026-08-09T09:00:00.000Z",
    }

    const views = project(
      {
        boards: new Map([["default", { data: board, readAt: 2 }]]),
        plans: new Map([["default", { data: read, readAt: 1 }]]),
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
      NO_WRITES,
    )

    expect(numbers(planLists(views.plans.get("default") as Plan).active?.items ?? [])).toEqual([
      7, 1,
    ])
    const shown = views.boards.get("default")
    expect(shown?.cards.find((each) => each.number === 7)?.column).toBe("done")
    expect([...unloadedColumns(shown, board)]).toEqual([["done", "pending"]])
  })

  it("takes an issue closed before the Done window out of a planned sprint while a close of the active one is on its way, and counts it", () => {
    // The server lists a planned sprint's closed issues back to the active sprint's first day only
    // while that sprint is active, so once it closes, #8, closed before the Done window, leaves.
    const active = sprint(1, { state: "active", startsOn: "2026-10-18" })
    const early = { ...closed(8, planned("a5", { sprint: 2 })), closedAt: "2026-10-20T09:00:00Z" }
    const read: Plan = {
      ...sprinted,
      sprints: sprinted.sprints.map((each) => (each.id === 1 ? active : each)),
      items: [...sprinted.items, early],
      closedSince: "2026-10-18T00:00:00.000Z",
    }
    const board: Board = {
      org: "acme",
      board: read.board,
      viewerCanArrange: true,
      columns: read.columns,
      allColumns: read.columns,
      cards: read.items.filter((each) => each.number !== 8 && each.number !== 4),
      failedRepos: [],
      readRepos: read.readRepos,
      closedSince: "2026-10-24T09:00:00.000Z",
      sprint: active,
      sprintSince: "2026-10-18T00:00:00.000Z",
      sprintLimit: "2026-08-09T09:00:00.000Z",
    }
    const close: SprintClose = {
      _tag: "SprintClose",
      org: "acme",
      board: "default",
      sprint: 1,
      version: 1,
      rollover: null,
    }
    const planWith = (changing: OrgQueue["changing"]) =>
      project(
        {
          boards: new Map([["default", { data: board, readAt: 2 }]]),
          plans: new Map([["default", { data: read, readAt: 1 }]]),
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
        { ...NO_WRITES, changing },
      ).plans.get("default") as Plan

    const before = planWith([])
    const closing = planWith([{ _tag: "Sprint", write: close, after: 0 }])

    expect(numbers(before.items)).toContain(8)
    expect(before.unlisted).toEqual({ 1: 2, 2: 0 })
    expect(numbers(closing.items)).not.toContain(8)
    expect(closing.unlisted).toEqual({ 2: 1 })
  })

  it("returns a deleted sprint's issues to the backlog at their ranks and drops its closed ones", () => {
    const deleted = sprintWrites([
      { _tag: "SprintDelete", org: "acme", board: "default", sprint: 1, version: 1 },
    ])

    expect(deleted.sprints.map((each) => each.id)).toEqual([2])
    expect(deleted.unlisted).toEqual({ 2: 0 })
    expect(numbers(planLists(deleted).backlog)).toEqual([1, 3])
    // One list change more than in the sprint.
    expect(deleted.items.find((each) => each.number === 1)?.plan).toEqual(
      planned("a1", { points: 3, listChanges: 2 }),
    )
    expect(numbers(deleted.items)).not.toContain(7)
  })

  it("closes the active sprint into a planned one, rolling over its open issues and returning its closed ones to the backlog", () => {
    const close = (rollover: number | null, version = 1, sprint = 1) =>
      sprintWrites([
        { _tag: "SprintClose", org: "acme", board: "default", sprint, version, rollover },
      ])
    const into = close(2)

    expect(into.sprints.map((each) => each.id)).toEqual([2])
    // Sprint 1's two issues the plan leaves out may roll over, so sprint 2's count is unknown, and
    // it holds at least the none it held.
    expect(sprintIssues(planLists(into), 2)).toBeNull()
    expect(planLists(into).planned[0]?.leastUnlisted).toBe(0)
    expect(numbers(planLists(into).planned[0]?.items ?? [])).toEqual([1, 2])
    expect(planLists(into).active).toBeNull()
    expect(into.items.find((each) => each.number === 1)?.plan).toEqual(
      planned("a1", { sprint: 2, points: 3, listChanges: 2 }),
    )
    expect(numbers(planLists(into).backlog)).toEqual([3])
    expect(numbers(into.items)).not.toContain(7)

    const toBacklog = close(null)
    expect(toBacklog.sprints.map((each) => each.id)).toEqual([2])
    expect(toBacklog.unlisted).toEqual({ 2: 0 })
    expect(numbers(planLists(toBacklog).backlog)).toEqual([1, 3])
    expect(toBacklog.items.find((each) => each.number === 1)?.plan).toEqual(
      planned("a1", { points: 3, listChanges: 2 }),
    )

    // The server refuses a close at another version, of a planned sprint, or into a sprint the
    // board does not plan, so none shows.
    for (const refused of [close(2, 2), close(null, 1, 2), close(9), close(1)]) {
      expect(refused.sprints.map((each) => each.id).sort()).toEqual([1, 2])
      expect(numbers(planLists(refused).active?.items ?? [])).toEqual([7, 1])
    }
  })

  it("previews a close of the active sprint by what the page shows, and warns when its rollover may overflow", () => {
    const {
      active,
      planned: [next],
    } = planLists(sprinted)
    if (active === null || next === undefined) throw new Error("Sprint 1 is active, 2 planned")

    expect(closePreview(active)).toEqual({ finished: 1, points: 2, unfinished: 1, unlisted: 2 })
    expect(rolloverMayOverflow(next, active)).toBe(false)
    // 197 held, the one open issue and the two the plan leaves out pass 200.
    expect(rolloverMayOverflow({ ...next, unlisted: 196, leastUnlisted: 196 }, active)).toBe(false)
    expect(rolloverMayOverflow({ ...next, unlisted: 197, leastUnlisted: 197 }, active)).toBe(true)
    // A rollover the page cannot count holds at least the issues it knows of; the server decides.
    expect(rolloverMayOverflow({ ...next, unlisted: null, leastUnlisted: 0 }, active)).toBe(false)
    expect(rolloverMayOverflow({ ...next, unlisted: null, leastUnlisted: 197 }, active)).toBe(true)
  })

  it("promises a close's totals only when the plan lists every issue of the sprint", () => {
    const note = (finished: number, points: number, unlisted: number | null) =>
      closeFinishedNote({ finished, points, unfinished: 1, unlisted })
    expect(note(0, 0, 0)).toBe("It has no finished issues, so it closes with 0 points.")
    expect(note(1, 3, 0)).toBe(
      "1 issue finished, for 3 points. It counts in History and leaves the plan.",
    )
    expect(note(2, 5, 0)).toBe(
      "2 issues finished, for 5 points. They count in History and leave the plan.",
    )
    for (const unlisted of [1, null]) {
      expect(note(0, 0, unlisted)).toBe(
        "No issue listed here is finished. The close counts the issues the plan leaves out as Forgejo has them, so History may show more.",
      )
      expect(note(2, 5, unlisted)).toBe(
        "2 issues listed here are finished, for 5 points. The close counts the issues the plan leaves out as Forgejo has them, so History may show more.",
      )
    }
  })

  it("counts a close's open issues only when the plan lists every issue of the sprint, and otherwise those it lists", () => {
    const note = (unfinished: number, unlisted: number | null) =>
      closeUnfinishedNote({ finished: 0, points: 0, unfinished, unlisted }, "Sprint 2")
    expect(note(0, 0)).toBe("No open issue is left in it.")
    expect(note(1, 0)).toBe("1 issue still open moves to Sprint 2, in its place.")
    expect(note(2, 0)).toBe("2 issues still open move to Sprint 2, in their order.")
    for (const unlisted of [1, null]) {
      expect(note(0, unlisted)).toBe("No open issue is listed here.")
      expect(note(1, unlisted)).toBe("1 listed open issue moves to Sprint 2, in its place.")
      expect(note(2, unlisted)).toBe("2 listed open issues move to Sprint 2, in their order.")
    }
  })

  it("sends a close's unfinished issues where its dialog shows them, the next planned sprint once someone deletes or starts the chosen one", () => {
    const withSprints = (sprints: ReadonlyArray<Sprint>) => planLists({ ...sprinted, sprints })
    const three = sprint(3, { startsOn: "2027-01-18" })
    const open = withSprints([...sprinted.sprints, three])
    expect(open.planned.map((list) => list.sprint.id)).toEqual([2, 3])
    expect(rolloverChoice(open.planned, 3)).toBe(3)
    expect(rolloverChoice(open.planned, null)).toBeNull()

    // Someone deletes Sprint 3 while the dialog is open.
    expect(rolloverChoice(withSprints(sprinted.sprints).planned, 3)).toBe(2)
    // Someone starts it, so it is no longer planned.
    const started = withSprints([sprint(2), { ...three, state: "active" }])
    expect(rolloverChoice(started.planned, 3)).toBe(2)
    // The member's own deletion of Sprint 2 on its way, with no other planned sprint left.
    const deleting = planLists(
      sprintWrites([
        { _tag: "SprintDelete", org: "acme", board: "default", sprint: 2, version: 1 },
      ]),
    )
    expect(deleting.planned).toEqual([])
    expect(rolloverChoice(deleting.planned, 2)).toBeNull()
    // The backlog the member chose stays chosen.
    expect(rolloverChoice(started.planned, null)).toBeNull()
    // The dialog says where the issues go now, as a screen reader hears it too.
    expect(rolloverFallbackNote("Sprint 3", "Sprint 2")).toBe(
      "Sprint 3 is no longer planned, so unfinished issues now go to Sprint 2.",
    )
    expect(rolloverFallbackNote("Sprint 2", "the backlog")).toBe(
      "Sprint 2 is no longer planned, so unfinished issues now go to the backlog.",
    )
  })

  it("says what a saved close moved and finished, and of a lost answer only that it closed", () => {
    const write: SprintClose = {
      _tag: "SprintClose",
      org: "acme",
      board: "default",
      sprint: 1,
      version: 1,
      rollover: 2,
    }
    const answer = (rolledOver: number, kept: number, points: number) => ({
      sprint: sprint(1, { state: "closed", version: 2, done: { issues: kept, points } }),
      rolledOver,
      kept,
      moved: [],
    })

    expect(sprintClosedNotice(write, "Sprint 1", "Sprint 2", answer(2, 1, 3))).toEqual({
      tone: "success",
      title: "Closed Sprint 1",
      detail:
        "2 unfinished issues moved to Sprint 2. It finished 1 issue for 3 points, which History keeps.",
      key: "sprint:1",
    })
    expect(sprintClosedNotice(write, "Sprint 1", "the backlog", answer(1, 0, 0))).toMatchObject({
      detail:
        "1 unfinished issue moved to the backlog. It finished 0 issues for 0 points, which History keeps.",
    })
    expect(sprintClosedNotice(write, "Sprint 1", "Sprint 2", answer(0, 4, 1))).toMatchObject({
      detail:
        "No unfinished issue was left. It finished 4 issues for 1 point, which History keeps.",
    })
    expect(sprintClosedNotice(write, "Sprint 1", "Sprint 2", undefined)).toEqual({
      tone: "success",
      title: "Closed Sprint 1",
      key: "sprint:1",
    })
  })

  it("gives the points each closed sprint finished, oldest first, and their mean, or none without one", () => {
    const closedSprint = (id: number, startsOn: string, points: number) =>
      sprint(id, { state: "closed", startsOn, done: { issues: points, points } })

    expect(velocity([])).toEqual({ sprints: [], mean: null })
    const { sprints, mean } = velocity([
      closedSprint(3, "2026-12-01", 8),
      closedSprint(1, "2026-11-01", 3),
      closedSprint(2, "2026-11-15", 0),
      // Two sprints may start on one day; the one added first comes first.
      closedSprint(5, "2026-11-15", 4),
    ])
    expect(sprints.map((each) => [each.id, each.points])).toEqual([
      [1, 3],
      [2, 0],
      [5, 4],
      [3, 8],
    ])
    expect(mean).toBe(15 / 4)
  })

  it("says History shows the latest 12 closed sprints only when it lists 12, and how a sprint gets there by whether one is active", () => {
    expect(historyNote(undefined)).toBe("The board's closed sprints, with what each finished")
    expect(historyNote(4)).toBe("The board's closed sprints, with what each finished")
    expect(historyNote(MAX_SPRINT_HISTORY)).toBe(
      "The board's 12 latest closed sprints, with what each finished",
    )
    expect(historyEmptyNote(true)).toBe(
      "Close the active sprint from its menu. Its finished issues and points show here, with the board's velocity.",
    )
    expect(historyEmptyNote(false)).toBe(
      "Start a sprint, and close it from its menu once it ends. Its finished issues and points show here, with the board's velocity.",
    )
  })

  it("shows History's rows once a read answered them, and why a later read failed beside them", () => {
    const closed = [sprint(1, { state: "closed" })]
    expect(historyView({ data: undefined, error: null })).toEqual({ _tag: "Loading" })
    expect(historyView({ data: undefined, error: new Error("Forgejo is down") })).toEqual({
      _tag: "Failed",
      message: "Forgejo is down",
    })
    expect(historyView({ data: { closed }, error: null })).toEqual({
      _tag: "Shown",
      closed,
      refreshFailed: null,
    })
    expect(historyView({ data: { closed }, error: new Error("Forgejo is down") })).toEqual({
      _tag: "Shown",
      closed,
      refreshFailed: "Forgejo is down",
    })
    expect(
      historyRefreshFailedNote(
        historyView({ data: { closed }, error: new Error("Forgejo is down") }),
      ),
    ).toBe("Forgejo is down. The sprints below are as History last loaded them.")
    expect(historyRefreshFailedNote(historyView({ data: { closed }, error: null }))).toBeNull()
  })

  it("says History was empty when it last loaded once a later read failed, and only a read that answers shows it empty", () => {
    const empty = { closed: [] }
    expect(historyView({ data: empty, error: null })).toEqual({ _tag: "Empty" })
    expect(historyRefreshFailedNote(historyView({ data: empty, error: null }))).toBeNull()
    const failed = historyView({ data: empty, error: new Error("Forgejo is down") })
    expect(failed).toEqual({ _tag: "WasEmpty", refreshFailed: "Forgejo is down" })
    expect(historyRefreshFailedNote(failed)).toBe(
      "Forgejo is down. History was empty when it last loaded.",
    )
  })

  it("counts a sprint's issues and points, done and in all, and those without an estimate", () => {
    expect(sprintProgress(planLists(sprinted).active?.items ?? [])).toEqual({
      issues: { done: 1, total: 2 },
      points: { done: 2, total: 5 },
      unestimated: 0,
    })
    expect(sprintProgress([item(1, planned("a1"))])).toMatchObject({ unestimated: 1 })
  })

  it("says how many listed issues the points leave out, only while some have points and some none", () => {
    const note = (...items: Parameters<typeof sprintProgress>[0]) =>
      unestimatedNote(sprintProgress(items))
    const estimated = item(1, planned("a1", { sprint: 1, points: 3 }))
    expect(note(estimated, item(2, planned("a2", { sprint: 1 })))).toBe("1 issue not estimated")
    expect(
      note(
        estimated,
        item(2, planned("a2", { sprint: 1 })),
        closed(7, planned("a0", { sprint: 1 })),
      ),
    ).toBe("2 issues not estimated")
    // Every issue has an estimate.
    expect(note(...(planLists(sprinted).active?.items ?? []))).toBeNull()
    // No issue has points, so progress counts issues and leaves none out.
    expect(
      note(item(2, planned("a2", { sprint: 1 })), item(3, planned("a3", { sprint: 1, points: 0 }))),
    ).toBeNull()
    expect(note()).toBeNull()
  })

  it("says a sprint's points on the Plan page, with the issues they leave out", () => {
    const said = (...items: Parameters<typeof sprintProgress>[0]) =>
      pointsProgress(sprintProgress(items))
    const estimated = closed(1, planned("a1", { sprint: 1, points: 3 }))
    expect(said(estimated, item(2, planned("a2", { sprint: 1, points: 15 })))).toBe(
      "3 of 18 points",
    )
    expect(said(estimated, item(2, planned("a2", { sprint: 1 })))).toBe(
      "3 of 3 points, 1 issue not estimated",
    )
    expect(said(item(2, planned("a2", { sprint: 1 })))).toBeNull()
  })

  it("counts days left from the browser's date, the last day being 0", () => {
    const fortnight = { startsOn: "2026-12-01", endsOn: "2026-12-14" }

    expect(daysLeft(fortnight, "2026-12-10")).toBe(4)
    expect(daysLeft(fortnight, "2026-12-14")).toBe(0)
    expect(daysLeft(fortnight, "2026-12-16")).toBe(-2)
    expect(daysLeftLabel(fortnight, "2026-11-30")).toBe("Starts tomorrow")
    expect(daysLeftLabel(fortnight, "2026-12-13")).toBe("1 day left")
    expect(daysLeftLabel(fortnight, "2026-12-14")).toBe("Last day")
    expect(daysLeftLabel(fortnight, "2026-12-16")).toBe("Ended 2 days ago")
    expect(localDay(new Date(2026, 11, 31, 23, 30).getTime())).toBe("2026-12-31")
  })

  it("proposes the next sprint after the last open one, for as many days, or two weeks from today", () => {
    expect(nextSprintDraft([], "2026-12-11")).toEqual({
      name: "Sprint 1",
      startsOn: "2026-12-11",
      endsOn: "2026-12-24",
    })
    expect(
      nextSprintDraft(
        [
          sprint(1, { state: "active" }),
          sprint(4, { name: "Sprint 4", startsOn: "2026-12-15", endsOn: "2026-12-21" }),
        ],
        "2026-12-11",
      ),
    ).toEqual({ name: "Sprint 5", startsOn: "2026-12-22", endsOn: "2026-12-28" })
  })

  it("says what is wrong with a draft as the server would refuse it", () => {
    const ok = { name: "Sprint 1", startsOn: "2026-12-01", endsOn: "2026-12-01" }

    expect(sprintDraftErrors(ok)).toEqual({
      name: undefined,
      startsOn: undefined,
      endsOn: undefined,
    })
    expect(sprintDraftErrors({ ...ok, name: "  " }).name).toBe("Give the sprint a name.")
    expect(sprintDraftErrors({ ...ok, name: "x".repeat(61) }).name).toBe(
      "Use at most 60 characters.",
    )
    expect(sprintDraftErrors({ ...ok, startsOn: "2026-02-30" }).startsOn).toBe(
      "Choose the first day.",
    )
    expect(sprintDraftErrors({ ...ok, endsOn: "2026-11-30" }).endsOn).toBe(
      "The last day cannot come before the first.",
    )
  })
})

describe("sprintFailedNotice", () => {
  const add = madeSprint(
    "acme",
    "default",
    { name: "December release", startsOn: "2026-12-01", endsOn: "2026-12-14" },
    [],
  )
  const change = <T extends "SprintUpdate" | "SprintStart" | "SprintDelete" | "SprintClose">(
    tag: T,
  ) =>
    (tag === "SprintUpdate"
      ? {
          _tag: tag,
          org: "acme",
          board: "default",
          sprint: 4,
          version: 2,
          fields: { name: "Sprint 4", startsOn: "2026-12-01", endsOn: "2026-12-14" },
        }
      : tag === "SprintClose"
        ? { _tag: tag, org: "acme", board: "default", sprint: 4, version: 2, rollover: 5 }
        : { _tag: tag, org: "acme", board: "default", sprint: 4, version: 2 }) as Extract<
      SprintWrite,
      { readonly _tag: T }
    >
  const badGateway = new RequestFailed("Bad gateway", 502, undefined)
  // A gateway may answer JSON with a code of its own, which is none of Tabulo's.
  const codedGateway = new RequestFailed("Upstream response lost", 502, "UPSTREAM_TIMEOUT")
  const offline = new TypeError("Failed to fetch")
  // Tabulo's own answer of 500 and above: a gateway may answer the same after a save.
  const forgejo = new RequestFailed("Forgejo did not respond", 502, "forgejo_failed")

  it("offers no Retry of an add that may have been saved, and says the plan shows it if it was", () => {
    for (const error of [badGateway, codedGateway, forgejo, offline]) {
      const notice = sprintFailedNotice(error, add, "December release")
      expect(notice).toEqual({
        tone: "warning",
        title: "Could not confirm that December release was added",
        detail: `${error.message}. If it was saved, the plan shows it once it reloads; if not, add it again.`,
        key: `sprint:${add.sprint}`,
      })
      expect(unconfirmedAdd(error, add)).toBe(add)
    }
    const refused = new RequestFailed("Too many sprints", 409, "too_many_sprints")
    expect(unconfirmedAdd(refused, add)).toBeUndefined()
    expect(unconfirmedAdd(badGateway, change("SprintDelete"))).toBeUndefined()
  })

  it("says an add with the name and days of a sprint another add was saved as could not be confirmed, however many such sprints are listed", () => {
    const saved: Sprint = {
      id: 9,
      board: "default",
      ...add.fields,
      state: "planned",
      version: 1,
      done: null,
    }
    expect(listedForAnotherAdd(add, [saved], new Set([9]))).toBe(true)
    // A sprint no add of the member's was saved as, or one with other days, is not another add's.
    expect(listedForAnotherAdd(add, [saved], new Set())).toBe(false)
    expect(listedForAnotherAdd(add, [{ ...saved, endsOn: "2026-12-15" }], new Set([9]))).toBe(false)
    expect(listedForAnotherAdd(change("SprintStart"), [saved], new Set([9]))).toBe(false)
    // A third add of the same sprint, with two listed, is another add's too, and the notice counts
    // none.
    expect(listedForAnotherAdd(add, [saved, { ...saved, id: 10 }], new Set([9, 10]))).toBe(true)
    expect(sprintFailedNotice(badGateway, add, "December release", true)).toEqual({
      tone: "warning",
      title: "Could not confirm another December release sprint",
      detail:
        "The plan already lists December release with these days. This add may not have been saved: Bad gateway. Add it again if you need another.",
      key: `sprint:${add.sprint}`,
    })
    expect(sprintFailedNotice(badGateway, add, "December release", false)).toMatchObject({
      title: "Could not confirm that December release was added",
    })
  })

  it("offers no Retry of a save, start, deletion, or close that may have been saved, and says it could not be confirmed", () => {
    const words = {
      SprintUpdate: ["saved", "The plan shows the sprint as it is once it reloads."],
      SprintStart: ["started", "The plan shows whether it started once it reloads."],
      SprintDelete: ["deleted", "If it was, the plan no longer shows it once it reloads."],
      // History lists only the board's latest closed sprints, so the notice promises nothing of it.
      SprintClose: ["closed", "If it was, the plan no longer shows it once it reloads."],
    } as const
    for (const tag of ["SprintUpdate", "SprintStart", "SprintDelete", "SprintClose"] as const) {
      for (const error of [badGateway, codedGateway, forgejo, offline]) {
        const [done, after] = words[tag]
        expect(sprintFailedNotice(error, change(tag), "Sprint 4")).toEqual({
          tone: "warning",
          title: `Could not confirm that Sprint 4 was ${done}`,
          detail: `${error.message}. ${after}`,
          key: "sprint:4",
        })
      }
    }
  })

  it("knows a write that failed was not saved only on a refusal below 500", () => {
    const answers = [
      [new RequestFailed("The plan changed", 409, "plan_changed"), "notSaved"],
      [new RequestFailed("There is no such sprint", 404, "sprint_not_found"), "notSaved"],
      [new RequestFailed("The board no longer shows api", 409, "off_board"), "notSaved"],
      [new RequestFailed("Not a member", 403, undefined), "notSaved"],
      [new RequestFailed("Forgejo did not respond", 502, "forgejo_failed"), "unknown"],
      [new RequestFailed("Could not read api", 503, "board_read_failed"), "unknown"],
      [new RequestFailed("Too many Forgejo pages", 503, "page_budget_exhausted"), "unknown"],
      [badGateway, "unknown"],
      [new RequestFailed("Upstream response lost", 502, "UPSTREAM_TIMEOUT"), "unknown"],
      [new RequestFailed("Applied in part", 502, "move_partly_applied"), "unknown"],
      [new RequestFailed("Internal error", 500, undefined), "unknown"],
      [offline, "unknown"],
    ] as const
    expect(answers.map(([error]) => failedRequestAs(error))).toEqual(
      answers.map(([, outcome]) => outcome),
    )
  })

  it("knows a sprint write that failed without saying so was saved by a read made after it", () => {
    const fields = { name: "December release", startsOn: "2026-12-01", endsOn: "2026-12-14" }
    const sprint = (id: number, rest: Partial<Sprint> = {}): Sprint => ({
      id,
      board: "default",
      name: `Sprint ${id}`,
      startsOn: "2026-12-01",
      endsOn: "2026-12-14",
      state: "planned",
      version: 1,
      done: null,
      ...rest,
    })
    const write = madeSprint("acme", "default", fields, [sprint(3)])
    const saved = [sprint(3), sprint(5, fields)]
    expect(savedAsRead(badGateway, write, saved, NONE)).toBe(true)
    expect(savedAsRead(offline, write, [sprint(3)], NONE)).toBe(false)
    // The server refused it, whatever a read shows; Tabulo's own 502 may follow a save.
    const refused = new RequestFailed("Not a member", 403, undefined)
    expect(savedAsRead(refused, write, saved, NONE)).toBe(false)
    expect(savedAsRead(forgejo, write, saved, NONE)).toBe(true)
    // Sprint 3 had that name and those days when the member added another.
    const alike = madeSprint("acme", "default", fields, [sprint(3, fields)])
    expect(savedAsRead(badGateway, alike, [sprint(3, fields)], NONE)).toBe(false)
    expect(savedAsRead(badGateway, alike, [sprint(3, fields), sprint(5, fields)], NONE)).toBe(true)

    // change() names sprint 4 at version 2.
    const start = change("SprintStart")
    const started = sprint(4, { state: "active", version: 3 })
    expect(savedAsRead(badGateway, start, [started], NONE)).toBe(true)
    expect(savedAsRead(badGateway, start, [sprint(4, { version: 2 })], NONE)).toBe(false)
    expect(savedAsRead(badGateway, start, [], NONE)).toBe(false)
    expect(savedAsRead(refused, start, [started], NONE)).toBe(false)
    const update = { ...change("SprintUpdate"), fields }
    expect(savedAsRead(badGateway, update, [sprint(4, { ...fields, version: 3 })], NONE)).toBe(true)
    // Someone else's change, or the sprint as it was with the same days.
    expect(savedAsRead(badGateway, update, [sprint(4, { name: "Other", version: 3 })], NONE)).toBe(
      false,
    )
    expect(savedAsRead(badGateway, update, [sprint(4, { ...fields, version: 2 })], NONE)).toBe(
      false,
    )
  })

  it("decides how a sprint a deletion or close whose answer was lost named ended only by a history read sent after the plan read that no longer lists it", () => {
    const plan = (ids: ReadonlyArray<number>, landedAt: number) => ({
      data: { sprints: ids.map((id) => ({ id })) },
      sentAt: landedAt - 1,
      landedAt,
    })
    const history = (ids: ReadonlyArray<number>, sentAt: number) => ({
      data: { closed: ids.map((id) => ({ id })) },
      sentAt,
      landedAt: sentAt + 1,
    })
    expect(sprintEndAsRead(4, plan([4], 10), history([], 20))).toBe("open")
    // A history read made before the plan's answer came may predate someone's close.
    expect(sprintEndAsRead(4, plan([], 10), undefined)).toBe("unread")
    expect(sprintEndAsRead(4, plan([], 10), history([], 9))).toBe("unread")
    expect(sprintEndAsRead(4, plan([], 10), history([], 10))).toBe("unread")
    expect(sprintEndAsRead(4, plan([], 10), history([4], 11))).toBe("closed")
    expect(sprintEndAsRead(4, plan([], 10), history([1, 2], 11))).toBe("deleted")
    // Twelve closed sprints may leave out an older one.
    const twelve = Array.from({ length: MAX_SPRINT_HISTORY }, (_, index) => 100 + index)
    expect(sprintEndAsRead(4, plan([], 10), history(twelve.slice(1), 11))).toBe("deleted")
    expect(sprintEndAsRead(4, plan([], 10), history(twelve, 11))).toBe("undecided")
    expect(sprintEndAsRead(4, plan([], 10), history([...twelve.slice(1), 4], 11))).toBe("closed")
  })

  it("says how a deletion or close whose answer was lost went once reads decide it", () => {
    const deletion = change("SprintDelete")
    const close = change("SprintClose")
    expect(sprintEndedNotice(deletion, "Sprint 4", "", "deleted")).toEqual({
      tone: "success",
      title: "Deleted Sprint 4",
      key: "sprint:4",
    })
    expect(sprintEndedNotice(deletion, "Sprint 4", "", "closed")).toEqual({
      tone: "warning",
      title: "Could not delete Sprint 4",
      detail: "It was closed meanwhile, so History lists it.",
      key: "sprint:4",
    })
    expect(sprintEndedNotice(close, "Sprint 4", "Sprint 5", "closed")).toEqual({
      tone: "success",
      title: "Closed Sprint 4",
      key: "sprint:4",
    })
    expect(sprintEndedNotice(close, "Sprint 4", "Sprint 5", "deleted")).toEqual({
      tone: "warning",
      title: "Could not close Sprint 4",
      detail: "It was deleted meanwhile.",
      key: "sprint:4",
    })
    for (const write of [deletion, close]) {
      expect(sprintEndedNotice(write, "Sprint 4", "Sprint 5", "undecided")).toEqual({
        tone: "warning",
        title: "Sprint 4 is no longer open",
        detail:
          "This page cannot tell whether it was deleted or closed: History lists only the board's 12 latest closed sprints.",
        key: "sprint:4",
      })
    }
  })

  it("knows an add whose answer was lost was saved once a read lists a sprint with its name and days the page did not know", () => {
    const fields = { name: "Testing custom fields", startsOn: "2027-03-08", endsOn: "2027-03-22" }
    const read = (sprints: ReadonlyArray<Partial<Sprint>>): ReadonlyArray<Sprint> =>
      sprints.map((each, index) => ({
        id: index + 1,
        board: "default",
        name: `Sprint ${index + 1}`,
        startsOn: "2026-12-01",
        endsOn: "2026-12-14",
        state: "planned",
        version: 1,
        done: null,
        ...each,
      }))
    const add = { fields, known: [1] }
    expect(addedAs(read([{ name: "Sprint 1" }]), add, NONE)).toBeUndefined()
    expect(
      addedAs(read([{ name: "Sprint 1" }, { ...fields, endsOn: "2027-03-21" }]), add, NONE),
    ).toBeUndefined()
    expect(addedAs(read([{ name: "Sprint 1" }, fields]), add, NONE)?.id).toBe(2)
    expect(addedAs(read([fields]), add, NONE)).toBeUndefined()
  })

  it("settles each add whose answer was lost by a sprint no other add of the member's was saved as", () => {
    const fields = { name: "Release", startsOn: "2027-01-01", endsOn: "2027-01-14" }
    const sprint = (id: number, rest: Partial<Sprint> = {}): Sprint => ({
      id,
      board: "default",
      ...fields,
      state: "planned",
      version: 1,
      done: null,
      ...rest,
    })
    const add = madeSprint("acme", "default", fields, [sprint(1, { name: "Sprint 1" })])
    const cases: ReadonlyArray<{
      readonly read: ReadonlyArray<Sprint>
      readonly taken: ReadonlyArray<number>
      readonly settled: ReadonlyArray<number> | undefined
    }> = [
      // The read lists the sprint the add was saved as, which it takes.
      { read: [sprint(1, { name: "Sprint 1" }), sprint(7)], taken: [], settled: [7] },
      // Another add of the member's was saved as it, by its answer or a read.
      { read: [sprint(1, { name: "Sprint 1" }), sprint(7)], taken: [7], settled: undefined },
      // Two sprints alike, one taken: the other shows this add saved.
      { read: [sprint(7), sprint(9)], taken: [7], settled: [7, 9] },
      { read: [sprint(7), sprint(9)], taken: [7, 9], settled: undefined },
      // A sprint the page knew when the member added it does not, whatever is taken.
      { read: [sprint(1)], taken: [], settled: undefined },
      // A taken sprint the read no longer lists stays taken.
      { read: [sprint(9)], taken: [7], settled: [7, 9] },
    ]
    for (const { read, taken, settled } of cases) {
      const after = settledAsRead(badGateway, add, read, new Set(taken))
      expect(
        after === undefined ? undefined : [...after].sort(),
        JSON.stringify({ read, taken }),
      ).toEqual(settled)
    }
    // A failure Tabulo said was not saved settles nothing, and a start takes no sprint.
    const refused = new RequestFailed("Not a member", 403, undefined)
    expect(settledAsRead(refused, add, [sprint(7)], NONE)).toBeUndefined()
    const start = change("SprintStart")
    expect(
      settledAsRead(badGateway, start, [sprint(4, { state: "active", version: 3 })], new Set([7])),
    ).toEqual(new Set([7]))
  })

  it("takes an add of the same name and days as the add whose answer was lost again", () => {
    const fields = { name: "Release", startsOn: "2027-01-01", endsOn: "2027-01-14" }
    const lost = madeSprint("acme", "default", fields, [])
    expect(addsAgain(lost, fields)).toBe(true)
    expect(addsAgain(lost, { ...fields, endsOn: "2027-01-15" })).toBe(false)
    expect(addsAgain(lost, { ...fields, name: "Other" })).toBe(false)
    expect(addsAgain({ ...change("SprintUpdate"), fields } as SprintWrite, fields)).toBe(false)
  })

  it("says that a deleted sprint's issues are back in the backlog only when its answer returned some", () => {
    const deletion = change("SprintDelete")
    const returned = (count: number) => ({
      returned: Array.from({ length: count }, (_, i) => ({
        key: `acme/api#${i + 1}`,
        repoId: testRepoId("api"),
        number: i + 1,
        plan: {
          rank: `a${i}`,
          sprint: null,
          points: null,
          epic: null,
          listChanges: 2,
          revision: 1,
        },
      })),
    })
    expect(sprintDeletedNotice(deletion, "Empty", returned(0))).toEqual({
      tone: "success",
      title: "Deleted Empty",
      key: "sprint:4",
    })
    expect(sprintDeletedNotice(deletion, "Sprint 4", returned(2)).detail).toBe(
      "Its issues are back in the backlog, in their order.",
    )
    // Its answer was lost: someone may have moved its issues out first, so it says only that the
    // sprint was deleted.
    expect(sprintDeletedNotice(deletion, "Sprint 4", undefined)).toEqual({
      tone: "success",
      title: "Deleted Sprint 4",
      key: "sprint:4",
    })
  })

  it("offers no Retry of a write the server refused, an add included", () => {
    const full = new RequestFailed(
      "A board can have at most 20 planned or active sprints",
      400,
      undefined,
    )
    expect(sprintFailedNotice(full, add, "December release")).toEqual({
      tone: "warning",
      title: "Could not add December release",
      detail: "A board can have at most 20 planned or active sprints.",
      key: `sprint:${add.sprint}`,
    })
    const gone = new RequestFailed("Not found", 404, "sprint_not_found")
    expect(sprintFailedNotice(gone, change("SprintStart"), "Sprint 4")).toEqual({
      tone: "warning",
      title: "Could not start Sprint 4",
      detail: "Someone deleted it meanwhile.",
      key: "sprint:4",
    })
    const changed = new RequestFailed("The plan changed", 409, "plan_changed")
    expect(sprintFailedNotice(changed, change("SprintClose"), "Sprint 4")).toEqual({
      tone: "warning",
      title: "Could not close Sprint 4",
      detail:
        "Someone changed it, or the sprint its issues were to roll over to, meanwhile. The plan shows them as they are now.",
      key: "sprint:4",
    })
    expect(sprintFailedNotice(changed, change("SprintDelete"), "Sprint 4")).toMatchObject({
      detail: "Someone changed it meanwhile. The plan shows it as it is now.",
    })
    const overflow = new RequestFailed(
      "A sprint holds at most 200 issues, and the sprint the issues roll over to would hold 201",
      400,
      "sprint_full",
    )
    expect(sprintFailedNotice(overflow, change("SprintClose"), "Sprint 4")).toMatchObject({
      title: "Could not close Sprint 4",
      detail:
        "A sprint holds at most 200 issues, and the sprint the issues roll over to would hold 201.",
    })
  })
})

describe("a sprint close on its way", () => {
  const active: Sprint = {
    id: 7,
    board: "default",
    name: "Sprint 7",
    startsOn: "2026-11-02",
    endsOn: "2026-11-13",
    state: "active",
    version: 1,
    done: null,
  }
  const next: Sprint = {
    ...active,
    id: 8,
    name: "Sprint 8",
    startsOn: "2026-11-16",
    state: "planned",
  }
  /** A close of Sprint 7 that rolls its unfinished issues over into Sprint 8. */
  const close: SprintClose = {
    _tag: "SprintClose",
    org: "acme",
    board: "default",
    sprint: 7,
    version: 1,
    rollover: 8,
  }

  it("finishes a closed issue of a repository its board names, though the plan's read of it failed", () => {
    // Round 156: the default board reads api and web, and its plan's read of api failed. Another
    // board lists api#7 closed in Sprint 7. A close of Sprint 7 into Sprint 8 reads api again: it
    // finishes api#7 to the backlog once that read lists it closed, and changes nothing otherwise.
    const base = planOf([])
    const plan: Plan = {
      ...base,
      board: { ...base.board, repos: ["api", "web"] },
      sprints: [active, next],
      failedRepos: [{ repo: "api", message: "Forgejo failed" }],
      readRepos: testReadRepos(["web"]),
    }
    const closed: BoardCard = {
      ...item(7, planned("a1", { sprint: 7 })),
      state: "closed",
      closedAt: "2026-11-05T08:00:00Z",
      column: "done",
    }
    const side: Board = {
      org: "acme",
      board: { ...base.board, id: "side", repos: ["api"] },
      viewerCanArrange: true,
      columns: base.columns,
      allColumns: base.columns,
      cards: [closed],
      failedRepos: [],
      readRepos: testReadRepos(["api"]),
      closedSince: "2026-10-24T09:00:00.000Z",
      sprint: null,
      sprintSince: null,
      sprintLimit: "2026-08-09T09:00:00.000Z",
    }

    const views = project(
      {
        boards: new Map([["side", { data: side, readAt: 2 }]]),
        plans: new Map([["default", { data: plan, readAt: 1 }]]),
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
      { ...NO_WRITES, changing: [{ _tag: "Sprint", write: close, after: -1 }] },
    )

    const shown = views.boards.get("side")?.cards.find((card) => card.key === "acme/api#7")
    expect(shown?.plan?.sprint).toBeNull()
  })

  it("leaves its rollover holding at least the issues it held, though it cannot count them", () => {
    // Round 161: Sprint 8 holds 200 issues the plan leaves out, and Sprint 7 one, which the close
    // may roll over too. Sprint 8 is full however the close ends, so the server refuses api#1 there
    // (400 sprint_full).
    const backlogApi = item(1, planned("a1"))
    const plan: Plan = {
      ...planOf([backlogApi]),
      sprints: [active, next],
      unlisted: { 7: 1, 8: MAX_SPRINT_ISSUES },
    }
    const into8 = madePlacement(
      {
        org: "acme",
        board: "default",
        shown: backlogApi,
        sprints: [],
        from: [{ sprint: null, listChanges: 0 }],
        placement: { key: "acme/api#1", toSprint: 8, target: { _tag: "End", end: "bottom" } },
      },
      {
        ...NOTHING_AHEAD,
        read: new Map([["acme/api#1", { data: backlogApi, readAt: 1, landedAt: 1 }]]),
      },
    )

    const views = project(
      {
        boards: new Map(),
        plans: new Map([["default", { data: plan, readAt: 1 }]]),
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
      { ...NO_WRITES, pending: [into8], changing: [{ _tag: "Sprint", write: close, after: 0 }] },
    )
    const lists = planLists(views.plans.get("default") as Plan)

    expect(views.placedBy.get("acme/api#1")).toBeUndefined()
    expect(sprintIssues(lists, 8)).toBeNull()
    expect(lists.planned[0] && sprintFullNote(lists.planned[0])).toBe(
      "Sprint 8 is full: a sprint holds at most 200 issues, so an issue must leave it before another can join.",
    )
  })
})
