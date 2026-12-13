import { Schema } from "effect"
import { beforeEach, describe, expect, it } from "vitest"
import { storeBoardCard } from "../src/client/board/board-sync.ts"
import { boardQueryKey, type ShownCard } from "../src/client/board/board-view.ts"
import {
  planLists,
  planQueryKey,
  type ShownPlan,
  sprintIssues,
} from "../src/client/plan/plan-view.ts"
import {
  type Board,
  CardUpdateResult,
  type Plan,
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

/** The Forgejo ids of acme/api, whose issue #7 the member assigns, and of acme/service. */
const API = 11
const SERVICE = 12

/**
 * A member of acme whose default board reads api, with api#7 in its sprint, and whose board Both
 * reads api and service, each read with its plan into the client's caches. Then service takes
 * another name, and `assign` assigns api#7 to the member, whose repository Forgejo changes with
 * `change` as the edit writes it: renames it to service unless told otherwise. `reading.fails`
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
  const assign = async () => {
    renaming = true
    const response = await postJson(call, cookie, "/api/board/assignees", {
      org: "acme",
      repo: "api",
      repoId: API,
      number: 7,
      login: "ada",
      assigned: true,
    })
    expect(renaming).toBe(false)
    expect(response.status).toBe(200)
    return Schema.decodeUnknownSync(CardUpdateResult)(await response.json()).card
  }
  const cached = (board: string) => ({
    board: client.queryClient.getQueryData<Board>(boardQueryKey("acme", board))?.cards,
    plan: client.queryClient.getQueryData<Plan>(planQueryKey("acme", board))?.items,
  })
  /** How many issues the cached plan of the default board and the page show in its sprint. */
  const counted = () => {
    const plan = (shown: ShownPlan | undefined) =>
      shown === undefined ? undefined : sprintIssues(planLists(shown), sprint.id)
    return {
      cached: plan(client.queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))),
      shown: plan(client.views().plans.get("default")),
    }
  }
  return { client, both, assign, cached, counted, reading }
}

/** The keys of the cards of issue #7 among `cards`. */
const sevens = (cards: ReadonlyArray<ShownCard> | undefined) =>
  cards?.filter((card) => card.number === 7).map((card) => card.key)

describe("a card edit answered under the name its repository took as it wrote", () => {
  it("shows the issue once, under the new name, on a board and plan that read both names", async () => {
    const { client, both, assign, cached } = await setUp()
    expect(sevens(cached(both).board)).toEqual(["acme/api#7"])

    const card = await assign()
    storeBoardCard(client.queryClient, "acme", card)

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

    storeBoardCard(client.queryClient, "acme", await assign())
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
    [
      "transferred to another organization",
      (forgejo: FakeForgejo) => forgejo.transferRepo("acme", "api", "globex"),
    ],
  ])(
    "still counts the issue in its sprint on a plan that lists it no more, its repository %s, while its refresh fails",
    async (_, change) => {
      const { client, assign, cached, counted, reading } = await setUp(change)
      expect(counted()).toEqual({ cached: 1, shown: 1 })

      storeBoardCard(client.queryClient, "acme", await assign())

      expect(sevens(cached("default").plan)).toEqual([])
      expect(counted()).toEqual({ cached: 1, shown: 1 })
      reading.fails = true
      const plan = await client.open({ kind: "plan", board: "default" })
      expect((await plan.refetch()).isError).toBe(true)
      expect(counted()).toEqual({ cached: 1, shown: 1 })

      // A read of the plan answers its own counts.
      reading.fails = false
      const again = plan.refetch()
      await client.land({ kind: "plan", board: "default" })
      const read = (await again).data as Plan
      expect(client.queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))?.unlisted).toBe(
        read.unlisted,
      )
      expect(counted()).toEqual({ cached: 1, shown: 1 })
    },
  )
})
