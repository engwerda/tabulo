import { describe, expect, it } from "vitest"
import {
  ALL_ISSUES,
  type BoardFilters,
  cardLanding,
  filterChoices,
  isFiltered,
  matchesFilters,
  readFilters,
  type ShownCard,
  toggled,
  withFilter,
} from "../src/client/board/board-view.ts"
import type { BoardCard } from "../src/shared/api.ts"
import { testRepoId } from "./fixtures.ts"

const person = (login: string) => ({ login, avatarUrl: `https://forgejo.example/avatars/${login}` })

const card = (number: number, fields: Partial<BoardCard> = {}): BoardCard => ({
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
  author: person("ada"),
  comments: 0,
  createdAt: "2026-10-01T00:00:00Z",
  updatedAt: "2026-11-01T00:00:00Z",
  closedAt: null,
  column: "todo",
  plan: null,
  readOnlyReason: null,
  ...fields,
})

const filters = (query: string): BoardFilters => readFilters(new URLSearchParams(query))

const mine = card(1, { assignees: [person("ada"), person("grace")] })
const graces = card(2, { assignees: [person("grace")], milestone: "v1.4" })
const nobodys = card(3, { title: "Fix the #12 regression", milestone: "v1.5" })
const cards = [mine, graces, nobodys]

const shown = (query: string, viewer = "ada") =>
  cards
    .filter((candidate) => matchesFilters(candidate, filters(query), viewer))
    .map((c) => c.number)

describe("board filters", () => {
  it("reads @me as the viewer, so a shared address shows each person their own cards", () => {
    expect(shown("assignee=@me", "ada")).toEqual([1])
    expect(shown("assignee=@me", "grace")).toEqual([1, 2])
  })

  it("reads @none as cards without an assignee, a milestone, or a label", () => {
    expect(shown("assignee=@none")).toEqual([3])
    expect(shown("milestone=@none")).toEqual([1])
    expect(shown("label=@none")).toEqual([1, 2, 3])
  })

  it("shows cards with any of several assignees or labels", () => {
    expect(shown("assignee=@none&assignee=@me")).toEqual([1, 3])
    expect(shown("assignee=grace&assignee=ada")).toEqual([1, 2])
    expect(shown("label=@none&assignee=grace")).toEqual([1, 2])
  })

  it("still matches a login and a milestone title by name", () => {
    expect(shown("assignee=grace")).toEqual([1, 2])
    expect(shown("milestone=v1.4")).toEqual([2])
  })

  it("reads #2 as exactly issue 2, while plain words search titles and numbers", () => {
    expect(shown("q=%232")).toEqual([2])
    expect(shown("q=2")).toEqual([2, 3])
    expect(shown("q=api%233")).toEqual([3])
    expect(shown("q=REGRESSION")).toEqual([3])
  })

  it("offers every assignee with an avatar and every label with its color", () => {
    const choices = filterChoices([
      card(4, {
        assignees: [person("grace")],
        labels: [
          { id: 1, name: "Kind/Bug", color: "#d73a4a", exclusive: false, org: true, column: false },
        ],
      }),
      mine,
    ])
    expect(choices.assignees).toEqual([person("ada"), person("grace")])
    expect(choices.labels).toEqual([{ name: "Kind/Bug", color: "#d73a4a" }])
  })

  it("sets one filter in the address and keeps the others", () => {
    const params = new URLSearchParams("repos=api&label=Kind%2FBug&assignee=%40me&q=crash")

    const labels = withFilter(params, "label", toggled(readFilters(params).label, "Kind/Docs"))
    expect(readFilters(labels)).toEqual({
      assignee: ["@me"],
      milestone: null,
      label: ["Kind/Bug", "Kind/Docs"],
      text: "crash",
      sprint: null,
    })
    expect(labels.get("repos")).toBe("api")

    const cleared = withFilter(labels, "label", toggled(["Kind/Bug"], "Kind/Bug"))
    expect(cleared.has("label")).toBe(false)
    expect(params.getAll("label")).toEqual(["Kind/Bug"])
  })
})

const planned = (rank: string, sprint: number | null) => ({
  rank,
  sprint,
  points: null,
  epic: null,
  listChanges: 1,
  revision: 1,
})

describe("the sprint filter", () => {
  const SPRINT = 7
  const inSprint = card(4, { plan: planned("a1", SPRINT) })
  const backlog = card(5, { plan: planned("a0", null) })
  const otherSprint = card(6, { plan: planned("a2", 8) })
  const fresh = card(7)
  const all = [inSprint, backlog, otherSprint, fresh]
  const shownBy = (query: string, sprint: number | null) =>
    all.filter((each) => matchesFilters(each, filters(query), "ada", sprint)).map((c) => c.number)

  it("reads sprint=all, and nothing else, as every issue", () => {
    expect(filters("").sprint).toBeNull()
    expect(filters("sprint=all").sprint).toBe(ALL_ISSUES)
    expect(filters("sprint=7").sprint).toBeNull()
    expect(isFiltered(filters("sprint=all"))).toBe(false)
  })

  it("leaves out a card outside the active sprint unless the address asks for all", () => {
    expect(shownBy("", SPRINT)).toEqual([4])
    expect(shownBy("sprint=all", SPRINT)).toEqual([4, 5, 6, 7])
    expect(shownBy("q=Issue%205", SPRINT)).toEqual([])
    expect(shownBy("sprint=all&q=Issue%205", SPRINT)).toEqual([5])
  })

  it("shows every card of a board without an active sprint", () => {
    expect(shownBy("", null)).toEqual([4, 5, 6, 7])
  })

  it("puts sprint=all in the address and takes it out again", () => {
    const params = new URLSearchParams("label=Kind%2FBug")
    const everything = withFilter(params, "sprint", [ALL_ISSUES])
    expect(everything.toString()).toBe("label=Kind%2FBug&sprint=all")
    expect(withFilter(everything, "sprint", []).toString()).toBe("label=Kind%2FBug")
  })

  describe("where a drop lands beside the cards it hides", () => {
    // Todo holds, in order, backlog a0, sprint a1, sprint a2, backlog a3, and sprint a4.
    const column = [
      card(10, { plan: planned("a0", null) }),
      card(11, { plan: planned("a1", SPRINT) }),
      card(12, { plan: planned("a2", SPRINT) }),
      card(13, { plan: planned("a3", null) }),
      card(14, { plan: planned("a4", SPRINT) }),
    ]
    const sprintOnly = (each: ShownCard) => matchesFilters(each, filters(""), "ada", SPRINT)
    const land = (
      key: number,
      afterKey: number | null,
      beforeKey: number | null,
      visible: (each: ShownCard) => boolean,
    ) =>
      cardLanding(column, visible, {
        key: `acme/api#${key}`,
        toColumn: "todo",
        afterKey: afterKey === null ? null : `acme/api#${afterKey}`,
        beforeKey: beforeKey === null ? null : `acme/api#${beforeKey}`,
      })

    it("goes directly above the first sprint card shown, below a backlog card it hides", () => {
      expect(land(14, null, 11, sprintOnly)).toEqual({
        move: {
          key: "acme/api#14",
          toColumn: "todo",
          target: { _tag: "Between", afterKey: null, beforeKey: "acme/api#11" },
        },
        index: 0,
        above: null,
      })
      // With every issue shown, the same drop is at the top of the column.
      expect(land(14, null, 10, () => true).move?.target).toEqual({ _tag: "End", end: "top" })
    })

    it("goes directly after the sprint card above it, whatever it hides below", () => {
      expect(land(11, 12, 14, sprintOnly)).toEqual({
        move: {
          key: "acme/api#11",
          toColumn: "todo",
          target: { _tag: "Between", afterKey: "acme/api#12", beforeKey: "acme/api#14" },
        },
        index: 1,
        above: "acme/api#12",
      })
    })

    it("stays when dropped where it is among the sprint cards shown", () => {
      expect(land(12, 11, 14, sprintOnly).move).toBeNull()
    })
  })
})
