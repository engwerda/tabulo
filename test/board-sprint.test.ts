import { env } from "cloudflare:workers"
import { beforeEach, describe, expect, it } from "vitest"
import type { Board, CreateCardResult, Sprint } from "../src/shared/api.ts"
import type { createFakeForgejo, FakeForgejoFixtures } from "./fake-forgejo.ts"
import {
  addSprint,
  clearPlanTables,
  PLAN_REPO_IDS,
  plan,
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
    // The listings went back to the Done window only, so the sprint shows what they listed.
    expect(read.sprintSince).toBe(read.closedSince)
    expect(keysIn(read, "done")).toEqual(["acme/api#3"])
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
    const items = (await plan(await get("/api/plan?org=acme&board=default"))).items
    const inSprint = items.filter((item) => item.plan?.sprint === sprint.id).map((item) => item.key)
    expect(inSprint).toContain(answer.card.key)
    expect(keysIn(await readBoard(get), "todo")[0]).toBe(answer.card.key)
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
      expect([answer.orderSaved, answer.planSaved]).toEqual([true, false])
      expect(answer.card.plan?.sprint).toBeNull()
    }
    // Each goes first in its column, as one without a sprint does.
    expect(keysIn(await readBoard(get), "todo").slice(0, 3)).toEqual([
      after.card.key,
      meanwhile.card.key,
      before.card.key,
    ])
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

  it("answers planSaved as orderSaved without a sprint", async () => {
    const { post } = await session()
    const answer = await created(await post("/api/board/issues", createRequest()))
    expect([answer.orderSaved, answer.planSaved, answer.card.plan?.sprint]).toEqual([
      true,
      true,
      null,
    ])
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
