import { beforeEach, describe, expect, it } from "vitest"
import { planLists, planQueryKey, sprintIssues } from "../src/client/plan/plan-view.ts"
import type { Plan, SavedBoardResult, Sprint } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { defaultBoardRepos, postJson, signIn, tabulo } from "./harness.ts"
import { orgClient } from "./org-client.ts"
import { clearPlanTables, stay } from "./plan-session.ts"

// What a plan counts in its sprints once another repository takes the name of one its board reads,
// with no write of the member's between the reads.

beforeEach(clearPlanTables)

/** The Forgejo ids of acme/api, of the other repository, which takes api's name later, and of a third. */
const API = 11
const OTHER = 12
const THIRD = 13

const EMPTY = { items: [], sprints: [], unlisted: {} }

/**
 * A member of acme whose default board reads `repos`, with the repositories `api`, holding
 * `apiIssues`, `other` of id OTHER, holding `otherIssues`, and `more`, and a board Other that reads
 * `otherRepos`. `place` puts an issue in a sprint of the default board.
 */
const setUp = async (setting: {
  readonly other: string
  readonly apiIssues: ReturnType<typeof boardIssue>[]
  readonly otherIssues: ReturnType<typeof boardIssue>[]
  readonly more?: ReadonlyArray<ReturnType<typeof boardRepo>>
  readonly repos: ReadonlyArray<string>
  readonly otherRepos: ReadonlyArray<string>
}) => {
  const forgejo = createFakeForgejo({
    orgs: [
      acme([
        boardRepo("api", { id: API, issues: setting.apiIssues }),
        boardRepo(setting.other, { id: OTHER, issues: setting.otherIssues }),
        ...(setting.more ?? []),
      ]),
    ],
  })
  const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
  const cookie = await signIn(call, forgejo)
  const ok = async <A>(path: string, body: unknown) => {
    const response = await postJson(call, cookie, path, body)
    expect(response.status).toBe(200)
    return (await response.json()) as A
  }
  const defaultRepos = defaultBoardRepos(call, "acme")
  await defaultRepos(cookie, setting.repos)
  const other = (
    await ok<SavedBoardResult>("/api/boards", {
      org: "acme",
      name: "Other",
      repos: setting.otherRepos,
    })
  ).board.id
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
  const place = (repo: string, repoId: number, number: number, toSprint: number) =>
    ok("/api/plan/place", {
      org: "acme",
      board: "default",
      repo,
      number,
      repoId,
      from: [stay(null, 0)],
      toSprint,
      place: { _tag: "End", end: "bottom" },
    })
  const start = (started: Sprint) =>
    ok("/api/sprints/start", { org: "acme", sprint: started.id, version: started.version })
  const client = orgClient(call, cookie)
  /** How many issues the plan of `board` shows in `id`, listed or not; null when it cannot say. */
  const counted = (board: string, id: number) =>
    sprintIssues(planLists(client.views().plans.get(board) ?? EMPTY), id)
  return { forgejo, cookie, ok, client, other, defaultRepos, sprint, place, start, counted }
}

describe("a plan whose sprint holds an issue of a repository its board does not read", () => {
  it("still counts the sprint when its board's repository takes another name it reads, or one gets a new issue", async () => {
    const { forgejo, cookie, client, other, defaultRepos, sprint, place, counted } = await setUp({
      other: "service",
      apiIssues: [boardIssue("api", 7)],
      otherIssues: [],
      more: [boardRepo("legacy", { id: THIRD, issues: [boardIssue("legacy", 5)] })],
      repos: ["api", "service", "legacy"],
      otherRepos: ["service"],
    })
    const planned = await sprint("Sprint 1", "2026-11-02", "2026-11-13")
    await place("api", API, 7, planned.id)
    await place("legacy", THIRD, 5, planned.id)
    await defaultRepos(cookie, ["api", "service"])
    await client.readPlan("default")
    expect(counted("default", planned.id)).toBe(2)
    // service, which the plan's read lists no issue of, gets an issue without a plan.
    forgejo.repo("acme", "service").issues.push(
      boardIssue("service", 9, {
        repository: { id: OTHER, name: "service", owner: "acme", full_name: "acme/service" },
      }),
    )
    await client.readBoard(other)
    expect(sevens(client.views().plans.get("default")?.items)).toEqual([API])
    expect(counted("default", planned.id)).toBe(2)
    // api takes the name service, which the board reads too: the plan's read lists its issue.
    forgejo.renameRepo("acme", "service", "core")
    forgejo.renameRepo("acme", "api", "service")

    await client.readBoard(other)

    const items = client.views().plans.get("default")?.items
    expect(items?.map((item) => [item.key, item.repoId])).toEqual([["acme/service#7", API]])
    expect(counted("default", planned.id)).toBe(2)
  })

  it("cannot count the sprint once that repository takes the name of one its board reads", async () => {
    const { forgejo, cookie, client, other, defaultRepos, sprint, place, counted } = await setUp({
      other: "legacy",
      apiIssues: [boardIssue("api", 1)],
      otherIssues: [boardIssue("legacy", 5)],
      repos: ["api", "legacy"],
      otherRepos: ["api"],
    })
    const planned = await sprint("Sprint 1", "2026-11-02", "2026-11-13")
    await place("legacy", OTHER, 5, planned.id)
    // The default board stops reading legacy, whose issue stays in its sprint.
    await defaultRepos(cookie, ["api"])
    const read = await client.readPlan("default")
    expect(read.unlisted[planned.id]).toBe(1)
    expect(counted("default", planned.id)).toBe(1)
    // api takes another name, and legacy takes api's, which the board Other reads.
    forgejo.renameRepo("acme", "api", "core")
    forgejo.renameRepo("acme", "legacy", "api")

    await client.readBoard(other)

    const items = client.views().plans.get("default")?.items
    expect(items?.map((item) => [item.key, item.repoId])).toContainEqual(["acme/api#5", OTHER])
    // The plan's read counted legacy's issue among those it leaves out, and the page cannot tell
    // that the issue it lists under api now is that one.
    expect(counted("default", planned.id)).toBeNull()
    await client.readPlan("default")
    expect(counted("default", planned.id)).toBe(1)
  })

  it("cannot count the sprint once an answer stores that repository's issue under the name", async () => {
    const { forgejo, cookie, client, other, defaultRepos, sprint, place, counted } = await setUp({
      other: "legacy",
      apiIssues: [boardIssue("api", 1)],
      otherIssues: [boardIssue("legacy", 5)],
      repos: ["api", "legacy"],
      otherRepos: ["api"],
    })
    const planned = await sprint("Sprint 1", "2026-11-02", "2026-11-13")
    await place("legacy", OTHER, 5, planned.id)
    await defaultRepos(cookie, ["api"])
    await client.readPlan("default")
    forgejo.renameRepo("acme", "api", "core")
    forgejo.renameRepo("acme", "legacy", "api")
    await client.readBoard(other)
    client.move(other, {
      key: "acme/api#5",
      toColumn: "Status/In Progress",
      target: { _tag: "End", end: "top" },
    })

    expect(await client.step()).toMatchObject({ status: "fulfilled" })

    // The answer goes on the default plan's read, which now lists api's issues of two repositories.
    const read = client.queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))
    expect(read?.items.map((item) => [item.key, item.repoId])).toEqual(
      expect.arrayContaining([
        ["acme/api#1", API],
        ["acme/api#5", OTHER],
      ]),
    )
    expect(counted("default", planned.id)).toBeNull()
  })

  it("cannot count the sprint once an answer stores that repository's issue under a name the read listed no issue of", async () => {
    const { forgejo, cookie, client, other, defaultRepos, sprint, place, counted } = await setUp({
      other: "legacy",
      apiIssues: [],
      otherIssues: [boardIssue("legacy", 5)],
      repos: ["api", "legacy"],
      otherRepos: ["api"],
    })
    const planned = await sprint("Sprint 1", "2026-11-02", "2026-11-13")
    await place("legacy", OTHER, 5, planned.id)
    await defaultRepos(cookie, ["api"])
    expect((await client.readPlan("default")).items).toEqual([])
    expect(counted("default", planned.id)).toBe(1)
    forgejo.renameRepo("acme", "api", "core")
    forgejo.renameRepo("acme", "legacy", "api")
    await client.readBoard(other)
    client.move(other, {
      key: "acme/api#5",
      toColumn: "Status/In Progress",
      target: { _tag: "End", end: "top" },
    })

    expect(await client.step()).toMatchObject({ status: "fulfilled" })

    // The answer goes on the default plan's read, which lists only it under api, though the read
    // read api's issues of another repository and counted legacy's issue among those it left out.
    const read = client.queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))
    expect(read?.items.map((item) => [item.key, item.repoId])).toEqual([["acme/api#5", OTHER]])
    expect(counted("default", planned.id)).toBeNull()
    await client.readPlan("default")
    expect(counted("default", planned.id)).toBe(1)
  })
})

/** Closes the fake's first issue of `repo` on 6 November. */
const closeFirstIssue = (forgejo: ReturnType<typeof createFakeForgejo>, repo: string) =>
  Object.assign(forgejo.repo("acme", repo).issues[0] ?? {}, {
    state: "closed",
    closed_at: "2026-11-06T08:00:00Z",
    updated_at: "2026-11-06T08:00:00Z",
  })

/**
 * The default board, which reads api, with api's issue #7 in its active sprint, a planned sprint
 * to roll over into, and its plan read, which lists #7 closed when `closedFirst`; then api takes
 * the name service, which the board Other reads, and #7 is closed, which Other's read lists.
 */
const closedUnderService = async (closedFirst = false) => {
  const setting = await setUp({
    other: "service",
    apiIssues: [boardIssue("api", 7)],
    otherIssues: [],
    repos: ["api"],
    otherRepos: ["service"],
  })
  const { forgejo, client, other, sprint, place, start, counted } = setting
  const active = await sprint("Sprint 1", "2026-11-02", "2026-11-13")
  const rollover = await sprint("Sprint 2", "2026-11-16", "2026-11-27")
  await place("api", API, 7, active.id)
  await start(active)
  if (closedFirst) closeFirstIssue(forgejo, "api")
  await client.readPlan("default")
  expect(
    client
      .views()
      .plans.get("default")
      ?.items.map((item) => item.state),
  ).toEqual([closedFirst ? "closed" : "open"])
  expect(counted("default", active.id)).toBe(1)
  forgejo.renameRepo("acme", "service", "legacy")
  forgejo.renameRepo("acme", "api", "service")
  closeFirstIssue(forgejo, "service")
  await client.readBoard(other)
  expect(
    client
      .views()
      .boards.get(other)
      ?.cards.map((card) => [card.key, card.repoId, card.state]),
  ).toEqual([["acme/service#7", API, "closed"]])
  return { ...setting, active, rollover }
}

/** The repository ids of the issues #7 among `cards`. */
const sevens = (cards: ReadonlyArray<{ number: number; repoId: number | null }> | undefined) =>
  cards?.filter((card) => card.number === 7).map((card) => card.repoId)

describe("a close on its way of a sprint whose closed issue's repository its board no longer reads", () => {
  it("rolls the issue over, as the server does, though a read shows it closed", async () => {
    const { client, active, rollover, counted } = await closedUnderService()
    // The default board reads api, which names no repository now.
    expect(sevens(client.views().plans.get("default")?.items)).toEqual([])
    expect(counted("default", active.id)).toBe(1)
    expect(counted("default", rollover.id)).toBe(0)

    client.changeSprint("default", active.id, { rollover: rollover.id })

    expect(counted("default", rollover.id)).toBe(1)
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect((await client.fetchPlan("default")).unlisted[rollover.id]).toBe(1)
  })

  it.each([
    ["open", false],
    ["closed", true],
  ])(
    "rolls the issue over, as the server does, once it shows under no name, the plan's older read listing it %s",
    async (_, closedFirst) => {
      const { forgejo, client, other, active, rollover, counted } =
        await closedUnderService(closedFirst)
      // The first service takes its name back, with an open issue #7 of its own, which Other's plan
      // lists: api's issue shows under no name.
      forgejo.renameRepo("acme", "service", "core")
      forgejo.renameRepo("acme", "legacy", "service")
      forgejo.repo("acme", "service").issues.push(
        boardIssue("service", 7, {
          id: 2007,
          repository: { id: OTHER, name: "service", owner: "acme", full_name: "acme/service" },
        }),
      )
      await client.readPlan(other)
      expect(sevens(client.views().plans.get("default")?.items)).toEqual([])
      expect(sevens(client.views().plans.get(other)?.items)).toEqual([OTHER])
      expect(counted("default", active.id)).toBe(1)
      expect(counted("default", rollover.id)).toBe(0)

      client.changeSprint("default", active.id, { rollover: rollover.id })

      expect(counted("default", rollover.id)).toBe(1)
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      expect((await client.fetchPlan("default")).unlisted[rollover.id]).toBe(1)
    },
  )

  it("finishes the issue, as the server does, once the board reads its repository under its name", async () => {
    const { client, cookie, defaultRepos, active, rollover, counted } = await closedUnderService()
    await defaultRepos(cookie, ["service"])
    await client.readBoard("default")
    expect(sevens(client.views().plans.get("default")?.items)).toEqual([API])

    client.changeSprint("default", active.id, { rollover: rollover.id })

    expect(counted("default", rollover.id)).toBe(0)
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect((await client.fetchPlan("default")).unlisted[rollover.id]).toBe(0)
  })
})

describe("a close on its way beside a drop that kept an issue no read lists under its key any more", () => {
  it("rolls the kept issue over as it is, not as another repository's issue an older read lists under its key", async () => {
    const { forgejo, ok, client, other, sprint, place, start } = await setUp({
      other: "legacy",
      apiIssues: [boardIssue("api", 7)],
      otherIssues: [
        boardIssue("legacy", 7, {
          id: 2007,
          state: "closed",
          closed_at: "2026-11-06T08:00:00Z",
          updated_at: "2026-11-06T08:00:00Z",
        }),
      ],
      more: [boardRepo("web", { id: THIRD, issues: [boardIssue("web", 1)] })],
      repos: ["api", "web"],
      otherRepos: ["api"],
    })
    const active = await sprint("Sprint 1", "2026-11-02", "2026-11-13")
    const rollover = await sprint("Sprint 2", "2026-11-16", "2026-11-27")
    await place("api", API, 7, active.id)
    await start(active)
    await client.readPlan("default")
    // The board Other reads legacy's closed issue #7 while legacy has the name api.
    forgejo.renameRepo("acme", "api", "spare")
    forgejo.renameRepo("acme", "legacy", "api")
    await client.readBoard(other)
    // api has its name back, and the default board lists its open issue #7 in Todo.
    forgejo.renameRepo("acme", "api", "legacy")
    forgejo.renameRepo("acme", "spare", "api")
    const board = await client.readBoard("default")
    client.changeSprint("default", active.id, { rollover: rollover.id })
    // The close shows api's #7 in Sprint 2, and the member drops web#1 below it there.
    client.place("default", {
      key: "acme/web#1",
      toSprint: rollover.id,
      target: { _tag: "Between", afterKey: "acme/api#7", beforeKey: null },
    })
    const inRollover = () =>
      planLists(client.views().plans.get("default") ?? EMPTY)
        .planned.find((list) => list.sprint.id === rollover.id)
        ?.items.map((item) => [item.key, item.repoId])
    expect(inRollover()).toEqual([
      ["acme/api#7", API],
      ["acme/web#1", THIRD],
    ])
    // Someone hides Todo, so the board's next read lists neither issue, and api's #7 shows as the
    // board's read before had it: newer than Other's read, which lists legacy's #7 under its key.
    await ok("/api/boards/update", {
      org: "acme",
      board: "default",
      version: board.board.version,
      name: board.board.name,
      repos: board.board.repos,
      columns: board.board.columns,
      hidden: ["todo"],
      dropUnreadable: false,
    })

    await client.readBoard("default")

    // The close rolls api's open #7 over, and web#1 goes into Sprint 2 below it.
    expect(inRollover()).toEqual([
      ["acme/api#7", API],
      ["acme/web#1", THIRD],
    ])
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    const saved = planLists(await client.fetchPlan("default")).planned.find(
      (list) => list.sprint.id === rollover.id,
    )
    expect(saved?.items.map((item) => [item.key, item.repoId])).toEqual([
      ["acme/api#7", API],
      ["acme/web#1", THIRD],
    ])
  })
})

describe("a plan whose active sprint someone closed, read before by the plan alone", () => {
  /**
   * The default board, which reads api, with api's issue #7 alone in its active sprint and a
   * planned sprint to roll over into, neither leaving out an issue, and its plan read. Then
   * `meanwhile` runs, and someone closes the active sprint into the planned one, which takes api's
   * #7, open, whatever name the board reads it under, or none.
   */
  const closedSincePlanRead = async (
    meanwhile: (setting: Awaited<ReturnType<typeof setUp>>) => Promise<void>,
  ) => {
    const setting = await setUp({
      other: "service",
      apiIssues: [boardIssue("api", 7)],
      otherIssues: [],
      repos: ["api"],
      otherRepos: ["service"],
    })
    const { ok, client, sprint, place, start, counted } = setting
    const active = await sprint("Sprint 1", "2026-11-02", "2026-11-13")
    const rollover = await sprint("Sprint 2", "2026-11-16", "2026-11-27")
    await place("api", API, 7, active.id)
    await start(active)
    const read = await client.readPlan("default")
    expect([read.unlisted[active.id], read.unlisted[rollover.id]]).toEqual([0, 0])
    expect(counted("default", active.id)).toBe(1)
    expect(counted("default", rollover.id)).toBe(0)
    await meanwhile(setting)
    await ok("/api/sprints/close", {
      org: "acme",
      sprint: active.id,
      version: active.version + 1,
      rollover: rollover.id,
    })
    return { ...setting, active, rollover }
  }

  it("counts no issue of the rollover once a newer read of the board shows it ended, though the sprint's only issue shows under no name since another repository took its repository's", async () => {
    const { client, counted, rollover } = await closedSincePlanRead(async ({ forgejo }) => {
      forgejo.renameRepo("acme", "api", "core")
      forgejo.renameRepo("acme", "service", "api")
    })

    // The board's read shows no active sprint, and claims api for service, which has no #7.
    expect((await client.readBoard("default")).sprint).toBeNull()

    expect(sevens(client.views().plans.get("default")?.items)).toEqual([])
    expect(counted("default", rollover.id)).toBeNull()
    expect((await client.fetchPlan("default")).unlisted[rollover.id]).toBe(1)
  })

  it("counts no issue of the rollover once a newer read of the board shows it ended, though an answer took the sprint's only issue off the plan's read", async () => {
    const { client, counted, rollover } = await closedSincePlanRead(
      async ({ forgejo, client, other }) => {
        // api takes the name service, which the board Other reads, and the member moves its #7 there,
        // whose answer takes it off the default plan's read under api.
        forgejo.renameRepo("acme", "service", "legacy")
        forgejo.renameRepo("acme", "api", "service")
        await client.readBoard(other)
        client.move(other, {
          key: "acme/service#7",
          toColumn: "Status/In Progress",
          target: { _tag: "End", end: "top" },
        })
        expect(await client.step()).toMatchObject({ status: "fulfilled" })
        const read = client.queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))
        expect(read?.items).toEqual([])
      },
    )

    expect((await client.readBoard("default")).sprint).toBeNull()

    expect(sevens(client.views().plans.get("default")?.items)).toEqual([])
    expect(counted("default", rollover.id)).toBeNull()
    expect((await client.fetchPlan("default")).unlisted[rollover.id]).toBe(1)
  })
})
