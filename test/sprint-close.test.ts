import { env } from "cloudflare:workers"
import { generateNKeysBetween } from "fractional-indexing"
import { beforeEach, describe, expect, it } from "vitest"
import {
  closeFinishedNote,
  closePreview,
  closeUnfinishedNote,
  planLists,
  sprintLists,
} from "../src/client/plan/plan-view.ts"
import type { BoardSprintList, CloseSprintResult, Plan, Sprint } from "../src/shared/api.ts"
import { MAX_SPRINT_HISTORY } from "../src/shared/api.ts"
import { PAGE_BUDGET } from "../src/worker/forgejo/client.ts"
import { PLAN_SQL } from "../src/worker/plan-store.ts"
import { createFakeClock } from "./fake-clock.ts"
import type { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { historyRaceD1, tabulo } from "./harness.ts"
import { deferred } from "./org-client.ts"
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

  it("says the plan lists no open issue of a sprint whose only issue the closer cannot read, which rolls over", async () => {
    const { get, post, cookies } = await session()
    const sprint = await addSprint(post, { name: "Current" })
    const next = await addSprint(post, {
      name: "Next",
      startsOn: "2026-12-15",
      endsOn: "2026-12-28",
    })
    // ada places acme/secret#4, which grace cannot read, alone in Current.
    await place(post, "secret", 4, sprint.id)
    const active = await started(post, sprint)
    const graceReads = async () =>
      planLists(await plan(await get("/api/plan?org=acme", cookies.grace)))

    const shown = (await graceReads()).active
    if (shown === null) throw new Error("Current is active")
    const preview = closePreview(shown)
    expect(preview).toEqual({ finished: 0, points: 0, unfinished: 0, unlisted: 1 })
    expect(closeUnfinishedNote(preview, "Next")).toBe("No open issue is listed here.")
    expect(closeFinishedNote(preview)).toBe(
      "No issue listed here is finished. The close counts the issues the plan leaves out as Forgejo has them, so History may show more.",
    )

    const answer = await closed(await close(post, active, next.id, cookies.grace))
    expect(answer).toMatchObject({ rolledOver: 1, kept: 0, moved: [] })
    const after = sprintLists(await graceReads()).find((list) => list.sprint.id === next.id)
    expect(after).toMatchObject({ items: [], unlisted: 1 })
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

describe("a close confirms each issue the open listing leaves out", () => {
  /**
   * A session whose Forgejo answers each request in `intercept` first; `forgejo` is set once the
   * session starts, for an intercept that changes Forgejo's data.
   */
  const intercepted = async (
    intercept: (method: string, path: string) => Response | undefined,
    fixtures: Parameters<typeof session>[0] = {},
  ) => session({ ...fixtures, intercept: (method, path) => intercept(method, path) })

  it("rolls over an open issue that a listing whose pages shifted left out, and credits nothing for it", async () => {
    // Pages of one issue: page 1 lists api#1, then someone closes it, so api#2 moves up to page 1
    // and page 2 comes back empty. Without X-Total-Count nothing shows that the pages shifted, so
    // the listing ends without api#2.
    let armed = false
    let listings = 0
    let forgejo: FakeForgejo | undefined
    const context = await intercepted(
      (method, path) => {
        if (armed && method === "GET" && path === "/api/v1/repos/acme/api/issues") {
          listings += 1
          if (listings === 2 && forgejo !== undefined) closeInForgejo(forgejo, "api", 1)
        }
        return undefined
      },
      { maxPageSize: 1, omitTotalCount: true },
    )
    forgejo = context.forgejo
    const { get, post } = context
    const sprint = await addSprint(post, { name: "Current" })
    const next = await addSprint(post, {
      name: "Next",
      startsOn: "2026-12-15",
      endsOn: "2026-12-28",
    })
    await place(post, "api", 2, sprint.id)
    await estimate(post, "api", 2, 8)
    const active = await started(post, sprint)

    armed = true
    const answer = await closed(await close(post, active, next.id))
    armed = false

    expect(listings).toBe(2)
    expect(answer).toMatchObject({
      rolledOver: 1,
      kept: 0,
      sprint: { done: { issues: 0, points: 0 } },
    })
    const item = itemOf(await plan(await get("/api/plan?org=acme")), "acme/api#2")
    expect(item).toMatchObject({ state: "open", plan: { sprint: next.id, points: 8 } })
    expect(answer.moved).toEqual([
      { key: "acme/api#2", repoId: PLAN_REPO_IDS.api, number: 2, plan: item?.plan },
    ])
    expect((await history(get)).closed[0]?.done).toEqual({ issues: 0, points: 0 })
  })

  it("counts an issue finished when its own read answers it closed", async () => {
    const { forgejo, post, active, next } = await activeSprint()
    const asked = forgejo.requests.length

    const answer = await closed(await close(post, active, next.id))

    const issueReads = forgejo.requests
      .slice(asked)
      .filter(({ path }) => /^\/api\/v1\/repos\/acme\/\w+\/issues\/\d+$/.test(path))
      .map(({ path }) => path)
    expect(issueReads).toEqual(["/api/v1/repos/acme/web/issues/9"])
    expect(answer).toMatchObject({
      rolledOver: 2,
      kept: 1,
      sprint: { done: { issues: 1, points: 3 } },
    })
  })

  it.each([
    ["answers 404", () => new Response(JSON.stringify({ message: "not found" }), { status: 404 })],
    ["answers 403", () => new Response(JSON.stringify({ message: "forbidden" }), { status: 403 })],
    [
      "answers an issue of another repository",
      () =>
        Response.json(
          boardIssue("web", 9, {
            state: "closed",
            closed_at: "2026-11-07T08:00:00Z",
            repository: { id: 777, name: "web", owner: "acme", full_name: "acme/web" },
          }),
        ),
    ],
    [
      "answers a pull request",
      () =>
        Response.json(
          boardIssue("web", 9, {
            state: "closed",
            closed_at: "2026-11-07T08:00:00Z",
            repository: {
              id: PLAN_REPO_IDS.web ?? 0,
              name: "web",
              owner: "acme",
              full_name: "acme/web",
            },
            pull_request: { merged: true, draft: false, html_url: "" },
          }),
        ),
    ],
  ])("rolls over, and does not name, an issue whose read %s", async (_, refusal) => {
    let armed = false
    const context = await intercepted((method, path) =>
      armed && method === "GET" && path === "/api/v1/repos/acme/web/issues/9"
        ? refusal()
        : undefined,
    )
    const { post, forgejo } = context
    const sprint = await addSprint(post, { name: "Sprint 1" })
    const next = await addSprint(post, {
      name: "Sprint 2",
      startsOn: "2026-12-15",
      endsOn: "2026-12-28",
    })
    await place(post, "api", 1, sprint.id)
    await place(post, "web", 9, sprint.id)
    await estimate(post, "web", 9, 3)
    const active = await started(post, sprint)
    closeInForgejo(forgejo, "web", 9)

    armed = true
    const response = await close(post, active, next.id)
    armed = false
    const text = await response.text()

    expect(response.status).toBe(200)
    expect(JSON.parse(text)).toMatchObject({
      rolledOver: 2,
      kept: 0,
      sprint: { done: { issues: 0, points: 0 } },
      moved: [{ key: "acme/api#1" }],
    })
    expect(text).not.toContain("web")
    const row = await env.DB.prepare(
      "SELECT sprint_id FROM issue_plans WHERE repo_id = ?1 AND number = 9",
    )
      .bind(PLAN_REPO_IDS.web)
      .first<{ sprint_id: number | null }>()
    expect(row).toEqual({ sprint_id: next.id })
  })

  it("changes nothing, with 502, when an issue's read fails", async () => {
    let armed = false
    const context = await intercepted((method, path) =>
      armed && method === "GET" && path === "/api/v1/repos/acme/web/issues/9"
        ? new Response(JSON.stringify({ message: "internal error" }), { status: 500 })
        : undefined,
    )
    const { post, forgejo } = context
    const sprint = await addSprint(post, { name: "Sprint 1" })
    await place(post, "web", 9, sprint.id)
    const active = await started(post, sprint)
    closeInForgejo(forgejo, "web", 9)
    const rows = await everyRow()

    armed = true
    const refused = await close(post, active, null)

    expect(await errorOf(refused)).toMatchObject({ status: 502, code: "close_read_failed" })
    expect(await everyRow()).toEqual(rows)
  })

  describe("within the page budget", () => {
    // Pages of one issue. Each of `crowded` repositories lists 99 open issues in 99 pages, and
    // acme/done, whose issues are all closed, lists none in one page, which leaves `left` pages of
    // the budget for the reads of the sprint's issues of acme/done.
    const PER_REPO = 99
    const crowded = Math.floor((PAGE_BUDGET - 1) / PER_REPO)
    const left = PAGE_BUDGET - crowded * PER_REPO - 1
    const DONE = 500

    const crowdedSprint = async (finished: number) => {
      const repos = Array.from({ length: crowded }, (_, index) =>
        boardRepo(`r${index}`, {
          id: 100 + index,
          issues: Array.from({ length: PER_REPO }, (_, number) =>
            boardIssue(`r${index}`, number + 1),
          ),
        }),
      )
      const done = boardRepo("done", {
        id: DONE,
        issues: Array.from({ length: finished }, (_, number) =>
          boardIssue("done", number + 1, {
            state: "closed",
            closed_at: "2026-11-07T08:00:00Z",
            updated_at: "2026-11-07T08:00:00Z",
          }),
        ),
      })
      const context = await session({ orgs: [acme([...repos, done])], maxPageSize: 1 })
      const sprint = await addSprint(context.post, { name: "Sprint 1" })
      await env.DB.batch(
        generateNKeysBetween(null, null, finished).map((rank, index) =>
          env.DB.prepare(
            `INSERT INTO issue_plans (org, repo_id, number, rank, sprint_id, list_changes, updated_at, updated_by)
             VALUES ('acme', ?1, ?2, ?3, ?4, 1, 0, 'ada')`,
          ).bind(DONE, index + 1, rank, sprint.id),
        ),
      )
      return { ...context, active: await started(context.post, sprint) }
    }

    /** The reads of a close that take a page: the listings' pages and the issue reads. */
    const pageReads = (forgejo: FakeForgejo, from: number) =>
      forgejo.requests
        .slice(from)
        .filter(({ path }) => /^\/api\/v1\/repos\/acme\/\w+\/issues(\/\d+)?$/.test(path)).length

    it("reads every issue it confirms when the listings leave room for them", async () => {
      const { forgejo, post, active } = await crowdedSprint(left)
      const asked = forgejo.requests.length

      const answer = await closed(await close(post, active, null))

      expect(answer).toMatchObject({ rolledOver: 0, kept: left })
      expect(pageReads(forgejo, asked)).toBe(PAGE_BUDGET)
    })

    it("changes nothing, with 503, when the issues to confirm pass what the listings leave", async () => {
      const { forgejo, post, active } = await crowdedSprint(left + 1)
      const rows = await everyRow()
      const asked = forgejo.requests.length

      const refused = await close(post, active, null)

      expect(await errorOf(refused)).toMatchObject({ status: 503, code: "close_read_failed" })
      expect(await everyRow()).toEqual(rows)
      expect(pageReads(forgejo, asked)).toBe(PAGE_BUDGET - left)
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

  it("never lists a sprint as open and closed when someone's close is saved while it reads them", async () => {
    const { forgejo, cookies, post, active, next } = await activeSprint()
    // A D1 that holds the read of the closed sprints, alone or in a batch, until the close is saved.
    const reading = deferred()
    const saved = deferred()
    const held = new WeakSet<object>()
    const DB = new Proxy(env.DB, {
      get(db, name) {
        if (name === "prepare") {
          return (sql: string) => {
            const statement = db.prepare(sql)
            if (sql === PLAN_SQL["read-open-sprints"]) {
              const bind = statement.bind.bind(statement)
              statement.bind = (...values) => {
                const bound = bind(...values)
                const all = bound.all.bind(bound)
                bound.all = async <T>() => {
                  reading.resolve()
                  return all<T>()
                }
                return bound
              }
            } else if (sql === PLAN_SQL["read-closed-sprints"]) {
              const bind = statement.bind.bind(statement)
              statement.bind = (...values) => {
                const bound = bind(...values)
                const all = bound.all.bind(bound)
                bound.all = async <T>() => {
                  reading.resolve()
                  await saved.promise
                  return all<T>()
                }
                held.add(bound)
                return bound
              }
            }
            return statement
          }
        }
        if (name === "batch") {
          return async (statements: Array<D1PreparedStatement>) => {
            if (statements.some((statement) => held.has(statement))) {
              reading.resolve()
              await saved.promise
            }
            return db.batch(statements)
          }
        }
        const value = Reflect.get(db, name)
        return typeof value === "function" ? value.bind(db) : value
      },
    })
    const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock, vars: { DB } })

    const answer = history((path) => call(path, { headers: { cookie: cookies.grace } }))
    await reading.promise
    try {
      await closed(await close(post, active, next.id))
    } finally {
      saved.resolve()
    }
    const list = await answer

    const open = new Set(list.sprints.map((sprint) => sprint.id))
    expect(list.closed.filter((sprint) => open.has(sprint.id))).toEqual([])
    expect(list.sprints.map((sprint) => sprint.id)).toEqual([next.id])
    expect(list.closed.map((sprint) => [sprint.id, sprint.state])).toEqual([[active.id, "closed"]])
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

  it.each(["before", "after"] as const)(
    "answers board_not_found to a History read once grace's deletion of the board lands %s it reads the board's sprints, never a History that leaves out its closed sprint",
    async (when) => {
      // Team's one sprint is closed. Grace deletes Team, and its closed sprints with it, while
      // ada's History read of Team reads.
      const d1 = historyRaceD1(env.DB)
      const { get, post, cookies } = await session({}, { DB: d1.db })
      const team = await post("/api/boards", { org: "acme", name: "Team", repos: ["api"] })
      const board = ((await team.json()) as { board: { id: string; version: number } }).board
      const sprint = await addSprint(post, { board: board.id, name: "Team 1" })
      await place(post, "api", 1, sprint.id)
      await closed(await close(post, await started(post, sprint), null))
      expect((await history(get, board.id)).closed.map(({ id }) => id)).toEqual([sprint.id])
      d1.race(when, async () => {
        const deleted = await post(
          "/api/boards/delete",
          { org: "acme", board: board.id, version: board.version },
          cookies.grace,
        )
        expect(deleted.status).toBe(200)
      })

      const read = await get(`/api/sprints?org=acme&board=${board.id}`)

      expect(d1.raced()).toBe(true)
      expect(await sprintRows()).toEqual([])
      expect(await errorOf(read)).toMatchObject({ status: 404, code: "board_not_found" })
    },
  )
})
