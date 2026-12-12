import { env } from "cloudflare:workers"
import { beforeEach, describe, expect, it } from "vitest"
import { planLists, sprintProgress } from "../src/client/plan/plan-view.ts"
import type { Board, Plan, Sprint, SprintDeleted } from "../src/shared/api.ts"
import { PLAN_SQL } from "../src/worker/plan-store.ts"
import { MAX_NAMED_REPOS } from "../src/worker/sprints.ts"
import { createFakeClock } from "./fake-clock.ts"
import type { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo, label } from "./fixtures.ts"
import { postJson, tabulo } from "./harness.ts"
import {
  addSprint,
  clearPlanTables,
  PLAN_REPO_IDS,
  plan,
  planOrg,
  session,
  sprintOfRepos,
  sprintPlacement,
  sprintRequest,
  stay,
  storedRows,
} from "./plan-session.ts"

beforeEach(clearPlanTables)

type FakeForgejo = ReturnType<typeof createFakeForgejo>

/** Globex, a second organization of which ada is a member, with a sprint of its own. */
const globex = () => ({ ...acme([boardRepo("ops")]), name: "globex", full_name: "Globex" })

const sprintRows = async () =>
  (await env.DB.prepare("SELECT * FROM sprints ORDER BY id").all()).results

/** A board ada adds with the given repositories, answered with its id. */
const addBoard = async (
  post: (path: string, body: unknown) => Promise<Response>,
  name: string,
  repos: ReadonlyArray<string>,
) => {
  const response = await post("/api/boards", { org: "acme", name, repos })
  expect(response.status).toBe(200)
  return ((await response.json()) as { board: { id: string; version: number } }).board
}

/** The issues a deletion of a sprint answered it returned to the backlog, in order of key. */
const returnedPlans = async (response: Response) =>
  [...((await response.json()) as SprintDeleted).returned].sort((a, b) =>
    a.key.localeCompare(b.key),
  )

/** The issues a deletion of a sprint answered it returned, with their counts, in order of key. */
const returnedBy = async (response: Response) =>
  (await returnedPlans(response)).map(({ key, plan }) => ({ key, listChanges: plan.listChanges }))

const sprintOf = async (response: Response) => {
  expect(response.status).toBe(200)
  return ((await response.json()) as { sprint: Sprint }).sprint
}

const errorOf = async (response: Response) =>
  ({ status: response.status, ...((await response.json()) as object) }) as {
    status: number
    code?: string
    error?: string
  }

describe("POST /api/sprints", () => {
  it("adds a planned sprint at version 1, which the plan lists", async () => {
    const { get, post } = await session()

    const sprint = await sprintOf(await post("/api/sprints", sprintRequest()))

    expect(sprint).toEqual({
      id: expect.any(Number),
      board: "default",
      name: "Sprint 1",
      startsOn: "2026-12-01",
      endsOn: "2026-12-14",
      state: "planned",
      version: 1,
      done: null,
    })
    const answer = await plan(await get("/api/plan?org=acme"))
    expect(answer.sprints).toEqual([sprint])
    expect(answer.unlisted).toEqual({ [sprint.id]: 0 })
  })

  it("answers 403 to a non-member, 404 for a hidden organization, and board_not_found for an unknown board", async () => {
    const { post, cookies } = await session({
      orgs: [planOrg(), { ...globex(), members: ["grace"], hiddenFrom: ["ada"] }],
    })

    const outsider = await post("/api/sprints", sprintRequest(), cookies.linus)
    const hidden = await post("/api/sprints", sprintRequest({ org: "globex" }))
    const unknown = await post("/api/sprints", sprintRequest({ board: "nosuch01" }))
    const malformed = await post("/api/sprints", sprintRequest({ board: "x" }))

    expect(outsider.status).toBe(403)
    expect(hidden.status).toBe(404)
    expect(await errorOf(unknown)).toMatchObject({ status: 404, code: "board_not_found" })
    expect(await errorOf(malformed)).toMatchObject({ status: 404, code: "board_not_found" })
    expect(await sprintRows()).toEqual([])
  })

  it.each([
    ["a day that is not on the calendar", { startsOn: "2026-02-30" }],
    ["a day that is not YYYY-MM-DD", { startsOn: "2026-3-1" }],
    ["a last day before the first", { startsOn: "2026-12-14", endsOn: "2026-12-01" }],
    ["an empty name", { name: "" }],
    ["a name of 61 characters", { name: "x".repeat(61) }],
    ["a name with spaces around it", { name: " Sprint 1" }],
  ])("answers 400 to %s and adds nothing", async (_, fields) => {
    const { post } = await session()

    const response = await post("/api/sprints", sprintRequest(fields))

    expect(response.status).toBe(400)
    expect(await sprintRows()).toEqual([])
  })

  it("takes a name of 60 characters and a sprint of one day", async () => {
    const { post } = await session()

    const sprint = await sprintOf(
      await post(
        "/api/sprints",
        sprintRequest({ name: "x".repeat(60), startsOn: "2028-02-29", endsOn: "2028-02-29" }),
      ),
    )

    expect(sprint).toMatchObject({ startsOn: "2028-02-29", endsOn: "2028-02-29" })
  })

  it("answers 400 to a board's 21st planned or active sprint, and adds one to another board", async () => {
    const { post } = await session()
    const team = await addBoard(post, "Team", ["api"])
    // 20 planned sprints reach the limit; inserting them is the only state not reached over HTTP.
    await env.DB.batch(
      Array.from({ length: 20 }, (_, index) =>
        env.DB.prepare(
          `INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, version, updated_at, updated_by)
           VALUES ('acme', 'default', ?1, '2027-01-01', '2027-01-14', 'planned', 1, 0, 'ada')`,
        ).bind(`Filler ${index}`),
      ),
    )

    const full = await post("/api/sprints", sprintRequest({ name: "One too many" }))
    const other = await post("/api/sprints", sprintRequest({ board: team.id }))

    expect(await errorOf(full)).toMatchObject({
      status: 400,
      error: "A board can have at most 20 planned or active sprints",
    })
    expect(other.status).toBe(200)
    expect(await sprintRows()).toHaveLength(21)
  })
})

describe("the sprint writes", () => {
  it("starts a planned sprint at version 2, and refuses a second active sprint of the board", async () => {
    const { post } = await session()
    const first = await addSprint(post)
    const second = await addSprint(post, { name: "Sprint 2" })

    const started = await sprintOf(
      await post("/api/sprints/start", { org: "acme", sprint: first.id, version: 1 }),
    )
    const again = await post("/api/sprints/start", { org: "acme", sprint: second.id, version: 1 })
    const restart = await post("/api/sprints/start", { org: "acme", sprint: first.id, version: 2 })

    expect(started).toEqual({ ...first, state: "active", version: 2 })
    expect(await errorOf(again)).toMatchObject({ status: 409, code: "plan_changed" })
    expect(await errorOf(restart)).toMatchObject({ status: 409, code: "plan_changed" })
  })

  it("starts a sprint of another board while the default board has an active one", async () => {
    const { post } = await session()
    const team = await addBoard(post, "Team", ["api"])
    const active = await addSprint(post)
    const other = await addSprint(post, { board: team.id })
    await sprintOf(await post("/api/sprints/start", { org: "acme", sprint: active.id, version: 1 }))

    const started = await sprintOf(
      await post("/api/sprints/start", { org: "acme", sprint: other.id, version: 1 }),
    )

    expect(started).toMatchObject({ board: team.id, state: "active", version: 2 })
  })

  it("renames and redates a sprint, also an active one, adding 1 to its version each time", async () => {
    const { get, post } = await session()
    const sprint = await addSprint(post)

    const renamed = await sprintOf(
      await post("/api/sprints/update", {
        org: "acme",
        sprint: sprint.id,
        version: 1,
        name: "Launch",
        startsOn: "2026-12-02",
        endsOn: "2026-12-20",
      }),
    )
    await sprintOf(await post("/api/sprints/start", { org: "acme", sprint: sprint.id, version: 2 }))
    const redated = await sprintOf(
      await post("/api/sprints/update", {
        org: "acme",
        sprint: sprint.id,
        version: 3,
        name: "Launch",
        startsOn: "2026-12-02",
        endsOn: "2026-12-22",
      }),
    )

    expect(renamed).toEqual({
      ...sprint,
      name: "Launch",
      endsOn: "2026-12-20",
      startsOn: "2026-12-02",
      version: 2,
    })
    expect(redated).toMatchObject({ state: "active", endsOn: "2026-12-22", version: 4 })
    expect((await plan(await get("/api/plan?org=acme"))).sprints).toEqual([redated])
  })

  it("answers 409 to an update or delete at a stale version and changes nothing", async () => {
    const { post } = await session()
    const sprint = await addSprint(post)
    await sprintOf(
      await post("/api/sprints/update", {
        ...sprintRequest({ name: "New" }),
        sprint: sprint.id,
        version: 1,
      }),
    )
    const before = await sprintRows()

    const update = await post("/api/sprints/update", {
      ...sprintRequest({ name: "Stale" }),
      sprint: sprint.id,
      version: 1,
    })
    const remove = await post("/api/sprints/delete", { org: "acme", sprint: sprint.id, version: 1 })

    expect(await errorOf(update)).toMatchObject({ status: 409, code: "plan_changed" })
    expect(await errorOf(remove)).toMatchObject({ status: 409, code: "plan_changed" })
    expect(await sprintRows()).toEqual(before)
  })

  it("answers 400 to an update with a day off the calendar or a last day before the first", async () => {
    const { post } = await session()
    const sprint = await addSprint(post)
    const update = (fields: Record<string, unknown>) =>
      post("/api/sprints/update", { ...sprintRequest(fields), sprint: sprint.id, version: 1 })

    expect((await update({ endsOn: "2026-11-31" })).status).toBe(400)
    expect((await update({ startsOn: "2026-12-15" })).status).toBe(400)
    expect(await sprintRows()).toMatchObject([{ version: 1, name: "Sprint 1" }])
  })

  it("answers sprint_not_found for a sprint of another organization or none, and 403 to a non-member", async () => {
    const { post, cookies } = await session({ orgs: [planOrg(), globex()] })
    const theirs = await addSprint(post, { org: "globex" })
    const ours = await addSprint(post)
    const version = { sprint: theirs.id, version: 1 }

    const writes = [
      await post("/api/sprints/update", { ...sprintRequest(), ...version }),
      await post("/api/sprints/start", { org: "acme", ...version }),
      await post("/api/sprints/delete", { org: "acme", ...version }),
      await post("/api/sprints/start", { org: "acme", sprint: 999_999, version: 1 }),
    ]
    const outsider = await post(
      "/api/sprints/start",
      { org: "acme", sprint: ours.id, version: 1 },
      cookies.linus,
    )

    for (const response of writes) {
      expect(await errorOf(response)).toMatchObject({ status: 404, code: "sprint_not_found" })
    }
    expect(outsider.status).toBe(403)
    expect(await sprintRows()).toMatchObject([
      { org: "globex", state: "planned", version: 1 },
      { org: "acme", state: "planned", version: 1 },
    ])
  })

  it("deletes a sprint and returns its issues to the backlog with their ranks", async () => {
    const { get, post } = await session()
    const sprint = await addSprint(post)
    for (const [repo, number] of [
      ["api", 1],
      ["api", 2],
      ["web", 9],
    ] as const) {
      expect((await post("/api/plan/place", sprintPlacement(repo, number, sprint.id))).status).toBe(
        200,
      )
    }
    const before = await plan(await get("/api/plan?org=acme"))
    expect(before.items.filter((item) => item.plan?.sprint === sprint.id)).toHaveLength(3)

    const removed = await post("/api/sprints/delete", {
      org: "acme",
      sprint: sprint.id,
      version: 1,
    })

    expect(removed.status).toBe(200)
    const after = await plan(await get("/api/plan?org=acme"))
    // Each issue it returned with its plan as stored now.
    expect(await returnedPlans(removed)).toEqual(
      ["acme/api#1", "acme/api#2", "acme/web#9"].map((key) => {
        const item = after.items.find((each) => each.key === key)
        return { key, repoId: item?.repoId, number: item?.number, plan: item?.plan }
      }),
    )
    expect(after.sprints).toEqual([])
    expect(after.unlisted).toEqual({})
    // Each issue of the sprint changed lists once more, in one more write of its plan, and every
    // other issue kept its plan.
    expect(after.items).toEqual(
      before.items.map((item) =>
        item.plan?.sprint === sprint.id
          ? {
              ...item,
              plan: {
                ...item.plan,
                sprint: null,
                listChanges: 2,
                revision: item.plan.revision + 1,
              },
            }
          : item,
      ),
    )
    expect(await sprintRows()).toEqual([])
  })

  it.each([
    ["hidden from the user", { hiddenFrom: ["grace"] }],
    ["whose issues the user cannot read", { issuesHiddenFrom: ["grace"] }],
  ])(
    "answers only the issues the deletion returned that the user can read, none of a repository %s",
    async (_, access) => {
      const org = planOrg()
      org.repos = org.repos.map((repo) =>
        repo.name === "secret" ? { ...repo, hiddenFrom: [], ...access } : repo,
      )
      const { post, cookies } = await session({ orgs: [org] })
      const sprint = await addSprint(post)
      for (const [repo, number] of [
        ["api", 1],
        ["api", 2],
        ["secret", 4],
      ] as const) {
        expect(
          (await post("/api/plan/place", sprintPlacement(repo, number, sprint.id))).status,
        ).toBe(200)
      }
      // api#2 left the sprint before the deletion, so the deletion did not move it.
      const out = sprintPlacement("api", 2, null, { from: [stay(sprint.id, 1)] })
      expect((await post("/api/plan/place", out)).status).toBe(200)

      const removed = await post(
        "/api/sprints/delete",
        { org: "acme", sprint: sprint.id, version: 1 },
        cookies.grace,
      )

      expect(removed.status).toBe(200)
      expect(await returnedBy(removed)).toEqual([{ key: "acme/api#1", listChanges: 2 }])
    },
  )

  it(`names the issues of at most ${MAX_NAMED_REPOS} repositories, those holding most of the sprint's issues first and then by id, within 50 reads of Forgejo, and returns every issue`, async () => {
    const { post, forgejo, cookies, a, repoId } = await sprintOfRepos(MAX_NAMED_REPOS + 2)
    // The repository of the highest id holds two of the sprint's issues.
    const last = `repo${MAX_NAMED_REPOS + 1}`
    const twice = sprintPlacement(last, 2, a.id, { repoId: repoId(last) })
    expect((await post("/api/plan/place", twice)).status).toBe(200)
    let reads = 0
    const worker = tabulo(
      (request) => {
        reads += 1
        return forgejo.fetch(request)
      },
      { clock: createFakeClock().clock },
    )

    const removed = await postJson(worker, cookies.ada, "/api/sprints/delete", {
      org: "acme",
      sprint: a.id,
      version: a.version,
    })

    expect(removed.status).toBe(200)
    expect(reads).toBeLessThanOrEqual(50)
    const named = [
      ...Array.from({ length: MAX_NAMED_REPOS - 1 }, (_, index) => `acme/repo${index}#1`),
      `acme/${last}#1`,
      `acme/${last}#2`,
    ]
    expect((await returnedBy(removed)).map(({ key }) => key)).toEqual(named.sort())
    expect(
      (await storedRows())[0]?.filter((row) => row.sprint_id !== null || row.list_changes !== 2),
    ).toEqual([])
  })

  describe("names no issue of a repository the deletion cannot prove the user reads issues of", () => {
    /**
     * A session in which acme/next also has an issue 9, and Sprint A of the default board holds
     * acme/api#1 and acme/web#9. Once armed, `answer` answers the next requests to Forgejo it
     * picks, in place of Forgejo.
     */
    const deleting = async (
      answer: (path: string, forgejo: FakeForgejo) => Response | undefined,
    ) => {
      const org = planOrg()
      org.repos.push(
        boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }),
      )
      let armed = false
      let forgejo: FakeForgejo | undefined
      const context = await session({
        orgs: [org],
        intercept: (method, path) =>
          armed && method === "GET" && forgejo !== undefined ? answer(path, forgejo) : undefined,
      })
      forgejo = context.forgejo
      const a = await addSprint(context.post, { name: "A" })
      for (const [repo, number] of [
        ["api", 1],
        ["web", 9],
      ] as const) {
        expect(
          (await context.post("/api/plan/place", sprintPlacement(repo, number, a.id))).status,
        ).toBe(200)
      }
      armed = true
      const removed = await context.post("/api/sprints/delete", {
        org: "acme",
        sprint: a.id,
        version: a.version,
      })
      expect(removed.status).toBe(200)
      expect(
        (await storedRows())[0]?.map((row) => [row.repo_id, row.number, row.sprint_id]),
      ).toEqual([
        [PLAN_REPO_IDS.api, 1, null],
        [PLAN_REPO_IDS.web, 9, null],
      ])
      return returnedBy(removed)
    }

    it("when another repository took its name between the read of it by id and the read of its issue", async () => {
      let renamed = false
      const returned = await deleting((path, forgejo) => {
        if (!renamed && path.startsWith("/api/v1/repos/acme/web/issues")) {
          renamed = true
          forgejo.renameRepo("acme", "web", "legacy")
          forgejo.renameRepo("acme", "next", "web")
        }
        return undefined
      })
      expect(returned).toEqual([{ key: "acme/api#1", listChanges: 2 }])
    })

    it("when Forgejo refuses the user the read of its issue, whatever its issue listing answers", async () => {
      const returned = await deleting((path) =>
        path === "/api/v1/repos/acme/web/issues"
          ? Response.json([])
          : path === "/api/v1/repos/acme/web/issues/9"
            ? Response.json({ message: "not found" }, { status: 404 })
            : undefined,
      )
      expect(returned).toEqual([{ key: "acme/api#1", listChanges: 2 }])
    })
  })

  it("names the issues of every repository of the sprint, however many repositories the organization lists before them", async () => {
    // A hundred repositories that grace lists before api and web, one to a page.
    const org = planOrg()
    org.repos = [
      ...Array.from({ length: 100 }, (_, index) =>
        boardRepo(`filler-${index}`, { hiddenFrom: ["ada"] }),
      ),
      ...org.repos,
    ]
    const { post, cookies } = await session({ orgs: [org], maxPageSize: 1 })
    const sprint = await addSprint(post)
    for (const [repo, number] of [
      ["api", 1],
      ["api", 2],
      ["web", 9],
    ] as const) {
      expect((await post("/api/plan/place", sprintPlacement(repo, number, sprint.id))).status).toBe(
        200,
      )
    }

    const removed = await post(
      "/api/sprints/delete",
      { org: "acme", sprint: sprint.id, version: 1 },
      cookies.grace,
    )

    expect(removed.status).toBe(200)
    expect(await returnedBy(removed)).toEqual([
      { key: "acme/api#1", listChanges: 2 },
      { key: "acme/api#2", listChanges: 2 },
      { key: "acme/web#9", listChanges: 2 },
    ])
  })
})

describe("a plan write that Tabulo fails with its own error of 500 and above", () => {
  /** Every row a plan write could change. */
  const everyRow = async () => [await sprintRows(), ...(await storedRows())]

  it("answers forgejo_failed to a placement and every sprint write when Forgejo fails, and changes nothing", async () => {
    let failing = false
    const { post } = await session({
      intercept: (method) =>
        failing && method === "GET" ? new Response("unavailable", { status: 503 }) : undefined,
    })
    const sprint = await addSprint(post)
    const other = await addSprint(post, { name: "Sprint 2" })
    await sprintOf(await post("/api/sprints/start", { org: "acme", sprint: other.id, version: 1 }))
    expect((await post("/api/plan/place", sprintPlacement("api", 1, sprint.id))).status).toBe(200)
    const rows = await everyRow()
    failing = true

    const answers = [
      await post(
        "/api/plan/place",
        sprintPlacement("api", 1, null, { from: [stay(sprint.id, 1)] }),
      ),
      await post("/api/sprints", sprintRequest({ name: "Sprint 3" })),
      await post("/api/sprints/update", {
        ...sprintRequest({ name: "Renamed" }),
        sprint: sprint.id,
        version: 1,
      }),
      await post("/api/sprints/start", { org: "acme", sprint: sprint.id, version: 1 }),
      await post("/api/sprints/delete", { org: "acme", sprint: sprint.id, version: 1 }),
    ]

    for (const answer of answers) {
      expect(await errorOf(answer)).toMatchObject({
        status: 502,
        code: "forgejo_failed",
      })
    }
    expect(await everyRow()).toEqual(rows)
  })

  it("answers board_read_failed to a placement at an end of a list whose repository fails to list, and changes nothing", async () => {
    const { forgejo, post } = await session()
    const sprint = await addSprint(post)
    const rows = await everyRow()
    forgejo.repo("acme", "web").failIssueListing = true

    const answer = await post("/api/plan/place", sprintPlacement("api", 1, sprint.id))

    expect(await errorOf(answer)).toMatchObject({
      status: 503,
      code: "board_read_failed",
    })
    expect(await everyRow()).toEqual(rows)
  })

  it("answers page_budget_exhausted to a placement when the labels need too many pages, and changes nothing", async () => {
    // At two labels a page, 201 labels need more than the 100 pages one label read may take.
    const org = planOrg()
    org.labels = [
      ...org.labels,
      ...Array.from({ length: 201 - org.labels.length }, (_, index) =>
        label(1000 + index, `Area/${index}`, "ededed", false),
      ),
    ]
    const { post } = await session({ orgs: [org], maxPageSize: 2 })
    const sprint = await addSprint(post)
    const rows = await everyRow()

    const answer = await post("/api/plan/place", sprintPlacement("api", 1, sprint.id))

    expect(await errorOf(answer)).toMatchObject({
      status: 503,
      code: "page_budget_exhausted",
    })
    expect(await everyRow()).toEqual(rows)
  })
})

describe("POST /api/boards/delete of a board with sprints", () => {
  it("answers board_has_sprints while the board has a planned sprint, and deletes it once the sprint is gone", async () => {
    const { post } = await session()
    const team = await addBoard(post, "Team", ["api"])
    const sprint = await addSprint(post, { board: team.id })

    const refused = await post("/api/boards/delete", { org: "acme", board: team.id, version: 1 })
    expect(await errorOf(refused)).toMatchObject({ status: 409, code: "board_has_sprints" })
    await post("/api/sprints/delete", { org: "acme", sprint: sprint.id, version: 1 })
    const deleted = await post("/api/boards/delete", { org: "acme", board: team.id, version: 1 })

    expect(deleted.status).toBe(200)
  })

  it("answers board_has_sprints for an active sprint, and board_changed at a stale version", async () => {
    const { post } = await session()
    const team = await addBoard(post, "Team", ["api"])
    const sprint = await addSprint(post, { board: team.id })
    await sprintOf(await post("/api/sprints/start", { org: "acme", sprint: sprint.id, version: 1 }))

    const active = await post("/api/boards/delete", { org: "acme", board: team.id, version: 1 })
    const stale = await post("/api/boards/delete", { org: "acme", board: team.id, version: 2 })

    expect(await errorOf(active)).toMatchObject({ status: 409, code: "board_has_sprints" })
    expect(await errorOf(stale)).toMatchObject({ status: 409, code: "board_changed" })
  })
})

describe("GET /api/plan with sprints", () => {
  const placeInto = async (
    post: (path: string, body: unknown) => Promise<Response>,
    repo: string,
    number: number,
    sprint: number,
    board = "default",
  ) => {
    const response = await post("/api/plan/place", {
      ...sprintPlacement(repo, number, sprint),
      board,
    })
    expect(response.status).toBe(200)
  }

  const keysIn = (answer: Plan, sprint: number) =>
    answer.items.filter((item) => item.plan?.sprint === sprint).map((item) => item.key)

  it("lists the board's active sprint first, then its planned sprints by first day", async () => {
    const { get, post } = await session()
    const later = await addSprint(post, {
      name: "Later",
      startsOn: "2027-01-04",
      endsOn: "2027-01-15",
    })
    const sooner = await addSprint(post, { name: "Sooner" })
    const active = await addSprint(post, {
      name: "Now",
      startsOn: "2027-02-01",
      endsOn: "2027-02-12",
    })
    await sprintOf(await post("/api/sprints/start", { org: "acme", sprint: active.id, version: 1 }))

    const answer = await plan(await get("/api/plan?org=acme"))

    expect(answer.sprints.map((sprint) => sprint.name)).toEqual(["Now", "Sooner", "Later"])
    expect(answer.sprints.map((sprint) => sprint.id)).toEqual([active.id, sooner.id, later.id])
  })

  it("leaves out an issue whose repository left the board and counts it in unlisted", async () => {
    const { get, post } = await session()
    const sprint = await addSprint(post)
    await placeInto(post, "api", 1, sprint.id)
    await placeInto(post, "web", 9, sprint.id)
    const saved = await post("/api/boards/update", {
      org: "acme",
      board: "default",
      version: 0,
      name: "Board",
      repos: ["api", "secret"],
      columns: [],
      hidden: [],
      dropUnreadable: false,
    })
    expect(saved.status).toBe(200)

    const answer = await plan(await get("/api/plan?org=acme"))

    expect(keysIn(answer, sprint.id)).toEqual(["acme/api#1"])
    expect(answer.items.map((item) => item.key)).not.toContain("acme/web#9")
    expect(answer.unlisted).toEqual({ [sprint.id]: 1 })
  })

  it("lists an issue of another board's sprint with that sprint, which it does not answer", async () => {
    const { get, post } = await session()
    const a = await addBoard(post, "A", ["api", "web"])
    const b = await addBoard(post, "B", ["api"])
    const sprint = await addSprint(post, { board: a.id })
    await placeInto(post, "api", 1, sprint.id, a.id)

    const answer = await plan(await get(`/api/plan?org=acme&board=${b.id}`))

    expect(answer.sprints).toEqual([])
    expect(answer.unlisted).toEqual({})
    expect(answer.items.find((item) => item.key === "acme/api#1")?.plan?.sprint).toBe(sprint.id)
  })

  it("lists an issue once when it closes between its repository's open and closed listings", async () => {
    const { post, cookies, forgejo } = await session()
    const sprint = await addSprint(post)
    await sprintOf(await post("/api/sprints/start", { org: "acme", sprint: sprint.id, version: 1 }))
    await placeInto(post, "api", 1, sprint.id)
    const issue = forgejo.issue("acme", "api", 1)
    /**
     * Reads `path` as ada while acme/api#1 closes once its open listing answers, before its closed
     * one.
     */
    const readWhileClosing = async (path: string) => {
      Object.assign(issue ?? {}, { state: "open", closed_at: null })
      let listedOpen = () => {}
      const opened = new Promise<void>((resolve) => {
        listedOpen = resolve
      })
      const call = tabulo(
        async (request) => {
          const url = new URL(request.url)
          if (url.pathname !== "/api/v1/repos/acme/api/issues") return forgejo.fetch(request)
          if (url.searchParams.get("state") === "closed") await opened
          const response = await forgejo.fetch(request)
          if (url.searchParams.get("state") === "open") {
            Object.assign(issue ?? {}, {
              state: "closed",
              closed_at: "2026-11-07T09:00:00Z",
              updated_at: "2026-11-07T09:00:00Z",
            })
            listedOpen()
          }
          return response
        },
        { clock: createFakeClock().clock },
      )
      const response = await call(path, { headers: { cookie: cookies.ada } })
      expect(response.status).toBe(200)
      return response.json()
    }

    const answer = (await readWhileClosing("/api/plan?org=acme")) as Plan
    const board = (await readWhileClosing("/api/board?org=acme")) as Board

    expect(
      answer.items.filter((item) => item.key === "acme/api#1").map((item) => item.state),
    ).toEqual(["closed"])
    expect(sprintProgress(planLists(answer).active?.items ?? []).issues).toEqual({
      done: 1,
      total: 1,
    })
    expect(
      board.cards.filter((card) => card.key === "acme/api#1").map((card) => card.state),
    ).toEqual(["closed"])
  })

  describe("when an issue changes state between its repository's listings in the same second", () => {
    const TIED = "2026-11-07T09:00:00Z"

    /**
     * Reads the plan as ada while acme/api#1 changes to `then` in the second it last changed in,
     * after the listing of its state `first` answers and before the other one; `reread`, when
     * given, answers the read of the issue alone in Forgejo's place.
     */
    const readWhileChanging = async (
      first: "open" | "closed",
      reread?: () => Promise<Response>,
    ) => {
      const { post, cookies, forgejo } = await session()
      const sprint = await addSprint(post)
      await sprintOf(
        await post("/api/sprints/start", { org: "acme", sprint: sprint.id, version: 1 }),
      )
      await placeInto(post, "api", 1, sprint.id)
      const issue = forgejo.issue("acme", "api", 1)
      const state = (to: "open" | "closed") =>
        Object.assign(issue ?? {}, {
          state: to,
          closed_at: to === "closed" ? TIED : null,
          updated_at: TIED,
        })
      state(first)
      let listedFirst = () => {}
      const answered = new Promise<void>((resolve) => {
        listedFirst = resolve
      })
      const call = tabulo(
        async (request) => {
          const url = new URL(request.url)
          if (url.pathname === "/api/v1/repos/acme/api/issues/1" && reread !== undefined) {
            return reread()
          }
          if (url.pathname !== "/api/v1/repos/acme/api/issues") return forgejo.fetch(request)
          if (url.searchParams.get("state") !== first) await answered
          const response = await forgejo.fetch(request)
          if (url.searchParams.get("state") === first) {
            state(first === "open" ? "closed" : "open")
            listedFirst()
          }
          return response
        },
        { clock: createFakeClock().clock },
      )
      const before = forgejo.requests.length
      const response = await call("/api/plan?org=acme", { headers: { cookie: cookies.ada } })
      expect(response.status).toBe(200)
      const answer = (await response.json()) as Plan
      const reads = forgejo.requests
        .slice(before)
        .filter((request) => request.path === "/api/v1/repos/acme/api/issues/1")
      return { answer, reads: reads.length }
    }

    const statesOf = (answer: Plan) =>
      answer.items.filter((item) => item.key === "acme/api#1").map((item) => item.state)

    it("keeps the issue closed when it closes after its open listing, as a read of it says", async () => {
      const { answer, reads } = await readWhileChanging("open")
      expect(statesOf(answer)).toEqual(["closed"])
      expect(reads).toBe(1)
    })

    it("keeps the issue open when it reopens after its closed listing, as a read of it says", async () => {
      const { answer, reads } = await readWhileChanging("closed")
      expect(statesOf(answer)).toEqual(["open"])
      expect(sprintProgress(planLists(answer).active?.items ?? []).issues).toEqual({
        done: 0,
        total: 1,
      })
      expect(reads).toBe(1)
    })

    it("fails the repository's listing when the read of the issue fails", async () => {
      const { answer } = await readWhileChanging("closed", async () =>
        Response.json({ message: "Temporarily unavailable" }, { status: 503 }),
      )
      expect(answer.items.filter((item) => item.repo === "api")).toEqual([])
      expect(answer.failedRepos.map((failure) => failure.repo)).toEqual(["api"])
    })
  })

  it("lists the sprint's issues closed within the Done window, and counts the others in unlisted", async () => {
    const { get, post, forgejo } = await session()
    const sprint = await addSprint(post)
    await placeInto(post, "api", 1, sprint.id)
    await placeInto(post, "api", 2, sprint.id)
    const close = (number: number, closedAt: string) =>
      Object.assign(forgejo.issue("acme", "api", number) ?? {}, {
        state: "closed",
        closed_at: closedAt,
        updated_at: closedAt,
      })
    close(1, "2026-11-06T09:00:00Z")
    close(2, "2026-10-01T09:00:00Z")

    const answer = await plan(await get("/api/plan?org=acme"))

    expect(answer.items.find((item) => item.key === "acme/api#1")).toMatchObject({
      state: "closed",
      plan: { sprint: sprint.id },
    })
    expect(answer.items.map((item) => item.key)).not.toContain("acme/api#2")
    // An issue closed without a sprint stays off the plan, as before.
    expect(answer.items.map((item) => item.key)).not.toContain("acme/api#3")
    expect(answer.unlisted).toEqual({ [sprint.id]: 1 })
  })

  it("lists the active sprint's issues closed since its first day, before the Done window", async () => {
    const { get, post, forgejo } = await session()
    // Today is 2026-11-07: the sprint started 20 days ago, and the Done window holds 14 days.
    const sprint = await addSprint(post, { startsOn: "2026-10-18", endsOn: "2026-11-13" })
    await sprintOf(await post("/api/sprints/start", { org: "acme", sprint: sprint.id, version: 1 }))
    await placeInto(post, "api", 1, sprint.id)
    for (const number of [1, 2]) {
      Object.assign(forgejo.issue("acme", "api", number) ?? {}, {
        state: "closed",
        closed_at: "2026-10-20T09:00:00Z",
        updated_at: "2026-10-20T09:00:00Z",
      })
    }

    const answer = await plan(await get("/api/plan?org=acme"))

    expect(answer.items.find((item) => item.key === "acme/api#1")).toMatchObject({
      state: "closed",
      plan: { sprint: sprint.id },
    })
    expect(sprintProgress(planLists(answer).active?.items ?? []).issues).toEqual({
      done: 1,
      total: 1,
    })
    // An issue closed outside a sprint stays off the plan, however recently.
    expect(answer.items.map((item) => item.key)).not.toContain("acme/api#2")
    expect(answer.unlisted).toEqual({ [sprint.id]: 0 })
  })

  it("reads closed issues back at most 90 days for a sprint that started before", async () => {
    const { get, post, forgejo } = await session()
    const sprint = await addSprint(post, { startsOn: "2026-01-05", endsOn: "2026-12-18" })
    await sprintOf(await post("/api/sprints/start", { org: "acme", sprint: sprint.id, version: 1 }))
    await placeInto(post, "api", 1, sprint.id)
    Object.assign(forgejo.issue("acme", "api", 1) ?? {}, {
      state: "closed",
      closed_at: "2026-08-01T09:00:00Z",
      updated_at: "2026-08-01T09:00:00Z",
    })

    const answer = await plan(await get("/api/plan?org=acme"))

    const since = forgejo.requests
      .filter(({ query }) => query.get("state") === "closed")
      .map(({ query }) => query.get("since"))
    expect(new Set(since)).toEqual(new Set(["2026-08-09T09:00:00.000Z"]))
    expect(answer.items.map((item) => item.key)).not.toContain("acme/api#1")
    expect(answer.unlisted).toEqual({ [sprint.id]: 1 })
  })

  it("reads closed issues back at most 90 days when the Done window holds more", async () => {
    // Today is 2026-11-07, and the Done window holds 365 days.
    const { get, post, forgejo } = await session({}, { BOARD_DONE_DAYS: "365" })
    const sprint = await addSprint(post, { startsOn: "2026-01-05", endsOn: "2026-12-18" })
    await sprintOf(await post("/api/sprints/start", { org: "acme", sprint: sprint.id, version: 1 }))
    await placeInto(post, "api", 1, sprint.id)
    Object.assign(forgejo.issue("acme", "api", 1) ?? {}, {
      state: "closed",
      closed_at: "2026-06-01T09:00:00Z",
      updated_at: "2026-06-01T09:00:00Z",
    })

    const answer = await plan(await get("/api/plan?org=acme"))

    const since = forgejo.requests
      .filter(({ query }) => query.get("state") === "closed")
      .map(({ query }) => query.get("since"))
    expect(new Set(since)).toEqual(new Set(["2026-08-09T09:00:00.000Z"]))
    expect(answer.closedSince).toBe("2026-08-09T09:00:00.000Z")
    expect(answer.items.map((item) => item.key)).not.toContain("acme/api#1")
    expect(answer.unlisted).toEqual({ [sprint.id]: 1 })
    // The board's own Done column keeps its 365 days.
    const board = (await (await get("/api/board?org=acme")).json()) as { closedSince: string }
    expect(board.closedSince).toBe("2025-11-07T09:00:00.000Z")
  })

  it("reads closed issues back at most 90 days without an active sprint when the Done window holds more", async () => {
    const { get, post, forgejo } = await session({}, { BOARD_DONE_DAYS: "365" })
    await addSprint(post, { startsOn: "2026-10-18", endsOn: "2026-11-13" })

    const answer = await plan(await get("/api/plan?org=acme"))

    const since = forgejo.requests
      .filter(({ query }) => query.get("state") === "closed")
      .map(({ query }) => query.get("since"))
    expect(new Set(since)).toEqual(new Set(["2026-08-09T09:00:00.000Z"]))
    expect(answer.closedSince).toBe("2026-08-09T09:00:00.000Z")
  })

  it("reads closed issues back to the Done window while no sprint of the board is active", async () => {
    const { get, post, forgejo } = await session()
    await addSprint(post, { startsOn: "2026-10-18", endsOn: "2026-11-13" })

    await plan(await get("/api/plan?org=acme"))

    const since = forgejo.requests
      .filter(({ query }) => query.get("state") === "closed")
      .map(({ query }) => query.get("since"))
    expect(new Set(since)).toEqual(new Set(["2026-10-24T09:00:00.000Z"]))
  })

  it("counts a sprint's unlisted issues by identity while a placement lands between its reads", async () => {
    // Ada's read of the sprint's issues answers before grace places acme/api#1 into the sprint,
    // and Ada's read of the plans after.
    let between: (() => Promise<void>) | null = null
    let watching = false
    let sprintIssuesRead = () => {}
    const membership = new Promise<void>((resolve) => {
      sprintIssuesRead = resolve
    })
    const db = new Proxy(env.DB, {
      get: (target, name) => {
        if (name === "prepare") {
          return (sql: string) =>
            watching && sql === PLAN_SQL["read-sprint-issues"]
              ? {
                  bind: (...values: Array<unknown>) => ({
                    all: async () => {
                      watching = false
                      const rows = await target
                        .prepare(sql)
                        .bind(...values)
                        .all()
                      sprintIssuesRead()
                      return rows
                    },
                  }),
                }
              : target.prepare(sql)
        }
        if (name === "batch") {
          return async (statements: Array<D1PreparedStatement>) => {
            const place = between
            between = null
            if (place !== null) {
              await membership
              await place()
            }
            return target.batch(statements)
          }
        }
        const value = Reflect.get(target, name)
        return typeof value === "function" ? value.bind(target) : value
      },
    })
    const { get, post, cookies } = await session({}, { DB: db })
    const sprint = await addSprint(post)
    watching = true
    between = async () => {
      const placed = await post(
        "/api/plan/place",
        sprintPlacement("api", 1, sprint.id),
        cookies.grace,
      )
      expect(placed.status).toBe(200)
    }

    const answer = await plan(await get("/api/plan?org=acme"))

    expect([between, watching]).toEqual([null, false])
    expect(keysIn(answer, sprint.id)).toEqual(["acme/api#1"])
    expect(answer.unlisted).toEqual({ [sprint.id]: 0 })
  })

  it("reads closed issues only for a board with a sprint", async () => {
    const { get, post, forgejo } = await session()
    const closedReads = () =>
      forgejo.requests.filter(({ query }) => query.get("state") === "closed").length

    await plan(await get("/api/plan?org=acme"))
    const without = closedReads()
    await addSprint(post)
    await plan(await get("/api/plan?org=acme"))

    expect(without).toBe(0)
    expect(closedReads()).toBeGreaterThan(0)
  })
})
