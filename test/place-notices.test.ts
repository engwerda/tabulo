import { describe, expect, it } from "vitest"
import { failedRequestAs, RequestFailed } from "../src/client/api.ts"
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
      listed,
    )
  // Tabulo said it was not saved, and would not say so again.
  const retried = [forgejo, full]
  // It may have been saved with its answer lost.
  const unconfirmed = [offline, gateway]
  const final = [planChanged, offBoard, boardGone, closed, sprintGone]
  const neighbour = new NeighbourNotSaved(first, "failed")
  const earlierEndings = [undefined, offline, forgejo, gateway, planChanged, full, neighbour]

  it("retries only a placement Tabulo said was not saved, as it was made, whatever became of the one before it", () => {
    for (const error of [...retried, ...unconfirmed, ...final, neighbour]) {
      for (const firstError of earlierEndings) {
        const { retry } = outcomeOf(error, firstError)
        if (retry === undefined) continue
        expect(failedRequestAs(error)).toBe("notSaved")
        expect(error).not.toBeInstanceOf(NeighbourNotSaved)
        expect(sentPlacement(madePlacement(retry, NOTHING_AHEAD), NO_KEYS)).toEqual(
          sentPlacement(failing, NO_KEYS),
        )
      }
    }
  })

  it("offers Retry after a failure Tabulo said was not saved, and none after one that may have been saved, a refusal it would earn again, or beside a write not saved", () => {
    for (const firstError of [undefined, offline, gateway, planChanged]) {
      for (const error of retried) expect(outcomeOf(error, firstError).retry).toBeDefined()
      for (const error of [...unconfirmed, ...final, neighbour]) {
        expect(outcomeOf(error, firstError).retry).toBeUndefined()
      }
    }
  })

  it("offers none once Tabulo said the placement that put the issue in the list it names was not saved, which left the issue where it was", () => {
    for (const firstError of [forgejo, full, neighbour]) {
      for (const error of [...retried, ...unconfirmed, ...final, neighbour]) {
        expect(outcomeOf(error, firstError).retry).toBeUndefined()
      }
    }
    // The server found the issue elsewhere than that one named, maybe where this one names.
    expect(outcomeOf(forgejo, planChanged).retry).toBeDefined()
  })

  it("offers it once that placement only reordered the issue in its list, or took it out of a sprint deleted since", () => {
    const outcomeAfter = (earlier: PlaceWrite, write: PlaceWrite, shown = listed) =>
      placementOutcome({ write, error: forgejo }, new Map([[earlier, forgejo]]), NO_KEYS, shown)
    const reorder = placing(1, 1)
    expect(outcomeAfter(reorder, placing(1, 2, [reorder])).retry).toBeDefined()
    // A deletion of Sprint 3 returned the issue to the backlog, which this one names.
    const out = placing(3, null)
    const fromBacklog = placing(null, 2, [out])
    expect(fromBacklog.earlier).toBe(out)
    expect(outcomeAfter(out, fromBacklog).retry).toBeUndefined()
    expect(outcomeAfter(out, fromBacklog, (sprint) => sprint !== 3).retry).toBeDefined()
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
        { write: beside, error: forgejo },
        new Map(),
        new Map([["new:1", "acme/api#9"]]),
        listed,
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
  const notice = (error: Error, firstError?: Error, shown = SPRINTS) => {
    const shownListed = (sprint: number) => shown.some((each) => each.id === sprint)
    return placementFailedNotice(
      placementOutcome(
        { write: failing, error },
        new Map(firstError === undefined ? [] : [[first, firstError]]),
        NO_KEYS,
        shownListed,
      ),
      shown,
      shownListed,
    )
  }
  const issue = { repo: "api", number: 2 }
  const title = { before: "Could not move ", issue, after: " to Sprint 2" }
  const asMade = expect.objectContaining({ fromSprint: 1, placement: failing.placement })
  const readsAgain = "The plan reads itself again to show it as it is now."
  const showsWhere = "The plan reads itself again to show where api#2 is now."

  it("says why the placement before it, which put the issue in the list it named, was not saved, and offers no Retry, which the server would refuse", () => {
    expect(notice(planChanged, forgejo)).toEqual({
      tone: "warning",
      title,
      detail: `The plan changed since it was loaded. Its move to Sprint 1 was not saved: Forgejo did not answer. ${readsAgain}`,
    })
    // One reason, when both failed for it.
    expect(notice(forgejo, forgejo)).toEqual({
      tone: "warning",
      title,
      detail: `Its move to Sprint 1 was not saved: Forgejo did not answer. ${readsAgain}`,
    })
    expect(notice(full, forgejo)).toEqual({
      tone: "warning",
      title,
      detail: `A sprint holds at most 200 issues. Its move to Sprint 1 was not saved: Forgejo did not answer. ${readsAgain}`,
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
      listed,
    )
    expect(placementFailedNotice(outcome, SPRINTS, listed)).toEqual({
      tone: "warning",
      title: { before: "Could not add ", issue, after: " to Sprint 2" },
      detail: `The plan changed since it was loaded. It was not added to Sprint 1: A sprint holds at most 200 issues. ${readsAgain}`,
    })
  })

  it("says why the first of a chain of placements was not saved, when the server refused the ones after it for that", () => {
    // api#2 was New; the member added it to Sprint 1, then moved it to Sprint 2, then to Sprint 3.
    const added = placing("new", 1)
    const moved = placing(1, 2, [added])
    const last = placing(2, 3, [added, moved])
    expect([last.earlier, moved.earlier]).toEqual([moved, added])
    const chain = (addedError: Error) =>
      placementFailedNotice(
        placementOutcome(
          { write: last, error: planChanged },
          new Map<OrgWrite, Error>([
            [added, addedError],
            [moved, planChanged],
          ]),
          NO_KEYS,
          listed,
        ),
        SPRINTS,
        listed,
      )
    expect(chain(forgejo)).toEqual({
      tone: "warning",
      title: { before: "Could not add ", issue, after: " to Sprint 3" },
      detail: `The plan changed since it was loaded. It was not added to Sprint 1: Forgejo did not answer. ${readsAgain}`,
    })
    // The first may have been saved, so the move after it says only its own reason.
    expect(chain(gateway)).toEqual({
      tone: "warning",
      title: { before: "Could not move ", issue, after: " to Sprint 3" },
      detail: `Its move to Sprint 2 was not saved: The plan changed since it was loaded. ${readsAgain}`,
    })
  })

  it("offers Retry as made once the server found the issue elsewhere than the placement before it named", () => {
    expect(notice(forgejo, planChanged)).toEqual({
      tone: "error",
      title,
      detail:
        "Forgejo did not answer. Its move to Sprint 1 was not saved: The plan changed since it was loaded.",
      retry: asMade,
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
      { write: placing(1, 2, [added]), error: forgejo },
      new Map([[added, gateway]]),
      NO_KEYS,
      listed,
    )
    expect(placementFailedNotice(outcome, SPRINTS, listed)).toEqual({
      tone: "error",
      title: { before: "Could not add ", issue, after: " to Sprint 2" },
      detail: "Forgejo did not answer. It may not have been added to Sprint 1.",
      retry: expect.objectContaining({ fromSprint: 1 }),
    })
  })

  it("says a placement that may have been saved could not be confirmed, offers no Retry, and shows where the issue is once the plan reads itself again", () => {
    for (const error of [offline, gateway]) {
      expect(notice(error)).toEqual({
        tone: "warning",
        title: { before: "Could not confirm the move of ", issue, after: "" },
        detail: `${error.message}. ${showsWhere}`,
      })
    }
    expect(notice(gateway, forgejo)).toEqual({
      tone: "warning",
      title: { before: "Could not confirm the move of ", issue, after: " to Sprint 2" },
      detail: `Upstream response lost. Its move to Sprint 1 was not saved: Forgejo did not answer. ${showsWhere}`,
    })
    expect(notice(offline, gateway)).toEqual({
      tone: "warning",
      title: { before: "Could not confirm the move of ", issue, after: " to Sprint 2" },
      detail: `Failed to fetch. Its move to Sprint 1 may not have been saved. ${showsWhere}`,
    })
    const adding = placing("new", 1)
    expect(
      placementFailedNotice(
        placementOutcome({ write: adding, error: gateway }, new Map(), NO_KEYS, listed),
        SPRINTS,
        listed,
      ),
    ).toEqual({
      tone: "warning",
      title: { before: "Could not confirm that ", issue, after: " was added to Sprint 1" },
      detail: `Upstream response lost. ${showsWhere}`,
    })
    const added = placing("new", 1)
    expect(
      placementFailedNotice(
        placementOutcome(
          { write: placing(1, 2, [added]), error: offline },
          new Map([[added, gateway]]),
          NO_KEYS,
          listed,
        ),
        SPRINTS,
        listed,
      ),
    ).toEqual({
      tone: "warning",
      title: { before: "Could not confirm that ", issue, after: " was added to Sprint 2" },
      detail: `Failed to fetch. It may not have been added to Sprint 1. ${showsWhere}`,
    })
  })

  it("names no placement before it that put the issue in another list than it named", () => {
    const fromBacklog = placing(null, 2, [first])
    const outcome = placementOutcome(
      { write: fromBacklog, error: planChanged },
      new Map([[first, forgejo]]),
      NO_KEYS,
      listed,
    )
    expect(placementFailedNotice(outcome, SPRINTS, listed)).toEqual({
      tone: "warning",
      title: "The plan changed before the move could be saved",
      detail: `api#2 did not move. ${readsAgain}`,
    })
  })

  it("offers no Retry of a bare plan_changed, and Retry as made of a failure Tabulo said was not saved", () => {
    expect(notice(planChanged)).toEqual({
      tone: "warning",
      title: "The plan changed before the move could be saved",
      detail: `api#2 did not move. ${readsAgain}`,
    })
    for (const error of [forgejo, full]) {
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
    expect(notice(forgejo, undefined, withoutTwo)).toEqual({
      tone: "error",
      title: { before: "Could not move ", issue, after: "" },
      detail: `Forgejo did not answer. ${gone}`,
    })
    expect(notice(forgejo, gateway, withoutTwo)).toEqual({
      tone: "warning",
      title: { before: "Could not move ", issue, after: " to a sprint" },
      detail: `Forgejo did not answer. Its move to Sprint 1 may not have been saved. ${gone}`,
    })
    const withoutOne = SPRINTS.filter((each) => each.id !== 1)
    expect(notice(forgejo, undefined, withoutOne)).not.toHaveProperty("retry")
    expect(notice(forgejo, gateway, withoutOne)).not.toHaveProperty("retry")
  })

  it("says a sprint deleted since sent nothing when the member chooses Retry", () => {
    const { retry } = placementOutcome(
      { write: failing, error: forgejo },
      new Map(),
      NO_KEYS,
      listed,
    )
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
