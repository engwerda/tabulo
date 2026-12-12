import { env } from "cloudflare:workers"
import { generateNKeysBetween } from "fractional-indexing"
import { beforeEach, describe, expect, it } from "vitest"
import type { BoardSprintList, CloseSprintResult, Plan, Sprint } from "../src/shared/api.ts"
import { MAX_SPRINT_HISTORY } from "../src/shared/api.ts"
import type { createFakeForgejo } from "./fake-forgejo.ts"
import { boardIssue } from "./fixtures.ts"
import {
  addSprint,
  clearPlanTables,
  PLAN_REPO_IDS,
  plan,
  planOrg,
  session,
  sprintPlacement,
  stay,
  storedRows,
} from "./plan-session.ts"

beforeEach(clearPlanTables)

type FakeForgejo = ReturnType<typeof createFakeForgejo>
type Post = (path: string, body: unknown, cookie?: string) => Promise<Response>

const sprintRows = async () =>
  (await env.DB.prepare("SELECT * FROM sprints ORDER BY id").all()).results

/** Every row a close could change. */
const everyRow = async () => [await sprintRows(), ...(await storedRows())]

const errorOf = async (response: Response) =>
  ({ status: response.status, ...((await response.json()) as object) }) as {
    status: number
    code?: string
  }

/** Forgejo closes acme's `repo#number` an hour before the fake clock's now. */
const closeInForgejo = (forgejo: FakeForgejo, repo: string, number: number) => {
  const issue = forgejo.issue("acme", repo, number)
  if (issue === undefined) throw new Error(`acme/${repo}#${number} is not in the fake`)
  issue.state = "closed"
  issue.closed_at = "2026-11-07T08:00:00Z"
  issue.updated_at = "2026-11-07T08:00:00Z"
}

const started = async (post: Post, sprint: Sprint) => {
  const response = await post("/api/sprints/start", {
    org: "acme",
    sprint: sprint.id,
    version: sprint.version,
  })
  expect(response.status).toBe(200)
  return ((await response.json()) as { sprint: Sprint }).sprint
}

const close = (post: Post, sprint: Sprint, rollover: number | null, cookie?: string) =>
  post(
    "/api/sprints/close",
    { org: "acme", sprint: sprint.id, version: sprint.version, rollover },
    cookie,
  )

const closed = async (response: Response) => {
  expect(response.status).toBe(200)
  return (await response.json()) as CloseSprintResult
}

const place = async (post: Post, repo: string, number: number, sprint: number) =>
  expect((await post("/api/plan/place", sprintPlacement(repo, number, sprint))).status).toBe(200)

const estimate = async (post: Post, repo: string, number: number, points: number) =>
  expect(
    (
      await post("/api/plan/points", {
        org: "acme",
        repo,
        number,
        repoId: PLAN_REPO_IDS[repo],
        points,
      })
    ).status,
  ).toBe(200)

/**
 * Sprint 1, active, holds the open acme/api#1 and #2 and acme/web#9, which Forgejo then closes
 * with 3 points; Sprint 2 is planned after it.
 */
const activeSprint = async (fixtures: Parameters<typeof session>[0] = {}) => {
  const context = await session(fixtures)
  const { post, forgejo } = context
  const sprint = await addSprint(post, { name: "Sprint 1" })
  const next = await addSprint(post, {
    name: "Sprint 2",
    startsOn: "2026-12-15",
    endsOn: "2026-12-28",
  })
  await place(post, "api", 1, sprint.id)
  await place(post, "api", 2, sprint.id)
  await place(post, "web", 9, sprint.id)
  await estimate(post, "web", 9, 3)
  const active = await started(post, sprint)
  closeInForgejo(forgejo, "web", 9)
  return { ...context, active, next }
}

const itemOf = (answer: Plan, key: string) => answer.items.find((item) => item.key === key)

/** How many plans name `sprint`. */
const plansIn = async (sprint: number) =>
  (
    await env.DB.prepare("SELECT count(*) AS n FROM issue_plans WHERE sprint_id = ?1")
      .bind(sprint)
      .first<{ n: number }>()
  )?.n

const history = async (get: (path: string) => Promise<Response>, board = "default") => {
  const response = await get(`/api/sprints?org=acme&board=${board}`)
  expect(response.status).toBe(200)
  return (await response.json()) as BoardSprintList
}

describe("POST /api/sprints/close", () => {
  it("rolls the open issues over to a planned sprint, keeps the finished ones in its totals, and returns those to the backlog", async () => {
    const { get, post, active, next } = await activeSprint()
    const before = await plan(await get("/api/plan?org=acme"))

    const answer = await closed(await close(post, active, next.id))

    expect(answer.sprint).toEqual({
      ...active,
      state: "closed",
      version: active.version + 1,
      done: { issues: 1, points: 3 },
    })
    expect(answer.rolledOver).toBe(2)
    expect(answer.kept).toBe(1)
    const after = await plan(await get("/api/plan?org=acme"))
    for (const key of ["acme/api#1", "acme/api#2"]) {
      const was = itemOf(before, key)?.plan
      expect(itemOf(after, key)?.plan).toEqual({
        ...was,
        sprint: next.id,
        listChanges: 2,
        revision: (was?.revision ?? 0) + 1,
      })
    }
    expect(itemOf(after, "acme/web#9")).toBeUndefined()
    expect(after.sprints.map((sprint) => sprint.id)).toEqual([next.id])
    expect(await plansIn(active.id)).toBe(0)
    // Each issue it moved, named with its plan as stored now.
    const web = await env.DB.prepare(
      "SELECT rank, sprint_id, list_changes, revision FROM issue_plans WHERE repo_id = ?1 AND number = 9",
    )
      .bind(PLAN_REPO_IDS.web)
      .first()
    expect([...answer.moved].sort((a, b) => a.key.localeCompare(b.key))).toEqual([
      ...["acme/api#1", "acme/api#2"].map((key) => {
        const item = itemOf(after, key)
        return { key, repoId: item?.repoId, number: item?.number, plan: item?.plan }
      }),
      {
        key: "acme/web#9",
        repoId: PLAN_REPO_IDS.web,
        number: 9,
        plan: {
          rank: web?.rank,
          sprint: null,
          points: 3,
          epic: null,
          listChanges: web?.list_changes,
          revision: web?.revision,
        },
      },
    ])
    expect(web).toMatchObject({ sprint_id: null, list_changes: 2 })
  })

  it("returns every issue to the backlog at its rank without a rollover", async () => {
    const { get, post, active } = await activeSprint()
    const before = await plan(await get("/api/plan?org=acme"))

    const answer = await closed(await close(post, active, null))

    expect(answer).toMatchObject({ rolledOver: 2, kept: 1, sprint: { done: { issues: 1 } } })
    const after = await plan(await get("/api/plan?org=acme"))
    for (const key of ["acme/api#1", "acme/api#2"]) {
      expect(itemOf(after, key)?.plan).toMatchObject({
        sprint: null,
        rank: itemOf(before, key)?.plan?.rank,
      })
    }
    expect(await plansIn(active.id)).toBe(0)
  })

  it("rolls over an issue of a repository the closer cannot read and names nothing of it", async () => {
    const { post, cookies, active, next } = await activeSprint()
    // ada places acme/secret#4, which grace cannot read, before grace closes the sprint.
    await place(post, "secret", 4, active.id)
    const row = () =>
      env.DB.prepare("SELECT sprint_id FROM issue_plans WHERE repo_id = ?1 AND number = 4")
        .bind(PLAN_REPO_IDS.secret)
        .first<{ sprint_id: number | null }>()
    expect(await row()).toEqual({ sprint_id: active.id })

    const response = await close(post, active, next.id, cookies.grace)
    const text = await response.text()

    expect(response.status).toBe(200)
    expect(JSON.parse(text)).toMatchObject({ rolledOver: 3, kept: 1 })
    expect(text).not.toContain("secret")
    expect(text).not.toContain(`"repoId":${PLAN_REPO_IDS.secret},`)
    expect(await row()).toEqual({ sprint_id: next.id })
  })

  it("keeps the closed sprint's totals when a finished issue reopens, joins another sprint, and gets new points", async () => {
    const { get, post, forgejo, active, next } = await activeSprint()
    await closed(await close(post, active, next.id))
    const rank = (
      await env.DB.prepare("SELECT rank FROM issue_plans WHERE repo_id = ?1 AND number = 9")
        .bind(PLAN_REPO_IDS.web)
        .first<{ rank: string }>()
    )?.rank
    const issue = forgejo.issue("acme", "web", 9)
    if (issue === undefined) throw new Error("acme/web#9 is not in the fake")
    issue.state = "open"
    issue.closed_at = null

    const reopened = itemOf(await plan(await get("/api/plan?org=acme")), "acme/web#9")
    expect(reopened?.plan).toMatchObject({ sprint: null, rank, points: 3, listChanges: 2 })
    const moved = sprintPlacement("web", 9, next.id, { from: [stay(null, 2)] })
    expect((await post("/api/plan/place", moved)).status).toBe(200)
    await estimate(post, "web", 9, 8)

    const list = await history(get)
    expect(list.closed).toEqual([
      { ...active, state: "closed", version: active.version + 1, done: { issues: 1, points: 3 } },
    ])
    expect(itemOf(await plan(await get("/api/plan?org=acme")), "acme/web#9")?.plan).toMatchObject({
      sprint: next.id,
      points: 8,
    })
  })

  describe("changes nothing", () => {
    it("for a rollover of another board, also when every issue is finished", async () => {
      const { post, forgejo, active } = await activeSprint()
      const team = await post("/api/boards", { org: "acme", name: "Team", repos: ["api"] })
      const board = ((await team.json()) as { board: { id: string } }).board.id
      const other = await addSprint(post, { board: board, name: "Team 1" })
      const rows = await everyRow()

      const refused = await close(post, active, other.id)
      closeInForgejo(forgejo, "api", 1)
      closeInForgejo(forgejo, "api", 2)
      const finished = await close(post, active, other.id)

      expect(await errorOf(refused)).toMatchObject({ status: 409, code: "plan_changed" })
      expect(await errorOf(finished)).toMatchObject({ status: 409, code: "plan_changed" })
      expect(await everyRow()).toEqual(rows)
    })

    it("for a rollover that would hold more than 200 issues", async () => {
      const { post, active, next } = await activeSprint()
      // 199 issues of a repository the board does not read fill the next sprint; the two open
      // issues would take it past 200.
      await env.DB.batch(
        generateNKeysBetween(null, "a0", 199).map((rank, index) =>
          env.DB.prepare(
            `INSERT INTO issue_plans (org, repo_id, number, rank, sprint_id, updated_at, updated_by)
             VALUES ('acme', 999999, ?1, ?2, ?3, 0, 'ada')`,
          ).bind(index + 1, rank, next.id),
        ),
      )
      const rows = await everyRow()

      const refused = await close(post, active, next.id)

      expect(await errorOf(refused)).toMatchObject({ status: 400, code: "sprint_full" })
      expect(await everyRow()).toEqual(rows)
    })

    it("for a stale version, a planned sprint, and the same close sent twice", async () => {
      const { post, active, next } = await activeSprint()
      const rows = await everyRow()

      const stale = await close(post, { ...active, version: active.version - 1 }, null)
      const planned = await close(post, next, null)

      expect(await errorOf(stale)).toMatchObject({ status: 409, code: "plan_changed" })
      expect(await errorOf(planned)).toMatchObject({ status: 409, code: "plan_changed" })
      expect(await everyRow()).toEqual(rows)
      await closed(await close(post, active, next.id))
      const once = await everyRow()
      expect(await errorOf(await close(post, active, next.id))).toMatchObject({
        status: 409,
        code: "plan_changed",
      })
      expect(await everyRow()).toEqual(once)
    })

    it("when a board repository's open listing fails, and the sprint stays active with its issues", async () => {
      const { post, forgejo, active, next } = await activeSprint()
      const rows = await everyRow()
      forgejo.repo("acme", "web").failIssueListing = true

      const refused = await close(post, active, next.id)

      expect(await errorOf(refused)).toMatchObject({ status: 502, code: "close_read_failed" })
      expect(await everyRow()).toEqual(rows)
      expect(await plansIn(active.id)).toBe(3)
    })

    it("when a board repository's open listing needs more than 100 pages, with 503", async () => {
      const { post, forgejo, active, next } = await activeSprint({ maxPageSize: 1 })
      const rows = await everyRow()
      const web = forgejo.repo("acme", "web")
      const repository = web.issues[0]?.repository
      if (repository === undefined) throw new Error("acme/web has no issue")
      for (let number = 1001; number <= 1101; number += 1) {
        web.issues.push(boardIssue("web", number, { repository }))
      }

      const refused = await close(post, active, next.id)

      expect(await errorOf(refused)).toMatchObject({ status: 503, code: "close_read_failed" })
      expect(await everyRow()).toEqual(rows)
      expect(await plansIn(active.id)).toBe(3)
    })
  })
})

describe("GET /api/sprints", () => {
  it(`lists the board's open sprints and its latest ${MAX_SPRINT_HISTORY} closed ones with their totals, latest first day first`, async () => {
    const { get, post } = await session()
    const days = Array.from({ length: MAX_SPRINT_HISTORY + 1 }, (_, index) => {
      const day = String(index + 1).padStart(2, "0")
      return { startsOn: `2026-10-${day}`, endsOn: `2026-10-${day}` }
    })
    // Added latest first, so the list's order is the days' and not the closes'.
    for (const fields of days.toReversed()) {
      const sprint = await addSprint(post, { name: `Sprint ${fields.startsOn}`, ...fields })
      await closed(await close(post, await started(post, sprint), null))
    }
    const open = await addSprint(post, { name: "Next" })

    const list = await history(get)

    expect(list.sprints).toEqual([open])
    expect(list.closed.map((sprint) => sprint.startsOn)).toEqual(
      days
        .map((fields) => fields.startsOn)
        .toReversed()
        .slice(0, MAX_SPRINT_HISTORY),
    )
    expect(list.closed.every((sprint) => sprint.state === "closed")).toBe(true)
    expect(list.closed[0]?.done).toEqual({ issues: 0, points: 0 })
  })

  it("answers board_not_found for an unknown board and 404 for an organization the user cannot see", async () => {
    const { get, cookies } = await session({
      orgs: [{ ...planOrg(), hiddenFrom: ["linus"] }],
    })

    const unknown = await get("/api/sprints?org=acme&board=missing")
    const hidden = await get("/api/sprints?org=acme&board=default", cookies.linus)

    expect(await errorOf(unknown)).toMatchObject({ status: 404, code: "board_not_found" })
    expect(hidden.status).toBe(404)
  })
})

describe("after a close", () => {
  it("starts another sprint of the board and refuses to delete the closed one", async () => {
    const { post, active, next } = await activeSprint()
    const done = await closed(await close(post, active, next.id))

    const start = await post("/api/sprints/start", {
      org: "acme",
      sprint: next.id,
      version: next.version,
    })
    const deleted = await post("/api/sprints/delete", {
      org: "acme",
      sprint: active.id,
      version: done.sprint.version,
    })

    expect(start.status).toBe(200)
    expect(await errorOf(deleted)).toMatchObject({ status: 409, code: "plan_changed" })
    expect(await sprintRows()).toHaveLength(2)
  })

  it("deletes a board whose sprints are all closed, and its closed sprints with it", async () => {
    const { get, post } = await session()
    const team = await post("/api/boards", { org: "acme", name: "Team", repos: ["api"] })
    const board = ((await team.json()) as { board: { id: string; version: number } }).board
    const sprint = await addSprint(post, { board: board.id, name: "Team 1" })
    await place(post, "api", 1, sprint.id)
    await closed(await close(post, await started(post, sprint), null))
    const kept = await addSprint(post, { name: "Default 1" })

    const deleted = await post("/api/boards/delete", {
      org: "acme",
      board: board.id,
      version: board.version,
    })

    expect(deleted.status).toBe(200)
    expect((await sprintRows()).map((row) => row.id)).toEqual([kept.id])
    expect((await get(`/api/sprints?org=acme&board=${board.id}`)).status).toBe(404)
  })
})
