import { env } from "cloudflare:workers"
import { beforeEach, describe, expect, it } from "vitest"
import { boardQueryKey, columnCards, type ShownBoard } from "../src/client/board/board-view.ts"
import { SprintVersionPassed } from "../src/client/board/writes.ts"
import {
  planLists,
  planQueryKey,
  type ShownPlan,
  sprintIssues,
  sprintLists,
} from "../src/client/plan/plan-view.ts"
import type { Sprint } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo, type FakeForgejoFixtures, type FakeIssue } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { defaultBoardRepos, postJson, signIn, tabulo } from "./harness.ts"
import { deferred, type OrgClient, orgClient } from "./org-client.ts"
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
 * `vars`. `holdListing` holds the next listing of api's issues, a read's, until it is released,
 * and `forgejoDown` makes Forgejo fail every request.
 */
const session = async (
  issues: Array<FakeIssue>,
  { vars = {}, now = "2026-11-07T09:00:00Z" }: { vars?: Partial<Env>; now?: string } = {},
) => {
  let hold: { readonly reached: () => void; readonly gate: Promise<void> } | undefined
  let down = false
  const intercept: FakeForgejoFixtures["intercept"] = async (method, path) => {
    if (down) return new Response("{}", { status: 500 })
    const held = hold
    if (held === undefined || method !== "GET" || path !== "/api/v1/repos/acme/api/issues") {
      return undefined
    }
    hold = undefined
    held.reached()
    await held.gate
    return undefined
  }
  /** Makes Forgejo answer every request with 500 while `isDown`, as when it is down. */
  const forgejoDown = (isDown: boolean) => {
    down = isDown
  }
  /** Holds the next listing of api's issues until `release`; `reached` once it waits. */
  const holdListing = () => {
    const reached = deferred()
    const gate = deferred()
    hold = { reached: reached.resolve, gate: gate.promise }
    return { reached: reached.promise, release: gate.resolve }
  }
  const forgejo = createFakeForgejo({
    orgs: [acme([boardRepo("api", { id: API, issues })])],
    now,
    intercept,
  })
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
  const sprint = async (name: string, startsOn: string, endsOn: string, board = "default") =>
    (
      await ok<{ sprint: Sprint }>("/api/sprints", {
        org: "acme",
        board,
        name,
        startsOn,
        endsOn,
      })
    ).sprint
  /**
   * Puts api#`number` at the bottom of `toSprint`, from the backlog, as someone else does on
   * `board`.
   */
  const place = (number: number, toSprint: number | null, board = "default") =>
    ok("/api/plan/place", {
      org: "acme",
      board,
      repo: "api",
      number,
      repoId: API,
      from: [stay(null, 0)],
      toSprint,
      place: BOTTOM_END,
    })
  /** Adds a board over api, as someone else does, and answers its id. */
  const otherBoard = async (name: string) =>
    (await ok<{ board: { id: string } }>("/api/boards", { org: "acme", name, repos: ["api"] }))
      .board.id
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
  return {
    forgejo,
    ok,
    sprint,
    place,
    otherBoard,
    start,
    close,
    remove,
    seed,
    holdListing,
    forgejoDown,
    client: orgClient(call, cookie),
  }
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

/** The id of the sprint the plan shows active, or null. */
const activeSprint = (client: OrgClient) => {
  const plan = shownPlan(client)
  return plan === undefined ? undefined : (planLists(plan).active?.sprint.id ?? null)
}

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
   * page learns of it by `source`, and no read lists api#4 since. History lists every closed sprint
   * of the board, none, and the server deletes no sprint of the default board but by its own
   * deletion, so of those sources only they tell a deletion.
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
    "takes the sprint ended once %s: no placement shows into it or out of it alone, its Retry is withheld, and no count is known of a sprint its end may have sent an issue to",
    async (source) => {
      const { client, ending, rollover, refused, deletes } = await ended(source)

      expect(shownSprints(client)).toEqual([rollover])
      expect(sprintItems(client, rollover)).toEqual([])
      // Only History and a refusal as gone on the default board tell a deletion, which returned
      // api#4 to the backlog, where its placement out of the sprint alone leaves it; any other
      // source tells no list it went to.
      const tellsDeletion =
        source === "History, read after the plan, lists it no more" ||
        source === "the server refused a write of it as gone"
      expect(backlog(client)).toEqual(tellsDeletion ? ["api#4"] : [])
      expect(client.retry(refused)).toBeNull()
      expect(counted(client, rollover)).toBe(tellsDeletion ? 0 : null)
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

describe("an issue of another board's sprint that ended, which only that board's History or plan tells", () => {
  /**
   * What the page reads of the other board once someone ended its sprint, or did not: its History,
   * with no read of that board or its plan, or its plan, read after the default plan named the
   * sprint, which fails to read api.
   */
  const READS = ["History", "plan"] as const
  type OtherRead = (typeof READS)[number]

  /**
   * The default board and the board Other read api. Other's planned sprint `s` holds api#1, the
   * backlog holds api#3, and api#2 and api#4 are New. The page reads the default board and its plan,
   * which names `s` as Other's (`otherSprints`) and lists api#1 in it. Unless `ends` is false,
   * someone ends `s`, which returns api#1 to the backlog: with `read` History starts it and closes
   * it into the backlog, which History lists, or with `read` the plan deletes it. The page then
   * reads Other's `read`, and no read of the default board or its plan lists api#1 since. Offline, on the default board,
   * api#1 goes to the top of Todo; then, on the plan, api#2 goes to the bottom of the backlog, and
   * api#4 between api#3 and it.
   */
  const endedElsewhere = async (read: OtherRead, ends = true) => {
    const setting = await session([1, 2, 3, 4].map((number) => boardIssue("api", number)))
    const { client, forgejo, sprint, place, otherBoard, start, close, remove, seed } = setting
    const other = await otherBoard("Other")
    const s = await sprint("Sprint 1", "2026-11-09", "2026-11-20", other)
    await seed(3, "a1")
    await place(1, s.id, other)
    await client.readBoard("default")
    const named = await client.readPlan("default")
    expect(named.otherSprints).toEqual([
      { id: s.id, board: other, name: s.name, state: "planned", version: s.version },
    ])
    const history = read === "History"
    if (ends) {
      if (history) await close(await start(s), null)
      else await remove(s)
    }
    if (history) {
      const sprints = await client.readHistory(other)
      expect(sprints.closed.map((each) => each.id)).toEqual(ends ? [s.id] : [])
      expect(sprints.sprints.map((each) => each.id)).toEqual(ends ? [] : [s.id])
    } else {
      forgejo.repo("acme", "api").failIssueListing = true
      const plan = await client.readPlan(other)
      forgejo.repo("acme", "api").failIssueListing = false
      expect(plan.sprints.map((each) => each.id)).toEqual(ends ? [] : [s.id])
      expect(plan.failedRepos.map((each) => each.repo)).toEqual(["api"])
    }
    const reorder = client.move("default", {
      key: "acme/api#1",
      toColumn: "todo",
      target: { _tag: "End", end: "top" },
    })
    const toEnd = client.place("default", { key: "acme/api#2", toSprint: null, target: BOTTOM_END })
    client.place("default", {
      key: "acme/api#4",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#3", beforeKey: "acme/api#2" },
    })
    expect(backlog(client)).toEqual(["api#3", "api#4", "api#2"])
    return { ...setting, reorder, toEnd }
  }

  it.each(READS)(
    "is not sent beside the issue at the bottom of the backlog once the reorder failed of the issue the sprint held, which may have decided the end, when the other board's %s tells the sprint ended",
    async (read) => {
      const { client, reorder, toEnd } = await endedElsewhere(read)

      expect(await client.refuse()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { neighbour: reorder, outcome: "failed", end: toEnd },
      })
      expect(client.sent.map(({ path }) => path)).toEqual(["/api/plan/place"])
    },
  )

  it.each(READS)(
    "is sent beside the issue at the bottom of the backlog once the reorder is saved, and lands where the server puts it, when the other board's %s tells the sprint ended",
    async (read) => {
      const { client } = await endedElsewhere(read)

      expect(await client.settle()).toMatchObject([fulfilled, fulfilled, fulfilled])
      const fresh = await client.fetchPlan("default")
      expect(planLists(fresh).backlog.map((item) => short(item.key))).toEqual([
        "api#1",
        "api#3",
        "api#4",
        "api#2",
      ])
    },
  )

  it.each(READS)(
    "is sent beside the issue at the bottom of the backlog once the reorder failed, and lands where the server puts it, when the other board's %s lists the sprint open",
    async (read) => {
      const { client } = await endedElsewhere(read, false)

      expect(await client.refuse()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject(fulfilled)
      expect(await client.step()).toMatchObject(fulfilled)
      const fresh = await client.fetchPlan("default")
      expect(planLists(fresh).backlog.map((item) => short(item.key))).toEqual([
        "api#3",
        "api#4",
        "api#2",
      ])
    },
  )
})

describe("a sprint the board's History lists active while the cached plan lists it planned", () => {
  /**
   * The default board's planned sprint `s` holds no issue, api#1 and api#2 are New, and the page
   * reads the plan. Offline, api#2 goes to the bottom of `s`. With `older`, the page reads the
   * board, whose answer it holds back. Someone starts `s`, and the page reads History, which lists
   * it active; no read of the plan lands since, as when its refresh failed.
   */
  const startedInHistory = async () => {
    const setting = await session([1, 2].map((number) => boardIssue("api", number)))
    const { client, sprint, start } = setting
    const planned = await sprint("Sprint 1", "2026-11-09", "2026-11-20")
    await client.readPlan("default")
    const into = client.place("default", {
      key: "acme/api#2",
      toSprint: planned.id,
      target: BOTTOM_END,
    })
    expect(sprintItems(client, planned.id)).toEqual(["api#2"])
    const older = await client.fetchBoard("default")
    expect(older.sprint).toBeNull()
    const active = await start(planned)
    const history = await client.readHistory("default")
    expect(history.sprints).toMatchObject([{ id: planned.id, state: "active" }])
    return { ...setting, s: planned.id, active, into, older }
  }

  it("shows nowhere a placement on its way into it once a board read sent after History's answer shows no active sprint, as someone closed it, and the server refuses it", async () => {
    const { client, close, s, active } = await startedInHistory()
    await close(active, null)
    expect((await client.readBoard("default")).sprint).toBeNull()

    expect(shownSprints(client)).toEqual([])
    expect(
      planLists(shownPlan(client) ?? { items: [], sprints: [], unlisted: {} }).fresh.map((item) =>
        short(item.key),
      ),
    ).toEqual(["api#1", "api#2"])
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { code: "sprint_closed" },
    })
    expect(shownSprints(client)).not.toContain(s)
  })

  it("shows it active, as History says, while no read sent since says otherwise", async () => {
    const { client, s } = await startedInHistory()

    expect(activeSprint(client)).toBe(s)
    expect(sprintItems(client, s)).toEqual(["api#2"])
  })

  it("still shows it active, and saves a placement into it, once a board read sent before History's answer lands showing no active sprint", async () => {
    const { client, s, older } = await startedInHistory()
    client.queryClient.setQueryData(boardQueryKey("acme", "default"), older)

    expect(activeSprint(client)).toBe(s)
    expect(shownSprints(client)).toEqual([s])
    expect(sprintItems(client, s)).toEqual(["api#2"])
    expect(await client.step()).toMatchObject(fulfilled)
    const read = await client.fetchPlan("default")
    expect(read.items.filter((item) => item.plan?.sprint === s).map((item) => item.key)).toEqual([
      "acme/api#2",
    ])
  })

  it("still shows and saves a placement into it once a board read sent after History's answer shows it active", async () => {
    const { client, s } = await startedInHistory()
    expect((await client.readBoard("default")).sprint?.id).toBe(s)

    expect(shownSprints(client)).toEqual([s])
    expect(sprintItems(client, s)).toEqual(["api#2"])
    expect(await client.step()).toMatchObject(fulfilled)
    expect(sprintItems(client, s)).toEqual(["api#2"])
  })
})

describe("another board's sprint a plan read no longer names among its other sprints", () => {
  it("stays open on that board's plan, since the read names only the sprints its issues are in", async () => {
    const { client, ok, sprint, place, otherBoard } = await session([boardIssue("api", 1)])
    const other = await otherBoard("Other")
    const s = await sprint("Sprint 1", "2026-11-09", "2026-11-20", other)
    await client.readPlan(other)
    await place(1, s.id, other)
    expect((await client.readPlan("default")).otherSprints.map((each) => each.id)).toEqual([s.id])
    // Someone takes api#1 out of the sprint, to the backlog.
    await ok("/api/plan/place", {
      org: "acme",
      board: other,
      repo: "api",
      number: 1,
      repoId: API,
      from: [stay(s.id, 1)],
      toSprint: null,
      place: BOTTOM_END,
    })
    expect((await client.readPlan("default")).otherSprints).toEqual([])

    expect(
      client
        .views()
        .plans.get(other)
        ?.sprints.map((each) => each.id),
    ).toEqual([s.id])
  })
})

describe("another board's plan read that names a sprint of the default board active", () => {
  /**
   * The default board and the board Other read api. The default board's sprint `s` is active, and
   * the page reads its plan. Offline, api#1 goes to the bottom of `s`. Someone adds the default
   * board's sprint `t` and puts api#2 in it; with `ends`, someone first closes `s` into the
   * backlog, and starts `t` after. The page then reads Other's plan, which lists api#2 and names `t`
   * among its other sprints, active with `ends` and planned otherwise; no read of the default board
   * or its plan lands since.
   */
  const namedElsewhere = async (ends: boolean) => {
    const setting = await session([1, 2].map((number) => boardIssue("api", number)))
    const { client, sprint, place, otherBoard, start, close } = setting
    const other = await otherBoard("Other")
    const s = await start(await sprint("Sprint 1", "2026-11-02", "2026-11-13"))
    await client.readPlan("default")
    expect(activeSprint(client)).toBe(s.id)
    const into = client.place("default", { key: "acme/api#1", toSprint: s.id, target: BOTTOM_END })
    expect(sprintItems(client, s.id)).toEqual(["api#1"])
    if (ends) await close(s, null)
    const t = await sprint("Sprint 2", "2026-11-16", "2026-11-27")
    await place(2, t.id)
    const now = ends ? await start(t) : t
    const named = await client.readPlan(other)
    expect(named.otherSprints).toEqual([
      { id: t.id, board: "default", name: t.name, state: now.state, version: now.version },
    ])
    return { ...setting, s: s.id, t: t.id, into }
  }

  it("shows nowhere a placement on its way into the sprint the page knew active before, as someone closed it, and the server refuses it", async () => {
    const { client, s } = await namedElsewhere(true)

    expect(shownSprints(client)).not.toContain(s)
    expect(activeSprint(client)).not.toBe(s)
    expect(
      planLists(shownPlan(client) ?? { items: [], sprints: [], unlisted: {} }).fresh.map((item) =>
        short(item.key),
      ),
    ).toContain("api#1")
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { code: "sprint_closed" },
    })
  })

  it("still shows and saves a placement on its way into the active sprint when it names another of the board's sprints planned", async () => {
    const { client, s } = await namedElsewhere(false)

    expect(activeSprint(client)).toBe(s)
    expect(sprintItems(client, s)).toEqual(["api#1"])
    expect(await client.step()).toMatchObject(fulfilled)
    const read = await client.fetchPlan("default")
    expect(read.items.filter((item) => item.plan?.sprint === s).map((item) => item.key)).toEqual([
      "acme/api#1",
    ])
  })

  it("still shows and saves a placement on its way into the active sprint when it names another active but was sent before the page knew the sprint started", async () => {
    const setting = await session([1, 2].map((number) => boardIssue("api", number)))
    const { client, sprint, place, otherBoard, start, close } = setting
    const other = await otherBoard("Other")
    const t = await sprint("Sprint 1", "2026-11-02", "2026-11-13")
    await place(2, t.id)
    const active = await start(t)
    const older = await client.fetchPlan(other)
    expect(older.otherSprints).toMatchObject([{ id: t.id, board: "default", state: "active" }])
    await close(active, null)
    const s = await start(await sprint("Sprint 2", "2026-11-09", "2026-11-20"))
    await client.readPlan("default")
    expect(activeSprint(client)).toBe(s.id)
    client.place("default", { key: "acme/api#1", toSprint: s.id, target: BOTTOM_END })
    client.queryClient.setQueryData(planQueryKey("acme", other), older)

    expect(activeSprint(client)).toBe(s.id)
    expect(sprintItems(client, s.id)).toEqual(["api#1"])
    expect(await client.step()).toMatchObject(fulfilled)
    const read = await client.fetchPlan("default")
    expect(read.items.filter((item) => item.plan?.sprint === s.id).map((item) => item.key)).toEqual(
      ["acme/api#1"],
    )
  })
})

describe("a sprint the board's History lists at a newer version than the cached plan", () => {
  /**
   * The default board's planned sprint `s` holds no issue, api#1 and api#2 are New, and the page
   * reads the plan, which lists `s` at version 1. With `startFirst`, the member starts `s` from the
   * plan, offline. Someone moves `s` a week later, to version 2, and the page reads History, which
   * lists it so; no read of the plan lands since, as when its refresh failed.
   */
  const redatedInHistory = async (startFirst: boolean) => {
    const setting = await session([1, 2].map((number) => boardIssue("api", number)))
    const { client, ok, sprint } = setting
    const planned = await sprint("Sprint 1", "2026-11-09", "2026-11-20")
    await client.readPlan("default")
    const started = startFirst ? client.changeSprint("default", planned.id, "SprintStart") : null
    const { sprint: moved } = await ok<{ sprint: Sprint }>("/api/sprints/update", {
      org: "acme",
      sprint: planned.id,
      version: planned.version,
      name: planned.name,
      startsOn: "2026-11-16",
      endsOn: "2026-11-27",
    })
    expect(moved.version).toBe(planned.version + 1)
    const history = await client.readHistory("default")
    expect(history.sprints).toMatchObject([{ id: planned.id, version: moved.version }])
    return { ...setting, s: planned.id, moved, started }
  }

  /** The sprint `id` as the default plan shows it. */
  const shownSprint = (client: OrgClient, id: number) =>
    shownPlan(client)?.sprints.find((each) => each.id === id)

  it("shows the sprint as History has it, and starts it at that version, which the server saves", async () => {
    const { client, s, moved } = await redatedInHistory(false)

    expect(shownSprint(client, s)).toMatchObject({
      version: moved.version,
      startsOn: "2026-11-16",
      endsOn: "2026-11-27",
    })
    client.changeSprint("default", s, "SprintStart")
    expect(shownSprint(client, s)).toMatchObject({ state: "active", startsOn: "2026-11-16" })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(shownSprint(client, s)).toMatchObject({ state: "active", startsOn: "2026-11-16" })
    expect(client.sent.map(({ path, body }) => [path, body])).toEqual([
      ["/api/sprints/start", expect.objectContaining({ sprint: s, version: moved.version })],
    ])
  })

  it("shows nowhere a start on its way at the version the plan listed, and does not send it, as the server would refuse it", async () => {
    const { client, s } = await redatedInHistory(true)

    expect(activeSprint(client)).toBeNull()
    expect(shownSprint(client, s)).toMatchObject({ state: "planned", startsOn: "2026-11-16" })
    const ended = await client.step()
    expect(ended).toMatchObject({ status: "rejected" })
    expect(ended.status === "rejected" && ended.reason).toBeInstanceOf(SprintVersionPassed)
    expect(client.sent).toEqual([])
    expect(activeSprint(client)).toBeNull()
  })
})

describe("a sprint another board's plan names active while the cached plan lists it planned", () => {
  /**
   * The default board and the board Other read api. The default board's planned sprint `t` holds
   * api#1, and its backlog api#2 and api#3, in that order. The page reads the default plan, which
   * lists `t` planned at version 1; with `page`, as the Plan page does, which reads itself again
   * when the page should. Someone starts `t`, to version 2, and the page reads Other's plan, which
   * names `t` active among its other sprints; no read of the default board or its plan lands since.
   */
  const startedElsewhere = async (page = false) => {
    const setting = await session([1, 2, 3].map((number) => boardIssue("api", number)))
    const { client, sprint, place, otherBoard, start } = setting
    const other = await otherBoard("Other")
    const t = await sprint("Sprint 1", "2026-11-09", "2026-11-20")
    await place(1, t.id)
    await place(2, null)
    await place(3, null)
    if (page) {
      await client.open({ kind: "plan", board: "default" })
      await client.land({ kind: "plan", board: "default" })
    } else await client.readPlan("default")
    expect(shownPlan(client)?.sprints).toMatchObject([{ id: t.id, state: "planned", version: 1 }])
    const started = await start(t)
    expect((await client.readPlan(other)).otherSprints).toMatchObject([
      { id: t.id, board: "default", state: "active" },
    ])
    return { ...setting, t: t.id, started }
  }

  it("shows it active, and nowhere a deletion at the version the plan listed, which is not sent, as the server would refuse it, so no issue of it shows in the backlog to drop beside", async () => {
    const { client, t } = await startedElsewhere()

    expect(activeSprint(client)).toBe(t)
    expect(client.sprintWait(t)).toBe("reading")
    // As from the confirmation the member opened before the page learned that `t` started.
    client.changeSprint("default", t, "SprintDelete")
    expect(shownSprints(client)).toEqual([t])
    expect(sprintItems(client, t)).toEqual(["api#1"])
    expect(backlog(client)).toEqual(["api#2", "api#3"])
    const ended = await client.step()
    expect(ended).toMatchObject({ status: "rejected" })
    expect(ended.status === "rejected" && ended.reason).toBeInstanceOf(SprintVersionPassed)
    expect(client.sent).toEqual([])
    expect(sprintItems(client, t)).toEqual(["api#1"])
    expect(backlog(client)).toEqual(["api#2", "api#3"])
  })

  it("still sends a placement into it beside the issue it holds, and it lands where the server puts it", async () => {
    const { client, t } = await startedElsewhere()

    client.place("default", {
      key: "acme/api#3",
      toSprint: t,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: null },
    })
    expect(sprintItems(client, t)).toEqual(["api#1", "api#3"])
    expect(await client.step()).toMatchObject(fulfilled)
    const read = await client.fetchPlan("default")
    expect(planLists(read).active?.items.map((item) => short(item.key))).toEqual(["api#1", "api#3"])
  })

  it("reads the plan again for the sprint as the server has it, then shows and saves a deletion at that version, and a drop beside an issue it returned lands where the server puts it", async () => {
    const { client, t, started } = await startedElsewhere(true)

    expect(client.reading()).toContainEqual({ kind: "plan", board: "default" })
    await client.land({ kind: "plan", board: "default" })
    expect(shownPlan(client)?.sprints).toMatchObject([
      { id: t, state: "active", version: started.version },
    ])
    client.changeSprint("default", t, "SprintDelete")
    expect(backlog(client)).toEqual(["api#1", "api#2", "api#3"])
    client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#2" },
    })
    expect(backlog(client)).toEqual(["api#1", "api#3", "api#2"])
    expect(await client.settle()).toMatchObject([fulfilled, fulfilled])
    const read = await client.fetchPlan("default")
    expect(planLists(read).backlog.map((item) => short(item.key))).toEqual([
      "api#1",
      "api#3",
      "api#2",
    ])
  })
})

describe("a board read sent before a plan read that lists the sprint the board read shows active planned", () => {
  const LANDINGS = ["the plan's first", "the board's first"] as const

  /**
   * The default board's sprint `s` is active and `t` planned, and api#1 is New. The page sends a
   * read of the board, whose listing of api waits; then it reads the plan, which lists `s` active
   * and `t` planned. Someone closes `s` into the backlog and starts `t`, and the board's read goes
   * on, reading its active sprint after, so it shows `t` active. The page knew neither sprint
   * before; the two reads land as `landing` says.
   */
  const crossed = async (landing: (typeof LANDINGS)[number]) => {
    const setting = await session([boardIssue("api", 1)])
    const { client, sprint, start, close, holdListing } = setting
    const s = await start(await sprint("Sprint 1", "2026-11-02", "2026-11-13"))
    const t = await sprint("Sprint 2", "2026-11-16", "2026-11-27")
    const held = holdListing()
    const boardRead = client.fetchBoard("default")
    await held.reached
    const plan = await client.fetchPlan("default")
    expect(plan.sprints).toMatchObject([
      { id: s.id, state: "active" },
      { id: t.id, state: "planned" },
    ])
    await close(s, null)
    await start(t)
    held.release()
    const board = await boardRead
    expect(board.sprint).toMatchObject({ id: t.id, state: "active" })
    const lands = [
      () => client.queryClient.setQueryData(planQueryKey("acme", "default"), plan),
      () => client.queryClient.setQueryData(boardQueryKey("acme", "default"), board),
    ]
    for (const land of landing === "the plan's first" ? lands : lands.reverse()) land()
    return { ...setting, s: s.id, t: t.id }
  }

  it.each(LANDINGS)(
    "takes the sprint the board read shows active, with %s answer landing first, and shows the other ended",
    async (landing) => {
      const { client, t } = await crossed(landing)

      expect(activeSprint(client)).toBe(t)
      expect(shownSprints(client)).toEqual([t])
      expect(client.views().boards.get("default")?.sprint?.id).toBe(t)
    },
  )

  it.each(LANDINGS)(
    "sends a placement into the sprint the board read shows active, with %s answer landing first, and it lands where the server puts it",
    async (landing) => {
      const { client, t } = await crossed(landing)

      client.place("default", { key: "acme/api#1", toSprint: t, target: BOTTOM_END })
      expect(sprintItems(client, t)).toEqual(["api#1"])
      expect(await client.step()).toMatchObject(fulfilled)
      const read = await client.fetchPlan("default")
      expect(planLists(read).active?.items.map((item) => short(item.key))).toEqual(["api#1"])
    },
  )
})

describe("a deletion whose answer was lost, at the version the cached plan lists its sprint planned", () => {
  /**
   * The default board and the board Other read api. Other's planned sprint `t` holds api#1, the
   * backlog holds api#3, and api#2 and api#4 are New. The page reads the default board, its plan,
   * and Other's plan, which lists `t` planned at version 1. Someone starts `t`; the member deletes
   * it from Other's plan at version 1 while Forgejo is down, so the worker answers 502 and the
   * reads after it fail. The default plan's read then names `t` active among its other sprints, so
   * the deletion can never apply, and no read of Other's plan lands since. Offline, on the default
   * board, api#1 goes to the top of Todo; then, on the plan, api#2 goes to the bottom of the
   * backlog, and api#4 between api#3 and it.
   */
  const lostDeletion = async () => {
    const setting = await session([1, 2, 3, 4].map((number) => boardIssue("api", number)))
    const { client, sprint, place, otherBoard, start, seed, forgejoDown } = setting
    const other = await otherBoard("Other")
    const t = await sprint("Sprint 1", "2026-11-09", "2026-11-20", other)
    await seed(3, "a1")
    await place(1, t.id, other)
    await client.readBoard("default")
    await client.readPlan("default")
    await client.readPlan(other)
    await start(t)
    client.changeSprint(other, t.id, "SprintDelete")
    forgejoDown(true)
    expect(await client.step()).toMatchObject({ status: "rejected", reason: { status: 502 } })
    forgejoDown(false)
    expect(client.views().plans.get(other)?.sprints).toMatchObject([
      { id: t.id, state: "planned", version: 1 },
    ])
    expect((await client.readPlan("default")).otherSprints).toMatchObject([
      { id: t.id, board: other, state: "active" },
    ])
    const reorder = client.move("default", {
      key: "acme/api#1",
      toColumn: "todo",
      target: { _tag: "End", end: "top" },
    })
    client.place("default", { key: "acme/api#2", toSprint: null, target: BOTTOM_END })
    client.place("default", {
      key: "acme/api#4",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#3", beforeKey: "acme/api#2" },
    })
    expect(backlog(client)).toEqual(["api#3", "api#4", "api#2"])
    return { ...setting, reorder }
  }

  it("no longer puts its issues in the backlog for a drop's end, so a drop beside that end is sent once the reorder of one of them failed, and lands where the server puts it", async () => {
    const { client } = await lostDeletion()

    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)
    const fresh = await client.fetchPlan("default")
    expect(planLists(fresh).backlog.map((item) => short(item.key))).toEqual([
      "api#3",
      "api#4",
      "api#2",
    ])
  })
})

describe("a placement refused into a sprint the plan listed planned beside the active one", () => {
  /**
   * The default board's sprint `s` is active, holding api#1, and its sprint `t` is planned; api#2
   * and api#3 are in the backlog. The page reads the plan. Offline, api#2 goes to the bottom of
   * `t`, then api#3 to the bottom of `s`. With `closes`, someone closes `s` into the backlog, then
   * starts `t` and closes it too; otherwise someone deletes `t`. The first placement's turn comes,
   * and the server refuses it; no read lands since.
   */
  const refusedBeside = async (closes: boolean) => {
    const setting = await session([1, 2, 3].map((number) => boardIssue("api", number)))
    const { client, sprint, place, start, close, remove } = setting
    const s = await start(await sprint("Sprint 1", "2026-11-02", "2026-11-13"))
    const t = await sprint("Sprint 2", "2026-11-16", "2026-11-27")
    await place(1, s.id)
    await place(2, null)
    await place(3, null)
    await client.readPlan("default")
    expect(activeSprint(client)).toBe(s.id)
    client.place("default", { key: "acme/api#2", toSprint: t.id, target: BOTTOM_END })
    client.place("default", { key: "acme/api#3", toSprint: s.id, target: BOTTOM_END })
    expect(sprintItems(client, s.id)).toEqual(["api#1", "api#3"])
    if (closes) {
      await close(s, null)
      await close(await start(t), null)
    } else await remove(t)
    const refused = await client.step()
    return { ...setting, s: s.id, t: t.id, refused }
  }

  it("shows nowhere the placement on its way into the active sprint once the other was refused as closed, since it started after the active one ended, and the server refuses it", async () => {
    const { client, s, t, refused } = await refusedBeside(true)

    expect(refused).toMatchObject({ status: "rejected", reason: { code: "sprint_closed" } })
    expect(shownSprints(client)).not.toContain(s)
    expect(shownSprints(client)).not.toContain(t)
    expect(activeSprint(client)).toBeNull()
    expect(backlog(client)).toContain("api#3")
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { code: "sprint_closed" },
    })
  })

  it("still shows and saves the placement into the active sprint once the other was refused as gone, which says nothing of a start", async () => {
    const { client, s, t, refused } = await refusedBeside(false)

    expect(refused).toMatchObject({ status: "rejected", reason: { code: "sprint_not_found" } })
    expect(shownSprints(client)).toEqual([s])
    expect(sprintItems(client, s)).toEqual(["api#1", "api#3"])
    expect(shownSprints(client)).not.toContain(t)
    expect(await client.step()).toMatchObject(fulfilled)
    const read = await client.fetchPlan("default")
    expect(planLists(read).active?.items.map((item) => short(item.key))).toEqual(["api#1", "api#3"])
  })
})

describe("a new issue the server saved while its board had no active sprint", () => {
  /**
   * The default board's sprint `s` is active, holding api#1, and api#2 is in the backlog. The page
   * reads the board and its plan. Offline, the member adds an issue on the board, which joins `s`
   * as the board shows it, then puts api#2 at the bottom of `s`. With `closes`, someone closes `s`
   * into the backlog. The new issue's turn comes; no read lands since.
   */
  const createdAfter = async (closes: boolean) => {
    const setting = await session([1, 2].map((number) => boardIssue("api", number)))
    const { client, sprint, place, start, close } = setting
    const s = await start(await sprint("Sprint 1", "2026-11-02", "2026-11-13"))
    await place(1, s.id)
    await place(2, null)
    await client.readBoard("default")
    await client.readPlan("default")
    client.create("default", { repo: "api", repoId: API, title: "New", column: "todo" })
    client.place("default", { key: "acme/api#2", toSprint: s.id, target: BOTTOM_END })
    expect(sprintItems(client, s.id)).toContain("api#2")
    if (closes) await close(s, null)
    const created = await client.step()
    return { ...setting, s: s.id, created }
  }

  it("shows nowhere the placement on its way into the sprint once the answer says the board had none active, as someone closed it, and the server refuses it", async () => {
    const { client, s, created } = await createdAfter(true)

    expect(created).toMatchObject({
      status: "fulfilled",
      value: { orderSaved: true, planSaved: false, activeSprint: null },
    })
    expect(shownSprints(client)).not.toContain(s)
    expect(activeSprint(client)).toBeNull()
    expect(backlog(client)).toContain("api#2")
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { code: "sprint_closed" },
    })
  })

  it("still shows and saves the placement into the sprint when the answer names it active", async () => {
    const { client, s, created } = await createdAfter(false)

    expect(created).toMatchObject({
      status: "fulfilled",
      value: { orderSaved: true, planSaved: true, activeSprint: { id: s } },
    })
    expect(activeSprint(client)).toBe(s)
    expect(sprintItems(client, s)).toContain("api#2")
    expect(await client.step()).toMatchObject(fulfilled)
    const read = await client.fetchPlan("default")
    expect(planLists(read).active?.items.map((item) => short(item.key))).toContain("api#2")
  })
})
