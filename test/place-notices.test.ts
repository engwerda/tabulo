import { describe, expect, it } from "vitest"
import { RequestFailed } from "../src/client/api.ts"
import {
  madePlacement,
  NeighbourNotSaved,
  NOTHING_AHEAD,
  type OrgWrite,
  type PlaceWrite,
  placementOutcome,
  sentPlacement,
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
 * The member's placement of api#2 from the list `from` to the bottom of `to`, made while the
 * placements `ahead` were on their way.
 */
const placing = (
  from: number | null | "new",
  to: number | null,
  ahead: ReadonlyArray<OrgWrite> = [],
): PlaceWrite =>
  madePlacement(
    {
      org: "acme",
      board: "default",
      shown: shownIn(from),
      fromSprint: from === "new" ? null : from,
      placement: { key: "acme/api#2", toSprint: to, target: { _tag: "End", end: "bottom" } },
    },
    { ...NOTHING_AHEAD, writes: ahead },
  )

const offline = new TypeError("Failed to fetch")
const forgejo = new RequestFailed("Forgejo did not answer", 502, "forgejo_failed")
const gateway = new RequestFailed("Upstream response lost", 502, "UPSTREAM_TIMEOUT")
const planChanged = new RequestFailed("The plan changed since it was loaded", 409, "plan_changed")
const full = new RequestFailed("A sprint holds at most 200 issues", 400, undefined)
const offBoard = new RequestFailed("The board no longer shows api", 409, "off_board")
const boardGone = new RequestFailed("There is no such board", 404, "board_not_found")
const closed = new RequestFailed("acme/api#2 is closed", 409, "issue_closed")
const sprintGone = new RequestFailed("There is no such sprint", 404, "sprint_not_found")
const NO_KEYS = new Map<string, string>()
const listed = (sprint: number) => SPRINTS.some((each) => each.id === sprint)

describe("madePlacement", () => {
  it("names the member's last placement of its issue on its way when that one put the issue in the list it names", () => {
    const first = placing(null, 1)
    const other: PlaceWrite = {
      ...placing(null, 3),
      placement: { key: "acme/api#7", toSprint: 3, target: { _tag: "End", end: "bottom" } },
    }
    expect(placing(1, 2, [first, other]).earlier).toBe(first)
    // The page showed the issue in another list than that one put it in, as once it failed.
    expect(placing(null, 2, [first]).earlier).toBeUndefined()
    // Only the last: the one before it put the issue in a list the last took it out of.
    const back = placing(1, null, [first])
    expect(placing(null, 2, [first, back]).earlier).toBe(back)
    expect(placing(1, 2, [first, back]).earlier).toBeUndefined()
    expect(placing(1, 2).earlier).toBeUndefined()
  })
})

describe("placementOutcome", () => {
  // api#2 was in the backlog; the member moved it to Sprint 1, then to Sprint 2.
  const first = placing(null, 1)
  const failing = placing(1, 2, [first])
  const outcomeOf = (error: Error, firstError?: Error, write = failing) =>
    placementOutcome(
      { write, error },
      new Map(firstError === undefined ? [] : [[first, firstError]]),
      NO_KEYS,
    )
  const retried = [offline, forgejo, gateway, full]
  const final = [planChanged, offBoard, boardGone, closed, sprintGone]
  const neighbour = new NeighbourNotSaved(first, "failed")
  const earlierEndings = [undefined, offline, forgejo, gateway, planChanged, full, neighbour]

  it("retries only the placement that failed, as it was made, whatever became of the one before it", () => {
    for (const error of [...retried, ...final, neighbour]) {
      for (const firstError of earlierEndings) {
        const { retry } = outcomeOf(error, firstError)
        if (retry === undefined) continue
        expect(sentPlacement(madePlacement(retry, NOTHING_AHEAD), NO_KEYS)).toEqual(
          sentPlacement(failing, NO_KEYS),
        )
      }
    }
  })

  it("offers Retry after a failure on its way or a refusal it may not earn again, and none after one it would, or beside a write not saved", () => {
    for (const firstError of earlierEndings) {
      for (const error of retried) expect(outcomeOf(error, firstError).retry).toBeDefined()
      for (const error of [...final, neighbour]) {
        expect(outcomeOf(error, firstError).retry).toBeUndefined()
      }
    }
  })

  it("tells the failure of the member's placement that put the issue in the list it named, and whether Tabulo said it was not saved", () => {
    expect(outcomeOf(planChanged).earlier).toBeUndefined()
    for (const firstError of [forgejo, planChanged, full, neighbour]) {
      expect(outcomeOf(planChanged, firstError).earlier).toEqual({
        write: first,
        error: firstError,
        notSaved: true,
      })
    }
    for (const firstError of [offline, gateway]) {
      expect(outcomeOf(forgejo, firstError).earlier).toEqual({
        write: first,
        error: firstError,
        notSaved: false,
      })
    }
    // One the page did not show the issue where it put it, as one made from the backlog.
    expect(outcomeOf(planChanged, forgejo, placing(null, 2, [first])).earlier).toBeUndefined()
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
  const failing = placing(1, 2, [first])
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
  const title = { before: "Could not move ", issue, after: " to Sprint 2" }
  const asMade = expect.objectContaining({ fromSprint: 1, placement: failing.placement })
  const readsAgain = "The plan reads itself again to show it as it is now."

  it("says why the placement before it, which put the issue in the list it named, was not saved, and offers Retry as made unless the server would refuse it again", () => {
    expect(notice(planChanged, forgejo)).toEqual({
      tone: "warning",
      title,
      detail: `The plan changed since it was loaded. Its move to Sprint 1 was not saved: Forgejo did not answer. ${readsAgain}`,
    })
    // One reason, when both failed for it.
    expect(notice(forgejo, forgejo)).toEqual({
      tone: "error",
      title,
      detail: "Its move to Sprint 1 was not saved: Forgejo did not answer.",
      retry: asMade,
    })
    expect(notice(offline, forgejo)).toEqual({
      tone: "error",
      title,
      detail: "Failed to fetch. Its move to Sprint 1 was not saved: Forgejo did not answer.",
      retry: asMade,
    })
    expect(notice(gateway, planChanged)).toEqual({
      tone: "error",
      title,
      detail:
        "Upstream response lost. Its move to Sprint 1 was not saved: The plan changed since it was loaded.",
      retry: asMade,
    })
    expect(notice(planChanged, planChanged)).toEqual({
      tone: "warning",
      title,
      detail: `Its move to Sprint 1 was not saved: The plan changed since it was loaded. ${readsAgain}`,
    })
    const added = placing("new", 1)
    const outcome = placementOutcome(
      { write: placing(1, 2, [added]), error: planChanged },
      new Map([[added, full]]),
      NO_KEYS,
    )
    expect(placementFailedNotice(outcome, SPRINTS, listed)).toEqual({
      tone: "warning",
      title: { before: "Could not add ", issue, after: " to Sprint 2" },
      detail: `The plan changed since it was loaded. It was not added to Sprint 1: A sprint holds at most 200 issues. ${readsAgain}`,
    })
  })

  it("says the placement before it may not have been saved, with its own reason, and Retry as made", () => {
    expect(notice(forgejo, gateway)).toEqual({
      tone: "error",
      title,
      detail: "Forgejo did not answer. Its move to Sprint 1 may not have been saved.",
      retry: asMade,
    })
    // The server refused it as made, which it would do again.
    expect(notice(planChanged, offline)).toEqual({
      tone: "warning",
      title,
      detail: `The plan changed since it was loaded. Its move to Sprint 1 may not have been saved. ${readsAgain}`,
    })
    const added = placing("new", 1)
    const outcome = placementOutcome(
      { write: placing(1, 2, [added]), error: offline },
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

  it("names no placement before it that put the issue in another list than it named", () => {
    const fromBacklog = placing(null, 2, [first])
    const outcome = placementOutcome(
      { write: fromBacklog, error: planChanged },
      new Map([[first, forgejo]]),
      NO_KEYS,
    )
    expect(placementFailedNotice(outcome, SPRINTS, listed)).toEqual({
      tone: "warning",
      title: "The plan changed before the move could be saved",
      detail: `api#2 did not move. ${readsAgain}`,
    })
  })

  it("offers no Retry of a bare plan_changed, and Retry as made of a failure on its way", () => {
    expect(notice(planChanged)).toEqual({
      tone: "warning",
      title: "The plan changed before the move could be saved",
      detail: `api#2 did not move. ${readsAgain}`,
    })
    for (const error of [offline, forgejo, gateway]) {
      expect(notice(error)).toEqual({
        tone: "error",
        title: { before: "Could not move ", issue, after: "" },
        detail: `${error.message}.`,
        retry: asMade,
      })
    }
  })

  it("offers no Retry into or out of a sprint the plans no longer list", () => {
    const gone = "Someone deleted the sprint meanwhile, so Retry would change nothing."
    const withoutTwo = SPRINTS.filter((each) => each.id !== 2)
    expect(notice(offline, undefined, withoutTwo)).toEqual({
      tone: "error",
      title: { before: "Could not move ", issue, after: "" },
      detail: `Failed to fetch. ${gone}`,
    })
    expect(notice(forgejo, forgejo, withoutTwo)).toEqual({
      tone: "warning",
      title: { before: "Could not move ", issue, after: " to a sprint" },
      detail: `Its move to Sprint 1 was not saved: Forgejo did not answer. ${gone}`,
    })
    const withoutOne = SPRINTS.filter((each) => each.id !== 1)
    expect(notice(offline, undefined, withoutOne)).not.toHaveProperty("retry")
    expect(notice(forgejo, forgejo, withoutOne)).not.toHaveProperty("retry")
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
