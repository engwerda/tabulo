import { Schema } from "effect"
import { beforeEach, describe, expect, it } from "vitest"
import { heardWrite } from "../src/client/api.ts"
import { orgReads, storeBoardCard } from "../src/client/board/board-sync.ts"
import { boardQueryKey, type ShownCard } from "../src/client/board/board-view.ts"
import { identityOf } from "../src/client/board/projection.ts"
import {
  type CachedPlan,
  planLists,
  planQueryKey,
  sprintIssues,
} from "../src/client/plan/plan-view.ts"
import {
  type Board,
  CardUpdateResult,
  type Plan,
  type PlanResult,
  type SavedBoardResult,
  type Sprint,
} from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { defaultBoardRepos, postJson, signIn, tabulo } from "./harness.ts"
import { orgClient } from "./org-client.ts"
import { clearPlanTables, stay } from "./plan-session.ts"

// What the pages' caches keep of an issue once a card edit's answer names it under the new name
// its repository took as the edit wrote it.

beforeEach(clearPlanTables)

type FakeForgejo = ReturnType<typeof createFakeForgejo>

/** api takes the name service, which service gave up. */
const renameApi = (forgejo: FakeForgejo) => forgejo.renameRepo("acme", "api", "service")

/** api moves to the organization globex, which no board of acme reads. */
const transfer = (forgejo: FakeForgejo) => forgejo.transferRepo("acme", "api", "globex")

/** The Forgejo ids of acme/api, whose issue #7 the member assigns, and of acme/service. */
const API = 11
const SERVICE = 12

/**
 * A member of acme whose default board reads api, with api#7 in its sprint, and whose board Both
 * reads api and service, each read with its plan into the client's caches. Then service takes
 * another name, and `assign` assigns api#7 to the member, then unassigns them, and so on, whose
 * repository Forgejo changes with `change` as each edit writes it: renames it to service unless told
 * otherwise. `reading.fails`
 * makes a gateway fail every read the client sends.
 */
const setUp = async (change: (forgejo: FakeForgejo) => void = renameApi) => {
  let renaming = false
  const forgejo = createFakeForgejo({
    orgs: [
      acme([
        boardRepo("api", { id: API, issues: [boardIssue("api", 7)] }),
        boardRepo("service", { id: SERVICE }),
      ]),
      { ...acme([]), name: "globex", full_name: "Globex" },
    ],
    intercept: (method, path) => {
      if (renaming && `${method} ${path}` === "PATCH /api/v1/repos/acme/api/issues/7") {
        renaming = false
        change(forgejo)
      }
      return undefined
    },
  })
  const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
  const cookie = await signIn(call, forgejo)
  await defaultBoardRepos(call, "acme")(cookie, ["api"])
  const created = await postJson(call, cookie, "/api/boards", {
    org: "acme",
    name: "Both",
    repos: ["api", "service"],
  })
  expect(created.status).toBe(200)
  const both = ((await created.json()) as SavedBoardResult).board.id
  const added = await postJson(call, cookie, "/api/sprints", {
    org: "acme",
    board: "default",
    name: "Sprint 1",
    startsOn: "2026-12-01",
    endsOn: "2026-12-14",
  })
  expect(added.status).toBe(200)
  const { sprint } = (await added.json()) as { sprint: Sprint }
  const placed = await postJson(call, cookie, "/api/plan/place", {
    org: "acme",
    board: "default",
    repo: "api",
    number: 7,
    repoId: API,
    from: [stay(null, 0)],
    toSprint: sprint.id,
    place: { _tag: "End", end: "bottom" },
  })
  expect(placed.status).toBe(200)
  const reading = { fails: false }
  const client = orgClient(
    (path, init) =>
      (init?.method ?? "GET") === "GET" && reading.fails
        ? Promise.resolve(Response.json({ error: "Bad gateway" }, { status: 502 }))
        : call(path, init),
    cookie,
  )
  for (const board of ["default", both]) {
    await client.readBoard(board)
    await client.readPlan(board)
  }
  forgejo.renameRepo("acme", "service", "legacy")
  let assigned = false
  // The page hears the edit's answer as it comes (`heardWrite`).
  const assign = async () => {
    assigned = !assigned
    renaming = true
    const answer = await heardWrite(client.queryClient, "acme", CardUpdateResult, async () => {
      const response = await postJson(call, cookie, "/api/board/assignees", {
        org: "acme",
        repo: "api",
        repoId: API,
        number: 7,
        login: "ada",
        assigned,
      })
      expect(renaming).toBe(false)
      expect(response.status).toBe(200)
      return Schema.decodeUnknownSync(CardUpdateResult)(await response.json())
    })
    return answer.card
  }
  const cached = (board: string) => ({
    board: client.queryClient.getQueryData<Board>(boardQueryKey("acme", board))?.cards,
    plan: client.queryClient.getQueryData<Plan>(planQueryKey("acme", board))?.items,
  })
  /** How many issues the page shows in the default board's sprint, or in `id`, listed or not. */
  const counted = (id = sprint.id) => {
    const shown = client.views().plans.get("default")
    return shown === undefined ? undefined : sprintIssues(planLists(shown), id)
  }
  /** Starts the default board's sprint, and adds a planned one after it, which the plan reads. */
  const startWithNext = async () => {
    const started = await postJson(call, cookie, "/api/sprints/start", {
      org: "acme",
      sprint: sprint.id,
      version: sprint.version,
    })
    expect(started.status).toBe(200)
    const next = await postJson(call, cookie, "/api/sprints", {
      org: "acme",
      board: "default",
      name: "Sprint 2",
      startsOn: "2026-12-15",
      endsOn: "2026-12-28",
    })
    expect(next.status).toBe(200)
    await client.readPlan("default")
    return { active: sprint.id, next: ((await next.json()) as { sprint: Sprint }).sprint.id }
  }
  /** Places api#7, from the sprint `from` after `listChanges` changes of list, in `sprint`. */
  const placeIn = async (from: number, listChanges: number, sprint: number) => {
    const placed = await postJson(call, cookie, "/api/plan/place", {
      org: "acme",
      board: "default",
      repo: "api",
      number: 7,
      repoId: API,
      from: [stay(from, listChanges)],
      toSprint: sprint,
      place: { _tag: "End", end: "bottom" },
    })
    expect(placed.status).toBe(200)
    return ((await placed.json()) as PlanResult).plan
  }
  return { forgejo, client, both, assign, cached, counted, reading, startWithNext, placeIn }
}

type SetUp = Awaited<ReturnType<typeof setUp>>

/** The keys of the cards of issue #7 among `cards`. */
const sevens = (cards: ReadonlyArray<ShownCard> | undefined) =>
  cards?.filter((card) => card.number === 7).map((card) => card.key)

describe("a card edit answered under the name its repository took as it wrote", () => {
  it("shows the issue once, under the new name, on a board and plan that read both names", async () => {
    const { client, both, assign, cached } = await setUp()
    expect(sevens(cached(both).board)).toEqual(["acme/api#7"])

    const card = await assign()
    storeBoardCard(client.queryClient, "acme", { card })

    expect(card).toMatchObject({ key: "acme/service#7", repoId: API })
    const { board, plan } = cached(both)
    expect(sevens(board)).toEqual(["acme/service#7"])
    expect(sevens(plan)).toEqual(["acme/service#7"])
    expect(board?.find((each) => each.number === 7)?.assignees).toEqual([
      expect.objectContaining({ login: "ada" }),
    ])
    const views = client.views()
    expect(sevens(views.boards.get(both)?.cards)).toEqual(["acme/service#7"])
    expect(sevens(views.plans.get(both)?.items)).toEqual(["acme/service#7"])
  })

  it("leaves a board and plan that read only the old name, whose refresh then fails", async () => {
    const { client, assign, cached, reading } = await setUp()
    expect(sevens(cached("default").board)).toEqual(["acme/api#7"])

    storeBoardCard(client.queryClient, "acme", { card: await assign() })
    reading.fails = true
    const refreshed = await (await client.open({ kind: "board", board: "default" })).refetch()

    expect(refreshed.isError).toBe(true)
    const { board, plan } = cached("default")
    expect(sevens(board)).toEqual([])
    expect(sevens(plan)).toEqual([])
    const views = client.views()
    expect(sevens(views.boards.get("default")?.cards)).toEqual([])
    expect(sevens(views.plans.get("default")?.items)).toEqual([])
  })

  it.each([
    ["renamed to a name the plan does not read", renameApi],
    ["transferred to another organization", transfer],
  ])(
    "still counts the issue in its sprint on a plan that lists it no more, its repository %s, while its refresh fails",
    async (_, change) => {
      const { client, assign, cached, counted, reading } = await setUp(change)
      expect(counted()).toBe(1)

      storeBoardCard(client.queryClient, "acme", { card: await assign() })

      expect(sevens(cached("default").plan)).toEqual([])
      expect(counted()).toBe(1)
      reading.fails = true
      const plan = await client.open({ kind: "plan", board: "default" })
      expect((await plan.refetch()).isError).toBe(true)
      expect(counted()).toBe(1)

      // A read of the plan answers its own counts.
      reading.fails = false
      const again = plan.refetch()
      await client.land({ kind: "plan", board: "default" })
      const read = (await again).data as Plan
      expect(client.queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))?.unlisted).toBe(
        read.unlisted,
      )
      expect(counted()).toBe(1)
    },
  )

  it("counts the issue in the sprint a close on its way rolls it over to, once no read lists it", async () => {
    const { client, assign, counted, startWithNext } = await setUp(transfer)
    const { active, next } = await startWithNext()
    // The edit's answer names the issue under the organization its repository moved to.
    storeBoardCard(client.queryClient, "acme", { card: await assign() })
    expect(counted(active)).toBe(1)

    client.changeSprint("default", active, { rollover: next })

    // The close rolls the open issue over, which the plan lists nowhere.
    expect(counted(next)).toBe(1)
  })

  it("keeps the later plan of two answers under another organization that come in the other order", async () => {
    const { forgejo, client, assign, cached, counted, startWithNext, placeIn } =
      await setUp(transfer)
    const { active, next } = await startWithNext()
    // An edit answers while api is globex's, with the plan in the active sprint.
    const older = await assign()
    // api comes back, the issue moves to the next sprint, and an edit answers it there, while api
    // is globex's again.
    forgejo.transferRepo("globex", "api", "acme")
    const moved = await placeIn(active, 1, next)
    const newer = await assign()
    expect(older).toMatchObject({ key: "globex/api#7", plan: { sprint: active } })
    expect(newer).toMatchObject({ key: "globex/api#7", plan: moved })
    expect(moved?.revision).toBeGreaterThan(older.plan?.revision ?? 0)

    storeBoardCard(client.queryClient, "acme", { card: newer })
    storeBoardCard(client.queryClient, "acme", { card: older })

    expect(sevens(cached("default").plan)).toEqual([])
    // The plan belongs to acme, whatever organization has the issue now.
    expect(orgReads(client.queryClient, "acme").known.get(identityOf(newer))).toEqual(moved)
    const plan = client.queryClient.getQueryData<CachedPlan>(planQueryKey("acme", "default"))
    expect(plan?.takenOff?.map((issue) => issue.plan)).toEqual([moved])
    expect(counted(next)).toBe(1)
    expect(counted(active)).toBe(0)
  })

  it("counts the issue once once an answer put it back and a newer read takes it off again", async () => {
    // An edit renames api to service as it writes while `renames.next` says so.
    const renames = { next: true }
    const { forgejo, client, both, assign, cached, counted, reading } = await setUp((forgejo) => {
      if (renames.next) renameApi(forgejo)
    })
    storeBoardCard(client.queryClient, "acme", { card: await assign() })
    renames.next = false
    forgejo.renameRepo("acme", "service", "api")
    storeBoardCard(client.queryClient, "acme", { card: await assign() })
    expect(sevens(cached("default").plan)).toEqual(["acme/api#7"])

    // api takes the name service again, which a read of Both lists the issue under.
    renameApi(forgejo)
    reading.fails = false
    await client.readBoard(both)

    expect(sevens(client.views().plans.get("default")?.items)).toEqual([])
    expect(counted()).toBe(1)
  })

  it.each([
    [
      "an edit's answer under that name",
      async ({ client, assign }: SetUp) =>
        storeBoardCard(client.queryClient, "acme", { card: await assign() }),
    ],
    [
      "a read of another board under that name",
      async ({ client, both, reading }: SetUp) => {
        reading.fails = false
        await client.readBoard(both)
      },
    ],
  ])(
    "counts the issue once in its sprint once its repository takes the old name back, by %s",
    async (_, back) => {
      // An edit renames api to service as it writes while `renames.next` says so.
      const renames = { next: true }
      const set = await setUp((forgejo) => {
        if (renames.next) renameApi(forgejo)
      })
      const { forgejo, client, assign, cached, counted, reading } = set
      storeBoardCard(client.queryClient, "acme", { card: await assign() })
      reading.fails = true
      const plan = await client.open({ kind: "plan", board: "default" })
      expect((await plan.refetch()).isError).toBe(true)
      expect(counted()).toBe(1)

      // api takes its name back, under which the page then has the issue again.
      renames.next = false
      forgejo.renameRepo("acme", "service", "api")
      await back(set)

      expect(sevens(client.views().plans.get("default")?.items)).toEqual(["acme/api#7"])
      expect(counted()).toBe(1)
      // An edit's answer takes it off the plan again, under service, which api takes as it writes.
      renames.next = true
      storeBoardCard(client.queryClient, "acme", { card: await assign() })
      expect(sevens(cached("default").plan)).toEqual([])
      expect(counted()).toBe(1)
    },
  )
})
