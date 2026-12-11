import { describe, expect, it } from "vitest"
import { RequestFailed } from "../src/client/api.ts"
import {
  NeighbourNotSaved,
  type OrgWrite,
  type PlaceWrite,
  placementOutcome,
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

/**
 * The member's placement of api#2 from the list `from` to the bottom of `to`, which the placement
 * `fromPlacement` on its way put in `from` when the member made it.
 */
const placing = (
  from: number | null | "new",
  to: number | null,
  fromPlacement?: PlaceWrite,
): PlaceWrite => ({
  _tag: "Place",
  org: "acme",
  board: "default",
  shown: shownIn(from),
  fromSprint: from === "new" ? null : from,
  placement: { key: "acme/api#2", toSprint: to, target: { _tag: "End", end: "bottom" } },
  rests: [],
  fromPlacement,
})

const offline = new TypeError("Failed to fetch")
const forgejo = new RequestFailed("Forgejo did not answer", 502, "forgejo_failed")
const gateway = new RequestFailed("Upstream response lost", 502, "UPSTREAM_TIMEOUT")
const planChanged = new RequestFailed("The plan changed since it was loaded", 409, "plan_changed")
const full = new RequestFailed("A sprint holds at most 200 issues", 400, undefined)
const NO_KEYS = new Map<string, string>()
const listed = (sprint: number) => SPRINTS.some((each) => each.id === sprint)

describe("placementOutcome", () => {
  const one = placing(null, 1)
  const two = placing(1, 2, one)
  const three = placing(2, 3, two)
  const four = placing(3, null, three)
  const runOf = (failed: ReadonlyArray<readonly [OrgWrite, Error]>, write = four) =>
    placementOutcome({ write, error: offline }, new Map(failed), NO_KEYS).run

  it("follows the failed placements that put the issue in the list each named back to one that was saved, refused with plan_changed, or may have been saved", () => {
    expect(
      runOf([
        [one, forgejo],
        [two, full],
        [three, new NeighbourNotSaved(one, "failed")],
      ]),
    ).toEqual({ _tag: "NotSaved", first: { write: one, error: forgejo } })
    // A plan_changed says that one found the issue elsewhere: the run stops after it.
    expect(
      runOf([
        [one, forgejo],
        [two, planChanged],
        [three, forgejo],
      ]),
    ).toEqual({ _tag: "NotSaved", first: { write: three, error: forgejo } })
    expect(runOf([[three, planChanged]])).toEqual({
      _tag: "NotSaved",
      first: { write: three, error: planChanged },
    })
    // The one that put it there may have been saved: offline, or a gateway's answer, whatever its
    // code. One before it that may have been saved leaves the run.
    expect(
      runOf([
        [one, forgejo],
        [two, gateway],
        [three, offline],
      ]),
    ).toEqual({ _tag: "MaybeSaved", placement: { write: three, error: offline } })
    expect(
      runOf([
        [two, gateway],
        [three, forgejo],
      ]),
    ).toEqual({ _tag: "NotSaved", first: { write: three, error: forgejo } })
    // A saved placement ends the run.
    expect(
      runOf([
        [one, offline],
        [three, forgejo],
      ]),
    ).toEqual({ _tag: "NotSaved", first: { write: three, error: forgejo } })
    expect(runOf([[one, offline]])).toBeUndefined()
    expect(runOf([[one, offline]], one)).toBeUndefined()
    // A placement that no placement on its way put in its list follows none, though others of
    // the issue failed before it.
    expect(runOf([[three, forgejo]], placing(null, 3))).toBeUndefined()
  })

  // api#2 was in the backlog; the member moved it to Sprint 1, then to Sprint 2.
  const first = placing(null, 1)
  const failing = placing(1, 2, first)
  const retryOf = (error: Error, firstError?: Error) =>
    placementOutcome(
      { write: failing, error },
      new Map(firstError === undefined ? [] : [[first, firstError]]),
      NO_KEYS,
    ).retry

  it("goes from the list the first of the run named when Tabulo said it was not saved and none of the run was saved or found the issue elsewhere", () => {
    for (const runError of [forgejo, full, new NeighbourNotSaved(first, "failed")]) {
      for (const error of [forgejo, planChanged, full]) {
        expect(retryOf(error, runError)?.fromSprint).toBeNull()
      }
    }
  })

  it("goes as made when it may have been saved, whatever the run", () => {
    for (const runError of [forgejo, full, planChanged, offline, gateway, undefined]) {
      for (const error of [offline, gateway]) {
        expect(retryOf(error, runError)?.fromSprint).toBe(1)
      }
    }
  })

  it("goes as made after a run that may have been saved, found the issue elsewhere, or none, unless the server refused it with plan_changed", () => {
    for (const runError of [planChanged, offline, gateway, undefined]) {
      for (const error of [forgejo, full]) {
        expect(retryOf(error, runError)?.fromSprint).toBe(1)
      }
      expect(retryOf(planChanged, runError)).toBeUndefined()
    }
  })

  it("offers none when the server would refuse it again, or it was dropped beside a write not saved", () => {
    for (const error of [
      new RequestFailed("The board no longer shows api", 409, "off_board"),
      new RequestFailed("There is no such board", 404, "board_not_found"),
      new RequestFailed("acme/api#2 is closed", 409, "issue_closed"),
      new RequestFailed("There is no such sprint", 404, "sprint_not_found"),
      new NeighbourNotSaved(first, "failed"),
    ]) {
      for (const runError of [forgejo, offline, undefined]) {
        expect(retryOf(error, runError)).toBeUndefined()
      }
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
      placementOutcome(
        { write: beside, error: offline },
        new Map(),
        new Map([["new:1", "acme/api#9"]]),
      ).retry?.placement,
    ).toEqual({
      key: "acme/api#2",
      toSprint: 2,
      target: { _tag: "Between", afterKey: "acme/api#9", beforeKey: null },
    })
  })
})

describe("placementFailedNotice", () => {
  const first = placing(null, 1)
  const failing = placing(1, 2, first)
  const notice = (error: Error, firstError?: Error, shown = SPRINTS) =>
    placementFailedNotice(
      placementOutcome(
        { write: failing, error },
        new Map(firstError === undefined ? [] : [[first, firstError]]),
        NO_KEYS,
      ),
      shown,
      (sprint) => shown.some((each) => each.id === sprint),
    )
  const issue = { repo: "api", number: 2 }

  it("says why the first of the run was not saved, with Retry from where it found the issue", () => {
    expect(notice(planChanged, forgejo)).toEqual({
      tone: "error",
      title: { before: "Could not move ", issue, after: " to Sprint 2" },
      detail:
        "The plan changed since it was loaded. Its move to Sprint 1 was not saved: Forgejo did not answer.",
      retry: expect.objectContaining({ fromSprint: null }),
    })
    // One reason, when both failed for it.
    expect(notice(forgejo, forgejo)).toEqual({
      tone: "error",
      title: { before: "Could not move ", issue, after: " to Sprint 2" },
      detail: "Its move to Sprint 1 was not saved: Forgejo did not answer.",
      retry: expect.objectContaining({ fromSprint: null }),
    })
    // It may have been saved itself, so Retry goes as made.
    expect(notice(offline, forgejo)).toEqual({
      tone: "error",
      title: { before: "Could not move ", issue, after: " to Sprint 2" },
      detail: "Failed to fetch. Its move to Sprint 1 was not saved: Forgejo did not answer.",
      retry: expect.objectContaining({ fromSprint: 1, placement: failing.placement }),
    })
    expect(notice(gateway, planChanged)).toEqual({
      tone: "error",
      title: { before: "Could not move ", issue, after: " to Sprint 2" },
      detail:
        "Upstream response lost. Its move to Sprint 1 was not saved: The plan changed since it was loaded.",
      retry: expect.objectContaining({ fromSprint: 1, placement: failing.placement }),
    })
    // The first found the issue elsewhere, and the server would refuse this one again.
    expect(notice(planChanged, planChanged)).toEqual({
      tone: "warning",
      title: { before: "Could not move ", issue, after: " to Sprint 2" },
      detail:
        "Its move to Sprint 1 was not saved: The plan changed since it was loaded. The plan reads itself again to show it as it is now.",
    })
    const added = placing("new", 1)
    const outcome = placementOutcome(
      { write: placing(1, 2, added), error: planChanged },
      new Map([[added, full]]),
      NO_KEYS,
    )
    expect(placementFailedNotice(outcome, SPRINTS, listed)).toEqual({
      tone: "error",
      title: { before: "Could not add ", issue, after: " to Sprint 2" },
      detail:
        "The plan changed since it was loaded. It was not added to Sprint 1: A sprint holds at most 200 issues.",
      retry: expect.objectContaining({ fromSprint: null }),
    })
  })

  it("says the placement before it may not have been saved, with its own reason, and Retry as made", () => {
    expect(notice(forgejo, gateway)).toEqual({
      tone: "error",
      title: { before: "Could not move ", issue, after: " to Sprint 2" },
      detail: "Forgejo did not answer. Its move to Sprint 1 may not have been saved.",
      retry: expect.objectContaining({ fromSprint: 1, placement: failing.placement }),
    })
    // The server refused it as made, which it would do again.
    expect(notice(planChanged, offline)).toEqual({
      tone: "warning",
      title: { before: "Could not move ", issue, after: " to Sprint 2" },
      detail:
        "The plan changed since it was loaded. Its move to Sprint 1 may not have been saved. The plan reads itself again to show it as it is now.",
    })
    const added = placing("new", 1)
    const outcome = placementOutcome(
      { write: placing(1, 2, added), error: offline },
      new Map([[added, gateway]]),
      NO_KEYS,
    )
    expect(placementFailedNotice(outcome, SPRINTS, listed)).toEqual({
      tone: "error",
      title: { before: "Could not add ", issue, after: " to Sprint 2" },
      detail: "Failed to fetch. It may not have been added to Sprint 1.",
      retry: expect.objectContaining({ fromSprint: 1 }),
    })
  })

  it("offers no Retry of a bare plan_changed, and Retry as made of a failure on its way", () => {
    expect(notice(planChanged)).toEqual({
      tone: "warning",
      title: "The plan changed before the move could be saved",
      detail: "api#2 did not move. The plan reads itself again to show it as it is now.",
    })
    for (const error of [offline, forgejo, gateway]) {
      expect(notice(error)).toEqual({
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
    expect(notice(planChanged, forgejo, withoutTwo)).toEqual({
      tone: "warning",
      title: { before: "Could not move ", issue, after: " to a sprint" },
      detail: `The plan changed since it was loaded. Its move to Sprint 1 was not saved: Forgejo did not answer. ${gone}`,
    })
    // Out of Sprint 1, as made; from the backlog, where the run found api#2, it still goes.
    const withoutOne = SPRINTS.filter((each) => each.id !== 1)
    expect(notice(offline, undefined, withoutOne)).not.toHaveProperty("retry")
    expect(notice(forgejo, forgejo, withoutOne)).toHaveProperty("retry.fromSprint", null)
  })

  it("says a sprint deleted since sent nothing when the member chooses Retry", () => {
    const { retry } = placementOutcome({ write: failing, error: offline }, new Map(), NO_KEYS)
    if (retry === undefined) throw new Error("no Retry")
    expect(retrySprintGoneNotice(retry)).toEqual({
      tone: "warning",
      title: { before: "", issue, after: " did not move" },
      detail: "Someone deleted the sprint meanwhile, so Retry would change nothing.",
    })
  })

  it("keeps its notices for a drop beside a write not saved, a changed board, a closed issue, and a deleted sprint", () => {
    expect(notice(new NeighbourNotSaved(first, "failed"))).toEqual({
      tone: "warning",
      title: { before: "", issue, after: " did not move" },
      detail: "It was placed next to api#2, which could not be saved.",
    })
    expect(notice(new RequestFailed("The board no longer shows api", 409, "off_board"))).toEqual({
      tone: "warning",
      title: "The board changed before the move could be saved",
      detail: "The board no longer shows api. api#2 did not move.",
    })
    expect(notice(new RequestFailed("api#2 is closed", 409, "issue_closed"))).toEqual({
      tone: "warning",
      title: { before: "", issue, after: " is closed" },
      detail: "It was closed after the plan listed it, so it did not move.",
    })
    expect(notice(new RequestFailed("There is no such sprint", 404, "sprint_not_found"))).toEqual({
      tone: "warning",
      title: "The sprint was deleted before the move could be saved",
      detail: "Someone deleted it meanwhile, so api#2 did not move.",
    })
  })
})
