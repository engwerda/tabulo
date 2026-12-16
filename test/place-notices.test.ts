import { describe, expect, it } from "vitest"
import { failedRequestAs, RequestFailed } from "../src/client/api.ts"
import { NEW_ISSUE_PREFIX } from "../src/client/board/board-view.ts"
import { type Ended, namedLists, placedFrom } from "../src/client/board/placed-from.ts"
import {
  type FailedPlacement,
  placementOutcome as outcomeAsSent,
  retryWithheld,
  type SprintNow,
} from "../src/client/board/placement-outcome.ts"
import {
  endedAs,
  madePlacement,
  NeighbourNotSaved,
  NOTHING_AHEAD,
  type OrgQueue,
  type OrgWrite,
  type PlaceWrite,
  type PointsWrite,
  type SprintClose,
  type SprintDelete,
  type SprintEnd,
  type SprintEnded,
  sentPlacement,
  type UnsettledPlacement,
  type WriteOfIssue,
} from "../src/client/board/writes.ts"
import {
  placedAsRead,
  placementFailedNotice,
  placementNotices,
  retryWithheldNotice,
} from "../src/client/plan/place-notices.ts"
import {
  type InList,
  identityKey,
  MAX_FROM_LISTS,
  type Plan,
  type PlanItem,
  planList,
  type Sprint,
  type SprintDeleted,
} from "../src/shared/api.ts"
import { testReadRepos, testRepoId } from "./fixtures.ts"
import { NO_WRITES } from "./org-queue.ts"
import { stay } from "./plan-session.ts"

/** What a placement's notice says when no read of its plan since it ended shows it saved. */
const noticeFor = (
  ...told: Parameters<typeof placementFailedNotice> extends [...infer A, unknown] ? A : never
) => {
  const said = placementFailedNotice(...told, undefined)
  if (said === undefined) throw new Error("the placement has no notice")
  return said
}

/** The issue the member places throughout. */
const KEY = "acme/api#2"
/** The issue `KEY` names, by its identity, as `endedAs` asks of it. */
const ISSUE = { repoId: testRepoId("api"), number: 2 }
/** The issue `KEY` names, by its identity in the organization, by which its notices are kept. */
const NOTICE_KEY = identityKey("acme", ISSUE)

const SPRINTS = [1, 2, 3].map(
  (id): Sprint => ({
    id,
    board: "default",
    name: `Sprint ${id}`,
    startsOn: "2026-12-01",
    endsOn: "2026-12-14",
    state: "planned",
    version: 1,
    done: null,
  }),
)

/**
 * api#2 as the member saw it: New, or planned in a sprint or the backlog after `listChanges`
 * changes of list, by default none in the backlog and one in a sprint.
 */
const shownIn = (
  list: number | null | "new",
  listChanges = list === null || list === "new" ? 0 : 1,
): PlanItem => ({
  key: "acme/api#2",
  repo: "api",
  repoId: testRepoId("api"),
  number: 2,
  title: "Issue 2",
  url: "https://refused.example/acme/api/issues/2",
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
  columnLabels: [],
  readOnlyReason: null,
  plan:
    list === "new"
      ? null
      : { rank: "a0", sprint: list, points: null, epic: null, listChanges, revision: 1 },
})

/** A deletion of the sprint `sprint` by the member. */
const deleting = (sprint: number): SprintDelete => ({
  _tag: "SprintDelete",
  org: "acme",
  board: "default",
  sprint,
  version: 1,
})

/**
 * The member's placement of api#2 from the list `from`, where the page showed it, to the bottom of
 * `to`, made while the placements `ahead` were on their way, and their deletions of the sprints
 * `deleted`, made before those. The newest read had api#2 where the page showed the first write on
 * its way, or where the page shows it.
 */
const placing = (
  from: number | null | "new",
  to: number | null,
  ahead: ReadonlyArray<PlaceWrite> = [],
  deleted: ReadonlyArray<SprintDelete> = [],
  read: PlanItem = ahead[0]?.shown ?? shownIn(from),
): PlaceWrite =>
  madePlacement(
    {
      org: "acme",
      board: "default",
      shown: shownIn(from),
      sprints: SPRINTS,
      from: [planList(shownIn(from).plan)],
      placement: { key: "acme/api#2", toSprint: to, target: { _tag: "End", end: "bottom" } },
    },
    {
      ...NOTHING_AHEAD,
      writes: ahead,
      changing: deleted.map((write) => ({ _tag: "Sprint", write, after: 0 })),
      read: new Map([["acme/api#2", { data: read, readAt: 1 }]]),
    },
  )

/**
 * The organization's writes once those of `failed` ended as it says, `saved` were saved, each
 * answered with its issue at the stay it names, and the deletions and closes of `ends` ended as
 * they say.
 */
const queueWith = (
  failed: ReadonlyArray<readonly [OrgWrite, Error]> = [],
  saved: ReadonlyArray<readonly [PlaceWrite, InList]> = [],
  ends: ReadonlyArray<readonly [SprintEnd, Error | SprintEnded]> = [],
): OrgQueue => ({
  ...NO_WRITES,
  failed: new Map(failed),
  answers: new Map(
    saved.map(([write, at]) => [
      write,
      {
        key: write.placement.key,
        plan: { rank: "a0", points: null, epic: null, revision: 1, ...at },
      },
    ]),
  ),
  endings: new Map(ends),
})

/**
 * How `failure` ended, its request built at its turn with the writes as `queue` has them, which
 * kept the lists it named (`OrgQueue.sentFrom`), as `placeWrites` does; none when its request
 * could not be built, which then went nowhere.
 */
const placementOutcome = (failure: FailedPlacement, queue: OrgQueue) => {
  const sent = (() => {
    try {
      return sentPlacement(failure.write, queue).from
    } catch {
      return undefined
    }
  })()
  return outcomeAsSent(
    failure,
    sent === undefined ? queue : { ...queue, sentFrom: new Map([[failure.write, sent]]) },
  )
}

const offline = new TypeError("Failed to fetch")
// A refusal below 500 says the placement was not saved; Tabulo's own 502 may follow a save.
const refused = new RequestFailed("Gateway refused the request", 403, "proxy_refusal")
const forgejo = new RequestFailed("Forgejo did not answer", 502, "forgejo_failed")
const gateway = new RequestFailed("Upstream response lost", 502, "UPSTREAM_TIMEOUT")
const planChanged = new RequestFailed("The plan changed since it was loaded", 409, "plan_changed")
const full = new RequestFailed("A sprint holds at most 200 issues", 400, "sprint_full")
const offBoard = new RequestFailed("The board no longer shows api", 409, "off_board")
const boardGone = new RequestFailed("There is no such board", 404, "board_not_found")
const closed = new RequestFailed("acme/api#2 is closed", 409, "issue_closed")
const sprintGone = new RequestFailed("There is no such sprint", 409, "sprint_not_found")
/**
 * What became of each sprint once the plans list `sprints` and the member deletes `deleting` and
 * closes `closing`.
 */
const nowIn =
  (
    sprints: ReadonlyArray<Sprint>,
    deleting: ReadonlyArray<number> = [],
    closing: ReadonlyArray<number> = [],
  ) =>
  (sprint: number): SprintNow => {
    if (deleting.includes(sprint)) return "deleting"
    if (closing.includes(sprint)) return "closing"
    return sprints.some((each) => each.id === sprint) ? "listed" : "gone"
  }
const listed = nowIn(SPRINTS)

describe("madePlacement", () => {
  it("names the member's last placement of its issue on its way, whose notice this one silences", () => {
    const first = placing(null, 1)
    const other: PlaceWrite = {
      ...placing(null, 3),
      shown: { ...shownIn(null), key: "acme/api#7", number: 7 },
      placement: { key: "acme/api#7", toSprint: 3, target: { _tag: "End", end: "bottom" } },
    }
    expect(placing(1, 2, [first, other]).earlier).toBe(first)
    // By the issue's identity, never by its key, which may name another issue since.
    const replaced: PlaceWrite = { ...first, shown: { ...first.shown, repoId: testRepoId("web") } }
    expect(placing(1, 2, [first, replaced]).earlier).toBe(first)
    // Whether or not the page showed the issue where that one put it, as once it failed.
    expect(placing(null, 2, [first]).earlier).toBe(first)
    // Only the last.
    const back = placing(1, null, [first])
    expect(placing(null, 2, [first, back]).earlier).toBe(back)
    expect(placing(1, 2, [first, back]).earlier).toBe(back)
    expect(placing(1, 2).earlier).toBeUndefined()
  })
})

/** How a placement of the member's ended: saved, with its issue at the stay its answer names. */
const savedAt = (sprint: number | null, listChanges: number): Ended => ({
  _tag: "saved",
  list: stay(sprint, listChanges),
})
/**
 * A deletion of a sprint of the member's that was saved, and answered api#2 back in the backlog at
 * `listChanges`.
 */
const deletedAt = (listChanges: number): Ended => ({
  _tag: "saved",
  list: stay(null, listChanges),
})
const NOT_SAVED: Ended = { _tag: "notSaved" }
const UNKNOWN: Ended = { _tag: "unknown" }

describe("placedFrom", () => {
  // The newest read had api#2 in the backlog; the member moved it to Sprint 1, then to Sprint 2.
  const first = placing(null, 1)
  const second = placing(1, 2, [first])
  const ends = (how: ReadonlyArray<readonly [WriteOfIssue | SprintEnd, Ended]>) => {
    const ended = new Map(how)
    return (earlier: WriteOfIssue | SprintEnd) => ended.get(earlier) ?? UNKNOWN
  }

  it("names the list and count the page showed the issue at when no write of the member's that may move it was on its way", () => {
    expect([first.from, first.before]).toEqual([[stay(null, 0)], []])
    expect(placedFrom(first, ends([]))).toEqual([stay(null, 0)])
    expect(placedFrom(placing(3, 1), ends([]))).toEqual([stay(3, 1)])
  })

  it("names where the member's placement before it put the issue once that one was saved, and where the read had it once the server refused it", () => {
    expect([second.from, second.before]).toEqual([[stay(null, 0)], [first]])
    expect(placedFrom(second, ends([[first, savedAt(1, 1)]]))).toEqual([stay(1, 1)])
    expect(placedFrom(second, ends([[first, NOT_SAVED]]))).toEqual([stay(null, 0)])
  })

  it("names the same lists whether or not the page showed the placement before it", () => {
    // The page showed api#2 in the backlog still, as when it could not place the first drop.
    const hidden = placing(null, 2, [first])
    for (const how of [savedAt(1, 1), NOT_SAVED, UNKNOWN]) {
      expect(placedFrom(hidden, ends([[first, how]]))).toEqual(
        placedFrom(second, ends([[first, how]])),
      )
    }
  })

  it("names both where a placement before it found the issue and where it put it once the client cannot tell how that one ended", () => {
    expect(placedFrom(second, ends([[first, UNKNOWN]]))).toEqual([stay(null, 0), stay(1, 1)])
    // A placement saved after it says where the issue is.
    const third = placing(2, 3, [first, second])
    expect(
      placedFrom(
        third,
        ends([
          [first, UNKNOWN],
          [second, savedAt(2, 2)],
        ]),
      ),
    ).toEqual([stay(2, 2)])
    // One refused below 500 since changed nothing, whatever the server refused it for.
    expect(
      placedFrom(
        third,
        ends([
          [first, UNKNOWN],
          [second, NOT_SAVED],
        ]),
      ),
    ).toEqual([stay(null, 0), stay(1, 1)])
    // A deletion of the issue's sprint that was not saved changed nothing, and one whose end the
    // client cannot tell may have returned the issue to the backlog.
    // api#2 in Sprint 1, which the member deletes before they move api#2 on from the backlog.
    const gone = deleting(1)
    const after = placing(null, 2, [], [gone], shownIn(1))
    const onward = placing(2, 3, [after], [gone], shownIn(1))
    expect([after.before, onward.before]).toEqual([[gone], [gone, after]])
    expect(
      placedFrom(
        onward,
        ends([
          [gone, NOT_SAVED],
          [after, NOT_SAVED],
        ]),
      ),
    ).toEqual([stay(1, 1)])
    expect(
      placedFrom(
        onward,
        ends([
          [gone, UNKNOWN],
          [after, NOT_SAVED],
        ]),
      ),
    ).toEqual([stay(1, 1), stay(null, 2)])
  })

  it("keeps where a read newer than the member's placement before it has the issue, unless it has the issue where that one took it from", () => {
    // A read that landed after the member moved api#2 into Sprint 1 from the backlog. The page
    // shows the first while it waits only when the read has api#2 where the first went from.
    const fromNewerRead = (list: number | null, listChanges: number) =>
      madePlacement(
        {
          ...first,
          shown: shownIn(list ?? 1),
          from: [stay(list ?? 1, 1)],
          placement: second.placement,
        },
        {
          ...NOTHING_AHEAD,
          writes: [first],
          read: new Map([["acme/api#2", { data: shownIn(list, listChanges), readAt: 2 }]]),
        },
      )
    // Someone moved the issue to Sprint 3 after the first was saved, or the server would have
    // refused the first.
    for (const how of [savedAt(1, 1), UNKNOWN, NOT_SAVED]) {
      expect(placedFrom(fromNewerRead(3, 2), ends([[first, how]]))).toEqual([stay(3, 2)])
    }
    // The read shows the issue where the first put it.
    for (const how of [savedAt(1, 1), UNKNOWN, NOT_SAVED]) {
      expect(placedFrom(fromNewerRead(1, 1), ends([[first, how]]))).toEqual([stay(1, 1)])
    }
    // The read shows it where the first took it from, which it may have been before the save.
    expect(placedFrom(fromNewerRead(null, 0), ends([[first, savedAt(1, 1)]]))).toEqual([stay(1, 1)])
    expect(placedFrom(fromNewerRead(null, 0), ends([[first, NOT_SAVED]]))).toEqual([stay(null, 0)])
    expect(placedFrom(fromNewerRead(null, 0), ends([[first, UNKNOWN]]))).toEqual([
      stay(null, 0),
      stay(1, 1),
    ])
    // Or after someone moved it back there since the save, which the count tells apart.
    expect(placedFrom(fromNewerRead(null, 2), ends([[first, savedAt(1, 1)]]))).toEqual([
      stay(null, 2),
    ])
  })

  it("takes where a saved write of the issue had it over every count the ends the page knew of may have left it at, past the ends of that write's sprint the page knew of when the member made the placement", () => {
    // The newest read had api#2 in Sprint 5 at one list change. The page knew Sprint 5 ended, and
    // that it may have rolled the issue over through Sprints 6 and 7, which ended too, to the
    // backlog at two to four list changes: each of those ends sends the issue to the backlog, at one
    // list change more for each sprint a chain from it may have taken the issue through.
    const chains = new Map([
      [5, 3],
      [6, 2],
      [7, 1],
    ])
    const pastEnds = (_: unknown, list: InList) => {
      const links = list.sprint === null ? undefined : chains.get(list.sprint)
      return links === undefined
        ? [list]
        : Array.from({ length: links }, (_, more) => stay(null, list.listChanges + 1 + more))
    }
    const counted = {
      rank: "a0",
      sprint: null,
      points: null,
      epic: null,
      revision: 2,
      listChanges: 2,
      listChangesUpTo: 4,
    }
    const estimate: PointsWrite = {
      _tag: "Points",
      org: "acme",
      key: KEY,
      repo: "api",
      number: 2,
      repoId: testRepoId("api"),
      points: 3,
      fromNew: false,
    }
    const made = (ahead: ReadonlyArray<OrgWrite>) =>
      madePlacement(
        {
          org: "acme",
          board: "default",
          shown: shownIn(null, 2),
          sprints: SPRINTS,
          from: [stay(null, 2)],
          placement: second.placement,
        },
        {
          ...NOTHING_AHEAD,
          writes: ahead,
          read: new Map([[KEY, { data: { ...shownIn(null, 2), plan: counted }, readAt: 1 }]]),
          pastEnds,
        },
      )
    const read = [stay(null, 2), stay(null, 3), stay(null, 4)]
    const onward = made([first, estimate])
    expect([onward.from, onward.before]).toEqual([read, [first, estimate]])
    const from = (one: Ended, two: Ended = UNKNOWN) =>
      placedFrom(
        onward,
        ends([
          [first, one],
          [estimate, two],
        ]),
      )
    // The server had the issue in Sprint 1 at the first's turn, past every end the page knew of.
    expect(from(savedAt(1, 3))).toEqual([stay(1, 3)])
    // Or in Sprint 6 or 7, which the page knew ended: that end moved it on from there, as far as a
    // chain from that sprint goes, whatever counts the read's chain from Sprint 5 left.
    expect(from(savedAt(6, 2))).toEqual([stay(null, 3), stay(null, 4)])
    expect(from(savedAt(7, 2))).toEqual([stay(null, 3)])
    expect(from(savedAt(6, 4))).toEqual([stay(null, 5), stay(null, 6)])
    // An estimate changes no list, and its answer says where the issue is all the same.
    expect(from(NOT_SAVED, savedAt(null, 4))).toEqual([stay(null, 4)])
    // The first named the backlog at no list change, where the issue may not be.
    expect(from(UNKNOWN, UNKNOWN)).toEqual(read)
    // An answer counting fewer list changes than every list the read names is older.
    expect(from(NOT_SAVED, savedAt(null, 0))).toEqual(read)
  })

  it("follows a chain of placements by how each ended", () => {
    const third = placing(2, 3, [first, second])
    const from = (one: Ended, two: Ended) =>
      placedFrom(
        third,
        ends([
          [first, one],
          [second, two],
        ]),
      )
    expect(from(savedAt(1, 1), savedAt(2, 2))).toEqual([stay(2, 2)])
    expect(from(savedAt(1, 1), NOT_SAVED)).toEqual([stay(1, 1)])
    expect(from(NOT_SAVED, savedAt(2, 1))).toEqual([stay(2, 1)])
    expect(from(NOT_SAVED, NOT_SAVED)).toEqual([stay(null, 0)])
    expect(from(savedAt(1, 1), UNKNOWN)).toEqual([stay(1, 1), stay(2, 2)])
    expect(from(UNKNOWN, UNKNOWN)).toEqual([stay(null, 0), stay(1, 1), stay(2, 1), stay(2, 2)])
  })

  it("returns the issue to the backlog one change of list later once the member's deletion of its sprint was saved, and leaves it where it was once it was not, whatever the page showed", () => {
    const gone = deleting(1)
    // The page showed api#2 in the backlog, where the deletion on its way returned it.
    const after = placing(null, 2, [first], [], shownIn(null))
    const returned: PlaceWrite = { ...after, before: [first, gone] }
    // Or in Sprint 3, as a read may have had it.
    const shown: PlaceWrite = { ...returned, shown: shownIn(3) }
    for (const write of [returned, shown]) {
      const from = (one: Ended, two?: Ended) =>
        placedFrom(
          write,
          ends(
            two === undefined
              ? [[first, one]]
              : [
                  [first, one],
                  [gone, two],
                ],
          ),
        )
      expect(from(savedAt(1, 1), deletedAt(2))).toEqual([stay(null, 2)])
      expect(from(NOT_SAVED, UNKNOWN)).toEqual([stay(null, 0)])
      expect(from(NOT_SAVED, NOT_SAVED)).toEqual([stay(null, 0)])
      expect(from(savedAt(1, 1), NOT_SAVED)).toEqual([stay(1, 1)])
      // The client cannot tell whether Sprint 1 is gone, or the deletion was saved without naming
      // the issue (`endedAs`): it may have returned it, or someone else moved it out first.
      expect(from(savedAt(1, 1), UNKNOWN)).toEqual([stay(1, 1), stay(null, 2)])
      expect(from(savedAt(1, 1))).toEqual([stay(1, 1), stay(null, 2)])
    }
    // A deletion of another sprint than the issue is in, saved without naming it or not, changes
    // nothing.
    for (const how of [NOT_SAVED, UNKNOWN]) {
      const other = deleting(3)
      expect(
        placedFrom(
          { ...second, before: [first, other] },
          ends([
            [first, savedAt(1, 1)],
            [other, how],
          ]),
        ),
      ).toEqual([stay(1, 1)])
    }
  })

  it("names the backlog a deletion of a sprint may have returned the issue to only from the sprint the issue may be in", () => {
    for (const [sprint, returns] of [
      [1, true],
      [3, false],
    ] as const) {
      const gone = deleting(sprint)
      const after: PlaceWrite = { ...second, before: [first, gone] }
      const from = (deleted: Ended) =>
        placedFrom(
          after,
          ends([
            [first, UNKNOWN],
            [gone, deleted],
          ]),
        )
      expect(from(NOT_SAVED)).toEqual([stay(null, 0), stay(1, 1)])
      expect(from(UNKNOWN)).toEqual(
        returns ? [stay(null, 0), stay(1, 1), stay(null, 2)] : [stay(null, 0), stay(1, 1)],
      )
      // The answer says where it returned the issue, wherever the first put it.
      expect(from(returns ? deletedAt(2) : UNKNOWN)).toEqual(
        returns ? [stay(null, 2)] : [stay(null, 0), stay(1, 1)],
      )
    }
  })

  it("takes a placement whose end the client cannot tell to have moved the issue only from the lists its request named", () => {
    // The earlier placement may find api#2 in one more list than a request names, and its request
    // leaves out the one with the fewest list changes.
    const earlier: PlaceWrite = {
      ...first,
      from: Array.from({ length: MAX_FROM_LISTS + 1 }, (_, listChanges) => stay(null, listChanges)),
    }
    const onward = (from: InList): PlaceWrite => ({ ...second, from: [from], before: [earlier] })
    expect(placedFrom(onward(stay(null, 0)), ends([]))).toEqual([stay(null, 0)])
    expect(placedFrom(onward(stay(null, 5)), ends([]))).toEqual([stay(null, 5), stay(1, 6)])
  })

  it("names the lists with the most list changes when there are more than a request names", () => {
    const lists = Array.from({ length: MAX_FROM_LISTS + 2 }, (_, listChanges) =>
      stay(listChanges % 2 === 0 ? null : 7, listChanges),
    )
    const named = namedLists(lists)
    expect(named).toHaveLength(MAX_FROM_LISTS)
    expect(Math.min(...named.map((list) => list.listChanges))).toBe(2)
    expect(namedLists(lists.slice(0, MAX_FROM_LISTS))).toEqual(lists.slice(0, MAX_FROM_LISTS))
  })

  it("orders the member's deletions among their placements as they made them", () => {
    const gone = deleting(1)
    const write = madePlacement(
      {
        org: "acme",
        board: "default",
        shown: shownIn(null),
        sprints: SPRINTS,
        from: [stay(null, 0)],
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

  it("takes a Retry from the lists it names, whatever writes are on their way or were lost", () => {
    // The member's placement into Sprint 1 whose answer was lost, which may still land on api#2
    // in the backlog at two list changes.
    const lost: UnsettledPlacement = {
      ...first,
      sent: [stay(null, 2)],
      made: first,
      sentAt: 0,
      closedWhenSent: null,
    }
    const ahead = { ...NOTHING_AHEAD, writes: [first], lost: [lost] }
    const failed = { ...second, from: [stay(3, 1), stay(null, 2)] }
    const retry = madePlacement(failed, ahead, "retry")
    expect(retry.before).toEqual([])
    expect(placedFrom(retry, ends([[first, savedAt(1, 1)]]))).toEqual([stay(3, 1), stay(null, 2)])
    // A placement the member makes on the plan names where that one may still put it.
    expect(placedFrom(madePlacement(failed, ahead), ends([[first, savedAt(1, 1)]]))).toContainEqual(
      stay(1, 3),
    )
  })

  it("reads how a write ended from the queue", () => {
    const gone = deleting(1)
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
    // A gateway may answer Tabulo's own 502 after the server saved the placement. The sprint
    // someone else deleted first: this deletion returned no issue.
    expect([ended(first, ISSUE), ended(second, ISSUE), ended(gone, ISSUE)]).toEqual([
      UNKNOWN,
      UNKNOWN,
      NOT_SAVED,
    ])
    expect(endedAs(queueWith([], [], [[gone, forgejo]]))(gone, ISSUE)).toEqual(UNKNOWN)
    const returned: SprintDeleted = {
      returned: [
        {
          key: KEY,
          repoId: testRepoId("api"),
          number: 2,
          plan: { rank: "a", sprint: null, points: null, epic: null, listChanges: 2, revision: 1 },
        },
      ],
    }
    expect(endedAs(queueWith([], [[first, stay(1, 1)]], [[gone, returned]]))(first, ISSUE)).toEqual(
      savedAt(1, 1),
    )
    // The answer names an issue by its identity, whatever its repository's name: another issue
    // under the key is not it.
    const entry = returned.returned[0] as SprintDeleted["returned"][number]
    const renamed = { returned: [{ ...entry, key: "acme/legacy#2" }] }
    expect(endedAs(queueWith([], [], [[gone, renamed]]))(gone, ISSUE)).toEqual(deletedAt(2))
    const other = { returned: [{ ...entry, repoId: entry.repoId + 1 }] }
    expect(endedAs(queueWith([], [], [[gone, other]]))(gone, ISSUE)).toEqual(UNKNOWN)
    // A saved deletion names every issue it returned of each repository whose issues the server
    // read, so it never held api#7, and may have moved an issue of a repository it names none of.
    const saved = endedAs(queueWith([], [], [[gone, returned]]))
    expect([
      saved(gone, ISSUE),
      saved(gone, { ...ISSUE, number: 7 }),
      saved(gone, { repoId: testRepoId("web"), number: 2 }),
    ]).toEqual([deletedAt(2), NOT_SAVED, UNKNOWN])
    // A saved close counts every issue it moved, so one that names as many as it moved never held
    // an issue it does not name, and one that names fewer may have moved any.
    const close: SprintClose = { ...deleting(1), _tag: "SprintClose", rollover: 2 }
    const closedAs = (moved: SprintDeleted["returned"], rolledOver: number, kept: number) =>
      endedAs(
        queueWith(
          [],
          [],
          [
            [
              close,
              { sprint: { ...(SPRINTS[0] as Sprint), state: "closed" }, rolledOver, kept, moved },
            ],
          ],
        ),
      )
    const other7 = { ...entry, repoId: testRepoId("web"), number: 7 }
    expect([
      closedAs([], 0, 0)(close, ISSUE),
      closedAs([other7], 1, 0)(close, ISSUE),
      closedAs([other7], 1, 1)(close, ISSUE),
      closedAs([], 0, 1)(close, ISSUE),
      closedAs(returned.returned, 1, 0)(close, ISSUE),
    ]).toEqual([NOT_SAVED, NOT_SAVED, UNKNOWN, UNKNOWN, deletedAt(2)])
    expect(endedAs(queueWith([], [], [[gone, planChanged]]))(gone, ISSUE)).toEqual(NOT_SAVED)
    expect(endedAs(queueWith([], [], [[gone, gateway]]))(gone, ISSUE)).toEqual(UNKNOWN)
    // A placement the server refused, whatever for, changed nothing.
    expect(endedAs(queueWith([[first, planChanged]]))(first, ISSUE)).toEqual(NOT_SAVED)
    // A gateway's 502 may carry any code, and may follow a saved deletion.
    const gatewayCoded = new RequestFailed("Bad gateway", 502, "sprint_not_found")
    expect(endedAs(queueWith([], [], [[gone, gatewayCoded]]))(gone, ISSUE)).toEqual(UNKNOWN)
    const forbidden = new RequestFailed("Forbidden", 403, "sprint_not_found")
    expect(endedAs(queueWith([], [], [[gone, forbidden]]))(gone, ISSUE)).toEqual(NOT_SAVED)
    expect(
      endedAs(queueWith([[first, new NeighbourNotSaved(second, "failed")]]))(first, ISSUE),
    ).toEqual(NOT_SAVED)
    // A write the client keeps no end of may have been saved.
    expect([endedAs(queueWith())(first, ISSUE), endedAs(queueWith())(gone, ISSUE)]).toEqual([
      UNKNOWN,
      UNKNOWN,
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
  // Refused below 500 for a reason the server may not give again.
  const retried = [refused, full]
  // It may have been saved with its answer lost.
  const unconfirmed = [offline, gateway, forgejo]
  const final = [planChanged, offBoard, boardGone, closed, sprintGone]
  const neighbour = new NeighbourNotSaved(first, "failed")
  const earlierEndings = [
    undefined,
    offline,
    refused,
    forgejo,
    gateway,
    planChanged,
    full,
    neighbour,
  ]

  it("retries only a placement the server refused below 500, with the request that failed, whatever became of the one before it", () => {
    for (const error of [...retried, ...unconfirmed, ...final, neighbour]) {
      for (const firstError of earlierEndings) {
        const { retry } = outcomeOf(error, firstError)
        expect(retry !== undefined).toBe(error === refused || error === full)
        if (retry === undefined) continue
        expect(failedRequestAs(error)).toBe("notSaved")
        // The Retry goes once the queue has let go of the writes that ended.
        expect(sentPlacement(madePlacement(retry, NOTHING_AHEAD, "retry"), NO_WRITES)).toEqual(
          sentPlacement(failing, queueOf(firstError)),
        )
      }
    }
  })

  it("retries from where the issue stayed once the placement before it was refused below 500 or never sent, from where that one may have put it too once the client cannot tell, Tabulo's own 502 among them, and from where it put it once it was saved", () => {
    for (const firstError of [refused, full, planChanged, neighbour]) {
      expect(outcomeOf(refused, firstError).retry?.from).toEqual([stay(null, 0)])
    }
    for (const firstError of [undefined, offline, gateway, forgejo]) {
      expect(outcomeOf(refused, firstError).retry?.from).toEqual([stay(null, 0), stay(1, 1)])
    }
    expect(
      placementOutcome({ write: failing, error: refused }, queueWith([], [[first, stay(1, 1)]]))
        .retry?.from,
    ).toEqual([stay(1, 1)])
  })

  it("retries from the lists the failed request named, kept as it went, whatever the page learned since, and not one whose request it did not keep", () => {
    const sent = [stay(1, 1), stay(null, 2)]
    const failure = { write: failing, error: full }
    expect(
      outcomeAsSent(failure, { ...queueWith(), sentFrom: new Map([[failing, sent]]) }).retry?.from,
    ).toEqual(sent)
    expect(outcomeAsSent(failure, queueWith()).retry).toBeUndefined()
  })

  it("tells the failure of the member's placement that put the issue in the list the page showed, and whether it was refused below 500", () => {
    expect(outcomeOf(planChanged).earlier).toBeUndefined()
    for (const firstError of [refused, planChanged, full, neighbour]) {
      expect(outcomeOf(planChanged, firstError).earlier).toEqual({
        write: first,
        error: firstError,
        notSaved: true,
      })
    }
    for (const firstError of [offline, gateway, forgejo]) {
      expect(outcomeOf(refused, firstError).earlier).toEqual({
        write: first,
        error: firstError,
        notSaved: false,
      })
    }
    // Also one the page did not show the issue where it put it, as one made from the backlog.
    expect(outcomeOf(planChanged, refused, placing(null, 2, [first])).earlier).toEqual({
      write: first,
      error: refused,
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
        { write: beside, error: refused },
        { ...NO_WRITES, created: new Map([["new:1", { key: "acme/api#9", repoId: 7 }]]) },
      ).retry?.placement,
    ).toEqual({
      key: "acme/api#2",
      toSprint: 2,
      target: { _tag: "Between", afterKey: "acme/api#9", afterRepoId: 7, beforeKey: null },
    })
  })
})

describe("placementFailedNotice", () => {
  const first = placing(null, 1)
  const failing = placing(1, 2, [first])
  const notice = (
    error: Error,
    firstError?: Error,
    shown: ReadonlyArray<Sprint> = SPRINTS,
    deleting: ReadonlyArray<number> = [],
  ) =>
    noticeFor(
      placementOutcome(
        { write: failing, error },
        queueWith(firstError === undefined ? [] : [[first, firstError]]),
      ),
      shown,
      nowIn(shown, deleting),
    )
  const issue = { repo: "api", number: 2 }
  const title = { before: "Could not move ", issue, after: " to Sprint 2" }
  // The first may have been saved, so the request named both where it found the issue and where
  // it put it.
  const fromBoth = expect.objectContaining({
    from: [stay(null, 0), stay(1, 1)],
    placement: failing.placement,
  })
  const fromBacklog = expect.objectContaining({
    from: [stay(null, 0)],
    placement: failing.placement,
  })
  const readsAgain = "Refreshing the plan…"
  const showsWhere = "Refreshing the plan…"

  it("says the placement before it, which put the issue in the list the page showed, was not saved and why, with its own reason", () => {
    expect(notice(planChanged, refused)).toEqual({
      tone: "warning",
      title,
      detail: `Its place in the plan no longer matches the move. Its move to Sprint 1 was not saved: Gateway refused the request. ${readsAgain}`,
    })
    expect(notice(planChanged, planChanged)).toEqual({
      tone: "warning",
      title,
      detail: `Its move to Sprint 1 was not saved: Its place in the plan no longer matches the move. ${readsAgain}`,
    })
    const added = placing("new", 1)
    const outcome = placementOutcome(
      { write: placing(1, 2, [added]), error: planChanged },
      queueWith([[added, full]]),
    )
    expect(noticeFor(outcome, SPRINTS, listed)).toEqual({
      tone: "warning",
      title: { before: "Could not add ", issue, after: " to Sprint 2" },
      detail: `Its place in the plan no longer matches the move. It was not added to Sprint 1, which is full: a sprint holds at most 200 issues. ${readsAgain}`,
    })
  })

  it("says the plan changed when the server refused the lists it named after the member's writes whose end the client cannot tell, and tells only the placement before it", () => {
    const gone = deleting(1)
    const after: PlaceWrite = { ...placing(null, 2, [first]), before: [first, gone] }
    // It named every list those writes may have left the issue in, so someone else moved it.
    const refusedAfter = (deleted: Error, firstError?: Error) => {
      const queue: OrgQueue = {
        ...queueWith(
          firstError === undefined ? [] : [[first, firstError]],
          firstError === undefined ? [[first, stay(1, 1)]] : [],
        ),
        endings: new Map([[gone, deleted]]),
      }
      return noticeFor(
        placementOutcome({ write: after, error: planChanged }, queue),
        SPRINTS,
        listed,
      )
    }
    for (const deleted of [forgejo, gateway, planChanged]) {
      expect(refusedAfter(deleted)).toEqual({
        tone: "warning",
        title: { before: "", issue, after: " did not move" },
        detail: `Its place in the plan no longer matches the move. ${readsAgain}`,
      })
    }
    expect(refusedAfter(forgejo, gateway)).toEqual({
      tone: "warning",
      title,
      detail: `Its place in the plan no longer matches the move. Its move to Sprint 1 may not have been saved. ${readsAgain}`,
    })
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
    expect(noticeFor(outcome, SPRINTS, listed)).toEqual({
      tone: "warning",
      title: { before: "Could not move ", issue, after: " to Sprint 3" },
      detail: `Its move to Sprint 2 was not saved: Its place in the plan no longer matches the move. ${readsAgain}`,
    })
  })

  it("offers Retry once the server refused both below 500, from the list the issue stayed in", () => {
    // One reason, when both failed for it.
    expect(notice(refused, refused)).toEqual({
      tone: "error",
      title,
      detail: "Its move to Sprint 1 was not saved: Gateway refused the request.",
      retry: fromBacklog,
    })
    // Both into full sprints: how many issues a sprint holds is said once.
    expect(notice(full, full)).toEqual({
      tone: "error",
      title,
      detail:
        "Sprint 2 is full: a sprint holds at most 200 issues. Move an issue out of Sprint 2, then Retry. Its move to Sprint 1, which is full, was not saved.",
      retry: fromBacklog,
    })
    // Both into the same full sprint, as a move within it after the member added the issue there.
    const into = placing(null, 2)
    const within = placing(2, 2, [into])
    expect(
      noticeFor(
        placementOutcome({ write: within, error: full }, queueWith([[into, full]])),
        SPRINTS,
        listed,
      ).detail,
    ).toBe(
      "Its move to Sprint 2, which is full, was not saved: a sprint holds at most 200 issues. Move an issue out of Sprint 2, then Retry.",
    )
    expect(notice(full, refused)).toEqual({
      tone: "error",
      title,
      detail:
        "Sprint 2 is full: a sprint holds at most 200 issues. Move an issue out of Sprint 2, then Retry. Its move to Sprint 1 was not saved: Gateway refused the request.",
      retry: fromBacklog,
    })
    expect(notice(refused, planChanged)).toEqual({
      tone: "error",
      title,
      detail:
        "Gateway refused the request. Its move to Sprint 1 was not saved: Its place in the plan no longer matches the move.",
      retry: fromBacklog,
    })
    // Tabulo's own 502 may follow a saved placement, so the first may have put the issue in Sprint
    // 1.
    expect(notice(refused, forgejo)).toEqual({
      tone: "error",
      title,
      detail: "Gateway refused the request. Its move to Sprint 1 may not have been saved.",
      retry: fromBoth,
    })
  })

  it("says the placement before it may not have been saved, with its own reason, and Retry from where that one may have left the issue", () => {
    expect(notice(refused, gateway)).toEqual({
      tone: "error",
      title,
      detail: "Gateway refused the request. Its move to Sprint 1 may not have been saved.",
      retry: fromBoth,
    })
    // The server refused it though it named both lists the first may have left the issue in, so
    // someone else changed the plan.
    expect(notice(planChanged, offline)).toEqual({
      tone: "warning",
      title,
      detail: `Its place in the plan no longer matches the move. Its move to Sprint 1 may not have been saved. ${readsAgain}`,
    })
    const added = placing("new", 1)
    const outcome = placementOutcome(
      { write: placing(1, 2, [added]), error: refused },
      queueWith([[added, gateway]]),
    )
    expect(noticeFor(outcome, SPRINTS, listed)).toEqual({
      tone: "error",
      title: { before: "Could not add ", issue, after: " to Sprint 2" },
      detail: "Gateway refused the request. It may not have been added to Sprint 1.",
      retry: expect.objectContaining({ from: [stay(null, 0), stay(1, 1)] }),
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
    expect(notice(gateway, refused)).toEqual({
      tone: "warning",
      title: { before: "Could not confirm the move of ", issue, after: " to Sprint 2" },
      detail: `Upstream response lost. Its move to Sprint 1 was not saved: Gateway refused the request. ${showsWhere}`,
    })
    expect(notice(offline, gateway)).toEqual({
      tone: "warning",
      title: { before: "Could not confirm the move of ", issue, after: " to Sprint 2" },
      detail: `Failed to fetch. Its move to Sprint 1 may not have been saved. ${showsWhere}`,
    })
    const adding = placing("new", 1)
    expect(
      noticeFor(placementOutcome({ write: adding, error: gateway }, queueWith()), SPRINTS, listed),
    ).toEqual({
      tone: "warning",
      title: { before: "Could not confirm that ", issue, after: " was added to Sprint 1" },
      detail: `Upstream response lost. ${showsWhere}`,
    })
    const added = placing("new", 1)
    expect(
      noticeFor(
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
      queueWith([[first, refused]]),
    )
    expect(noticeFor(outcome, SPRINTS, listed)).toEqual({
      tone: "warning",
      title,
      detail: `Its place in the plan no longer matches the move. Its move to Sprint 1 was not saved: Gateway refused the request. ${readsAgain}`,
    })
  })

  it("says the issue's place no longer matches the move only when it is in none of the lists it named, and why otherwise", () => {
    const alone = (error: Error) =>
      noticeFor(placementOutcome({ write: placing(1, 2), error }, queueWith()), SPRINTS, listed)
    // Of the issue, naming no one and no time: a Retry names the lists the first try named.
    expect(alone(planChanged)).toEqual({
      tone: "warning",
      title: { before: "", issue, after: " did not move" },
      detail: `Its place in the plan no longer matches the move. ${readsAgain}`,
    })
    const added = placementOutcome({ write: placing("new", 2), error: planChanged }, queueWith())
    expect(noticeFor(added, SPRINTS, listed)).toEqual({
      tone: "warning",
      title: { before: "", issue, after: " was not added to Sprint 2" },
      detail: `Its place in the plan no longer matches the move. ${readsAgain}`,
    })
    const changed = "The plan changed before the move could be saved"
    for (const [code, said] of [
      ["neighbour_moved", "An issue it was dropped beside moved meanwhile"],
      ["rank_tie", "Two issues where it was dropped share a place in the order"],
    ]) {
      expect(alone(new RequestFailed("Refused", 409, code))).toEqual({
        tone: "warning",
        title: changed,
        detail: `${said}, so api#2 did not move. ${readsAgain}`,
      })
    }
    expect(alone(new RequestFailed("The sprint is closed", 409, "sprint_closed"))).toEqual({
      tone: "warning",
      title: "The sprint closed before the move could be saved",
      detail: "Sprint 2 closed meanwhile, so api#2 did not move.",
    })
    // With the member's placement before it, which failed too, its own reason first.
    const neighbour = new RequestFailed("Refused", 409, "neighbour_moved")
    expect(notice(neighbour, refused)).toEqual({
      tone: "warning",
      title,
      detail: `An issue it was dropped beside moved meanwhile. Its move to Sprint 1 was not saved: Gateway refused the request. ${readsAgain}`,
    })
    expect(
      notice(refused, new RequestFailed("The sprint is closed", 409, "sprint_closed")),
    ).toEqual({
      tone: "error",
      title,
      detail:
        "Gateway refused the request. Its move to Sprint 1, which closed meanwhile, was not saved.",
      retry: fromBacklog,
    })
  })

  it("says the same of plan_changed when the request could not name every list the member's own earlier moves may have left the issue in", () => {
    // Sixteen placements of api#2 into sprint after sprint whose end the client cannot tell: the
    // seventeenth names more lists than a request can.
    const sprints = Array.from({ length: 18 }, (_, index) => index + 1)
    const ahead: Array<PlaceWrite> = []
    for (const to of sprints.slice(0, 17)) ahead.push(placing(null, to, [...ahead]))
    const last = ahead.at(-1)
    if (last === undefined) throw new Error("no placement")
    const unknown = ahead.slice(0, -1).map((write) => [write, gateway] as const)
    const outcome = placementOutcome({ write: last, error: planChanged }, queueWith(unknown))
    const named = sprints.map((id) => ({ ...SPRINTS[0], id, name: `Sprint ${id}` }) as Sprint)
    const said = noticeFor(outcome, named, () => "listed")
    expect(said.detail).toBe(
      `Its place in the plan no longer matches the move. Its move to Sprint 16 may not have been saved. ${readsAgain}`,
    )
  })

  it("offers no Retry of a bare plan_changed, and Retry of a refusal below 500 it would not give again", () => {
    const alone = placementOutcome({ write: placing(1, 2), error: planChanged }, queueWith())
    expect(noticeFor(alone, SPRINTS, listed)).toEqual({
      tone: "warning",
      title: { before: "", issue, after: " did not move" },
      detail: `Its place in the plan no longer matches the move. ${readsAgain}`,
    })
    for (const [error, detail] of [
      [refused, "Gateway refused the request."],
      [
        full,
        "Sprint 2 is full: a sprint holds at most 200 issues. Move an issue out of Sprint 2, then Retry.",
      ],
    ] as const) {
      expect(notice(error)).toEqual({
        tone: "error",
        title: { before: "Could not move ", issue, after: "" },
        detail,
        retry: fromBoth,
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
    expect(noticeFor(outcome, renamed, listed)).toEqual({
      tone: "warning",
      title: { before: "Could not move ", issue, after: " to Sprint Three" },
      detail: `Its place in the plan no longer matches the move. Its move to Sprint 1 may not have been saved. ${readsAgain}`,
    })
  })

  it("offers no Retry into or out of a sprint the plans no longer list", () => {
    const gone = "The sprint was deleted or closed meanwhile, so Retry would change nothing."
    const withoutTwo = SPRINTS.filter((each) => each.id !== 2)
    expect(notice(refused, undefined, withoutTwo)).toEqual({
      tone: "error",
      title: { before: "Could not move ", issue, after: "" },
      detail: `Gateway refused the request. ${gone}`,
    })
    // It names the sprint gone since as the page showed it when the member made the move.
    expect(notice(refused, gateway, withoutTwo)).toEqual({
      tone: "warning",
      title: { before: "Could not move ", issue, after: " to Sprint 2" },
      detail: `Gateway refused the request. Its move to Sprint 1 may not have been saved. ${gone}`,
    })
    // Out of a sprint gone since: every list it names is that sprint.
    const withoutOne = SPRINTS.filter((each) => each.id !== 1)
    const outOfOne = noticeFor(
      placementOutcome({ write: failing, error: refused }, queueWith([], [[first, stay(1, 1)]])),
      withoutOne,
      nowIn(withoutOne),
    )
    expect(outOfOne).toEqual({
      tone: "error",
      title: { before: "Could not move ", issue, after: "" },
      detail: `Gateway refused the request. ${gone}`,
    })
    // Not when it may be in a list that is still there: the first may not have been saved.
    for (const firstError of [undefined, gateway]) {
      expect(notice(refused, firstError, withoutOne)).toHaveProperty("retry", fromBoth)
    }
  })

  it("calls no sprint deleted or closed that the page never listed, and says the server's own refusal with its Retry", () => {
    // The issue is in sprint 9, of another board, which no plan the page read lists; the member
    // moves it into Sprint 2, which is full.
    const fromElsewhere = placing(9, 2)
    const told = noticeFor(
      placementOutcome({ write: fromElsewhere, error: full }, queueWith()),
      SPRINTS,
      listed,
    )
    expect(told).toMatchObject({
      detail:
        "Sprint 2 is full: a sprint holds at most 200 issues. Move an issue out of Sprint 2, then Retry.",
      retry: expect.objectContaining({ from: [stay(9, 1)], placement: fromElsewhere.placement }),
    })
    expect(told.detail).not.toContain("deleted or closed")
    const { retry } = placementOutcome({ write: fromElsewhere, error: full }, queueWith())
    if (retry === undefined) throw new Error("no Retry")
    expect(retryWithheld(retry, listed)).toBeUndefined()
    // Once the page listed a sprint, a plan that no longer lists it says it ended.
    const listedThen = [...SPRINTS, { id: 9, name: "Elsewhere" }]
    expect(retryWithheld({ ...retry, sprints: listedThen }, listed)).toBe("gone")
  })

  it("says the member's deletion or close on its way of the sprint it would go into or out of, not that the sprint was deleted", () => {
    const deleting = "The sprint is being deleted, so Retry would change nothing."
    expect(notice(refused, undefined, SPRINTS, [2])).toEqual({
      tone: "error",
      title: { before: "Could not move ", issue, after: "" },
      detail: `Gateway refused the request. ${deleting}`,
    })
    const outOfOne = noticeFor(
      placementOutcome({ write: failing, error: refused }, queueWith([], [[first, stay(1, 1)]])),
      SPRINTS,
      nowIn(SPRINTS, [1]),
    )
    expect(outOfOne).toMatchObject({ detail: `Gateway refused the request. ${deleting}` })
    expect(outOfOne).not.toHaveProperty("retry")
    // A close on its way moves every issue out of the sprint, so Retry out of it changes nothing.
    const closingOne = noticeFor(
      placementOutcome({ write: failing, error: refused }, queueWith([], [[first, stay(1, 1)]])),
      SPRINTS,
      nowIn(SPRINTS, [], [1]),
    )
    expect(closingOne).toMatchObject({
      detail:
        "Gateway refused the request. The sprint is being closed, so Retry would change nothing.",
    })
    expect(closingOne).not.toHaveProperty("retry")
    // A sprint it names that is gone decides, whatever else is being deleted.
    expect(
      notice(
        refused,
        undefined,
        SPRINTS.filter((each) => each.id !== 2),
        [1],
      ),
    ).toMatchObject({
      detail:
        "Gateway refused the request. The sprint was deleted or closed meanwhile, so Retry would change nothing.",
    })
  })

  it("says a sprint deleted or closed since, or being deleted or closed, sent nothing when the member chooses Retry", () => {
    const { retry } = placementOutcome({ write: failing, error: refused }, queueWith())
    if (retry === undefined) throw new Error("no Retry")
    expect(retryWithheldNotice(retry, "gone")).toEqual({
      tone: "warning",
      title: { before: "", issue, after: " did not move" },
      detail: "The sprint was deleted or closed meanwhile, so Retry would change nothing.",
    })
    expect(retryWithheldNotice(retry, "deleting")).toEqual({
      tone: "warning",
      title: { before: "", issue, after: " did not move" },
      detail: "The sprint is being deleted, so Retry would change nothing.",
    })
    expect(retryWithheldNotice(retry, "closing")).toMatchObject({
      detail: "The sprint is being closed, so Retry would change nothing.",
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
    expect(notice(new RequestFailed("There is no such sprint", 409, "sprint_not_found"))).toEqual({
      tone: "warning",
      title: "The sprint was deleted before the move could be saved",
      detail: "Someone deleted it meanwhile, so api#2 did not move.",
    })
  })

  it("tells that the placement before it failed too when the server refuses it for the board, the issue, or the sprint", () => {
    // That one's own notice is silenced, so this is the only one that can say it.
    expect(notice(closed, refused)).toEqual({
      tone: "warning",
      title: { before: "", issue, after: " is closed" },
      detail:
        "It was closed after the plan listed it, so it did not move. Its move to Sprint 1 was not saved: Gateway refused the request.",
    })
    expect(notice(offBoard, gateway).detail).toBe(
      "The board no longer shows api. api#2 did not move. Its move to Sprint 1 may not have been saved.",
    )
    expect(notice(boardGone, refused).detail).toBe(
      "Someone deleted this board meanwhile. api#2 did not move. Its move to Sprint 1 was not saved: Gateway refused the request.",
    )
    expect(notice(sprintGone, refused).detail).toBe(
      "Someone deleted it meanwhile, so api#2 did not move. Its move to Sprint 1 was not saved: Gateway refused the request.",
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
    expect(notice(beside, refused)).toEqual({
      tone: "warning",
      title: { before: "", issue, after: " did not move" },
      detail:
        "It was placed next to api#3, which could not be saved. Its move to Sprint 1 was not saved: Gateway refused the request.",
    })
    expect(notice(beside, beside).detail).toBe(
      "Its move to Sprint 1 was not saved: It was placed next to api#3, which could not be saved.",
    )
    expect(notice(beside).detail).toBe("It was placed next to api#3, which could not be saved.")
  })
})

describe("placementNotices", () => {
  const notices = () => {
    const dismissed: Array<string> = []
    return { dismissed, shown: placementNotices<string>((notice) => dismissed.push(notice)) }
  }

  it("takes back an issue's notice and its Retry once the member places the issue again", () => {
    const { dismissed, shown } = notices()
    const failed = placing(null, 1)
    shown.shown(NOTICE_KEY, "failed", { write: failed, error: refused, saved: failed })

    expect(shown.retries(failed)).toBe("failed")
    shown.close(NOTICE_KEY)

    expect(dismissed).toEqual(["failed"])
    expect(shown.retries(failed)).toBeUndefined()
  })

  it("shows one notice per issue, and lets go of one that left the page", () => {
    const { dismissed, shown } = notices()
    const first = placing(null, 1)
    const second = placing(null, 2)
    shown.shown(NOTICE_KEY, "first", { write: first, error: refused, saved: first })
    shown.shown(NOTICE_KEY, "second", { write: second, error: refused, saved: second })

    expect(dismissed).toEqual(["first"])
    expect([shown.retries(first), shown.retries(second)]).toEqual([undefined, "second"])
    // The first notice's own leaving changes nothing of the second's.
    shown.gone(NOTICE_KEY, "first")
    expect(shown.retries(second)).toBe("second")
    shown.gone(NOTICE_KEY, "second")
    expect(shown.retries(second)).toBeUndefined()
    shown.close(NOTICE_KEY)
    expect(dismissed).toEqual(["first"])
  })

  it("closes a notice that offers no Retry too", () => {
    const { dismissed, shown } = notices()
    shown.shown(NOTICE_KEY, "did not move")
    shown.close(NOTICE_KEY)

    expect(dismissed).toEqual(["did not move"])
  })
})

/**
 * A read of the default board's plan that lists `items`, of `board` when given, with the sprints
 * `SPRINTS`.
 */
const readOf = (items: ReadonlyArray<PlanItem>, board = "default"): Plan => ({
  org: "acme",
  board: {
    id: board,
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
  sprints: SPRINTS,
  items,
  unlisted: {},
  otherSprints: [],
  failedRepos: [],
  readRepos: testReadRepos(["api"]),
  closedSince: "2026-10-24T09:00:00.000Z",
  doneSince: "2026-10-24T09:00:00.000Z",
  sprintLimit: "2026-08-09T09:00:00.000Z",
})

/** api#`number` in the list `sprint` at `rank`, its plan written `revision` times. */
const issueAt = (number: number, sprint: number | null, rank: string, revision = 2): PlanItem => ({
  ...shownIn(sprint),
  key: `acme/api#${number}`,
  number,
  plan: { rank, sprint, points: null, epic: null, listChanges: 2, revision },
})

/** api#2's placement to the backlog between api#3 and api#4, from Sprint 1. */
const between: PlaceWrite = {
  ...placing(1, null),
  placement: {
    key: KEY,
    toSprint: null,
    target: { _tag: "Between", afterKey: "acme/api#3", beforeKey: "acme/api#4" },
  },
}

describe("placedAsRead", () => {
  it("takes a placement to an end as read once the read has its issue at that end of the list it names, written since the member saw it", () => {
    const toBottom = placing(1, 2)
    expect(placedAsRead(toBottom, readOf([issueAt(3, 2, "a0"), issueAt(2, 2, "a1")]))).toBe(true)
    // Not at the bottom, in another list, as the member saw it, or another board's read.
    expect(placedAsRead(toBottom, readOf([issueAt(2, 2, "a0"), issueAt(3, 2, "a1")]))).toBe(false)
    expect(placedAsRead(toBottom, readOf([issueAt(2, 1, "a0")]))).toBe(false)
    expect(placedAsRead(toBottom, readOf([issueAt(2, 2, "a1", 1)]))).toBe(false)
    expect(placedAsRead(toBottom, readOf([issueAt(2, 2, "a1")], "ops"))).toBe(false)
    // A sprint the read does not list holds nothing.
    expect(placedAsRead(toBottom, { ...readOf([issueAt(2, 2, "a1")]), sprints: [] })).toBe(false)
  })

  it("takes no other repository's issue of the same number for the issue placed", () => {
    const toBottom = placing(1, 2)
    const another = { ...issueAt(2, 2, "a1"), repoId: testRepoId("web") }
    expect(placedAsRead(toBottom, readOf([another]))).toBe(false)
  })

  it("takes a drop between two issues as read where the read lists them in its list", () => {
    const read = (...items: ReadonlyArray<PlanItem>) => placedAsRead(between, readOf(items))
    expect(read(issueAt(3, null, "a0"), issueAt(2, null, "a1"), issueAt(4, null, "a2"))).toBe(true)
    expect(read(issueAt(2, null, "a0"), issueAt(3, null, "a1"), issueAt(4, null, "a2"))).toBe(false)
    expect(read(issueAt(3, null, "a0"), issueAt(4, null, "a1"), issueAt(2, null, "a2"))).toBe(false)
    // api#4 left the backlog, and api#3 too.
    expect(read(issueAt(3, null, "a0"), issueAt(2, null, "a1"), issueAt(4, 1, "a2"))).toBe(true)
    expect(read(issueAt(2, null, "a1"))).toBe(true)
  })

  it("finds a neighbour of the repository the drop names under its new name, never another's under its key", () => {
    // The drop named api's id for api#3 and api#4; api was renamed core, and another repository
    // took api's name.
    const named: PlaceWrite = {
      ...between,
      placement: {
        ...between.placement,
        target: {
          _tag: "Between",
          afterKey: "acme/api#3",
          beforeKey: "acme/api#4",
          afterRepoId: testRepoId("api"),
          beforeRepoId: testRepoId("api"),
        },
      },
    }
    const renamed = (number: number, rank: string): PlanItem => ({
      ...issueAt(number, null, rank),
      key: `acme/core#${number}`,
      repo: "core",
    })
    const other = (number: number, rank: string): PlanItem => ({
      ...issueAt(number, null, rank),
      repoId: testRepoId("web"),
    })
    const read = (...items: ReadonlyArray<PlanItem>) => placedAsRead(named, readOf(items))

    expect(read(renamed(3, "a0"), issueAt(2, null, "a1"), renamed(4, "a2"))).toBe(true)
    expect(read(issueAt(2, null, "a0"), renamed(3, "a1"), renamed(4, "a2"))).toBe(false)
    expect(read(other(3, "a0"), issueAt(2, null, "a1"), renamed(3, "a2"))).toBe(false)
  })
})

describe("a placement that may have been saved, once a read shows its issue where the member put it", () => {
  const write = placing(1, 2)
  const there = readOf([issueAt(3, 2, "a0"), issueAt(2, 2, "a1")])
  const notThere = readOf([issueAt(2, 1, "a0")])

  it("has no notice when the plan read as it ended shows it so, and a refused one still has", () => {
    const told = (error: Error, read: Plan | undefined) =>
      placementFailedNotice(
        placementOutcome({ write, error }, queueWith()),
        SPRINTS,
        () => "listed",
        read,
      )
    for (const error of [gateway, forgejo]) {
      expect(told(error, there)).toBeUndefined()
      expect(told(error, notThere)?.title).toMatchObject({
        before: "Could not confirm the move of ",
      })
      expect(told(error, undefined)?.title).toMatchObject({
        before: "Could not confirm the move of ",
      })
    }
    expect(told(refused, there)?.title).toMatchObject({ before: "Could not move " })
  })

  it("reads a drop beside a new issue by the key and id that issue got", () => {
    // api#2 was dropped under a new issue on its way, which Forgejo created as api#7.
    const fresh = `${NEW_ISSUE_PREFIX}1`
    const besideNew: PlaceWrite = {
      ...write,
      placement: {
        ...write.placement,
        target: { _tag: "Between", afterKey: fresh, beforeKey: null },
      },
    }
    const queue = {
      ...queueWith(),
      created: new Map([[fresh, { key: "acme/api#7", repoId: testRepoId("api") }]]),
    }
    const outcome = placementOutcome({ write: besideNew, error: gateway }, queue)
    // The read lists api#7 below api#2: not where the member put it.
    const above = readOf([issueAt(2, 2, "a0"), issueAt(7, 2, "a1")])

    expect(placementFailedNotice(outcome, SPRINTS, () => "listed", above)?.title).toMatchObject({
      before: "Could not confirm the move of ",
    })
    const dismissed: Array<string> = []
    const notices = placementNotices<string>((notice) => dismissed.push(notice))
    notices.shown(NOTICE_KEY, "lost", outcome)
    notices.read(above)
    expect(dismissed).toEqual([])
    notices.read(readOf([issueAt(7, 2, "a0"), issueAt(2, 2, "a1")]))
    expect(dismissed).toEqual(["lost"])
  })

  it("closes its notice once a later read shows it so, and no notice of a refused one", () => {
    for (const error of [gateway, forgejo]) {
      const dismissed: Array<string> = []
      const notices = placementNotices<string>((notice) => dismissed.push(notice))
      notices.shown(NOTICE_KEY, "lost", { write, error, saved: write })
      notices.read(notThere)
      expect(dismissed).toEqual([])
      notices.read(there)
      expect(dismissed).toEqual(["lost"])
      expect(notices.retries(write)).toBeUndefined()
    }
    const dismissed: Array<string> = []
    const notices = placementNotices<string>((notice) => dismissed.push(notice))
    notices.shown(NOTICE_KEY, "refused", { write, error: refused, saved: write })
    notices.read(there)
    expect(dismissed).toEqual([])
    expect(notices.retries(write)).toBe("refused")
  })
})
