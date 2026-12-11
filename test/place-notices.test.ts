import { describe, expect, it } from "vitest"
import { failedRequestAs, RequestFailed } from "../src/client/api.ts"
import {
  type Ended,
  endedAs,
  madePlacement,
  NeighbourNotSaved,
  NOTHING_AHEAD,
  type OrgQueue,
  type OrgWrite,
  type PlaceWrite,
  placedFrom,
  placementOutcome,
  type SprintDelete,
  sentPlacement,
} from "../src/client/board/writes.ts"
import { placementFailedNotice, retrySprintGoneNotice } from "../src/client/plan/place-notices.ts"
import type { PlanItem, Sprint } from "../src/shared/api.ts"
import { NO_WRITES } from "./org-queue.ts"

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
  plan:
    list === "new"
      ? null
      : { rank: "a0", sprint: list, points: null, epic: null, listChanges: list === null ? 0 : 1 },
})

/** A deletion of the sprint `sprint` by the member. */
const deleting = (sprint: number): SprintDelete => ({
  _tag: "SprintDelete",
  org: "acme",
  board: "default",
  sprint,
  version: 1,
  issues: null,
})

/**
 * The member's placement of api#2 from the list `from`, where the page showed it, to the bottom of
 * `to`, made while the placements `ahead` were on their way, and their deletions of the sprints
 * `deleted`, made before those. The newest read had api#2 in the list the first write on its way
 * went from, or in `from`.
 */
const placing = (
  from: number | null | "new",
  to: number | null,
  ahead: ReadonlyArray<PlaceWrite> = [],
  deleted: ReadonlyArray<SprintDelete> = [],
  read: number | null | "new" = ahead[0] === undefined
    ? from
    : ahead[0].shown.plan === null
      ? "new"
      : ahead[0].fromSprint,
): PlaceWrite =>
  madePlacement(
    {
      org: "acme",
      board: "default",
      shown: shownIn(from),
      sprints: SPRINTS,
      fromSprint: from === "new" ? null : from,
      placement: { key: "acme/api#2", toSprint: to, target: { _tag: "End", end: "bottom" } },
    },
    {
      ...NOTHING_AHEAD,
      writes: ahead,
      changing: deleted.map((write) => ({ _tag: "Sprint", write, after: 0 })),
      read: new Map([["acme/api#2", { data: shownIn(read), readAt: 1 }]]),
    },
  )

/** The organization's writes once those of `failed` ended as it says, and `saved` were saved. */
const queueWith = (
  failed: ReadonlyArray<readonly [OrgWrite, Error]> = [],
  saved: ReadonlyArray<PlaceWrite> = [],
  deletions: ReadonlyArray<readonly [SprintDelete, Error | null]> = [],
): OrgQueue => ({
  ...NO_WRITES,
  failed: new Map(failed),
  answers: new Map(saved.map((write) => [write, { key: write.placement.key, plan: null }])),
  deletions: new Map(deletions),
})

const offline = new TypeError("Failed to fetch")
const forgejo = new RequestFailed("Forgejo did not answer", 502, "forgejo_failed")
const gateway = new RequestFailed("Upstream response lost", 502, "UPSTREAM_TIMEOUT")
const planChanged = new RequestFailed("The plan changed since it was loaded", 409, "plan_changed")
const full = new RequestFailed("A sprint holds at most 200 issues", 400, undefined)
const offBoard = new RequestFailed("The board no longer shows api", 409, "off_board")
const boardGone = new RequestFailed("There is no such board", 404, "board_not_found")
const closed = new RequestFailed("acme/api#2 is closed", 409, "issue_closed")
const sprintGone = new RequestFailed("There is no such sprint", 404, "sprint_not_found")
const listed = (sprint: number) => SPRINTS.some((each) => each.id === sprint)

describe("madePlacement", () => {
  it("names the member's last placement of its issue on its way, whose notice this one silences", () => {
    const first = placing(null, 1)
    const other: PlaceWrite = {
      ...placing(null, 3),
      placement: { key: "acme/api#7", toSprint: 3, target: { _tag: "End", end: "bottom" } },
    }
    expect(placing(1, 2, [first, other]).earlier).toBe(first)
    // Whether or not the page showed the issue where that one put it, as once it failed.
    expect(placing(null, 2, [first]).earlier).toBe(first)
    // Only the last.
    const back = placing(1, null, [first])
    expect(placing(null, 2, [first, back]).earlier).toBe(back)
    expect(placing(1, 2, [first, back]).earlier).toBe(back)
    expect(placing(1, 2).earlier).toBeUndefined()
  })
})

/** The list `placedFrom` names. */
const listFrom = (...args: Parameters<typeof placedFrom>) => placedFrom(...args).list

describe("placedFrom", () => {
  // The newest read had api#2 in the backlog; the member moved it to Sprint 1, then to Sprint 2.
  const first = placing(null, 1)
  const second = placing(1, 2, [first])
  const ends = (how: ReadonlyArray<readonly [PlaceWrite | SprintDelete, Ended]>) => {
    const ended = new Map(how)
    return (earlier: PlaceWrite | SprintDelete) => ended.get(earlier) ?? "unknown"
  }

  it("names the list the page showed the issue in when no write of the member's that may move it was on its way", () => {
    expect([first.readIn, first.before]).toEqual([null, []])
    expect(listFrom(first, ends([]))).toBeNull()
    expect(listFrom(placing(3, 1), ends([]))).toBe(3)
  })

  it("names the list the member's placement before it put the issue in once that one was saved, and the list the read had it in once Tabulo said it was not", () => {
    expect([second.readIn, second.before]).toEqual([null, [first]])
    expect(listFrom(second, ends([[first, "saved"]]))).toBe(1)
    expect(listFrom(second, ends([[first, "notSaved"]]))).toBeNull()
  })

  it("names the same list whether or not the page showed the placement before it", () => {
    // The page showed api#2 in the backlog still, as when it could not place the first drop.
    const hidden = placing(null, 2, [first])
    for (const how of ["saved", "notSaved"] as const) {
      expect(listFrom(hidden, ends([[first, how]]))).toBe(listFrom(second, ends([[first, how]])))
    }
  })

  it("names the list the page showed the issue in once the client cannot tell how a placement before it ended", () => {
    expect(listFrom(second, ends([[first, "unknown"]]))).toBe(1)
    expect(listFrom(placing(null, 2, [first]), ends([[first, "unknown"]]))).toBeNull()
    // A placement saved after it says where the issue is.
    const third = placing(2, 3, [first, second])
    expect(
      listFrom(
        third,
        ends([
          [first, "unknown"],
          [second, "saved"],
        ]),
      ),
    ).toBe(2)
    // One Tabulo said was not saved since left the issue in the list it named, where the page showed
    // it, with the first saved.
    expect(
      listFrom(
        third,
        ends([
          [first, "unknown"],
          [second, "notSaved"],
        ]),
      ),
    ).toBe(1)
    // Unless the server refused it because the issue was elsewhere.
    expect(
      listFrom(
        third,
        ends([
          [first, "unknown"],
          [second, "planChanged"],
        ]),
      ),
    ).toBe(2)
    // Or a deletion of the issue's sprint left the client unable to tell, as it names the list the
    // page showed after such a deletion.
    // api#2 in Sprint 1, which the member deletes before they move api#2 on from the backlog.
    const gone = deleting(1)
    const after = placing(null, 2, [], [gone], 1)
    const onward = placing(2, 3, [after], [gone], 1)
    expect([after.before, onward.before]).toEqual([[gone], [gone, after]])
    for (const how of ["unknown", "notSaved"] as const) {
      expect(
        listFrom(
          onward,
          ends([
            [gone, how],
            [after, "notSaved"],
          ]),
        ),
      ).toBe(2)
    }
  })

  it("keeps the list a read newer than the member's placement before it shows, unless it shows the issue where that one took it from", () => {
    // A read that landed after the member moved api#2 into Sprint 1 from the backlog. The page
    // shows the first while it waits only when the read has api#2 where the first went from.
    const readSince = (list: number | null) =>
      madePlacement(
        { ...first, shown: shownIn(list ?? 1), fromSprint: list ?? 1, placement: second.placement },
        {
          ...NOTHING_AHEAD,
          writes: [first],
          read: new Map([["acme/api#2", { data: shownIn(list), readAt: 2 }]]),
        },
      )
    // Someone moved the issue to Sprint 3 after the first was saved, or the server would have
    // refused the first.
    for (const how of ["saved", "unknown", "notSaved"] as const) {
      expect(listFrom(readSince(3), ends([[first, how]]))).toBe(3)
    }
    // The read shows the issue where the first put it.
    for (const how of ["saved", "unknown", "notSaved"] as const) {
      expect(listFrom(readSince(1), ends([[first, how]]))).toBe(1)
    }
    // The read shows it where the first took it from, which it may have been before the save.
    expect(listFrom(readSince(null), ends([[first, "saved"]]))).toBe(1)
    expect(listFrom(readSince(null), ends([[first, "notSaved"]]))).toBeNull()
    expect(listFrom(readSince(null), ends([[first, "unknown"]]))).toBe(1)
  })

  it("follows a chain of placements by how each ended", () => {
    const third = placing(2, 3, [first, second])
    const from = (one: Ended, two: Ended) =>
      listFrom(
        third,
        ends([
          [first, one],
          [second, two],
        ]),
      )
    expect(from("saved", "saved")).toBe(2)
    expect(from("saved", "notSaved")).toBe(1)
    expect(from("notSaved", "saved")).toBe(2)
    expect(from("notSaved", "notSaved")).toBeNull()
  })

  it("names the backlog once the member's deletion of the sprint the issue was left in was saved, and the list the page showed once it was not", () => {
    const gone = deleting(1)
    // The page showed api#2 in the backlog, where the deletion on its way returned it.
    const after = placing(null, 2, [first], [], null)
    const returned: PlaceWrite = { ...after, before: [first, gone] }
    const from = (one: Ended, two: Ended) =>
      listFrom(
        returned,
        ends([
          [first, one],
          [gone, two],
        ]),
      )
    expect(from("saved", "saved")).toBeNull()
    expect(from("notSaved", "saved")).toBeNull()
    expect(from("notSaved", "notSaved")).toBeNull()
    // The issue is still in Sprint 1, where the page did not show it when the member dragged it, so
    // the list the page showed decides, and the server refuses the placement.
    const shown: PlaceWrite = { ...returned, fromSprint: 3 }
    const shownFrom = (how: Ended | undefined) =>
      listFrom(
        shown,
        ends(
          how === undefined
            ? [[first, "saved"]]
            : [
                [first, "saved"],
                [gone, how],
              ],
        ),
      )
    expect(shownFrom("saved")).toBeNull()
    expect(shownFrom("notSaved")).toBe(3)
    // The client cannot tell whether Sprint 1 is gone.
    expect(shownFrom("unknown")).toBe(3)
    expect(shownFrom(undefined)).toBe(3)
    // A deletion of another sprint than the issue is in changes nothing.
    expect(listFrom({ ...second, before: [first, deleting(3)] }, ends([[first, "saved"]]))).toBe(1)
  })

  it("answers the member's writes that left it unable to tell where the issue is, until a placement saved since says so", () => {
    const third = placing(2, 3, [first, second])
    const unsure = (
      write: PlaceWrite,
      how: ReadonlyArray<readonly [PlaceWrite | SprintDelete, Ended]>,
    ) => placedFrom(write, ends(how)).unsure
    expect(unsure(second, [[first, "saved"]])).toEqual([])
    expect(unsure(second, [[first, "notSaved"]])).toEqual([])
    expect(unsure(second, [[first, "unknown"]])).toEqual([first])
    expect(
      unsure(third, [
        [first, "unknown"],
        [second, "saved"],
      ]),
    ).toEqual([])
    expect(
      unsure(third, [
        [first, "unknown"],
        [second, "unknown"],
      ]),
    ).toEqual([first, second])
    // A deletion of the sprint the issue may be in, and not of another.
    for (const [sprint, told] of [
      [1, true],
      [3, false],
    ] as const) {
      const gone = deleting(sprint)
      const after: PlaceWrite = { ...second, before: [first, gone] }
      expect(
        unsure(after, [
          [first, "unknown"],
          [gone, "notSaved"],
        ]),
      ).toEqual(told ? [first, gone] : [first])
      expect(
        unsure(after, [
          [first, "unknown"],
          [gone, "unknown"],
        ]),
      ).toEqual(told ? [first, gone] : [first])
      expect(
        unsure(after, [
          [first, "unknown"],
          [gone, "saved"],
        ]),
      ).toEqual([first])
    }
    const gone = deleting(1)
    expect(
      unsure({ ...second, before: [first, gone] }, [
        [first, "saved"],
        [gone, "notSaved"],
      ]),
    ).toEqual([gone])
  })

  it("orders the member's deletions among their placements as they made them", () => {
    const gone = deleting(1)
    const write = madePlacement(
      {
        org: "acme",
        board: "default",
        shown: shownIn(null),
        sprints: SPRINTS,
        fromSprint: null,
        placement: { key: "acme/api#2", toSprint: 2, target: { _tag: "End", end: "bottom" } },
      },
      {
        ...NOTHING_AHEAD,
        writes: [first],
        changing: [{ _tag: "Sprint", write: gone, after: 1 }],
        read: new Map([["acme/api#2", { data: shownIn(null), readAt: 1 }]]),
      },
    )
    expect(write.before).toEqual([first, gone])
    expect(placing(null, 2, [first], [gone]).before).toEqual([gone, first])
  })

  it("takes a Retry from the list it names, whatever writes are on their way", () => {
    const retry = madePlacement(
      { ...second, fromSprint: 3 },
      { ...NOTHING_AHEAD, writes: [first] },
      "retry",
    )
    expect(retry.before).toEqual([])
    expect(listFrom(retry, ends([[first, "saved"]]))).toBe(3)
  })

  it("reads how a write ended from the queue", () => {
    const gone = deleting(1)
    const refused = new RequestFailed("The plan changed since it was loaded", 409, "plan_changed")
    const ended = endedAs(
      queueWith(
        [
          [first, forgejo],
          [second, gateway],
        ],
        [],
        [[gone, sprintGone]],
      ),
    )
    expect([ended(first), ended(second), ended(gone)]).toEqual(["notSaved", "unknown", "saved"])
    expect(endedAs(queueWith([], [first], [[gone, null]]))(first)).toBe("saved")
    expect(endedAs(queueWith([], [], [[gone, null]]))(gone)).toBe("saved")
    expect(endedAs(queueWith([], [], [[gone, refused]]))(gone)).toBe("notSaved")
    expect(endedAs(queueWith([], [], [[gone, gateway]]))(gone)).toBe("unknown")
    // Only the worker's 404 says the sprint is gone; a gateway's 502 may carry any code.
    const gatewayCoded = new RequestFailed("Bad gateway", 502, "sprint_not_found")
    expect(endedAs(queueWith([], [], [[gone, gatewayCoded]]))(gone)).toBe("unknown")
    expect(endedAs(queueWith([[first, new NeighbourNotSaved(second, "failed")]]))(first)).toBe(
      "notSaved",
    )
    // A write the client keeps no end of may have been saved.
    expect([endedAs(queueWith())(first), endedAs(queueWith())(gone)]).toEqual([
      "unknown",
      "unknown",
    ])
  })
})

describe("placementOutcome", () => {
  // api#2 was in the backlog; the member moved it to Sprint 1, then to Sprint 2.
  const first = placing(null, 1)
  const failing = placing(1, 2, [first])
  const queueOf = (firstError?: Error) =>
    queueWith(firstError === undefined ? [] : [[first, firstError]])
  const outcomeOf = (error: Error, firstError?: Error, write = failing) =>
    placementOutcome({ write, error }, queueOf(firstError))
  // Tabulo said it was not saved, and would not say so again.
  const retried = [forgejo, full]
  // It may have been saved with its answer lost.
  const unconfirmed = [offline, gateway]
  const final = [planChanged, offBoard, boardGone, closed, sprintGone]
  const neighbour = new NeighbourNotSaved(first, "failed")
  const earlierEndings = [undefined, offline, forgejo, gateway, planChanged, full, neighbour]

  it("retries only a placement Tabulo said was not saved, with the request that failed, whatever became of the one before it", () => {
    for (const error of [...retried, ...unconfirmed, ...final, neighbour]) {
      for (const firstError of earlierEndings) {
        const { retry } = outcomeOf(error, firstError)
        expect(retry !== undefined).toBe(error === forgejo || error === full)
        if (retry === undefined) continue
        expect(failedRequestAs(error)).toBe("notSaved")
        // The Retry goes once the queue has let go of the writes that ended.
        expect(sentPlacement(madePlacement(retry, NOTHING_AHEAD, "retry"), NO_WRITES)).toEqual(
          sentPlacement(failing, queueOf(firstError)),
        )
      }
    }
  })

  it("retries from the list the issue stayed in once Tabulo said the placement before it was not saved", () => {
    for (const firstError of [forgejo, full, planChanged, neighbour]) {
      expect(outcomeOf(forgejo, firstError).retry?.fromSprint).toBeNull()
    }
    // The first may have been saved, so the request named the list the page showed.
    for (const firstError of [undefined, offline, gateway]) {
      expect(outcomeOf(forgejo, firstError).retry?.fromSprint).toBe(1)
    }
    expect(
      placementOutcome({ write: failing, error: forgejo }, queueWith([], [first])).retry
        ?.fromSprint,
    ).toBe(1)
  })

  it("tells the failure of the member's placement that put the issue in the list the page showed, and whether Tabulo said it was not saved", () => {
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
    // Also one the page did not show the issue where it put it, as one made from the backlog.
    expect(outcomeOf(planChanged, forgejo, placing(null, 2, [first])).earlier).toEqual({
      write: first,
      error: forgejo,
      notSaved: true,
    })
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
        { ...NO_WRITES, created: new Map([["new:1", "acme/api#9"]]) },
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
        queueWith(firstError === undefined ? [] : [[first, firstError]]),
      ),
      shown,
      (sprint: number) => shown.some((each) => each.id === sprint),
    )
  const issue = { repo: "api", number: 2 }
  const title = { before: "Could not move ", issue, after: " to Sprint 2" }
  const asShown = expect.objectContaining({ fromSprint: 1, placement: failing.placement })
  const fromBacklog = expect.objectContaining({ fromSprint: null, placement: failing.placement })
  const readsAgain = "The plan reads itself again to show it as it is now."
  const showsWhere = "The plan reads itself again to show where api#2 is now."

  it("says the placement before it, which put the issue in the list the page showed, was not saved and why, with its own reason", () => {
    expect(notice(planChanged, forgejo)).toEqual({
      tone: "warning",
      title,
      detail: `The plan changed since it was loaded. Its move to Sprint 1 was not saved: Forgejo did not answer. ${readsAgain}`,
    })
    expect(notice(planChanged, planChanged)).toEqual({
      tone: "warning",
      title,
      detail: `Its move to Sprint 1 was not saved: The plan changed since it was loaded. ${readsAgain}`,
    })
    const added = placing("new", 1)
    const outcome = placementOutcome(
      { write: placing(1, 2, [added]), error: planChanged },
      queueWith([[added, full]]),
    )
    expect(placementFailedNotice(outcome, SPRINTS, listed)).toEqual({
      tone: "warning",
      title: { before: "Could not add ", issue, after: " to Sprint 2" },
      detail: `The plan changed since it was loaded. It was not added to Sprint 1: A sprint holds at most 200 issues. ${readsAgain}`,
    })
  })

  it("says the member's writes that left it unable to tell where the issue was when the server refused the list it named, not that the plan changed", () => {
    const gone = deleting(1)
    const after: PlaceWrite = { ...placing(null, 2, [first]), before: [first, gone] }
    const refused = (deleted: Error | null, firstError?: Error) =>
      placementFailedNotice(
        placementOutcome(
          { write: after, error: planChanged },
          {
            ...queueWith(
              firstError === undefined ? [] : [[first, firstError]],
              firstError === undefined ? [first] : [],
            ),
            deletions: new Map([[gone, deleted]]),
          },
        ),
        SPRINTS,
        listed,
      ).detail
    expect(refused(forgejo)).toBe(
      `Deleting Sprint 1 was not saved: Forgejo did not answer. ${readsAgain}`,
    )
    expect(refused(gateway)).toBe(`Deleting Sprint 1 may not have been saved. ${readsAgain}`)
    expect(
      refused(new RequestFailed("The plan changed since it was loaded", 409, "plan_changed")),
    ).toBe(`Deleting Sprint 1 was not saved: Someone changed it meanwhile. ${readsAgain}`)
    expect(refused(forgejo, gateway)).toBe(
      `Its move to Sprint 1 may not have been saved. Deleting Sprint 1 was not saved: Forgejo did not answer. ${readsAgain}`,
    )
    // The placement before it was refused for the same reason this one was.
    const second = placing(1, 2, [first])
    const third = placing(2, 3, [first, second])
    const outcome = placementOutcome(
      { write: third, error: planChanged },
      queueWith([
        [first, gateway],
        [second, planChanged],
      ]),
    )
    expect(placementFailedNotice(outcome, SPRINTS, listed)).toEqual({
      tone: "warning",
      title: { before: "Could not move ", issue, after: " to Sprint 3" },
      detail: `Its move to Sprint 1 may not have been saved. Its move to Sprint 2 was not saved. ${readsAgain}`,
    })
  })

  it("offers Retry from the list the issue stayed in once Tabulo said neither was saved", () => {
    // One reason, when both failed for it.
    expect(notice(forgejo, forgejo)).toEqual({
      tone: "error",
      title,
      detail: "Its move to Sprint 1 was not saved: Forgejo did not answer.",
      retry: fromBacklog,
    })
    expect(notice(full, forgejo)).toEqual({
      tone: "error",
      title,
      detail:
        "A sprint holds at most 200 issues. Its move to Sprint 1 was not saved: Forgejo did not answer.",
      retry: fromBacklog,
    })
    expect(notice(forgejo, planChanged)).toEqual({
      tone: "error",
      title,
      detail:
        "Forgejo did not answer. Its move to Sprint 1 was not saved: The plan changed since it was loaded.",
      retry: fromBacklog,
    })
  })

  it("says the placement before it may not have been saved, with its own reason, and Retry from the list the page showed", () => {
    expect(notice(forgejo, gateway)).toEqual({
      tone: "error",
      title,
      detail: "Forgejo did not answer. Its move to Sprint 1 may not have been saved.",
      retry: asShown,
    })
    // The server refused it as sent, which it would do again, since the client could not tell
    // where the issue was, not since someone changed the plan.
    expect(notice(planChanged, offline)).toEqual({
      tone: "warning",
      title,
      detail: `Its move to Sprint 1 may not have been saved. ${readsAgain}`,
    })
    const added = placing("new", 1)
    const outcome = placementOutcome(
      { write: placing(1, 2, [added]), error: forgejo },
      queueWith([[added, gateway]]),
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
        placementOutcome({ write: adding, error: gateway }, queueWith()),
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
          queueWith([[added, gateway]]),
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

  it("tells the placement before it that failed though the page did not show the issue where it put it", () => {
    const hidden = placing(null, 2, [first])
    const outcome = placementOutcome(
      { write: hidden, error: planChanged },
      queueWith([[first, forgejo]]),
    )
    expect(placementFailedNotice(outcome, SPRINTS, listed)).toEqual({
      tone: "warning",
      title,
      detail: `The plan changed since it was loaded. Its move to Sprint 1 was not saved: Forgejo did not answer. ${readsAgain}`,
    })
  })

  it("offers no Retry of a bare plan_changed, and Retry of a failure Tabulo said was not saved", () => {
    const alone = placementOutcome({ write: placing(1, 2), error: planChanged }, queueWith())
    expect(placementFailedNotice(alone, SPRINTS, listed)).toEqual({
      tone: "warning",
      title: "The plan changed before the move could be saved",
      detail: `api#2 did not move. ${readsAgain}`,
    })
    for (const error of [forgejo, full]) {
      expect(notice(error)).toEqual({
        tone: "error",
        title: { before: "Could not move ", issue, after: "" },
        detail: `${error.message}.`,
        retry: asShown,
      })
    }
  })

  it("names a sprint deleted since as the page showed it when the member made the move it tells, and one it shows by its name now", () => {
    const intoOne = placing(null, 1)
    const onward = placing(1, 3, [intoOne])
    const outcome = placementOutcome(
      { write: onward, error: planChanged },
      queueWith([[intoOne, gateway]]),
    )
    const renamed = SPRINTS.flatMap((each) =>
      each.id === 1 ? [] : [each.id === 3 ? { ...each, name: "Sprint Three" } : each],
    )
    expect(placementFailedNotice(outcome, renamed, listed)).toEqual({
      tone: "warning",
      title: { before: "Could not move ", issue, after: " to Sprint Three" },
      detail: `Its move to Sprint 1 may not have been saved. ${readsAgain}`,
    })
  })

  it("offers no Retry into or out of a sprint the plans no longer list", () => {
    const gone = "The sprint was deleted meanwhile, so Retry would change nothing."
    const withoutTwo = SPRINTS.filter((each) => each.id !== 2)
    expect(notice(forgejo, undefined, withoutTwo)).toEqual({
      tone: "error",
      title: { before: "Could not move ", issue, after: "" },
      detail: `Forgejo did not answer. ${gone}`,
    })
    // It names the sprint gone since as the page showed it when the member made the move.
    expect(notice(forgejo, gateway, withoutTwo)).toEqual({
      tone: "warning",
      title: { before: "Could not move ", issue, after: " to Sprint 2" },
      detail: `Forgejo did not answer. Its move to Sprint 1 may not have been saved. ${gone}`,
    })
    const withoutOne = SPRINTS.filter((each) => each.id !== 1)
    expect(notice(forgejo, undefined, withoutOne)).not.toHaveProperty("retry")
    expect(notice(forgejo, gateway, withoutOne)).not.toHaveProperty("retry")
  })

  it("says a sprint deleted since sent nothing when the member chooses Retry", () => {
    const { retry } = placementOutcome({ write: failing, error: forgejo }, queueWith())
    if (retry === undefined) throw new Error("no Retry")
    expect(retrySprintGoneNotice(retry)).toEqual({
      tone: "warning",
      title: { before: "", issue, after: " did not move" },
      detail: "The sprint was deleted meanwhile, so Retry would change nothing.",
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

  it("tells that the placement before it failed too when the server refuses it for the board, the issue, or the sprint", () => {
    // That one's own notice is silenced, so this is the only one that can say it.
    expect(notice(closed, forgejo)).toEqual({
      tone: "warning",
      title: { before: "", issue, after: " is closed" },
      detail:
        "It was closed after the plan listed it, so it did not move. Its move to Sprint 1 was not saved: Forgejo did not answer.",
    })
    expect(notice(offBoard, gateway).detail).toBe(
      "The board no longer shows api. api#2 did not move. Its move to Sprint 1 may not have been saved.",
    )
    expect(notice(boardGone, forgejo).detail).toBe(
      "Someone deleted this board meanwhile. api#2 did not move. Its move to Sprint 1 was not saved: Forgejo did not answer.",
    )
    expect(notice(sprintGone, forgejo).detail).toBe(
      "Someone deleted it meanwhile, so api#2 did not move. Its move to Sprint 1 was not saved: Forgejo did not answer.",
    )
  })

  it("tells that the placement before it failed too when it was not sent beside a write not saved, and a reason they share once", () => {
    const other = placing(null, 1)
    const beside = new NeighbourNotSaved(
      {
        ...other,
        shown: { ...other.shown, number: 3 },
        placement: { ...other.placement, key: "acme/api#3" },
      },
      "failed",
    )
    expect(notice(beside, forgejo)).toEqual({
      tone: "warning",
      title: { before: "", issue, after: " did not move" },
      detail:
        "It was placed next to api#3, which could not be saved. Its move to Sprint 1 was not saved: Forgejo did not answer.",
    })
    expect(notice(beside, beside).detail).toBe(
      "Its move to Sprint 1 was not saved: It was placed next to api#3, which could not be saved.",
    )
    expect(notice(beside).detail).toBe("It was placed next to api#3, which could not be saved.")
  })
})
