import { env } from "cloudflare:workers"
import { beforeEach, describe, expect, it } from "vitest"
import { sprintBar } from "../src/client/board/board-sprint.ts"
import {
  type BoardHold,
  boardQueryKey,
  heldBoard,
  isAnswered,
  isNewIssue,
  matchesFilters,
  NO_HOLD,
  nextHold,
  readFilters,
  type ShownBoard,
  type ShownCard,
  shownThrough,
  unloadedColumns,
} from "../src/client/board/board-view.ts"
import { cardPlan } from "../src/client/board/card-plan.ts"
import { createdDetail, sprintsNow } from "../src/client/board/composer.ts"
import type { Board, BoardCard, BoardSummary, CreateCardResult, Sprint } from "../src/shared/api.ts"
import { coversSprint } from "../src/shared/closed-window.ts"
import { createFakeClock } from "./fake-clock.ts"
import type { createFakeForgejo, FakeForgejoFixtures } from "./fake-forgejo.ts"
import { boardIssue, boardRepo } from "./fixtures.ts"
import { postJson, tabulo } from "./harness.ts"
import { type OrgClient, orgClient } from "./org-client.ts"
import {
  addSprint,
  backlogPlacement,
  clearPlanTables,
  PLAN_REPO_IDS,
  plan,
  planOrg,
  saveDefault,
  session,
  sprintPlacement,
} from "./plan-session.ts"

beforeEach(clearPlanTables)

type FakeForgejo = ReturnType<typeof createFakeForgejo>
type Post = (path: string, body: unknown) => Promise<Response>

// The fake clock reads 2026-11-07T09:00Z, and the Done window is BOARD_DONE_DAYS, 14 days.

const closeAt = (forgejo: FakeForgejo, repo: string, number: number, at: string) => {
  const issue = forgejo.issue("acme", repo, number)
  if (issue === undefined) throw new Error(`acme/${repo}#${number} is not in the fake`)
  issue.state = "closed"
  issue.closed_at = at
  issue.updated_at = at
}

const placeIn = async (post: Post, repo: string, number: number, sprint: number | null) =>
  expect((await post("/api/plan/place", sprintPlacement(repo, number, sprint))).status).toBe(200)

const start = async (post: Post, sprint: Sprint) => {
  const response = await post("/api/sprints/start", {
    org: "acme",
    sprint: sprint.id,
    version: sprint.version,
  })
  expect(response.status).toBe(200)
  return ((await response.json()) as { sprint: Sprint }).sprint
}

const readBoard = async (get: (path: string) => Promise<Response>, board = "default") => {
  const response = await get(`/api/board?org=acme&board=${board}`)
  expect(response.status).toBe(200)
  return (await response.json()) as Board
}

const keysIn = (board: Board, column: string) =>
  board.cards.filter((card) => card.column === column).map((card) => card.key)

/** The `since` of each listing of acme/api's closed issues the fake was asked for. */
const closedListings = (forgejo: FakeForgejo) =>
  forgejo.requests
    .filter(
      (request) =>
        request.path === "/api/v1/repos/acme/api/issues" && request.query.get("state") === "closed",
    )
    .map((request) => request.query.get("since"))

const createRequest = (fields: Record<string, unknown> = {}) => ({
  org: "acme",
  board: "default",
  repo: "api",
  repoId: PLAN_REPO_IDS.api,
  title: "Write the changelog",
  column: "todo",
  ...fields,
})

const created = async (response: Response) => {
  expect(response.status).toBe(200)
  return (await response.json()) as CreateCardResult
}

const createsIssue = (forgejo: FakeForgejo) =>
  forgejo.requests.filter(
    (request) =>
      request.method === "POST" && /^\/api\/v1\/repos\/[^/]+\/[^/]+\/issues$/.test(request.path),
  ).length

describe("GET /api/board and the active sprint", () => {
  it("answers the board's active sprint, or null while it has none", async () => {
    const { get, post } = await session()
    const none = await readBoard(get)
    expect([none.sprint, none.sprintSince]).toEqual([null, null])

    const planned = await addSprint(post, { startsOn: "2026-11-02", endsOn: "2026-11-15" })
    expect((await readBoard(get)).sprint).toBeNull()

    const active = await start(post, planned)
    const read = await readBoard(get)
    expect(read.sprint).toEqual(active)
    // Its first day is within the Done window, which already lists the issues closed since.
    expect(read.sprintSince).toBe("2026-11-02T00:00:00.000Z")
    expect(read.closedSince).toBe("2026-10-24T09:00:00.000Z")
  })

  it("keeps the active sprint's issues closed since its first day in Done, and lists closed issues back to it", async () => {
    const { get, post, forgejo } = await session()
    const sprint = await addSprint(post, { startsOn: "2026-10-18", endsOn: "2026-11-14" })
    await placeIn(post, "api", 1, sprint.id)
    await placeIn(post, "api", 2, null)
    await start(post, sprint)
    closeAt(forgejo, "api", 1, "2026-10-20T10:00:00Z")
    closeAt(forgejo, "api", 2, "2026-10-20T10:00:00Z")

    const read = await readBoard(get)
    expect(keysIn(read, "done")).toEqual(["acme/api#1", "acme/api#3"])
    expect(read.sprintSince).toBe("2026-10-18T00:00:00.000Z")
    expect(closedListings(forgejo).at(-1)).toBe("2026-10-18T00:00:00.000Z")
  })

  it("reads closed issues back 90 days at most, whenever the sprint started", async () => {
    const { get, post, forgejo } = await session()
    const sprint = await addSprint(post, { startsOn: "2026-04-21", endsOn: "2026-12-31" })
    await placeIn(post, "api", 1, sprint.id)
    await start(post, sprint)
    closeAt(forgejo, "api", 1, "2026-08-01T10:00:00Z")
    closeAt(forgejo, "api", 2, "2026-08-20T10:00:00Z")

    const read = await readBoard(get)
    expect(closedListings(forgejo).at(-1)).toBe("2026-08-09T09:00:00.000Z")
    expect(read.sprintSince).toBe("2026-08-09T09:00:00.000Z")
    // Closed before the listings reach back, the sprint's issue is not listed; outside the sprint,
    // an issue closed after that is not in Done either.
    expect(keysIn(read, "done")).toEqual(["acme/api#3"])
    // The read went as far back as a read goes for a sprint, so it lists all the board shows of it.
    expect(read.sprintLimit).toBe("2026-08-09T09:00:00.000Z")
    expect(coversSprint(read)).toBe(true)
  })

  it("reads a Done window of more than 90 days whole, and a sprint's first day at most 90 days back, while the plan keeps 90 days", async () => {
    // The Done window holds 365 days, since 2025-11-07T09:00Z.
    const { get, post, forgejo } = await session({}, { BOARD_DONE_DAYS: "365" })
    closeAt(forgejo, "api", 2, "2026-03-01T10:00:00Z")
    const before = await readBoard(get)
    expect(closedListings(forgejo).at(-1)).toBe("2025-11-07T09:00:00.000Z")
    expect(before.closedSince).toBe("2025-11-07T09:00:00.000Z")
    expect(keysIn(before, "done").sort()).toEqual(["acme/api#2", "acme/api#3"])

    // A sprint that started 200 days back reaches no further than the Done window.
    const sprint = await addSprint(post, { startsOn: "2026-04-21", endsOn: "2026-12-31" })
    await placeIn(post, "api", 1, sprint.id)
    await start(post, sprint)
    closeAt(forgejo, "api", 1, "2026-03-15T10:00:00Z")
    const read = await readBoard(get)
    expect(closedListings(forgejo).at(-1)).toBe("2025-11-07T09:00:00.000Z")
    expect(read.closedSince).toBe("2025-11-07T09:00:00.000Z")
    expect(read.sprintSince).toBe("2026-04-21T00:00:00.000Z")
    expect(keysIn(read, "done").sort()).toEqual(["acme/api#1", "acme/api#2", "acme/api#3"])

    // The plan lists its sprints' closed issues 90 days back at most, as before.
    const planned = await plan(await get("/api/plan?org=acme"))
    expect(planned.closedSince).toBe("2026-08-09T09:00:00.000Z")
  })

  it("answers the sprint as it was when it read the cards' plans, so a card's sprint and the board's agree", async () => {
    let close: (() => Promise<void>) | undefined
    const intercept: FakeForgejoFixtures["intercept"] = async (method, path) => {
      const run = close
      if (method !== "GET" || path !== "/api/v1/repos/acme/web/issues" || run === undefined) {
        return undefined
      }
      close = undefined
      await run()
      return undefined
    }
    const { get, post } = await session({ intercept })
    const sprint = await addSprint(post, { startsOn: "2026-11-02", endsOn: "2026-11-15" })
    await placeIn(post, "api", 1, sprint.id)
    const active = await start(post, sprint)
    close = async () => {
      const closed = await post("/api/sprints/close", {
        org: "acme",
        sprint: active.id,
        version: active.version,
        rollover: null,
      })
      expect(closed.status).toBe(200)
    }

    const read = await readBoard(get)
    expect(close).toBeUndefined()
    expect(read.sprint).toBeNull()
    expect(read.sprintSince).toBeNull()
    expect(read.cards.find((card) => card.key === "acme/api#1")?.plan?.sprint).toBeNull()
  })

  it("shows only the closed issues it listed of a sprint that started while it read", async () => {
    let begin: (() => Promise<void>) | undefined
    const intercept: FakeForgejoFixtures["intercept"] = async (method, path) => {
      const run = begin
      if (method !== "GET" || path !== "/api/v1/repos/acme/web/issues" || run === undefined) {
        return undefined
      }
      begin = undefined
      await run()
      return undefined
    }
    const { get, post, forgejo } = await session({ intercept })
    const sprint = await addSprint(post, { startsOn: "2026-10-18", endsOn: "2026-11-14" })
    await placeIn(post, "api", 1, sprint.id)
    closeAt(forgejo, "api", 1, "2026-10-20T10:00:00Z")
    begin = async () => {
      await start(post, sprint)
    }

    const read = await readBoard(get)
    expect(begin).toBeUndefined()
    expect(read.sprint?.id).toBe(sprint.id)
    // The listings went back to the Done window only, so the sprint shows what they listed, and
    // the read says it did not list all the sprint's finished work.
    expect(read.sprintSince).toBe(read.closedSince)
    expect(keysIn(read, "done")).toEqual(["acme/api#3"])
    expect(coversSprint(read)).toBe(false)
  })

  it("leaves the bar partial and Done unloaded after a read that a start overtook, until a read lists the sprint's finished work", async () => {
    let begin: (() => Promise<void>) | undefined
    const intercept: FakeForgejoFixtures["intercept"] = async (method, path) => {
      const run = begin
      if (method !== "GET" || path !== "/api/v1/repos/acme/web/issues" || run === undefined) {
        return undefined
      }
      begin = undefined
      await run()
      return undefined
    }
    const { post, forgejo, call, cookies } = await session({ intercept })
    const sprint = await addSprint(post, { startsOn: "2026-10-18", endsOn: "2026-11-14" })
    await placeIn(post, "api", 1, sprint.id)
    closeAt(forgejo, "api", 1, "2026-10-20T10:00:00Z")
    begin = async () => {
      await start(post, sprint)
    }
    const client = orgClient(call, cookies.ada)
    const unloaded = () =>
      unloadedColumns(
        shownBoard(client),
        client.queryClient.getQueryData<Board>(boardQueryKey("acme", "default")),
      )

    await client.readBoard("default")
    expect(begin).toBeUndefined()
    expect(shownBoard(client).sprint?.id).toBe(sprint.id)
    expect(barOf(client)).toMatchObject({ complete: false, empty: false })
    expect([...unloaded()]).toEqual([["done", "pending"]])

    await client.readBoard("default")
    expect(barOf(client)).toMatchObject({
      complete: true,
      empty: false,
      progress: "1 of 1 issue done on this board",
    })
    expect(unloaded().size).toBe(0)
  })

  it("leaves Done unloaded while a start on its way needs closed issues the board read did not list", async () => {
    const { post, call, cookies } = await session()
    const sprint = await addSprint(post, { startsOn: "2026-10-18", endsOn: "2026-11-14" })
    const client = orgClient(call, cookies.ada)
    await client.readBoard("default")
    await client.readPlan("default")
    client.changeSprint("default", sprint.id, "SprintStart")
    expect(shownBoard(client).sprint?.id).toBe(sprint.id)
    expect(barOf(client)).toMatchObject({ complete: false, empty: false })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    await client.readBoard("default")
    expect(barOf(client)).toMatchObject({ complete: true, empty: true })
  })
})

describe("the top of Done", () => {
  it("is the first planned card Done shows, a finished issue of the active sprint among them", async () => {
    const { get, post, forgejo } = await session()
    const sprint = await addSprint(post, { startsOn: "2026-10-18", endsOn: "2026-11-14" })
    await placeIn(post, "api", 1, sprint.id)
    await placeIn(post, "api", 2, null)
    await start(post, sprint)
    closeAt(forgejo, "api", 1, "2026-10-20T10:00:00Z")

    const moved = await post("/api/board/move", {
      org: "acme",
      board: "default",
      repo: "api",
      repoId: forgejo.repoId("acme", "api"),
      number: 2,
      fromColumn: "Status/In Progress",
      toColumn: "done",
      place: { _tag: "End", end: "top" },
    })
    expect(moved.status).toBe(200)
    expect(keysIn(await readBoard(get), "done")).toEqual(["acme/api#2", "acme/api#1", "acme/api#3"])
  })
})

describe("POST /api/board/issues with a sprint", () => {
  it("puts the new issue in the sprint, first in its column", async () => {
    const { get, post } = await session()
    const sprint = await addSprint(post)
    await placeIn(post, "api", 1, sprint.id)

    const answer = await created(
      await post("/api/board/issues", createRequest({ sprint: sprint.id })),
    )
    expect([answer.orderSaved, answer.planSaved]).toEqual([true, true])
    expect(answer.card.plan?.sprint).toBe(sprint.id)
    expect(answer.sprintState).toBe("planned")
    const items = (await plan(await get("/api/plan?org=acme&board=default"))).items
    const inSprint = items.filter((item) => item.plan?.sprint === sprint.id).map((item) => item.key)
    expect(inSprint).toContain(answer.card.key)
    expect(keysIn(await readBoard(get), "todo")[0]).toBe(answer.card.key)

    // The answer names the sprint's state as the write that saved the plan read it.
    await start(post, sprint)
    const later = await created(
      await post("/api/board/issues", createRequest({ sprint: sprint.id })),
    )
    expect([later.planSaved, later.sprintState]).toEqual([true, "active"])
  })

  it("puts it in the backlog at the same place when the sprint was deleted, closed, or went while Forgejo created it", async () => {
    let deleteNow: (() => Promise<void>) | undefined
    const intercept: FakeForgejoFixtures["intercept"] = async (method, path) => {
      const run = deleteNow
      if (method !== "POST" || path !== "/api/v1/repos/acme/api/issues" || run === undefined) {
        return undefined
      }
      deleteNow = undefined
      await run()
      return undefined
    }
    const { get, post } = await session({ intercept })
    const deleted = await addSprint(post, { name: "Deleted" })
    const deleting = await post("/api/sprints/delete", {
      org: "acme",
      sprint: deleted.id,
      version: deleted.version,
    })
    expect(deleting.status).toBe(200)
    const before = await created(
      await post("/api/board/issues", createRequest({ sprint: deleted.id })),
    )

    const going = await addSprint(post, { name: "Going" })
    deleteNow = async () => {
      const response = await post("/api/sprints/delete", {
        org: "acme",
        sprint: going.id,
        version: going.version,
      })
      expect(response.status).toBe(200)
    }
    const meanwhile = await created(
      await post("/api/board/issues", createRequest({ title: "Rotate keys", sprint: going.id })),
    )
    expect(deleteNow).toBeUndefined()

    const closing = await addSprint(post, { name: "Closing" })
    const active = await start(post, closing)
    const closed = await post("/api/sprints/close", {
      org: "acme",
      sprint: active.id,
      version: active.version,
      rollover: null,
    })
    expect(closed.status).toBe(200)
    const after = await created(
      await post("/api/board/issues", createRequest({ title: "Tidy up", sprint: closing.id })),
    )

    for (const answer of [before, meanwhile, after]) {
      expect([answer.orderSaved, answer.planSaved, answer.sprintState]).toEqual([true, false, null])
      expect(answer.card.plan?.sprint).toBeNull()
    }
    // Each goes first in its column, as one without a sprint does.
    expect(keysIn(await readBoard(get), "todo").slice(0, 3)).toEqual([
      after.card.key,
      meanwhile.card.key,
      before.card.key,
    ])
  })

  it("keeps a plan someone saved for the new issue while Forgejo created it, and answers that plan", async () => {
    const { get, post, forgejo, cookies } = await session()
    const sprint = await start(post, await addSprint(post))
    let saved: { readonly plan: { readonly rank: string } } | undefined
    // Forgejo creates the issue; before Tabulo hears back, Grace sees it as New on her plan and
    // adds it to the bottom of the backlog.
    const slow = tabulo(
      async (request) => {
        const response = await forgejo.fetch(request)
        const { pathname } = new URL(request.url)
        if (request.method === "POST" && pathname === "/api/v1/repos/acme/api/issues") {
          const { number } = (await response.clone().json()) as { number: number }
          const placed = await post(
            "/api/plan/place",
            backlogPlacement("api", number),
            cookies.grace,
          )
          expect(placed.status).toBe(200)
          saved = (await placed.json()) as typeof saved
        }
        return response
      },
      { clock: createFakeClock().clock },
    )

    const answer = await created(
      await postJson(slow, cookies.ada, "/api/board/issues", createRequest({ sprint: sprint.id })),
    )

    const rank = saved?.plan.rank
    expect(rank).toBeDefined()
    expect(answer).toMatchObject({
      orderSaved: false,
      planSaved: false,
      card: { plan: { sprint: null, rank, listChanges: 0, revision: 1 } },
    })
    const items = (await plan(await get("/api/plan?org=acme&board=default"))).items
    const item = items.find((each) => each.key === answer.card.key)
    expect(item?.plan).toMatchObject({ sprint: null, rank, listChanges: 0, revision: 1 })
  })

  it("answers 400 and creates nothing for a sprint of a board that does not list the repository", async () => {
    const { post, forgejo } = await session()
    const other = await post("/api/boards", { org: "acme", name: "Web", repos: ["web"] })
    expect(other.status).toBe(200)
    const { board } = (await other.json()) as { board: { id: string } }
    const sprint = await addSprint(post, { board: board.id })

    const response = await post("/api/board/issues", createRequest({ sprint: sprint.id }))
    expect(response.status).toBe(400)
    expect(((await response.json()) as { error: string }).error).toBe(
      "Sprint 1 takes only issues of its board's repositories, which leave out api",
    )
    expect(createsIssue(forgejo)).toBe(0)
  })

  it("answers the board's active sprint as the write of the new issue's plan read it, a start while Forgejo created the issue included", async () => {
    let startNow: (() => Promise<void>) | undefined
    const intercept: FakeForgejoFixtures["intercept"] = async (method, path) => {
      const run = startNow
      if (method !== "POST" || path !== "/api/v1/repos/acme/api/issues" || run === undefined) {
        return undefined
      }
      startNow = undefined
      await run()
      return undefined
    }
    const { post } = await session({ intercept })
    const a = await addSprint(post, { name: "A" })
    const before = await created(await post("/api/board/issues", createRequest()))
    expect(before.activeSprint).toBeNull()

    startNow = async () => {
      await start(post, a)
    }
    const answer = await created(await post("/api/board/issues", createRequest()))
    expect(startNow).toBeUndefined()
    expect([answer.planSaved, answer.card.plan?.sprint]).toEqual([true, null])
    expect(answer.activeSprint).toEqual({ id: a.id, name: "A" })
  })

  it("answers planSaved as orderSaved without a sprint", async () => {
    const { post } = await session()
    const answer = await created(await post("/api/board/issues", createRequest()))
    expect([
      answer.orderSaved,
      answer.planSaved,
      answer.card.plan?.sprint,
      answer.sprintState,
    ]).toEqual([true, true, null, null])
  })

  it("keeps the plan in a sprint of another board that lists the repository", async () => {
    const { post } = await session()
    const other = await post("/api/boards", { org: "acme", name: "API", repos: ["api"] })
    const { board } = (await other.json()) as { board: { id: string } }
    const sprint = await addSprint(post, { board: board.id })
    const answer = await created(
      await post("/api/board/issues", createRequest({ sprint: sprint.id })),
    )
    expect([answer.planSaved, answer.card.plan?.sprint]).toEqual([true, sprint.id])
    const row = await env.DB.prepare(
      "SELECT sprint_id FROM issue_plans WHERE org = 'acme' AND repo_id = ?1 AND number = ?2",
    )
      .bind(PLAN_REPO_IDS.api, answer.card.number)
      .first<{ sprint_id: number }>()
    expect(row?.sprint_id).toBe(sprint.id)
  })
})

/**
 * A member's client of acme over a session whose default board has Sprint 1, started on 2026-10-18,
 * holding api#1, which closed on 2026-10-20, before the Done window, and api#2 in the backlog. The
 * client has read the board and its plan.
 */
const clientWithSprint = async () => {
  const context = await session()
  const { post, forgejo, call, cookies } = context
  const planned = await addSprint(post, { startsOn: "2026-10-18", endsOn: "2026-11-14" })
  await placeIn(post, "api", 1, planned.id)
  await placeIn(post, "api", 2, null)
  const sprint = await start(post, planned)
  closeAt(forgejo, "api", 1, "2026-10-20T10:00:00Z")
  const client = orgClient(call, cookies.ada)
  await client.readBoard("default")
  await client.readPlan("default")
  return { ...context, sprint, client }
}

const shownBoard = (client: OrgClient) => {
  const board = client.views().boards.get("default")
  if (board === undefined) throw new Error("the default board is not cached")
  return board
}

/** The cards of `column` on the default board as the client shows it, with each card's sprint. */
const shownIn = (client: OrgClient, column: string) =>
  shownBoard(client)
    .cards.filter((card) => card.column === column)
    .map((card) => [isNewIssue(card.key) ? card.title : card.key, card.plan?.sprint ?? null])

/** The new issue on its way as the default board shows it, with its sprint. */
const newIssueShown = (client: OrgClient) =>
  shownIn(client, "todo").find(([name]) => name === "New")

describe("the board's sprint on the client", () => {
  it("shows the sprint's finished work in Done, as the board read it", async () => {
    const { client, sprint } = await clientWithSprint()
    expect(shownBoard(client).sprint?.id).toBe(sprint.id)
    expect(shownIn(client, "done")).toEqual([
      ["acme/api#1", sprint.id],
      ["acme/api#3", null],
    ])
  })

  it("puts a new issue made while the board shows the sprint in it at once, and sends the sprint", async () => {
    const { client, sprint } = await clientWithSprint()
    const write = client.create("default", { repo: "api", title: "New", column: "todo" })
    expect(write.sprint).toBe(sprint.id)
    expect(newIssueShown(client)).toEqual(["New", sprint.id])
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({ sprint: sprint.id })
    const items = (await client.fetchPlan("default")).items
    expect(items.find((item) => item.title === "New")?.plan?.sprint).toBe(sprint.id)
  })

  it("puts a new issue made while the board shows all issues in the backlog, and sends no sprint", async () => {
    const { client } = await clientWithSprint()
    const write = client.create("default", { repo: "api", title: "New", column: "todo" }, "all")
    expect(write.sprint).toBeNull()
    expect(newIssueShown(client)).toEqual(["New", null])
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).not.toHaveProperty("sprint")
  })

  it("sends the sprint the new issue was made in, though a read shows it closed since, and shows the backlog the server puts it in", async () => {
    const { client, sprint, post } = await clientWithSprint()
    const write = client.create("default", { repo: "api", title: "New", column: "todo" })
    // Someone else closes the sprint before the new issue's turn, which a read shows.
    const closed = await post("/api/sprints/close", {
      org: "acme",
      sprint: sprint.id,
      version: sprint.version,
      rollover: null,
    })
    expect(closed.status).toBe(200)
    await client.readBoard("default")
    expect(shownBoard(client).sprint).toBeNull()
    expect(newIssueShown(client)).toEqual(["New", null])

    const settled = await client.step()
    expect(settled).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({ sprint: sprint.id })
    expect(settled.status === "fulfilled" && settled.value).toMatchObject({
      orderSaved: true,
      planSaved: false,
    })
    expect(write.sprint).toBe(sprint.id)
  })

  it("puts a new issue made before a close on its way where the close moves it", async () => {
    const { client, sprint } = await clientWithSprint()
    client.create("default", { repo: "api", title: "New", column: "todo" })
    client.changeSprint("default", sprint.id, { rollover: null })
    expect(newIssueShown(client)).toEqual(["New", null])
    expect(shownBoard(client).sprint).toBeNull()
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    const items = (await client.fetchPlan("default")).items
    expect(items.find((item) => item.title === "New")?.plan?.sprint).toBeNull()
  })

  it("keeps a new issue in the sprint it was made in when that sprint's start is refused, as the server does, and says it has not started", async () => {
    const { post, call, cookies } = await session()
    const a = await addSprint(post, { name: "A" })
    const b = await addSprint(post, { name: "B" })
    const client = orgClient(call, cookies.ada)
    await client.readBoard("default")
    await client.readPlan("default")
    // Someone else starts B, which the member's pages have not read.
    await start(post, b)
    client.changeSprint("default", a.id, "SprintStart")
    expect(shownBoard(client).sprint?.id).toBe(a.id)
    const write = client.create("default", { repo: "api", title: "New", column: "todo" })
    expect(write.sprint).toBe(a.id)

    expect(await client.step()).toMatchObject({ status: "rejected" })
    expect(shownBoard(client).sprint).toBeNull()
    expect(newIssueShown(client)).toEqual(["New", a.id])
    const listed = client.views().plans.get("default")
    expect(listed?.items.find((item) => item.title === "New")?.plan?.sprint).toBe(a.id)

    const ended = await client.step()
    if (ended.status !== "fulfilled") throw new Error("the new issue was not created")
    const answer = ended.value as CreateCardResult
    expect(answer.card.plan?.sprint).toBe(a.id)
    expect(answer.activeSprint?.id).toBe(b.id)
    // The answer names B active, which the cached plan lists planned, so the board shows B, as the
    // server's does, and the new issue in A only under All issues.
    const views = client.views()
    expect(views.boards.get("default")?.sprint?.id).toBe(b.id)
    expect(
      createdDetail(
        answer,
        write,
        sprintsNow(views.boards.get("default"), views.plans.get("default")),
      ),
    ).toBe("It is in A, which has not started, so the board shows it only under All issues.")
    expect((await client.fetchBoard("default")).sprint?.id).toBe(b.id)
  })

  it("names the sprint a new issue joined without saying it has not started when someone else started it before the member's start was refused", async () => {
    const { post, call, cookies } = await session()
    const a = await addSprint(post, { name: "A" })
    const client = orgClient(call, cookies.ada)
    await client.readPlan("default")
    client.changeSprint("default", a.id, "SprintStart")
    await client.readBoard("default")
    expect(shownBoard(client).sprint?.id).toBe(a.id)
    // Grace starts A before the member's start reaches the server.
    await start(post, a)
    const write = client.create("default", { repo: "api", title: "New", column: "todo" })
    expect(write.sprint).toBe(a.id)

    expect(await client.step()).toMatchObject({ status: "rejected" })
    const ended = await client.step()
    if (ended.status !== "fulfilled") throw new Error("the new issue was not created")
    const answer = ended.value as CreateCardResult
    expect([answer.card.plan?.sprint, answer.sprintState]).toEqual([a.id, "active"])
    // The cached plan still lists A as planned, which the answer says started, so the page shows A
    // active, as the server has it, and the new issue in it on the board.
    const views = client.views()
    expect(views.plans.get("default")?.sprints.find((each) => each.id === a.id)?.state).toBe(
      "active",
    )
    expect(views.boards.get("default")?.sprint?.id).toBe(a.id)
    expect(
      createdDetail(
        answer,
        write,
        sprintsNow(views.boards.get("default"), views.plans.get("default")),
      ),
    ).toBe("New")
    const fresh = await client.fetchBoard("default")
    expect(fresh.sprint?.id).toBe(a.id)
    expect(fresh.cards.find((card) => card.key === answer.card.key)?.plan?.sprint).toBe(a.id)
  })

  it("says a new issue made while the board showed no sprint is in the backlog once a sprint started meanwhile", async () => {
    const { post, call, cookies } = await session()
    const a = await addSprint(post, { name: "A" })
    const client = orgClient(call, cookies.ada)
    await client.readBoard("default")
    await client.readPlan("default")
    const write = client.create("default", { repo: "api", title: "New", column: "todo" })
    expect(write.sprint).toBeNull()
    // Someone else starts A, which the board's next read shows.
    await start(post, a)
    await client.readBoard("default")
    expect(shownBoard(client).sprint?.id).toBe(a.id)

    const ended = await client.step()
    if (ended.status !== "fulfilled") throw new Error("the new issue was not created")
    const answer = ended.value as CreateCardResult
    expect(answer.card.plan?.sprint).toBeNull()
    const views = client.views()
    expect(
      createdDetail(
        answer,
        write,
        sprintsNow(views.boards.get("default"), views.plans.get("default")),
      ),
    ).toBe("It is in the backlog; the board now shows A.")
  })

  it("says a new issue made while the board showed no sprint is in the backlog once a sprint started meanwhile, though the page reads the start only after the answer", async () => {
    const { post, call, cookies } = await session()
    const a = await addSprint(post, { name: "A" })
    const client = orgClient(call, cookies.ada)
    await client.readBoard("default")
    await client.readPlan("default")
    // Someone else starts A before the member sends; the page has not read it since.
    await start(post, a)
    const write = client.create("default", { repo: "api", title: "New", column: "todo" })
    expect(write.sprint).toBeNull()

    const ended = await client.step()
    if (ended.status !== "fulfilled") throw new Error("the new issue was not created")
    const answer = ended.value as CreateCardResult
    expect(answer.card.plan?.sprint).toBeNull()
    // Reads wait while a write is on its way, but the answer names A active, which the cached plan
    // lists planned, so the board shows A, as the server's does.
    const views = client.views()
    expect(views.boards.get("default")?.sprint?.id).toBe(a.id)
    const now = sprintsNow(views.boards.get("default"), views.plans.get("default"))
    expect(createdDetail(answer, write, now)).toBe("It is in the backlog; the board now shows A.")
    // Under All issues the board shows it.
    expect(createdDetail(answer, write, { ...now, all: true })).toBe("New")
    // The read after the write shows A, and the sprint's view no longer shows the new issue.
    const board = await client.readBoard("default")
    expect(board.sprint?.id).toBe(a.id)
    const card = shownBoard(client).cards.find((each) => each.key === answer.card.key)
    expect(card?.plan?.sprint).toBeNull()
    expect(
      card !== undefined &&
        matchesFilters(card, readFilters(new URLSearchParams()), "ada", board.sprint?.id ?? null),
    ).toBe(false)
  })

  it("takes the board's sprint and its finished work before the Done window off once a close or deletion is on its way, and after", async () => {
    for (const end of [{ rollover: null }, "SprintDelete"] as const) {
      await clearPlanTables()
      const { client, sprint } = await clientWithSprint()
      client.changeSprint("default", sprint.id, end)
      expect(shownBoard(client).sprint).toBeNull()
      expect(shownIn(client, "done")).toEqual([["acme/api#3", null]])
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      // The answer's store takes them off the cached read, which the next read agrees with.
      const cached = client.queryClient.getQueryData<Board>(boardQueryKey("acme", "default"))
      expect(cached?.sprint).toBeNull()
      expect(cached && keysIn(cached, "done")).toEqual(["acme/api#3"])
      expect(keysIn(await client.readBoard("default"), "done")).toEqual(["acme/api#3"])
    }
  })

  it("takes a finished issue off Done once a redate on its way starts the sprint after it closed, and after", async () => {
    const { client, sprint } = await clientWithSprint()
    // acme/api#1 closed on October 20, before the Done window, and shows as the sprint's.
    expect(keysIn(shownBoard(client) as Board, "done")).toEqual(["acme/api#1", "acme/api#3"])
    client.changeSprint("default", sprint.id, {
      name: sprint.name,
      startsOn: "2026-10-23",
      endsOn: sprint.endsOn,
    })
    expect(shownBoard(client).sprintSince).toBe("2026-10-23T00:00:00.000Z")
    expect(shownIn(client, "done")).toEqual([["acme/api#3", null]])
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    const cached = client.queryClient.getQueryData<Board>(boardQueryKey("acme", "default"))
    expect(cached && keysIn(cached, "done")).toEqual(["acme/api#3"])
    expect(keysIn(await client.readBoard("default"), "done")).toEqual(["acme/api#3"])
  })

  it("keeps a finished issue of the sprint in Done though another board's read, with a shorter window, leaves it out", async () => {
    const { client, post } = await clientWithSprint()
    const made = await post("/api/boards", { org: "acme", name: "Other", repos: ["api"] })
    expect(made.status).toBe(200)
    const { board: other } = (await made.json()) as { board: { id: string } }
    // Other has no sprint, so its read lists issues closed since the Done window alone.
    const shorter = await client.readBoard(other.id)
    expect(keysIn(shorter, "done")).toEqual(["acme/api#3"])
    expect(shownIn(client, "done")).toEqual([
      ["acme/api#1", shownBoard(client).sprint?.id],
      ["acme/api#3", null],
    ])
    await client.readPlan("default")
    expect(shownIn(client, "done").map(([key]) => key)).toEqual(["acme/api#1", "acme/api#3"])
  })

  it("shows a start on its way as the board's sprint, and stores the answer on the board's read", async () => {
    const { post, call, cookies } = await session()
    const planned = await addSprint(post, { startsOn: "2026-11-02", endsOn: "2026-11-15" })
    await placeIn(post, "api", 1, planned.id)
    const client = orgClient(call, cookies.ada)
    await client.readBoard("default")
    await client.readPlan("default")
    expect(shownBoard(client).sprint).toBeNull()

    client.changeSprint("default", planned.id, "SprintStart")
    expect(shownBoard(client)).toMatchObject({
      sprint: { id: planned.id, state: "active", version: planned.version + 1 },
      sprintSince: "2026-11-02T00:00:00.000Z",
    })
    // A new issue made after it joins it.
    expect(client.create("default", { repo: "api", title: "New", column: "todo" }).sprint).toBe(
      planned.id,
    )
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    const cached = client.queryClient.getQueryData<Board>(boardQueryKey("acme", "default"))
    expect(cached?.sprint).toMatchObject({ id: planned.id, state: "active" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    const items = (await client.fetchPlan("default")).items
    expect(items.find((item) => item.title === "New")?.plan?.sprint).toBe(planned.id)
  })
})

/** The default board's sprint bar as the page shows it, from the shown board and its own read. */
const barOf = (client: OrgClient) => {
  const shown = shownBoard(client)
  if (shown.sprint === null) throw new Error("the default board has no active sprint")
  return sprintBar(
    shown,
    client.queryClient.getQueryData<Board>(boardQueryKey("acme", "default")),
    shown.sprint,
  )
}

/** The board's filters with nothing chosen, judged by the active sprint of `board`. */
const defaultView = (board: ShownBoard) => (card: ShownCard) =>
  matchesFilters(card, readFilters(new URLSearchParams()), "ada", board.sprint?.id ?? null)

/**
 * The default board as the page shows it once the hold is `hold` and the member uses the board
 * or not: the next hold, whether a newer layout waits, the sprint bar while the board has an active
 * sprint, and the columns that may not show every card.
 */
const pageThrough = (client: OrgClient, hold: BoardHold, using: boolean) => {
  const live = shownBoard(client)
  const read = client.queryClient.getQueryData<Board>(boardQueryKey("acme", "default"))
  const activity = { using, writing: false, reading: false }
  const next = nextHold(hold, live, read, activity, defaultView)
  const { board, read: listed } = shownThrough(next, live, read)
  if (board === undefined) throw new Error("the default board is not cached")
  return {
    hold: next,
    waiting: board !== live,
    bar: board.sprint === null ? undefined : sprintBar(board, listed, board.sprint),
    unloaded: [...unloadedColumns(board, listed)],
  }
}

describe("the board's sprint bar", () => {
  it("says the sprint has no issues only when the board read every repository and column", async () => {
    const { post, forgejo, call, cookies, readNow } = await session()
    await saveDefault(post, ["api", "web"], ["Status/Review"])
    const planned = await addSprint(post, { startsOn: "2026-11-02", endsOn: "2026-11-15" })
    await placeIn(post, "web", 9, planned.id)
    const sprint = await start(post, planned)
    const client = orgClient(call, cookies.ada)

    forgejo.repo("acme", "web").failIssueListing = true
    await client.readBoard("default")
    expect(barOf(client)).toEqual({
      share: null,
      progress: "Progress unknown: some repositories did not load",
      complete: false,
      empty: false,
    })

    forgejo.repo("acme", "web").failIssueListing = false
    await client.readBoard("default")
    expect(barOf(client)).toMatchObject({
      complete: true,
      empty: true,
      progress: "0 of 0 issues done on this board",
    })

    client.saveSettings("default", { hidden: [] })
    expect(barOf(client)).toEqual({
      share: null,
      progress: "Progress unknown: some cards have not loaded yet",
      complete: false,
      empty: false,
    })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    await client.readBoard("default")
    expect(barOf(client)).toMatchObject({
      complete: true,
      empty: false,
      progress: "0 of 1 issue done on this board",
    })

    const from = await readNow("web", 9, sprint.id)
    expect((await post("/api/plan/place", sprintPlacement("web", 9, null, { from }))).status).toBe(
      200,
    )
    await client.readBoard("default")
    expect(barOf(client)).toMatchObject({ complete: true, empty: true })
  })

  it("counts points once a card has some, and says how many cards have no estimate, on the board or among the cards that loaded", async () => {
    const { post, forgejo, call, cookies } = await session()
    const planned = await addSprint(post, { startsOn: "2026-11-02", endsOn: "2026-11-15" })
    await placeIn(post, "api", 1, planned.id)
    await placeIn(post, "api", 2, planned.id)
    await placeIn(post, "web", 9, planned.id)
    await start(post, planned)
    const estimate = async (repo: string, number: number, points: number) => {
      const body = { org: "acme", repo, number, repoId: PLAN_REPO_IDS[repo], points }
      expect((await post("/api/plan/points", body)).status).toBe(200)
    }
    const client = orgClient(call, cookies.ada)
    // No card has points, so the bar counts issues and leaves none out.
    await client.readBoard("default")
    expect(barOf(client)).toMatchObject({ share: 0, progress: "0 of 3 issues done on this board" })

    await estimate("api", 1, 3)
    await estimate("web", 9, 5)
    closeAt(forgejo, "api", 1, "2026-11-06T10:00:00Z")
    await client.readBoard("default")
    expect(barOf(client)).toEqual({
      share: 3 / 8,
      progress: "3 of 8 points done on this board, 1 issue not estimated",
      complete: true,
      empty: false,
    })

    forgejo.repo("acme", "web").failIssueListing = true
    await client.readBoard("default")
    expect(barOf(client)).toMatchObject({
      share: 1,
      progress: "3 of 3 points done among the cards that loaded, 1 issue not estimated",
    })

    forgejo.repo("acme", "web").failIssueListing = false
    await estimate("api", 2, 2)
    await client.readBoard("default")
    expect(barOf(client)).toMatchObject({ progress: "3 of 10 points done on this board" })
  })

  it("counts the sprint's cards that loaded while a repository failed, and says so", async () => {
    const { post, forgejo, call, cookies } = await session()
    const planned = await addSprint(post, { startsOn: "2026-11-02", endsOn: "2026-11-15" })
    await placeIn(post, "api", 1, planned.id)
    await placeIn(post, "web", 9, planned.id)
    await start(post, planned)
    const client = orgClient(call, cookies.ada)
    forgejo.repo("acme", "web").failIssueListing = true
    await client.readBoard("default")
    expect(barOf(client)).toEqual({
      share: 0,
      progress: "0 of 1 issue done among the cards that loaded",
      complete: false,
      empty: false,
    })
  })

  it("judges the columns and the bar by the board as shown, a failure of a newer plan read included, in either order", async () => {
    const { post, forgejo, call, cookies, readNow } = await session()
    const planned = await addSprint(post, { startsOn: "2026-11-02", endsOn: "2026-11-15" })
    await placeIn(post, "api", 1, planned.id)
    const sprint = await start(post, planned)
    const client = orgClient(call, cookies.ada)
    const unloaded = () =>
      unloadedColumns(
        shownBoard(client),
        client.queryClient.getQueryData<Board>(boardQueryKey("acme", "default")),
      )
    // The board read lists api, and the plan read after it fails api.
    await client.readBoard("default")
    const every = shownBoard(client).columns.map((column) => column.key)
    expect(barOf(client)).toMatchObject({ complete: true, empty: false })
    forgejo.repo("acme", "api").failIssueListing = true
    await client.readPlan("default")
    expect(shownBoard(client).failedRepos.map((failure) => failure.repo)).toEqual(["api"])
    expect(barOf(client)).toMatchObject({ complete: false, empty: false })
    expect([...unloaded()]).toEqual(every.map((key) => [key, "failed"]))

    // The board read fails api, and the plan read after it lists api.
    await client.readBoard("default")
    forgejo.repo("acme", "api").failIssueListing = false
    await client.readPlan("default")
    expect(shownBoard(client).failedRepos).toEqual([])
    expect(barOf(client)).toMatchObject({ complete: false, empty: false })
    expect([...unloaded()]).toEqual(every.map((key) => [key, "failed"]))

    // Once both read every repository, an empty sprint is empty.
    const from = await readNow("api", 1, sprint.id)
    expect((await post("/api/plan/place", sprintPlacement("api", 1, null, { from }))).status).toBe(
      200,
    )
    await client.readBoard("default")
    await client.readPlan("default")
    expect(barOf(client)).toMatchObject({ complete: true, empty: true })
    expect(unloaded().size).toBe(0)
  })
})

describe("the sprint bar of a held board", () => {
  it("stays partial while the read that lists a sprint's finished work waits, after a start overtook the first", async () => {
    let begin: (() => Promise<void>) | undefined
    const intercept: FakeForgejoFixtures["intercept"] = async (method, path) => {
      const run = begin
      if (method !== "GET" || path !== "/api/v1/repos/acme/web/issues" || run === undefined) {
        return undefined
      }
      begin = undefined
      await run()
      return undefined
    }
    const { post, forgejo, call, cookies } = await session({ intercept })
    const sprint = await addSprint(post, { startsOn: "2026-10-18", endsOn: "2026-11-14" })
    await placeIn(post, "api", 1, sprint.id)
    closeAt(forgejo, "api", 1, "2026-10-20T10:00:00Z")
    begin = async () => {
      await start(post, sprint)
    }
    const client = orgClient(call, cookies.ada)
    await client.readBoard("default")
    expect(begin).toBeUndefined()
    const partial = pageThrough(client, NO_HOLD, true)
    const unknown = {
      share: null,
      progress: "Progress unknown: some cards have not loaded yet",
      complete: false,
      empty: false,
    }
    expect(partial).toMatchObject({ waiting: false, bar: unknown, unloaded: [["done", "pending"]] })

    // The next read lists the sprint's finished issue, which waits while the member uses the board.
    await client.readBoard("default")
    const held = pageThrough(client, partial.hold, true)
    expect(held).toMatchObject({ waiting: true, bar: unknown, unloaded: [["done", "pending"]] })

    const released = pageThrough(client, held.hold, false)
    expect(released).toMatchObject({ waiting: false, unloaded: [] })
    expect(released.bar).toEqual({
      share: 1,
      progress: "1 of 1 issue done on this board",
      complete: true,
      empty: false,
    })
  })

  it("stays partial while the read that lists a repository a plan read failed waits", async () => {
    const { post, forgejo, call, cookies } = await session()
    const planned = await addSprint(post, { startsOn: "2026-11-02", endsOn: "2026-11-15" })
    await placeIn(post, "api", 1, planned.id)
    await start(post, planned)
    const client = orgClient(call, cookies.ada)
    await client.readBoard("default")
    const every = shownBoard(client).columns.map((column): [string, string] => [
      column.key,
      "failed",
    ])
    forgejo.repo("acme", "api").failIssueListing = true
    await client.readPlan("default")
    const partial = pageThrough(client, NO_HOLD, true)
    const unknown = {
      share: null,
      progress: "Progress unknown: some repositories did not load",
      complete: false,
      empty: false,
    }
    expect(partial).toMatchObject({ waiting: false, bar: unknown, unloaded: every })

    forgejo.repo("acme", "api").failIssueListing = false
    await client.readBoard("default")
    const held = pageThrough(client, partial.hold, true)
    expect(held).toMatchObject({ waiting: true, bar: unknown, unloaded: every })

    const released = pageThrough(client, held.hold, false)
    expect(released).toMatchObject({ waiting: false, unloaded: [] })
    expect(released.bar).toEqual({
      share: 0,
      progress: "0 of 1 issue done on this board",
      complete: true,
      empty: false,
    })
  })

  it("says some cards could not load while the read that lists them waits, though a newer plan read listed their repository", async () => {
    const { forgejo, call, cookies } = await session()
    const client = orgClient(call, cookies.ada)
    forgejo.repo("acme", "api").failIssueListing = true
    await client.readBoard("default")
    forgejo.repo("acme", "api").failIssueListing = false
    await client.readPlan("default")
    expect(shownBoard(client).failedRepos).toEqual([])
    const partial = pageThrough(client, NO_HOLD, true)
    expect(partial.unloaded).toContainEqual(["done", "failed"])

    // The next read lists acme/api#3, closed yesterday, which waits while the member uses the board.
    await client.readBoard("default")
    const held = pageThrough(client, partial.hold, true)
    expect(held.waiting).toBe(true)
    expect(held.unloaded).toEqual(partial.unloaded)

    const released = pageThrough(client, held.hold, false)
    expect(released).toMatchObject({ waiting: false, unloaded: [] })
  })
})

/** The card panel's plan of `card` on `board`, from the client's reads as the board page has them. */
const panelOf = (
  client: OrgClient,
  board: string,
  card: BoardCard,
  boards: ReadonlyArray<BoardSummary> = [],
) => {
  const views = client.views()
  return cardPlan(views.plans.get(board), card, {
    org: "acme",
    board,
    active: views.boards.get(board)?.sprint ?? null,
    boards,
  })
}

/** The card `key` as the client shows it on `board`. */
const cardOn = (client: OrgClient, board: string, key: string) => {
  const card = client
    .views()
    .boards.get(board)
    ?.cards.find((each) => each.key === key)
  if (card === undefined || !isAnswered(card)) throw new Error(`${board} does not show ${key}`)
  return card
}

describe("the card panel's sprint and estimate", () => {
  /** The board's filters with nothing chosen, judged by the active sprint of `board`. */
  const sprintView = (board: { readonly sprint: Sprint | null }) => (card: ShownCard) =>
    matchesFilters(card, readFilters(new URLSearchParams()), "ada", board.sprint?.id ?? null)

  it("shows and writes from where the plan has the issue now, though a held board shows it elsewhere", async () => {
    const { post, call, cookies } = await session()
    const a = await addSprint(post, { name: "A" })
    const b = await addSprint(post, { name: "B" })
    await placeIn(post, "api", 1, a.id)
    await start(post, a)
    const client = orgClient(call, cookies.ada)
    const was = await client.readBoard("default")
    await client.readPlan("default")
    // Grace moves the issue to B, which the board's next read shows while the member uses it.
    const moved = await post(
      "/api/plan/place",
      sprintPlacement("api", 1, b.id, { from: [{ sprint: a.id, listChanges: 1 }] }),
      cookies.grace,
    )
    expect(moved.status).toBe(200)
    await client.readBoard("default")
    const live = client.views().boards.get("default")
    if (live === undefined) throw new Error("the board is not cached")
    const held = heldBoard(was, live, sprintView)
    const card = held.cards.find((each) => each.key === "acme/api#1")
    if (card === undefined || !isAnswered(card)) throw new Error("the held board lost api#1")
    expect(card.plan?.sprint).toBe(a.id)

    const panel = panelOf(client, "default", card)
    expect(panel).toMatchObject({ listed: true, sprint: { _tag: "Board", id: b.id }, fresh: false })
    expect(panel.issue.plan?.listChanges).toBe(2)
    const write = client.pickSprint("default", "acme/api#1", null, panel.issue)
    // What the panel shows is where the placement leaves from.
    expect(write.from).toEqual([{ sprint: b.id, listChanges: 2 }])
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    const fresh = (await client.fetchPlan("default")).items.find((i) => i.key === "acme/api#1")
    expect(fresh?.plan).toMatchObject({ sprint: null, listChanges: 3 })
  })

  it("shows and writes from the plan's issue under its repository's new name, never another's under the card's", async () => {
    const org = planOrg()
    org.repos.push(boardRepo("next", { issues: [boardIssue("next", 1, { title: "Replacement" })] }))
    const { post, call, cookies, forgejo } = await session({ orgs: [org] })
    const client = orgClient(call, cookies.ada)
    await client.readBoard("default")
    // The held board keeps api#1, which had no plan then.
    const card = cardOn(client, "default", "acme/api#1")
    expect(card.plan).toBeNull()
    const estimate = { org: "acme", repo: "api", number: 1, repoId: PLAN_REPO_IDS.api, points: 5 }
    expect((await post("/api/plan/points", estimate)).status).toBe(200)
    // api becomes core, and another repository takes its name, with an issue #1 of its own.
    forgejo.renameRepo("acme", "api", "core")
    forgejo.renameRepo("acme", "next", "api")
    await client.readPlan("default")

    const panel = panelOf(client, "default", card)
    expect(panel).toMatchObject({ listed: true, points: 5, fresh: false })
    expect(panel.issue).toMatchObject({ key: "acme/core#1", repoId: PLAN_REPO_IDS.api, number: 1 })
  })

  it("shows an issue in another board's sprint as that sprint, never none, and offers no picker", async () => {
    const { post, call, cookies } = await session()
    const created = await post("/api/boards", { org: "acme", name: "API", repos: ["api"] })
    const { board: other } = (await created.json()) as { board: { id: string } }
    const theirs = await addSprint(post, { board: other.id, name: "Their sprint" })
    expect(
      (await post("/api/plan/place", { ...sprintPlacement("api", 2, theirs.id), board: other.id }))
        .status,
    ).toBe(200)
    await start(post, theirs)
    const client = orgClient(call, cookies.ada)
    await client.readBoard("default")
    const key = "acme/api#2"
    const boards = [{ id: other.id, name: "API" }]
    // While the default board's plan is on its way, nothing names the sprint.
    expect(panelOf(client, "default", cardOn(client, "default", key), boards).sprint).toEqual({
      _tag: "Unknown",
    })
    // The plan lists the issue and names its sprint, another board's, with no read of that board.
    await client.readPlan("default")
    const named = panelOf(client, "default", cardOn(client, "default", key), boards)
    expect(named).toMatchObject({
      listed: true,
      sprint: {
        _tag: "Named",
        name: "Their sprint",
        board: { name: "API", plan: `/plan/acme/${other.id}` },
      },
    })
    expect(client.views().boards.has(other.id)).toBe(false)
    // The estimate names no board, so it stays the panel's to set.
    client.estimate("default", key, 5, named.issue)
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    const theirPlan = (await client.fetchPlan(other.id)).items.find((item) => item.key === key)
    expect(theirPlan?.plan).toMatchObject({ sprint: theirs.id, points: 5 })
  })

  it("names another board's sprint as each read of this board's plan answers it, so a rename shows without a visit to that board", async () => {
    const { post, call, cookies } = await session()
    const made = await post("/api/boards", { org: "acme", name: "API", repos: ["api"] })
    const { board: other } = (await made.json()) as { board: { id: string } }
    const initial = await addSprint(post, { board: other.id, name: "Initial" })
    expect(
      (await post("/api/plan/place", { ...sprintPlacement("api", 1, initial.id), board: other.id }))
        .status,
    ).toBe(200)
    const client = orgClient(call, cookies.ada)
    // The member read the other board's plan once, which names the sprint by its old name.
    await client.readPlan(other.id)
    const refresh = async () => {
      await client.readBoard("default")
      await client.readPlan("default")
      return panelOf(client, "default", cardOn(client, "default", "acme/api#1")).sprint
    }
    expect(await refresh()).toMatchObject({ _tag: "Named", name: "Initial" })

    const renamed = await post(
      "/api/sprints/update",
      {
        org: "acme",
        sprint: initial.id,
        version: initial.version,
        name: "Renamed",
        startsOn: initial.startsOn,
        endsOn: initial.endsOn,
      },
      cookies.grace,
    )
    expect(renamed.status).toBe(200)
    expect(await refresh()).toMatchObject({ _tag: "Named", name: "Renamed" })
    // The other board's cached plan still has the old name, which the panel does not use.
    expect(
      client
        .views()
        .plans.get(other.id)
        ?.sprints.find((each) => each.id === initial.id)?.name,
    ).toBe("Initial")
  })

  it("shows this board's new sprint as unavailable, never another board's, until a read of the plan names it", async () => {
    const { post, call, cookies } = await session()
    const client = orgClient(call, cookies.ada)
    await client.readBoard("default")
    await client.readPlan("default")
    // Grace adds Next to this board and puts api#1 in it, which the board's next read shows.
    const next = await addSprint(post, { name: "Next" })
    expect(
      (await post("/api/plan/place", sprintPlacement("api", 1, next.id), cookies.grace)).status,
    ).toBe(200)
    await client.readBoard("default")
    const card = cardOn(client, "default", "acme/api#1")
    expect(card.plan?.sprint).toBe(next.id)
    expect(panelOf(client, "default", card)).toMatchObject({
      listed: true,
      sprint: { _tag: "Unknown" },
      sprints: [],
    })
    await client.readPlan("default")
    expect(panelOf(client, "default", card).sprint).toEqual({ _tag: "Board", id: next.id })
  })

  it("shows a card's sprint as unavailable while the plan that names it is on its way, never none", async () => {
    const { post, call, cookies } = await session()
    const planned = await addSprint(post, { name: "Next" })
    await placeIn(post, "api", 1, planned.id)
    const client = orgClient(call, cookies.ada)
    await client.readBoard("default")
    const card = cardOn(client, "default", "acme/api#1")
    expect(panelOf(client, "default", card)).toMatchObject({
      listed: false,
      sprint: { _tag: "Unknown" },
    })
    await client.readPlan("default")
    expect(panelOf(client, "default", card)).toMatchObject({
      listed: true,
      sprint: { _tag: "Board", id: planned.id },
      sprints: [{ id: planned.id, name: "Next" }],
    })
  })
})

describe("a placement out of another board's sprint", () => {
  it("says the server's refusal of a full sprint, with Retry, and never that the sprint it leaves ended", async () => {
    const { post, call, cookies } = await session()
    const a = await start(post, await addSprint(post, { name: "A" }))
    await placeIn(post, "api", 1, a.id)
    const made = await post("/api/boards", { org: "acme", name: "Other", repos: ["api"] })
    const { board: other } = (await made.json()) as { board: { id: string } }
    const target = await addSprint(post, { board: other.id, name: "Target" })
    // Target holds 200 issues of api, numbered from 1001, which nothing lists.
    await env.DB.batch(
      Array.from({ length: 200 }, (_, index) =>
        env.DB.prepare(
          "INSERT INTO issue_plans (org, repo_id, number, rank, sprint_id, updated_at, updated_by) VALUES ('acme', ?1, ?2, ?3, ?4, 0, 'ada')",
        ).bind(PLAN_REPO_IDS.api, 1001 + index, `z${index}`, target.id),
      ),
    )
    // A session that has read only Other, whose plan lists the issue but not sprint A.
    const client = orgClient(call, cookies.ada)
    await client.readPlan(other.id)
    const write = client.place(other.id, {
      key: "acme/api#1",
      toSprint: target.id,
      target: { _tag: "End", end: "bottom" },
    })
    expect(write.from).toEqual([{ sprint: a.id, listChanges: 1 }])

    const settled = await client.step()
    expect(settled.status === "rejected" && settled.reason).toMatchObject({ code: "sprint_full" })
    const told = client.notice(write)
    expect(told?.detail).toBe(
      "Target is full: a sprint holds at most 200 issues. Move an issue out of Target, then Retry.",
    )
    expect(told?.retry).toMatchObject({ from: [{ sprint: a.id, listChanges: 1 }] })
    expect(client.retry(write)).not.toBeNull()
  })
})
