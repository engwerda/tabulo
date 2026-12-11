import { describe, expect, it } from "vitest"
import { RequestFailed } from "../src/client/api.ts"
import {
  type FailedPlacement,
  firstFailedBefore,
  NeighbourNotSaved,
  type OrgWrite,
  type PlaceWrite,
  retryPlacement,
} from "../src/client/board/writes.ts"
import { placementFailedNotice, retrySprintGoneNotice } from "../src/client/plan/place-notices.ts"
import type { PlanItem, Sprint } from "../src/shared/api.ts"

const SPRINTS = [1, 2, 3].map(
  (id): Sprint => ({
    id,
    board: "default",
    name: `Sprint ${id}`,
    startsOn: "2026-12-01",
    endsOn: "2026-12-14",
    state: "planned",
    version: 1,
  }),
)

/** api#2 as the member saw it: New, or planned in a sprint or the backlog. */
const shownIn = (list: number | null | "new"): PlanItem => ({
  key: "acme/api#2",
  repo: "api",
  number: 2,
  title: "Issue 2",
  url: "https://forgejo.example/acme/api/issues/2",
  state: "open",
  labels: [],
  assignees: [],
  milestone: null,
  author: { login: "ada", avatarUrl: "" },
  comments: 0,
  createdAt: "2026-10-01T08:00:00Z",
  updatedAt: "2026-11-01T08:00:00Z",
  closedAt: null,
  column: "todo",
  readOnlyReason: null,
  plan: list === "new" ? null : { rank: "a0", sprint: list, points: null, epic: null },
})

/** The member's placement of api#2 from the list `from` to the bottom of `to`. */
const placing = (
  from: number | null | "new",
  to: number | null,
  earlier: ReadonlyArray<PlaceWrite> = [],
): PlaceWrite => ({
  _tag: "Place",
  org: "acme",
  board: "default",
  shown: shownIn(from),
  fromSprint: from === "new" ? null : from,
  placement: { key: "acme/api#2", toSprint: to, target: { _tag: "End", end: "bottom" } },
  rests: [],
  earlier,
})

const offline = new TypeError("Failed to fetch")
const forgejo = new RequestFailed("Forgejo did not answer", 502, "forgejo_failed")
const gateway = new RequestFailed("Upstream response lost", 502, "UPSTREAM_TIMEOUT")
const planChanged = new RequestFailed("The plan changed since it was loaded", 409, "plan_changed")
const full = new RequestFailed("A sprint holds at most 200 issues", 400, undefined)
const NO_KEYS = new Map<string, string>()
const listed = (sprint: number) => SPRINTS.some((each) => each.id === sprint)

describe("firstFailedBefore", () => {
  it("finds the first of the unbroken run of the issue's placements that failed directly before", () => {
    const one = placing(null, 1)
    const two = placing(1, 2, [one])
    const three = placing(2, 3, [one, two])
    const four = placing(3, null, [one, two, three])
    const failedAll = new Map<OrgWrite, Error>([
      [one, offline],
      [two, planChanged],
      [three, forgejo],
    ])

    expect(firstFailedBefore(four, failedAll)).toEqual({ write: one, error: offline })
    // A saved placement breaks the run.
    const twoSaved = new Map<OrgWrite, Error>([
      [one, offline],
      [three, forgejo],
    ])
    expect(firstFailedBefore(four, twoSaved)).toEqual({ write: three, error: forgejo })
    expect(firstFailedBefore(four, new Map([[one, offline]]))).toBeUndefined()
    expect(firstFailedBefore(one, failedAll)).toBeUndefined()
  })
})

describe("retryPlacement", () => {
  // api#2 was in the backlog; the member moved it to Sprint 1, then to Sprint 2.
  const first = placing(null, 1)
  const failing = placing(1, 2, [first])
  const from = (failure: FailedPlacement, run: FailedPlacement | undefined) =>
    retryPlacement(failure, run, NO_KEYS)?.fromSprint

  it("goes from the list the first of the run named when it failed on its way, whatever the placement got", () => {
    for (const runError of [offline, forgejo, gateway, new NeighbourNotSaved(first, "failed")]) {
      for (const error of [offline, forgejo, gateway, planChanged, full]) {
        expect(from({ write: failing, error }, { write: first, error: runError })).toBeNull()
      }
    }
  })

  it("goes as made after a refusal of the run, or with no run, unless the server refused it with plan_changed", () => {
    const refusedRun = { write: first, error: planChanged }
    for (const run of [refusedRun, undefined]) {
      for (const error of [offline, forgejo, gateway, full]) {
        expect(from({ write: failing, error }, run)).toBe(1)
      }
      expect(retryPlacement({ write: failing, error: planChanged }, run, NO_KEYS)).toBeUndefined()
    }
  })

  it("offers none when the server would refuse it again, or it was dropped beside a write not saved", () => {
    const run = { write: first, error: offline }
    for (const error of [
      new RequestFailed("The board no longer shows api", 409, "off_board"),
      new RequestFailed("There is no such board", 404, "board_not_found"),
      new RequestFailed("acme/api#2 is closed", 409, "issue_closed"),
      new RequestFailed("There is no such sprint", 404, "sprint_not_found"),
      new NeighbourNotSaved(first, "failed"),
    ]) {
      expect(retryPlacement({ write: failing, error }, run, NO_KEYS)).toBeUndefined()
      expect(retryPlacement({ write: failing, error }, undefined, NO_KEYS)).toBeUndefined()
    }
  })

  it("keeps where the placement goes and names the key a new issue got", () => {
    const beside: PlaceWrite = {
      ...failing,
      placement: {
        ...failing.placement,
        target: { _tag: "Between", afterKey: "new:1", beforeKey: null },
      },
    }
    expect(
      retryPlacement(
        { write: beside, error: offline },
        undefined,
        new Map([["new:1", "acme/api#9"]]),
      )?.placement,
    ).toEqual({
      key: "acme/api#2",
      toSprint: 2,
      target: { _tag: "Between", afterKey: "acme/api#9", beforeKey: null },
    })
  })
})

describe("placementFailedNotice", () => {
  const first = placing(null, 1)
  const failing = placing(1, 2, [first])
  const notice = (error: Error, run: FailedPlacement | undefined, shown = SPRINTS) => {
    const failure = { write: failing, error }
    return placementFailedNotice(
      failure,
      run,
      retryPlacement(failure, run, NO_KEYS),
      shown,
      (sprint) => shown.some((each) => each.id === sprint),
    )
  }
  const issue = { repo: "api", number: 2 }

  it("says why the first of the run was not saved, with Retry from where it found the issue", () => {
    expect(notice(planChanged, { write: first, error: forgejo })).toEqual({
      tone: "error",
      title: { before: "Could not move ", issue, after: " to Sprint 2" },
      detail: "Its move to Sprint 1 was not saved: Forgejo did not answer.",
      retry: expect.objectContaining({ fromSprint: null }),
    })
    const added = placing("new", 1)
    const failure = { write: placing(1, 2, [added]), error: planChanged }
    const run = { write: added, error: offline }
    expect(
      placementFailedNotice(failure, run, retryPlacement(failure, run, NO_KEYS), SPRINTS, listed),
    ).toEqual({
      tone: "error",
      title: { before: "Could not add ", issue, after: " to Sprint 2" },
      detail: "It was not added to Sprint 1: Failed to fetch.",
      retry: expect.objectContaining({ fromSprint: null }),
    })
  })

  it("says the plan reads itself again when the run was refused and so was the placement", () => {
    expect(notice(planChanged, { write: first, error: planChanged })).toEqual({
      tone: "warning",
      title: { before: "Could not move ", issue, after: " to Sprint 2" },
      detail:
        "Its move to Sprint 1 was not saved: The plan changed since it was loaded. The plan reads itself again to show it as it is now.",
    })
  })

  it("offers no Retry of a bare plan_changed, and Retry as made of a failure on its way", () => {
    expect(notice(planChanged, undefined)).toEqual({
      tone: "warning",
      title: "The plan changed before the move could be saved",
      detail: "api#2 did not move. The plan reads itself again to show it as it is now.",
    })
    for (const error of [offline, forgejo, gateway]) {
      expect(notice(error, undefined)).toEqual({
        tone: "error",
        title: { before: "Could not move ", issue, after: "" },
        detail: `${error.message}.`,
        retry: expect.objectContaining({ fromSprint: 1, placement: failing.placement }),
      })
    }
  })

  it("offers no Retry into or out of a sprint the plans no longer list", () => {
    const gone = "Someone deleted the sprint meanwhile, so Retry would change nothing."
    const withoutTwo = SPRINTS.filter((each) => each.id !== 2)
    // Into Sprint 2, as made or from the backlog, where the run found api#2.
    expect(notice(offline, undefined, withoutTwo)).toEqual({
      tone: "error",
      title: { before: "Could not move ", issue, after: "" },
      detail: `Failed to fetch. ${gone}`,
    })
    expect(notice(planChanged, { write: first, error: offline }, withoutTwo)).toEqual({
      tone: "warning",
      title: { before: "Could not move ", issue, after: " to a sprint" },
      detail: `Its move to Sprint 1 was not saved: Failed to fetch. ${gone}`,
    })
    // Out of Sprint 1, as made; from the backlog, where the run found api#2, it still goes.
    const withoutOne = SPRINTS.filter((each) => each.id !== 1)
    expect(notice(offline, undefined, withoutOne)).not.toHaveProperty("retry")
    expect(notice(offline, { write: first, error: offline }, withoutOne)).toHaveProperty(
      "retry.fromSprint",
      null,
    )
  })

  it("says a sprint deleted since sent nothing when the member chooses Retry", () => {
    const retry = retryPlacement({ write: failing, error: offline }, undefined, NO_KEYS)
    if (retry === undefined) throw new Error("no Retry")
    expect(retrySprintGoneNotice(retry)).toEqual({
      tone: "warning",
      title: { before: "", issue, after: " did not move" },
      detail: "Someone deleted the sprint meanwhile, so Retry would change nothing.",
    })
  })

  it("keeps its notices for a drop beside a write not saved, a changed board, a closed issue, and a deleted sprint", () => {
    expect(notice(new NeighbourNotSaved(first, "failed"), undefined)).toEqual({
      tone: "warning",
      title: { before: "", issue, after: " did not move" },
      detail: "It was placed next to api#2, which could not be saved.",
    })
    expect(
      notice(new RequestFailed("The board no longer shows api", 409, "off_board"), undefined),
    ).toEqual({
      tone: "warning",
      title: "The board changed before the move could be saved",
      detail: "The board no longer shows api. api#2 did not move.",
    })
    expect(notice(new RequestFailed("api#2 is closed", 409, "issue_closed"), undefined)).toEqual({
      tone: "warning",
      title: { before: "", issue, after: " is closed" },
      detail: "It was closed after the plan listed it, so it did not move.",
    })
    expect(
      notice(new RequestFailed("There is no such sprint", 404, "sprint_not_found"), undefined),
    ).toEqual({
      tone: "warning",
      title: "The sprint was deleted before the move could be saved",
      detail: "Someone deleted it meanwhile, so api#2 did not move.",
    })
  })
})
