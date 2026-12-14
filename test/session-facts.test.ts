import { env } from "cloudflare:workers"
import { beforeEach, describe, expect, it } from "vitest"
import { columnCards, type ShownBoard } from "../src/client/board/board-view.ts"
import {
  planLists,
  type ShownPlan,
  sprintIssues,
  sprintLists,
} from "../src/client/plan/plan-view.ts"
import type { Sprint } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo, type FakeIssue } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { defaultBoardRepos, postJson, signIn, tabulo } from "./harness.ts"
import { type OrgClient, orgClient } from "./org-client.ts"
import { clearPlanTables, stay } from "./plan-session.ts"

// What the page knows of a board's sprints and of where its issues may be, as the dependency checks
// of the member's writes on their way and the views take it: every source the session has, never
// the one read that happens to hold the fact.
//
// "This sprint ended": a read of the board or its plan showed it active and a newer word shows
// another active or none; History listed it closed; a read of the board's open sprints, its plan or
// its History, sent after the page first knew the sprint, lists it no more; the server saved the
// member's deletion or close of it; the server refused a placement into it as closed or gone.
// "This sprint held issues": the plan's read counted one it left out, or a plan the session knows,
// from any read or answer, has one in it, also of a sprint the plan's read never listed.
// "This issue may be in Done": a move of its card into Done on its way or whose answer was lost,
// which the server closes when it comes, within every window.

beforeEach(clearPlanTables)

const API = 11
const BOTTOM_END = { _tag: "End", end: "bottom" } as const

/**
 * A member of acme whose default board reads api, holding `issues`, with the worker's and
 * Forgejo's clocks at `now`, by default the fake clock's start, and the worker configured by
 * `vars`.
 */
const session = async (
  issues: Array<FakeIssue>,
  { vars = {}, now = "2026-11-07T09:00:00Z" }: { vars?: Partial<Env>; now?: string } = {},
) => {
  const forgejo = createFakeForgejo({ orgs: [acme([boardRepo("api", { id: API, issues })])], now })
  const clock = createFakeClock()
  clock.advance(Date.parse(now) - Date.parse("2026-11-07T09:00:00Z"))
  const call = tabulo(forgejo.fetch, { clock: clock.clock, vars })
  const cookie = await signIn(call, forgejo)
  await defaultBoardRepos(call, "acme")(cookie, ["api"])
  const ok = async <A>(path: string, body: unknown) => {
    const response = await postJson(call, cookie, path, body)
    expect(response.status, path).toBe(200)
    return (await response.json()) as A
  }
  const sprint = async (name: string, startsOn: string, endsOn: string) =>
    (
      await ok<{ sprint: Sprint }>("/api/sprints", {
        org: "acme",
        board: "default",
        name,
        startsOn,
        endsOn,
      })
    ).sprint
  /** Puts api#`number` at the bottom of `toSprint`, from the backlog, as someone else does. */
  const place = (number: number, toSprint: number | null) =>
    ok("/api/plan/place", {
      org: "acme",
      board: "default",
      repo: "api",
      number,
      repoId: API,
      from: [stay(null, 0)],
      toSprint,
      place: BOTTOM_END,
    })
  /** Starts `planned` as someone else does, and answers it started. */
  const start = async (planned: Sprint) =>
    (
      await ok<{ sprint: Sprint }>("/api/sprints/start", {
        org: "acme",
        sprint: planned.id,
        version: planned.version,
      })
    ).sprint
  /** Closes `active` into `rollover`, or the backlog for null, as someone else does. */
  const close = (active: Sprint, rollover: number | null) =>
    ok("/api/sprints/close", { org: "acme", sprint: active.id, version: active.version, rollover })
  /** Deletes `planned` as someone else does. */
  const remove = (planned: Sprint) =>
    ok("/api/sprints/delete", { org: "acme", sprint: planned.id, version: planned.version })
  /** Stores a plan of the rank `rank` for api#`number`, as past drops left it. */
  const seed = (number: number, rank: string) =>
    env.DB.prepare(
      `INSERT INTO issue_plans (org, repo_id, number, rank, points, sprint_id, epic_id, updated_at, updated_by)
       VALUES ('acme', ?1, ?2, ?3, NULL, NULL, NULL, 0, 'ada')
       ON CONFLICT (org, repo_id, number) DO UPDATE SET rank = ?3, revision = revision + 1`,
    )
      .bind(API, number, rank)
      .run()
  return { forgejo, ok, sprint, place, start, close, remove, seed, client: orgClient(call, cookie) }
}

const short = (key: string) => key.replace("acme/", "")

/** The keys a board shows in `column`, in order. */
const column = (board: ShownBoard | undefined, key: string) =>
  columnCards(board?.cards ?? [], key).map((card) => short(card.key))

/** The plan of the default board as the page shows it. */
const shownPlan = (client: OrgClient): ShownPlan | undefined => client.views().plans.get("default")

/** The ids of the open sprints the plan shows. */
const shownSprints = (client: OrgClient) =>
  sprintLists(planLists(shownPlan(client) ?? { items: [], sprints: [], unlisted: {} })).map(
    (list) => list.sprint.id,
  )

/** The issues the plan lists in its open sprint `id`, in order. */
const sprintItems = (client: OrgClient, id: number) => {
  const plan = shownPlan(client)
  return plan === undefined
    ? []
    : (sprintLists(planLists(plan))
        .find((each) => each.sprint.id === id)
        ?.items.map((item) => short(item.key)) ?? [])
}

/** The plan's backlog, in order. */
const backlog = (client: OrgClient) => {
  const plan = shownPlan(client)
  return plan === undefined ? [] : planLists(plan).backlog.map((item) => short(item.key))
}

/** How many issues the plan shows in its sprint `id`, listed or not; null when it cannot say. */
const counted = (client: OrgClient, id: number) => {
  const plan = shownPlan(client)
  return plan === undefined ? undefined : sprintIssues(planLists(plan), id)
}

const fulfilled = { status: "fulfilled" }

describe("a move into Done that closes an open card, stamped by a clock behind the server's", () => {
  /**
   * With a Done window of one day, and the worker's and Forgejo's clocks more than two days past the
   * time the member's client stamps its writes with (`MADE_AT` in `org-client.ts`), the default
   * board's Done shows api#3, api#4, and api#2, closed within the window, in that order, and api#1
   * is open in Todo, ranked after them. The page reads the board; then, offline, api#1 goes to the
   * bottom of Done. Answers that move. A move whose answer was lost closes its card the same way
   * (`lostToDone` in `queued-move.test.ts`).
   */
  const closing = async () => {
    const closed = (number: number) =>
      boardIssue("api", number, {
        state: "closed",
        closed_at: "2026-11-11T09:00:00Z",
        updated_at: "2026-11-11T09:00:00Z",
      })
    const setting = await session([boardIssue("api", 1), closed(2), closed(3), closed(4)], {
      vars: { BOARD_DONE_DAYS: "1" },
      now: "2026-11-11T13:00:00Z",
    })
    const { client, seed } = setting
    for (const [number, rank] of [
      [3, "a1"],
      [4, "a2"],
      [2, "a3"],
      [1, "a4"],
    ] as const) {
      await seed(number, rank)
    }
    expect(column(await client.readBoard("default"), "done")).toEqual(["api#3", "api#4", "api#2"])
    const close = client.move("default", {
      key: "acme/api#1",
      toColumn: "done",
      target: BOTTOM_END,
    })
    return { ...setting, close }
  }

  /** Offline, api#3 goes to the bottom of Done, and api#4 between api#2 and it. */
  const besideTheEnd = (client: OrgClient) => {
    const toEnd = client.move("default", {
      key: "acme/api#3",
      toColumn: "done",
      target: BOTTOM_END,
    })
    const drop = client.drop("default", {
      key: "acme/api#4",
      toColumn: "done",
      afterKey: "acme/api#2",
      beforeKey: "acme/api#3",
    })
    return { toEnd, drop }
  }

  it("shows the card in Done while the move is on its way, as the server's answer will", async () => {
    const { client } = await closing()
    expect(column(client.views().boards.get("default"), "done")).toEqual([
      "api#3",
      "api#4",
      "api#2",
      "api#1",
    ])
    expect(await client.step()).toMatchObject(fulfilled)
    expect(column(client.views().boards.get("default"), "done")).toEqual([
      "api#3",
      "api#4",
      "api#2",
      "api#1",
    ])
  })

  it("is not sent beside the issue at the bottom of Done once the move on its way that closes the card fails, as the server found that end beside the card", async () => {
    const { client, close } = await closing()
    const { toEnd } = besideTheEnd(client)
    // The page has api#1 in Done, closed when the server takes its move, so api#3 goes below it.
    expect(column(client.views().boards.get("default"), "done")).toEqual([
      "api#2",
      "api#4",
      "api#1",
      "api#3",
    ])

    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { neighbour: close, outcome: "failed", end: toEnd },
    })
    expect(column(await client.fetchBoard("default"), "done")).toEqual(["api#4", "api#2", "api#3"])
  })

  it("is sent beside the issue at the bottom of Done once the move on its way that closes the card is saved, and lands where the server puts it", async () => {
    const { client } = await closing()
    besideTheEnd(client)
    const shown = column(client.views().boards.get("default"), "done")

    expect(await client.settle()).toMatchObject([fulfilled, fulfilled, fulfilled])
    expect(column(await client.fetchBoard("default"), "done")).toEqual(shown)
  })
})

describe("a plan read before someone added a sprint, started it, and closed it into a sprint the plan lists", () => {
  /**
   * The default board's planned sprint `rollover` holds no issue, and the page reads its plan. Then
   * someone adds `ended`, puts api#1 in it, starts it, and with `finished` closes api#1, and the
   * page reads the board, which shows the sprint active, holding api#1. Someone closes the sprint
   * into `rollover`, which takes api#1 when it is open and returns it to the backlog when it is
   * finished.
   */
  const closedAfterPlanRead = async (finished: boolean) => {
    const setting = await session([boardIssue("api", 1), boardIssue("api", 2)])
    const { client, forgejo, sprint, place, start, close } = setting
    const rollover = await sprint("Sprint 2", "2026-11-16", "2026-11-27")
    await client.readPlan("default")
    expect(counted(client, rollover.id)).toBe(0)
    const added = await sprint("Sprint 1", "2026-11-02", "2026-11-13")
    await place(1, added.id)
    const active = await start(added)
    if (finished) {
      Object.assign(forgejo.issue("acme", "api", 1) ?? {}, {
        state: "closed",
        closed_at: "2026-11-06T09:00:00Z",
        updated_at: "2026-11-06T09:00:00Z",
      })
    }
    const board = await client.readBoard("default")
    expect(board.sprint?.id).toBe(added.id)
    expect(board.cards.find((card) => card.key === "acme/api#1")?.plan?.sprint).toBe(added.id)
    await close(active, rollover.id)
    return { ...setting, rollover, ended: active }
  }

  it("counts no issue of the rollover once a newer read of the board shows the sprint ended, which the page knows held an open issue no read lists since", async () => {
    const { client, forgejo, rollover } = await closedAfterPlanRead(false)
    forgejo.repo("acme", "api").failIssueListing = true
    expect((await client.readBoard("default")).sprint).toBeNull()

    expect(counted(client, rollover.id)).toBeNull()

    // A plan read since counts the issue the close rolled over.
    forgejo.repo("acme", "api").failIssueListing = false
    await client.readPlan("default")
    expect(sprintItems(client, rollover.id)).toEqual(["api#1"])
    expect(counted(client, rollover.id)).toBe(1)
  })

  it("counts the rollover's issues once a plan read sent after the page first knew the sprint leaves it out, though no read lists the finished issue it held since", async () => {
    const { client, rollover, ended } = await closedAfterPlanRead(true)
    const read = await client.readPlan("default")
    expect(read.sprints.map((each) => each.id)).toEqual([rollover.id])
    expect(read.items.map((item) => item.key)).toEqual(["acme/api#2"])

    // The plan's read was made after the close, so it counts every issue the close moved.
    expect(shownSprints(client)).toEqual([rollover.id])
    expect(counted(client, rollover.id)).toBe(0)
    expect(counted(client, ended.id)).toBe(0)
  })
})

describe("a sprint the board's History lists closed while the cached read of its plan lists it planned", () => {
  /**
   * The default board's planned sprints `closing` and `kept` hold no issue, api#1 to api#3 are New,
   * and the page reads the plan. Offline, api#1 goes to the bottom of `closing`, which a gateway
   * refuses before it reaches the server, so its notice offers Retry; then api#2 goes there too,
   * and api#3 to the bottom of `kept`. Someone starts `closing` and closes it, or with `deleted`
   * deletes it, and the page's History read lands while its plan read does not, as when the plan's
   * refresh failed.
   */
  const endedInHistory = async (deleted: boolean) => {
    const setting = await session([1, 2, 3].map((number) => boardIssue("api", number)))
    const { client, sprint, start, close, remove } = setting
    const closing = await sprint("Sprint 1", "2026-11-09", "2026-11-20")
    const kept = await sprint("Sprint 2", "2026-11-23", "2026-12-04")
    await client.readPlan("default")
    const refused = client.place("default", {
      key: "acme/api#1",
      toSprint: closing.id,
      target: BOTTOM_END,
    })
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(client.notice(refused)?.retry).toMatchObject({ placement: { toSprint: closing.id } })
    const into = client.place("default", {
      key: "acme/api#2",
      toSprint: closing.id,
      target: BOTTOM_END,
    })
    const intoKept = client.place("default", {
      key: "acme/api#3",
      toSprint: kept.id,
      target: BOTTOM_END,
    })
    expect(sprintItems(client, closing.id)).toEqual(["api#2"])
    expect(sprintItems(client, kept.id)).toEqual(["api#3"])
    if (deleted) await remove(closing)
    else await close(await start(closing), null)
    const history = await client.readHistory("default")
    expect(history.closed.map((each) => each.id)).toEqual(deleted ? [] : [closing.id])
    expect(history.sprints.map((each) => each.id)).toEqual([kept.id])
    return { ...setting, closing: closing.id, kept: kept.id, refused, into, intoKept }
  }

  it.each(["closed", "deleted"] as const)(
    "shows nowhere a placement on its way into it once History says it was %s, and withholds Retry of one refused, as the server refuses both",
    async (how) => {
      const { client, kept, refused } = await endedInHistory(how === "deleted")

      expect(shownSprints(client)).toEqual([kept])
      expect(
        planLists(shownPlan(client) ?? { items: [], sprints: [], unlisted: {} }).fresh.map((item) =>
          short(item.key),
        ),
      ).toContain("api#2")
      expect(client.retry(refused)).toBeNull()

      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { code: how === "closed" ? "sprint_closed" : "sprint_not_found" },
      })
      expect(shownSprints(client)).toEqual([kept])
    },
  )

  it.each(["closed", "deleted"] as const)(
    "still shows and saves a placement on its way into another sprint History lists open, once it says one was %s",
    async (how) => {
      const { client, kept } = await endedInHistory(how === "deleted")

      expect(sprintItems(client, kept)).toEqual(["api#3"])
      expect(await client.step()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject(fulfilled)
      expect(sprintItems(client, kept)).toEqual(["api#3"])
      const read = await client.fetchPlan("default")
      expect(
        read.items.filter((item) => item.plan?.sprint === kept).map((item) => item.key),
      ).toEqual(["acme/api#3"])
    },
  )

  it("offers Retry of a placement refused into a sprint History lists open", async () => {
    const { client, sprint } = await session([1, 2].map((number) => boardIssue("api", number)))
    const open = await sprint("Sprint 1", "2026-11-09", "2026-11-20")
    await client.readPlan("default")
    const refused = client.place("default", {
      key: "acme/api#1",
      toSprint: open.id,
      target: BOTTOM_END,
    })
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    await client.readHistory("default")

    expect(shownSprints(client)).toEqual([open.id])
    const retry = client.retry(refused)
    expect(retry).toMatchObject({ placement: { toSprint: open.id } })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(sprintItems(client, open.id)).toEqual(["api#1"])
  })
})

describe("every source the session has that a sprint ended, which every reader of the board's facts takes", () => {
  /** How the page learns that the sprint `ending`, which holds api#4, ended. */
  const SOURCES = [
    "a newer read of the board shows another active sprint or none",
    "History lists it closed",
    "History, read after the plan, lists it no more",
    "the server refused a placement into it",
    "the server refused a write of it as gone",
  ] as const
  type Source = (typeof SOURCES)[number]

  /**
   * The default board's sprint `ending` holds the open api#4, and its planned sprint `rollover`
   * none; api#1 to api#3 are New. With "a newer read of the board shows another active sprint or
   * none", `ending` is active, and planned otherwise. The page reads the plan. Offline, api#1 goes
   * to the bottom of `ending`, which a gateway refuses before it reaches the server, so its notice
   * offers Retry, and then, with "the server refused a placement into it", api#3 does, or with "the
   * server refused a write of it as gone" the member renames `ending`; then api#2 goes to the
   * bottom of `ending`, and api#4 from it to the bottom of the backlog. Someone closes `ending` into
   * `rollover`, which takes api#4, or with "History, read after the plan, lists it no more" or "the
   * server refused a write of it as gone" deletes it, which returns api#4 to the backlog; then the
   * page learns of it by `source`, and no read lists api#4 since.
   */
  const ended = async (source: Source) => {
    const setting = await session([1, 2, 3, 4].map((number) => boardIssue("api", number)))
    const { client, sprint, place, start, close, remove } = setting
    const planned = await sprint("Sprint 1", "2026-11-02", "2026-11-13")
    const rollover = await sprint("Sprint 2", "2026-11-16", "2026-11-27")
    await place(4, planned.id)
    const active = source === SOURCES[0] ? await start(planned) : planned
    await client.readPlan("default")
    expect(sprintItems(client, planned.id)).toEqual(["api#4"])
    expect(counted(client, rollover.id)).toBe(0)
    const refused = client.place("default", {
      key: "acme/api#1",
      toSprint: planned.id,
      target: BOTTOM_END,
    })
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    const refusedByServer =
      source === "the server refused a placement into it"
        ? client.place("default", { key: "acme/api#3", toSprint: planned.id, target: BOTTOM_END })
        : undefined
    const deletes =
      source === "History, read after the plan, lists it no more" ||
      source === "the server refused a write of it as gone"
    if (source === "the server refused a write of it as gone") {
      client.changeSprint("default", planned.id, {
        name: "Sprint 1b",
        startsOn: planned.startsOn,
        endsOn: planned.endsOn,
      })
    }
    const into = client.place("default", {
      key: "acme/api#2",
      toSprint: planned.id,
      target: BOTTOM_END,
    })
    const away = client.place("default", { key: "acme/api#4", toSprint: null, target: BOTTOM_END })
    expect(sprintItems(client, planned.id)).toEqual(
      refusedByServer === undefined ? ["api#2"] : ["api#3", "api#2"],
    )
    if (deletes) await remove(planned)
    else {
      await close(active.state === "active" ? active : await start(active), rollover.id)
    }
    if (source === SOURCES[0]) {
      // No read lists api#4 since: the board's read of api fails.
      setting.forgejo.repo("acme", "api").failIssueListing = true
      expect((await client.readBoard("default")).sprint).toBeNull()
      setting.forgejo.repo("acme", "api").failIssueListing = false
    } else if (source === "the server refused a write of it as gone") {
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { status: 404, code: "sprint_not_found" },
      })
    } else if (source === "the server refused a placement into it") {
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { code: "sprint_closed" },
      })
    } else await client.readHistory("default")
    return { ...setting, ending: planned.id, rollover: rollover.id, refused, into, away, deletes }
  }

  it.each(SOURCES)(
    "takes the sprint ended once %s: no placement shows into it or out of it alone, its Retry is withheld, and no sprint's count is known while it held an issue",
    async (source) => {
      const { client, ending, rollover, refused, deletes } = await ended(source)

      expect(shownSprints(client)).toEqual([rollover])
      expect(sprintItems(client, rollover)).toEqual([])
      expect(backlog(client)).toEqual([])
      expect(client.retry(refused)).toBeNull()
      expect(counted(client, rollover)).toBeNull()
      expect(counted(client, ending)).toBe(0)

      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { code: deletes ? "sprint_not_found" : "sprint_closed" },
      })
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { code: "plan_changed" },
      })
    },
  )
})
