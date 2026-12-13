import { env } from "cloudflare:workers"
import { beforeEach, describe, expect, it } from "vitest"
import { previewText } from "../src/client/epics/import-view.ts"
import type {
  EpicResult,
  ImportEpicsPreview,
  ImportEpicsResult,
  OpenEpics,
} from "../src/shared/api.ts"
import { PLAN_SQL } from "../src/worker/plan-store.ts"
import type { createFakeForgejo, FakeForgejoFixtures, FakeIssue, FakeOrg } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo, epicLabel, referencedBy } from "./fixtures.ts"
import {
  addSprint,
  backlogPlacement,
  clearPlanTables,
  plan,
  session,
  sprintPlacement,
  storedRows,
} from "./plan-session.ts"

beforeEach(clearPlanTables)

type FakeForgejo = ReturnType<typeof createFakeForgejo>

const NONE_SKIPPED = { pulls: 0, unavailable: 0, unread: 0, claimed: 0, full: 0 }

/** acme's repository ids here, which plan-session's placements name. */
const API = 1
const WEB = 2

const epicIssue = (repo: string, number: number, fields: Partial<FakeIssue> = {}) =>
  boardIssue(repo, number, { labels: [epicLabel], ...fields })

const partOfCheckout = () => boardIssue("web", 4, { title: "Receipts", body: "Part of #1" })

/**
 * acme, whose web#1 "Checkout" is an epic that lists #2 and api#3, of which web#4 says it is part,
 * with `web` and `api` more issues of those repositories and `epic` fields of web#1. acme/web is
 * private and acme/api is not.
 */
const importOrg = ({
  web = [],
  api = [],
  epic = {},
}: {
  readonly web?: ReadonlyArray<FakeIssue>
  readonly api?: ReadonlyArray<FakeIssue>
  readonly epic?: Partial<FakeIssue>
} = {}) =>
  acme([
    boardRepo("api", {
      id: API,
      private: false,
      issues: [boardIssue("api", 3, { title: "Payments" }), ...api],
    }),
    boardRepo("web", {
      id: WEB,
      issues: [
        epicIssue("web", 1, {
          title: "Checkout",
          body: "- #2\n- api#3",
          timeline: referencedBy(partOfCheckout()),
          ...epic,
        }),
        boardIssue("web", 2, { title: "Cart" }),
        partOfCheckout(),
        ...web,
      ],
    }),
  ])

/** Globex, of which ada and grace are members too. */
const globex = (fields: Partial<FakeOrg> = {}): FakeOrg => ({
  ...acme([boardRepo("ops", { issues: [epicIssue("ops", 1, { title: "Ops" })] })]),
  name: "globex",
  full_name: "Globex",
  ...fields,
})

/**
 * The test D1, recording each statement's SQL and the values bound to it, which runs `run`, once,
 * before the batch that adds the import's epics: after every read of the import.
 */
const watchedDb = () => {
  const texts = new WeakMap<D1PreparedStatement, string>()
  const bound: Array<{ readonly sql: string; readonly values: ReadonlyArray<unknown> }> = []
  let before: (() => Promise<unknown>) | undefined
  const statement = (prepared: D1PreparedStatement, sql: string): D1PreparedStatement => {
    texts.set(prepared, sql)
    const bind = prepared.bind.bind(prepared)
    return Object.assign(prepared, {
      bind: (...values: Array<unknown>) => {
        bound.push({ sql, values })
        return statement(bind(...values), sql)
      },
    })
  }
  const db = new Proxy(env.DB, {
    get: (target, property) => {
      if (property === "prepare") return (sql: string) => statement(target.prepare(sql), sql)
      if (property === "batch") {
        return async (statements: Array<D1PreparedStatement>) => {
          const run = before
          if (statements.some((each) => texts.get(each) === PLAN_SQL["epic-import-1"])) {
            before = undefined
            await run?.()
          }
          return target.batch(statements)
        }
      }
      const value: unknown = Reflect.get(target, property)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
  return {
    db,
    bound,
    /** Runs `run` after the next import's reads, before its batch. */
    beforeImport: (run: () => Promise<unknown>) => {
      before = run
    },
  }
}

const importing = async (fixtures: Partial<FakeForgejoFixtures> = {}) => {
  const watched = watchedDb()
  const context = await session({ orgs: [importOrg()], ...fixtures }, { DB: watched.db })
  const importEpics = (fields: Record<string, unknown> = {}, cookie = context.cookies.ada) =>
    context.post(
      "/api/epics/import",
      { org: "acme", repos: ["web", "api"], dryRun: false, ...fields },
      cookie,
    )
  /** Adds acme's `repo#number` to `epic`, or takes it out with null, as ada. */
  const join = (repo: string, number: number, repoId: number, epic: number | null) =>
    context.post("/api/plan/epic", { org: "acme", repo, number, repoId, epic })
  const addEpic = async (title: string) => {
    const response = await context.post("/api/epics", { org: "acme", title })
    expect(response.status).toBe(200)
    return ((await response.json()) as EpicResult).epic
  }
  return { ...context, ...watched, importEpics, join, addEpic }
}

const imported = async (response: Response) => {
  expect(response.status).toBe(200)
  return (await response.json()) as ImportEpicsResult
}

const errorOf = async (response: Response) =>
  ({ status: response.status, ...((await response.json()) as object) }) as {
    status: number
    code?: string
    error?: string
  }

const epicRows = async () =>
  (
    await env.DB.prepare(
      "SELECT id, title, state, closed_at, issue_repo_id, issue_number, version, updated_by FROM epics ORDER BY id",
    ).all()
  ).results

/** Every plan by rank: its issue as `repoId#number`, its fields, and its epic's title. */
const plans = async () =>
  (
    await env.DB.prepare(
      `SELECT plan.repo_id || '#' || plan.number AS issue, plan.rank, plan.sprint_id AS sprint,
         plan.points, epics.title AS epic, plan.list_changes AS listChanges, plan.revision,
         plan.updated_by AS updatedBy
       FROM issue_plans AS plan LEFT JOIN epics ON epics.id = plan.epic_id
       ORDER BY plan.rank`,
    ).all<{
      issue: string
      rank: string
      sprint: number | null
      points: number | null
      epic: string | null
      listChanges: number
      revision: number
      updatedBy: string
    }>()
  ).results

const planOf = async (issue: string) => (await plans()).find((row) => row.issue === issue)

/** An intercept that runs `change` once, before Forgejo answers the `nth` request of `path`. */
const onRequest = (path: string, nth: number, change: () => void) => {
  let seen = 0
  return (_: string, requested: string) => {
    if (requested === path && ++seen === nth) change()
    return undefined
  }
}

/** Every row an import could write. */
const everyRow = async () => [await epicRows(), ...(await storedRows())]

/** Puts `count` issues of repository 99, which no fixture has, into `epic` straight in D1. */
const fillEpic = (epic: unknown, count: number) =>
  env.DB.batch(
    Array.from({ length: count }, (_, index) =>
      env.DB.prepare(
        `INSERT INTO issue_plans (org, repo_id, number, rank, epic_id, updated_at, updated_by)
         VALUES ('acme', 99, ?1, ?2, ?3, 0, 'ada')`,
      ).bind(index + 1, `0${String(index).padStart(5, "0")}`, epic),
    ),
  )

/** Adds `count` open epics to acme straight to D1. */
const fillEpics = (count: number) =>
  env.DB.batch(
    Array.from({ length: count }, (_, index) =>
      env.DB.prepare(
        `INSERT INTO epics (org, title, state, version, updated_at, updated_by)
         VALUES ('acme', ?1, 'open', 1, 0, 'ada')`,
      ).bind(`Filler ${index}`),
    ),
  )

describe("POST /api/epics/import", () => {
  it("adds web#1 as an epic of its title, with #2, api#3, and #4", async () => {
    const { importEpics, get } = await importing()

    const answer = await imported(await importEpics())

    expect(answer).toEqual({ epics: 1, issues: 3, skipped: NONE_SKIPPED })
    const open = (await (await get("/api/epics/open?org=acme")).json()) as OpenEpics
    expect(open).toEqual({ epics: [{ id: expect.any(Number), title: "Checkout" }] })
    const epic = { id: open.epics[0]?.id, title: "Checkout" }
    const { items } = await plan(await get("/api/plan?org=acme"))
    expect(Object.fromEntries(items.map(({ key, plan }) => [key, plan?.epic ?? null]))).toEqual({
      "acme/api#3": epic,
      "acme/web#1": null,
      "acme/web#2": epic,
      "acme/web#4": epic,
    })
    expect(await epicRows()).toEqual([
      {
        id: epic.id,
        title: "Checkout",
        state: "open",
        closed_at: null,
        issue_repo_id: WEB,
        issue_number: 1,
        version: 1,
        updated_by: "ada",
      },
    ])
  })

  it("gives new plans the backlog's end, after every plan, in the order the epic lists them", async () => {
    const { importEpics, post } = await importing({
      orgs: [importOrg({ web: [boardIssue("web", 5)] })],
    })
    expect((await post("/api/plan/place", backlogPlacement("web", 5))).status).toBe(200)

    await imported(await importEpics())

    const fresh = { sprint: null, points: null, listChanges: 0, revision: 1, updatedBy: "ada" }
    expect(await plans()).toEqual([
      { ...fresh, issue: `${WEB}#5`, rank: expect.any(String), epic: null },
      { ...fresh, issue: `${WEB}#2`, rank: expect.any(String), epic: "Checkout" },
      { ...fresh, issue: `${API}#3`, rank: expect.any(String), epic: "Checkout" },
      { ...fresh, issue: `${WEB}#4`, rank: expect.any(String), epic: "Checkout" },
    ])
  })

  it("adds a planned child to its epic, keeping its rank, sprint, estimate, and list changes", async () => {
    const { importEpics, post } = await importing()
    const sprint = await addSprint(post)
    expect((await post("/api/plan/place", sprintPlacement("api", 3, sprint.id))).status).toBe(200)
    const estimate = { org: "acme", repo: "api", number: 3, repoId: API, points: 5 }
    expect((await post("/api/plan/points", estimate)).status).toBe(200)
    const before = await planOf(`${API}#3`)

    await imported(await importEpics())

    expect(before).toMatchObject({ sprint: sprint.id, points: 5, listChanges: 1, revision: 2 })
    expect(await planOf(`${API}#3`)).toEqual({ ...before, epic: "Checkout", revision: 3 })
  })

  it("adds nothing and changes no plan when it runs again", async () => {
    const { importEpics } = await importing()
    await imported(await importEpics())
    const before = await everyRow()

    const again = await imported(await importEpics())

    expect(again).toEqual({ epics: 0, issues: 0, skipped: NONE_SKIPPED })
    expect(await everyRow()).toEqual(before)
  })

  it("adds a child again that a member took out of the imported epic, and no second epic", async () => {
    const { importEpics, join } = await importing()
    await imported(await importEpics())
    expect((await join("web", 2, WEB, null)).status).toBe(200)
    const epics = await epicRows()

    const dryRun = await importEpics({ dryRun: true })
    const again = await imported(await importEpics())

    expect(await dryRun.json()).toEqual({ preview: [], unread: 0 })
    expect(again).toEqual({ epics: 0, issues: 1, skipped: NONE_SKIPPED })
    expect(await planOf(`${WEB}#2`)).toMatchObject({ epic: "Checkout", revision: 3 })
    expect(await epicRows()).toEqual(epics)
  })

  it("answers with dryRun the epics an import would add now, and writes nothing", async () => {
    const { importEpics } = await importing({
      orgs: [importOrg({ api: [epicIssue("api", 7, { title: "Platform", body: "- #8" })] })],
    })
    const preview = async (fields: Record<string, unknown> = {}) => {
      const response = await importEpics({ ...fields, dryRun: true })
      expect(response.status).toBe(200)
      return (await response.json()) as ImportEpicsPreview
    }

    const first = await preview()
    const unchanged = await everyRow()
    await imported(await importEpics({ repos: ["web"] }))
    const before = await everyRow()
    const second = await preview()

    expect(first).toEqual({
      preview: [
        { title: "Platform", private: false },
        { title: "Checkout", private: true },
      ],
      unread: 0,
    })
    expect(unchanged).toEqual([[], [], []])
    expect(second).toEqual({ preview: [{ title: "Platform", private: false }], unread: 0 })
    expect(await everyRow()).toEqual(before)
  })

  it("adds an epic closed 5 days ago as closed then, with its child", async () => {
    const closedAt = "2026-11-02T09:00:00Z"
    const { importEpics, get } = await importing({
      orgs: [
        importOrg({
          web: [
            epicIssue("web", 5, {
              title: "Launch",
              body: "- #6",
              state: "closed",
              closed_at: closedAt,
              updated_at: closedAt,
            }),
            boardIssue("web", 6),
          ],
        }),
      ],
    })

    const answer = await imported(await importEpics())

    expect(answer).toEqual({ epics: 2, issues: 4, skipped: NONE_SKIPPED })
    expect(await epicRows()).toContainEqual(
      expect.objectContaining({
        title: "Launch",
        state: "closed",
        closed_at: Date.parse(closedAt),
      }),
    )
    expect(await planOf(`${WEB}#6`)).toMatchObject({ epic: "Launch" })
    const open = (await (await get("/api/epics/open?org=acme")).json()) as OpenEpics
    expect(open.epics.map(({ title }) => title)).toEqual(["Checkout"])
  })

  it.each([
    [197, 1, 0],
    [198, 0, 1],
  ])(
    "with %i more issues in the epic, added before its batch, adds %i and counts %i full",
    async (more, issues, full) => {
      const { importEpics, join, beforeImport } = await importing()
      await imported(await importEpics())
      expect((await join("web", 2, WEB, null)).status).toBe(200)
      const [epic] = await epicRows()
      beforeImport(() => fillEpic(epic?.id, more))

      const again = await imported(await importEpics())

      expect(again).toEqual({ epics: 0, issues, skipped: { ...NONE_SKIPPED, full } })
      const held = await env.DB.prepare(
        "SELECT count(*) AS held FROM issue_plans WHERE epic_id = ?",
      )
        .bind(epic?.id)
        .first<{ held: number }>()
      expect(held?.held).toBe(2 + more + issues)
      expect(await planOf(`${WEB}#2`)).toMatchObject({ epic: issues === 1 ? "Checkout" : null })
    },
  )

  it("adds an issue that two epics list to the one updated last, and counts it claimed once", async () => {
    const { importEpics } = await importing({
      orgs: [
        importOrg({
          web: [
            epicIssue("web", 5, {
              title: "Newer",
              body: "- api#3",
              updated_at: "2026-11-03T08:00:00Z",
            }),
          ],
        }),
      ],
    })

    const answer = await imported(await importEpics())

    expect(answer).toEqual({ epics: 2, issues: 3, skipped: { ...NONE_SKIPPED, claimed: 1 } })
    expect(await planOf(`${API}#3`)).toMatchObject({ epic: "Newer" })
  })

  it("adds an issue that several epics list to the open one updated last", async () => {
    const { importEpics } = await importing({
      orgs: [
        importOrg({
          web: [
            epicIssue("web", 5, {
              title: "Older",
              body: "- api#3",
              updated_at: "2026-10-20T08:00:00Z",
            }),
            epicIssue("web", 6, {
              title: "Newer",
              body: "- api#3",
              updated_at: "2026-11-03T08:00:00Z",
            }),
            epicIssue("web", 7, {
              title: "Closed later",
              body: "- api#3",
              state: "closed",
              closed_at: "2026-11-05T08:00:00Z",
              updated_at: "2026-11-05T08:00:00Z",
            }),
          ],
        }),
      ],
    })

    const answer = await imported(await importEpics())

    expect(answer).toEqual({ epics: 4, issues: 3, skipped: { ...NONE_SKIPPED, claimed: 3 } })
    expect(await planOf(`${API}#3`)).toMatchObject({ epic: "Newer" })
  })

  describe("a child that two epics list", () => {
    /** acme, where api#7 "Newer", updated after web#1 "Checkout", lists api#3 too. */
    const twoEpics = () =>
      importing({
        orgs: [
          importOrg({
            api: [
              epicIssue("api", 7, {
                title: "Newer",
                body: "- #3",
                updated_at: "2026-11-03T08:00:00Z",
              }),
            ],
          }),
        ],
      })

    it("counts it claimed once when the first of them holds it", async () => {
      const { importEpics } = await twoEpics()
      await imported(await importEpics())

      const again = await imported(await importEpics())

      expect(again).toEqual({ epics: 0, issues: 0, skipped: { ...NONE_SKIPPED, claimed: 1 } })
      expect(await planOf(`${API}#3`)).toMatchObject({ epic: "Newer", revision: 1 })
    })

    it("counts it claimed once when the second of them holds it", async () => {
      const { importEpics } = await twoEpics()
      expect(await imported(await importEpics({ repos: ["web"] }))).toEqual({
        epics: 1,
        issues: 3,
        skipped: NONE_SKIPPED,
      })

      const answer = await imported(await importEpics())

      expect(answer).toEqual({ epics: 1, issues: 0, skipped: { ...NONE_SKIPPED, claimed: 1 } })
      expect(await planOf(`${API}#3`)).toMatchObject({ epic: "Checkout", revision: 1 })
    })

    it("counts it claimed twice when a third epic holds it", async () => {
      const { importEpics, join, addEpic } = await twoEpics()
      const manual = await addEpic("Manual")
      expect((await join("api", 3, API, manual.id)).status).toBe(200)

      const answer = await imported(await importEpics())

      expect(answer).toEqual({ epics: 2, issues: 2, skipped: { ...NONE_SKIPPED, claimed: 2 } })
      expect(await planOf(`${API}#3`)).toMatchObject({ epic: "Manual", revision: 1 })
    })

    it("leaves it out when the first holds 200, and counts it full for each of them", async () => {
      const { importEpics, join } = await twoEpics()
      await imported(await importEpics())
      expect((await join("api", 3, API, null)).status).toBe(200)
      const newer = (await epicRows()).find(({ title }) => title === "Newer")
      await fillEpic(newer?.id, 200)

      const again = await imported(await importEpics())

      expect(again).toEqual({ epics: 0, issues: 0, skipped: { ...NONE_SKIPPED, full: 2 } })
      expect(await planOf(`${API}#3`)).toMatchObject({ epic: null })
    })
  })

  it("keeps the epic a member gave a child, and counts it claimed", async () => {
    const { importEpics, join, addEpic } = await importing()
    const manual = await addEpic("Manual")
    expect((await join("web", 2, WEB, manual.id)).status).toBe(200)
    const before = await planOf(`${WEB}#2`)

    const answer = await imported(await importEpics())

    expect(answer).toEqual({ epics: 1, issues: 2, skipped: { ...NONE_SKIPPED, claimed: 1 } })
    expect(await planOf(`${WEB}#2`)).toEqual({ ...before, epic: "Manual" })
  })

  it("skips pull requests and children the user cannot read, and names no repository", async () => {
    const org = importOrg({
      epic: { body: "- #2\n- api#8\n- secret#4", timeline: [] },
      api: [
        boardIssue("api", 8, {
          title: "Pull",
          pull_request: { merged: false, draft: false, html_url: "" },
        }),
      ],
    })
    org.repos.push(
      boardRepo("secret", { hiddenFrom: ["grace"], issues: [boardIssue("secret", 4)] }),
    )
    const { importEpics, cookies } = await importing({ orgs: [org] })

    const response = await importEpics({}, cookies.grace)
    const text = await response.text()

    expect(response.status).toBe(200)
    expect(JSON.parse(text)).toEqual({
      epics: 1,
      issues: 1,
      skipped: { ...NONE_SKIPPED, pulls: 1, unavailable: 1 },
    })
    expect(text).not.toContain("secret")
    expect((await plans()).map(({ issue, updatedBy }) => [issue, updatedBy])).toEqual([
      [`${WEB}#2`, "grace"],
    ])
  })
})

describe("who may import", () => {
  /** Requests that read a repository or the organization's labels. */
  const repoReads = (requests: ReadonlyArray<{ readonly path: string }>) =>
    requests.filter(({ path }) => path.startsWith("/api/v1/repos/") || path.endsWith("/labels"))

  it("answers 403 to a non-member before reading a repository, and writes nothing", async () => {
    const { importEpics, cookies, forgejo } = await importing()

    const response = await importEpics({}, cookies.linus)

    expect(await errorOf(response)).toEqual({
      status: 403,
      error: "Only members of acme can import its epics",
    })
    expect(repoReads(forgejo.requests)).toEqual([])
    expect(await everyRow()).toEqual([[], [], []])
  })

  it("answers 404 for an organization Forgejo does not show the user", async () => {
    const { importEpics, forgejo } = await importing({
      orgs: [importOrg(), globex({ hiddenFrom: ["ada"] })],
    })

    const response = await importEpics({ org: "globex", repos: ["ops"] })

    expect(response.status).toBe(404)
    expect(repoReads(forgejo.requests)).toEqual([])
    expect(await everyRow()).toEqual([[], [], []])
  })

  it.each([
    ["does not exist", "ada", "nope is not in acme, or you cannot read it"],
    ["the user cannot read", "grace", "secret is not in acme, or you cannot read it"],
  ])(
    "answers 400 naming a requested repository that %s, and writes nothing",
    async (_, user, said) => {
      const org = importOrg()
      org.repos.push(boardRepo("secret", { hiddenFrom: ["grace"] }))
      const { importEpics, cookies } = await importing({ orgs: [org] })
      const name = said.split(" ")[0]

      const response = await importEpics(
        { repos: ["web", name] },
        cookies[user as keyof typeof cookies],
      )

      expect(await errorOf(response)).toEqual({
        status: 400,
        code: "repos_unavailable",
        error: `${said}. Check the names and your access, then import again.`,
      })
      expect(await everyRow()).toEqual([[], [], []])
    },
  )

  it("answers 400 naming every requested repository it cannot read", async () => {
    const { importEpics } = await importing()

    const response = await importEpics({ repos: ["web", "nope", "gone"] })

    expect(await errorOf(response)).toMatchObject({
      status: 400,
      code: "repos_unavailable",
      error:
        "nope, gone are not in acme, or you cannot read them. Check the names and your access, then import again.",
    })
  })

  it("answers 400 naming a requested repository it cannot read when another read fails", async () => {
    const { importEpics } = await importing({
      intercept: (_, path) =>
        path === "/api/v1/repos/acme/api/issues/3"
          ? new Response(null, { status: 500 })
          : undefined,
    })

    const response = await importEpics({ repos: ["web", "nope"] })

    expect(await errorOf(response)).toEqual({
      status: 400,
      code: "repos_unavailable",
      error:
        "nope is not in acme, or you cannot read it. Check the names and your access, then import again.",
    })
    expect(await everyRow()).toEqual([[], [], []])
  })

  it("answers 400 naming a requested repository hidden before the import reads it again", async () => {
    const { importEpics, forgejo } = await importing({
      intercept: onRequest("/api/v1/repos/acme/web", 2, () => {
        forgejo.repo("acme", "web").hiddenFrom = ["ada"]
      }),
    })

    const response = await importEpics({ repos: ["web"] })

    expect(forgejo.repo("acme", "web").hiddenFrom).toEqual(["ada"])
    expect(await errorOf(response)).toEqual({
      status: 400,
      code: "repos_unavailable",
      error:
        "web is not in acme, or you cannot read it. Check the names and your access, then import again.",
    })
    expect(await everyRow()).toEqual([[], [], []])
  })

  it.each([
    [
      "moved to another organization",
      (forgejo: FakeForgejo) => forgejo.transferRepo("acme", "shop", "globex"),
      "web is no longer in acme",
    ],
    [
      "hidden from the user",
      (forgejo: FakeForgejo) => {
        forgejo.repo("acme", "shop").hiddenFrom = ["ada"]
      },
      "web is not in acme, or you cannot read it",
    ],
  ])(
    "answers 400 naming a requested repository as sent when, renamed, it is %s before the import reads it again",
    async (_, change, said) => {
      const { importEpics, forgejo } = await importing({
        orgs: [importOrg({ epic: { timeline: [] } }), globex()],
        intercept: onRequest("/api/v1/repos/acme/shop", 2, () => change(forgejo)),
      })
      forgejo.renameRepo("acme", "web", "shop")

      const response = await importEpics({ repos: ["web"] })

      expect(await errorOf(response)).toEqual({
        status: 400,
        code: "repos_unavailable",
        error: `${said}. Check the names and your access, then import again.`,
      })
      expect(await everyRow()).toEqual([[], [], []])
    },
  )

  it("refreshes a token Forgejo refuses while it reads, and imports", async () => {
    const timeline = "/api/v1/repos/acme/web/issues/1/timeline"
    const { importEpics, forgejo } = await importing({
      intercept: onRequest(timeline, 1, () => forgejo.revokeAccessTokens()),
    })

    const answer = await imported(await importEpics({ repos: ["web"] }))

    const runs = forgejo.requests.filter(
      ({ path, query }) => path === timeline && query.get("page") === "1",
    )
    expect(new Set(runs.map(({ authorization }) => authorization)).size).toBe(2)
    expect(answer).toEqual({ epics: 1, issues: 3, skipped: NONE_SKIPPED })
  })

  it.each([0, 21])("answers 400 to %i repositories before reading anything", async (count) => {
    const { importEpics, forgejo } = await importing()
    const before = forgejo.requests.length

    const response = await importEpics({
      repos: Array.from({ length: count }, (_, index) => `repo${index}`),
    })

    expect(response.status).toBe(400)
    expect(forgejo.requests).toHaveLength(before)
    expect(await everyRow()).toEqual([[], [], []])
  })
})

describe("an imported epic's title", () => {
  it("stays when the import runs again after its issue was renamed, as the dry run says", async () => {
    const { importEpics, forgejo, get } = await importing()
    await imported(await importEpics())
    const issue = forgejo.issue("acme", "web", 1)
    if (issue === undefined) throw new Error("no web#1")
    issue.title = "Replacement title"

    const response = await importEpics({ dryRun: true })
    expect(response.status).toBe(200)
    const preview = (await response.json()) as ImportEpicsPreview
    expect(await imported(await importEpics())).toMatchObject({ epics: 0 })

    const open = (await (await get("/api/epics/open?org=acme")).json()) as OpenEpics
    expect(open.epics.map(({ title }) => title)).toEqual(["Checkout"])
    // The dry run's warning says what the import copies: the title of a new epic only.
    const { privacyNote } = previewText(preview)
    expect(privacyNote).toContain("copies the title of each new epic it adds")
    expect(privacyNote).toContain("An epic it imported before keeps its title.")
  })

  it.each([
    ["a byte order mark first, which Go keeps and JavaScript trims", "﻿Checkout", "Checkout"],
    ["a next line last, which Go trims and JavaScript keeps", "Checkout\u0085", "Checkout\u0085"],
    ["a NUL", "Check\u0000out", "Checkout"],
    ["a lone surrogate", "Check\udc00out", "Check�out"],
    ["300 characters", "x".repeat(300), "x".repeat(255)],
    ["256 emoji", "🚀".repeat(256), "🚀".repeat(255)],
    ["a space as its 255th character", `${"x".repeat(254)} yz`, "x".repeat(254)],
    ["nothing but a byte order mark", "﻿", "acme/web#1"],
  ])("takes %s as the dry run says, and closes with it", async (_, title, stored) => {
    const { importEpics, get, post } = await importing({ orgs: [importOrg({ epic: { title } })] })

    const preview = await importEpics({ dryRun: true })
    await imported(await importEpics())

    expect(await preview.json()).toEqual({ preview: [{ title: stored, private: true }], unread: 0 })
    const open = (await (await get("/api/epics/open?org=acme")).json()) as OpenEpics
    expect(open.epics.map(({ title }) => title)).toEqual([stored])
    const closed = await post("/api/epics/update", {
      org: "acme",
      epic: open.epics[0]?.id,
      version: 1,
      title: stored,
      state: "closed",
    })
    expect(closed.status).toBe(200)
    expect(((await closed.json()) as EpicResult).epic).toMatchObject({
      title: stored,
      state: "closed",
      version: 2,
    })
  })
})

describe("the limit of 100 open epics", () => {
  it("adds the 100th open epic", async () => {
    const { importEpics } = await importing()
    await fillEpics(99)

    expect(await imported(await importEpics())).toMatchObject({ epics: 1, issues: 3 })
  })

  it("adds a closed epic beside 100 open ones", async () => {
    const closedAt = "2026-11-02T09:00:00Z"
    const { importEpics } = await importing({
      orgs: [importOrg({ epic: { state: "closed", closed_at: closedAt, updated_at: closedAt } })],
    })
    await fillEpics(100)

    expect(await imported(await importEpics())).toMatchObject({ epics: 1, issues: 3 })
  })

  it("answers 400 to a 101st, on a dry run too, and writes nothing, not even a child", async () => {
    const { importEpics, join } = await importing({
      orgs: [importOrg({ api: [epicIssue("api", 7, { title: "Platform", body: "- #3" })] })],
    })
    await imported(await importEpics({ repos: ["web"] }))
    expect((await join("web", 2, WEB, null)).status).toBe(200)
    await fillEpics(99)
    const before = await everyRow()

    const dryRun = await importEpics({ dryRun: true })
    const response = await importEpics()

    for (const answer of [dryRun, response]) {
      expect(await errorOf(answer)).toEqual({
        status: 400,
        error: "An organization can have at most 100 open epics",
      })
    }
    expect(await everyRow()).toEqual(before)
  })
})

describe("a write between the import's reads and its batch", () => {
  it("adds nothing when members open the 100th epic meanwhile", async () => {
    const { importEpics, addEpic, beforeImport } = await importing()
    await fillEpics(99)
    beforeImport(() => addEpic("The hundredth"))

    const response = await importEpics()

    expect(await errorOf(response)).toEqual({
      status: 400,
      error: "An organization can have at most 100 open epics",
    })
    expect(await epicRows()).toHaveLength(100)
    expect(await plans()).toEqual([])
  })

  it("keeps the epic a member gave a child meanwhile, and counts it claimed", async () => {
    const { importEpics, join, addEpic, beforeImport } = await importing()
    const manual = await addEpic("Manual")
    beforeImport(async () => expect((await join("web", 2, WEB, manual.id)).status).toBe(200))

    const answer = await imported(await importEpics())

    expect(answer).toEqual({ epics: 1, issues: 2, skipped: { ...NONE_SKIPPED, claimed: 1 } })
    expect(await planOf(`${WEB}#2`)).toMatchObject({ epic: "Manual", revision: 1 })
  })

  it("keeps a placement made meanwhile, and adds the issue to the epic", async () => {
    const { importEpics, post, beforeImport } = await importing()
    const sprint = await addSprint(post)
    let placed: Awaited<ReturnType<typeof planOf>>
    beforeImport(async () => {
      expect((await post("/api/plan/place", sprintPlacement("web", 2, sprint.id))).status).toBe(200)
      placed = await planOf(`${WEB}#2`)
    })

    const answer = await imported(await importEpics())

    expect(answer).toEqual({ epics: 1, issues: 3, skipped: NONE_SKIPPED })
    expect(placed).toMatchObject({ sprint: sprint.id, listChanges: 1, revision: 1 })
    expect(await planOf(`${WEB}#2`)).toEqual({ ...placed, epic: "Checkout", revision: 2 })
  })

  it("ranks its new plans after the last rank it read, beside a plan placed at the end meanwhile", async () => {
    const { importEpics, post, beforeImport } = await importing({
      orgs: [importOrg({ web: [boardIssue("web", 5), boardIssue("web", 6)] })],
    })
    expect((await post("/api/plan/place", backlogPlacement("web", 6))).status).toBe(200)
    beforeImport(async () =>
      expect((await post("/api/plan/place", backlogPlacement("web", 5))).status).toBe(200),
    )

    const answer = await imported(await importEpics())

    expect(answer).toEqual({ epics: 1, issues: 3, skipped: NONE_SKIPPED })
    const ranked = await plans()
    expect(ranked[0]?.issue).toBe(`${WEB}#6`)
    expect(ranked.map(({ issue }) => issue).sort()).toEqual(
      [`${API}#3`, `${WEB}#2`, `${WEB}#4`, `${WEB}#5`, `${WEB}#6`].sort(),
    )
    expect(new Set(ranked.map(({ rank }) => rank)).size).toBe(5)
  })

  it("acts as a rerun when an import of the same repositories lands meanwhile", async () => {
    const { importEpics, beforeImport, cookies } = await importing()
    let other: ImportEpicsResult | undefined
    let saved: unknown
    beforeImport(async () => {
      other = await imported(await importEpics({}, cookies.grace))
      saved = await everyRow()
    })

    const answer = await imported(await importEpics())

    expect(other).toEqual({ epics: 1, issues: 3, skipped: NONE_SKIPPED })
    expect(answer).toEqual({ epics: 0, issues: 0, skipped: NONE_SKIPPED })
    expect(await everyRow()).toEqual(saved)
    expect((await plans()).map(({ revision, updatedBy }) => [revision, updatedBy])).toEqual([
      [1, "grace"],
      [1, "grace"],
      [1, "grace"],
    ])
  })

  it("gives two imports at once distinct ranks, though both read the same last rank", async () => {
    const { importEpics, beforeImport } = await importing({
      orgs: [
        importOrg({
          epic: { body: "- #2", timeline: [] },
          api: [epicIssue("api", 7, { title: "Platform", body: "- #8" }), boardIssue("api", 8)],
        }),
      ],
    })
    let other: ImportEpicsResult | undefined
    beforeImport(async () => {
      other = await imported(await importEpics({ repos: ["api"] }))
    })

    const answer = await imported(await importEpics({ repos: ["web"] }))

    expect(answer).toEqual({ epics: 1, issues: 1, skipped: NONE_SKIPPED })
    expect(other).toEqual({ epics: 1, issues: 1, skipped: NONE_SKIPPED })
    const ranks = (await plans()).map(({ issue, rank }) => [issue, rank])
    expect(ranks.map(([issue]) => issue).sort()).toEqual([`${API}#8`, `${WEB}#2`])
    expect(new Set(ranks.map(([, rank]) => rank)).size).toBe(2)
  })
})

describe("children named by a repository's other names", () => {
  const RENAMED = {
    status: 503,
    code: "import_incomplete",
    error: "A repository was renamed while Tabulo read it, so nothing was imported. Try again.",
  }

  it("adds a child named by its repository's old name, and by its new one, to its issue once", async () => {
    const { importEpics, forgejo } = await importing({
      orgs: [importOrg({ epic: { body: "- #2\n- api#3\n- core#3" } })],
    })
    forgejo.renameRepo("acme", "api", "core")

    const answer = await imported(await importEpics({ repos: ["web", "core"] }))

    expect(answer).toEqual({ epics: 1, issues: 3, skipped: NONE_SKIPPED })
    expect(await planOf(`${API}#3`)).toMatchObject({ epic: "Checkout" })
  })

  it("counts a pull request named by its repository's old name, and by its new one, once", async () => {
    const pull = { pull_request: { merged: false, draft: false, html_url: "" } }
    const { importEpics, forgejo } = await importing({
      orgs: [
        importOrg({
          epic: { body: "- api#8\n- core#8", timeline: [] },
          api: [boardIssue("api", 8, { title: "Pull", ...pull })],
        }),
      ],
    })
    forgejo.renameRepo("acme", "api", "core")

    const answer = await imported(await importEpics({ repos: ["web", "core"] }))

    expect(answer).toEqual({ epics: 1, issues: 0, skipped: { ...NONE_SKIPPED, pulls: 1 } })
  })

  it("adds each epic once when the request names its repository by two names", async () => {
    const { importEpics, forgejo } = await importing({
      orgs: [
        importOrg({
          api: [epicIssue("api", 7, { title: "Platform", body: "- #8" }), boardIssue("api", 8)],
        }),
      ],
    })
    forgejo.renameRepo("acme", "api", "core")

    const answer = await imported(await importEpics({ repos: ["web", "api", "core"] }))

    expect(answer).toEqual({ epics: 2, issues: 4, skipped: NONE_SKIPPED })
    expect((await epicRows()).map(({ title }) => title).sort()).toEqual(["Checkout", "Platform"])
  })

  it("adds a child of a repository moved to another organization to its issue there", async () => {
    const { importEpics, forgejo } = await importing({ orgs: [importOrg(), globex()] })
    forgejo.transferRepo("acme", "api", "globex")

    const answer = await imported(await importEpics({ repos: ["web"] }))

    expect(answer).toEqual({ epics: 1, issues: 3, skipped: NONE_SKIPPED })
    expect(await planOf(`${API}#3`)).toMatchObject({ epic: "Checkout" })
  })

  describe("a requested repository moved to another organization", () => {
    const MOVED = {
      status: 400,
      code: "repos_unavailable",
      error: "web is no longer in acme. Check the names and your access, then import again.",
    }

    /** Globex, whose api#3 of repository 9 the moved epic's `- api#3` names there. */
    const globexApi = () =>
      globex({
        repos: [
          boardRepo("api", {
            id: 9,
            issues: [
              boardIssue("api", 3, {
                html_url: "https://forgejo.example/globex/api/issues/3",
                repository: { id: 9, name: "api", owner: "globex", full_name: "globex/api" },
              }),
            ],
          }),
        ],
      })

    /** acme of importOrg with `epic`, whose web lists #100 before its epic. */
    const pagedWeb = (epic: Partial<FakeIssue> = {}) => {
      const org = importOrg({ epic })
      org.repos.find(({ name }) => name === "web")?.issues.unshift(boardIssue("web", 100))
      return org
    }

    /** Moves acme/web to Globex, where its epic's description says `- api#3`. */
    const moveWeb = (forgejo: FakeForgejo) => {
      forgejo.transferRepo("acme", "web", "globex")
      const epic = forgejo.issue("globex", "web", 1)
      if (epic !== undefined) epic.body = "- api#3"
    }

    it("answers 400 naming it, and writes nothing", async () => {
      const { importEpics, forgejo } = await importing({
        orgs: [importOrg({ epic: { body: "", timeline: [] } }), globexApi()],
      })
      moveWeb(forgejo)

      const response = await importEpics({ repos: ["web"] })

      expect(await errorOf(response)).toEqual(MOVED)
      expect(await everyRow()).toEqual([[], [], []])
    })

    it("answers the same when it moves between two pages of its issues", async () => {
      const { importEpics, forgejo } = await importing({
        orgs: [pagedWeb({ body: "", timeline: [] }), globexApi()],
        maxPageSize: 1,
        intercept: onRequest("/api/v1/repos/acme/web/issues", 3, () => moveWeb(forgejo)),
      })

      const response = await importEpics({ repos: ["web"] })

      expect(forgejo.issue("globex", "web", 1)).toBeDefined()
      expect(await errorOf(response)).toEqual(MOVED)
      expect(await everyRow()).toEqual([[], [], []])
    })

    it("answers the same when it moves away between two pages of its issues, and back", async () => {
      const moves: Array<string> = []
      const away = onRequest("/api/v1/repos/acme/web/issues", 3, () => {
        moveWeb(forgejo)
        moves.push("away")
      })
      const back = onRequest("/api/v1/repos/acme/web/issues/1/timeline", 1, () => {
        forgejo.transferRepo("globex", "web", "acme")
        moves.push("back")
      })
      const { importEpics, forgejo } = await importing({
        orgs: [pagedWeb({ body: "", timeline: [] }), globexApi()],
        maxPageSize: 1,
        intercept: (method, path) => away(method, path) ?? back(method, path),
      })

      const response = await importEpics({ repos: ["web"] })

      expect(moves).toEqual(["away", "back"])
      expect(await errorOf(response)).toEqual(MOVED)
      expect(await everyRow()).toEqual([[], [], []])
    })

    it("answers the same when it moves before the import reads it again", async () => {
      const { importEpics, forgejo } = await importing({
        orgs: [importOrg(), globex()],
        intercept: onRequest("/api/v1/repos/acme/web", 2, () =>
          forgejo.transferRepo("acme", "web", "globex"),
        ),
      })

      const response = await importEpics({ repos: ["web"] })

      expect(forgejo.issue("globex", "web", 1)).toBeDefined()
      expect(await errorOf(response)).toEqual(MOVED)
      expect(await everyRow()).toEqual([[], [], []])
    })

    it("still adds a child whose repository moves between two pages", async () => {
      const { importEpics, forgejo } = await importing({
        orgs: [pagedWeb(), globex()],
        maxPageSize: 1,
        intercept: onRequest("/api/v1/repos/acme/web/issues", 3, () =>
          forgejo.transferRepo("acme", "api", "globex"),
        ),
      })

      const answer = await imported(await importEpics({ repos: ["web"] }))

      expect(forgejo.issue("globex", "api", 3)).toBeDefined()
      expect(answer).toEqual({ epics: 1, issues: 3, skipped: NONE_SKIPPED })
      expect(await planOf(`${API}#3`)).toMatchObject({ epic: "Checkout" })
    })
  })

  /** Renames web to legacy and next to web when the import reads web#1's timeline. */
  const swappingAtTimeline = (forgejo: () => FakeForgejo, change: () => void = () => {}) => {
    const swap = { done: false }
    return {
      swap,
      intercept: (_: string, path: string) => {
        if (!swap.done && path === "/api/v1/repos/acme/web/issues/1/timeline") {
          swap.done = true
          forgejo().renameRepo("acme", "web", "legacy")
          forgejo().renameRepo("acme", "next", "web")
          change()
        }
        return undefined
      },
    }
  }

  it("writes nothing when the epic's name changes hands before it looks up a child", async () => {
    const old = { state: "closed" as const, closed_at: "2025-01-01T00:00:00Z" }
    const org = acme([
      boardRepo("web", {
        id: WEB,
        issues: [
          epicIssue("web", 1, { title: "Checkout", body: "- #2" }),
          boardIssue("web", 2, { title: "Cart", ...old, updated_at: old.closed_at }),
        ],
      }),
      boardRepo("next", { id: 3, issues: [boardIssue("next", 1), boardIssue("next", 2)] }),
    ])
    let forgejo: FakeForgejo | undefined
    const { swap, intercept } = swappingAtTimeline(() => forgejo as FakeForgejo)
    const context = await importing({ orgs: [org], intercept })
    forgejo = context.forgejo

    const response = await context.importEpics({ repos: ["web"] })

    expect(swap.done).toBe(true)
    expect(await errorOf(response)).toEqual(RENAMED)
    expect(await everyRow()).toEqual([[], [], []])
  })

  it("writes nothing when the epic's name changes hands before it reads the epic's timeline", async () => {
    const org = acme([
      boardRepo("web", {
        id: WEB,
        issues: [epicIssue("web", 1, { title: "Checkout", body: "", timeline: [] })],
      }),
      boardRepo("next", {
        id: 3,
        issues: [
          boardIssue("next", 1, {
            timeline: [{ type: "issue_ref", from: { owner: "acme", repo: "api", number: 3 } }],
          }),
        ],
      }),
      boardRepo("api", {
        id: API,
        issues: [boardIssue("api", 3, { body: "Part of acme/next#1" })],
      }),
    ])
    let forgejo: FakeForgejo | undefined
    const { swap, intercept } = swappingAtTimeline(
      () => forgejo as FakeForgejo,
      () => {
        const referrer = forgejo?.issue("acme", "api", 3)
        if (referrer !== undefined) referrer.body = "Part of acme/web#1"
      },
    )
    const context = await importing({ orgs: [org], intercept })
    forgejo = context.forgejo

    const response = await context.importEpics({ repos: ["web"] })

    expect(swap.done).toBe(true)
    expect(await errorOf(response)).toEqual(RENAMED)
    expect(await everyRow()).toEqual([[], [], []])
  })

  it("writes nothing when a name changes hands while it reads", async () => {
    const org = importOrg({
      epic: { timeline: [{ type: "issue_ref", from: { owner: "acme", repo: "api", number: 3 } }] },
    })
    org.repos.push(
      boardRepo("next", { issues: [boardIssue("next", 3, { body: "Part of acme/web#1" })] }),
    )
    let swapped = false
    const { importEpics, forgejo } = await importing({
      orgs: [org],
      intercept: (method, path) => {
        if (method === "GET" && path === "/api/v1/repos/acme/web/issues/1/timeline" && !swapped) {
          swapped = true
          forgejo.renameRepo("acme", "api", "legacy")
          forgejo.renameRepo("acme", "next", "api")
        }
        return undefined
      },
    })

    const response = await importEpics()

    expect(swapped).toBe(true)
    expect(await errorOf(response)).toEqual(RENAMED)
    expect(await everyRow()).toEqual([[], [], []])
  })
})

/**
 * acme, whose web has `epics` open epics from web#1001 on, each listing `each` issues of web closed
 * on 2026-09-01, before the Done window, so no listing holds them and each needs a lookup.
 */
const longDoneEpics = (epics: number, each: number) => {
  const done = { state: "closed" as const, closed_at: "2026-09-01T08:00:00Z" }
  const children = (epic: number) =>
    Array.from({ length: each }, (_, child) => 1_100 + epic * each + child)
  return acme([
    boardRepo("web", {
      id: WEB,
      issues: [
        ...Array.from({ length: epics }, (_, epic) =>
          epicIssue("web", 1_001 + epic, {
            title: `Epic ${epic}`,
            body: children(epic)
              .map((number) => `- #${number}`)
              .join("\n"),
          }),
        ),
        ...Array.from({ length: epics * each }, (_, child) =>
          boardIssue("web", 1_100 + child, { ...done, updated_at: done.closed_at }),
        ),
      ],
    }),
  ])
}

/** How many issues of acme/web the import looked up one by one. */
const lookups = (forgejo: FakeForgejo) =>
  forgejo.requests.filter(({ path }) => /^\/api\/v1\/repos\/acme\/web\/issues\/\d+$/.test(path))
    .length

describe("children past the detector's 200 lookups", () => {
  it("looks them up from the pages left, and adds them", async () => {
    const { importEpics } = await importing({ orgs: [longDoneEpics(2, 110)] })

    const preview = await importEpics({ repos: ["web"], dryRun: true })
    const answer = await imported(await importEpics({ repos: ["web"] }))

    expect(await preview.json()).toMatchObject({ unread: 0 })
    expect(answer).toEqual({ epics: 2, issues: 220, skipped: NONE_SKIPPED })
    expect(await imported(await importEpics({ repos: ["web"] }))).toEqual({
      epics: 0,
      issues: 0,
      skipped: NONE_SKIPPED,
    })
  })

  it("adds what it read, and counts the children no page was left for as unread, on a dry run too", {
    timeout: 60_000,
  }, async () => {
    const { importEpics, forgejo } = await importing({ orgs: [longDoneEpics(4, 200)] })

    const preview = await importEpics({ repos: ["web"], dryRun: true })
    const read = lookups(forgejo)
    const answer = await imported(await importEpics({ repos: ["web"] }))

    // 800 pages: a page each of labels, open issues, and closed issues, 4 timelines, and 793
    // lookups, of which the detector makes 200.
    expect(read).toBe(793)
    expect(await preview.json()).toEqual({
      preview: [0, 1, 2, 3].map((epic) => ({ title: `Epic ${epic}`, private: true })),
      unread: 7,
    })
    expect(answer).toEqual({ epics: 4, issues: 793, skipped: { ...NONE_SKIPPED, unread: 7 } })
    const held = await env.DB.prepare(
      `SELECT epics.title, count(*) AS held FROM issue_plans
       JOIN epics ON epics.id = issue_plans.epic_id GROUP BY epics.title ORDER BY epics.title`,
    ).all()
    expect(held.results).toEqual([
      { title: "Epic 0", held: 200 },
      { title: "Epic 1", held: 200 },
      { title: "Epic 2", held: 200 },
      { title: "Epic 3", held: 193 },
    ])
  })
})

describe("a reference that no issue can have", () => {
  // #12345678901 parses as a reference, but no card key, so no issue, has 11 digits.
  const NO_ISSUE = 12_345_678_901
  const range = (from: number, count: number) =>
    Array.from({ length: count }, (_, index) => from + index)
  const listing = (numbers: ReadonlyArray<number>) =>
    numbers.map((number) => `- #${number}`).join("\n")
  /** Issues of web closed in 2025, before the Done window, so each needs a lookup. */
  const longDone = (numbers: ReadonlyArray<number>) =>
    numbers.map((number) =>
      boardIssue("web", number, {
        state: "closed",
        closed_at: "2025-01-01T09:00:00Z",
        updated_at: "2025-01-01T09:00:00Z",
      }),
    )

  it("counts it unavailable past the detector's lookups, on a dry run too", async () => {
    const org = acme([
      boardRepo("web", {
        id: WEB,
        issues: [
          epicIssue("web", 1, { title: "First", body: listing(range(10, 200)) }),
          epicIssue("web", 2, { title: "Second", body: listing([NO_ISSUE]) }),
          ...longDone(range(10, 200)),
        ],
      }),
    ])
    const { importEpics } = await importing({ orgs: [org] })

    const preview = await importEpics({ repos: ["web"], dryRun: true })
    const answer = await imported(await importEpics({ repos: ["web"] }))

    expect(await preview.json()).toMatchObject({ unread: 0 })
    expect(answer).toEqual({ epics: 2, issues: 200, skipped: { ...NONE_SKIPPED, unavailable: 1 } })
  })

  it("leaves its page to a child that can be read", { timeout: 60_000 }, async () => {
    const children = range(10, 792)
    const listed = [...children.slice(0, 200), NO_ISSUE, ...children.slice(200)]
    const org = acme([
      boardRepo("web", {
        id: WEB,
        issues: [
          ...range(1, 4).map((epic) =>
            epicIssue("web", epic, {
              title: `Epic ${epic}`,
              body: listing(listed.slice(200 * (epic - 1), 200 * epic)),
            }),
          ),
          // A second page of open issues leaves 792 of the 800 pages to the lookups, besides the
          // labels, the closed issues, and 4 timelines: one for each child that can be read.
          ...range(2_000, 47).map((number) => boardIssue("web", number)),
          ...longDone(children),
        ],
      }),
    ])
    const { importEpics } = await importing({ orgs: [org] })

    const answer = await imported(await importEpics({ repos: ["web"] }))

    expect(answer).toEqual({ epics: 4, issues: 792, skipped: { ...NONE_SKIPPED, unavailable: 1 } })
    expect(await planOf(`${WEB}#801`)).toMatchObject({ epic: "Epic 4" })
  })

  it.each([
    ["among the detector's lookups", 1],
    ["past the detector's lookups", 5],
  ])("counts it unavailable %s, after open issues", async (_, listedIn) => {
    const body = (epic: number) =>
      epic === listedIn ? listing([...range(500, 199), NO_ISSUE]) : listing(range(100, 200))
    const org = importOrg({
      epic: { body: body(1), timeline: [] },
      web: [
        epicIssue("web", 5, { title: "More", body: body(5) }),
        ...longDone(range(100, 200)),
        ...range(500, 199).map((number) => boardIssue("web", number)),
      ],
    })
    const { importEpics } = await importing({ orgs: [org] })

    const preview = await importEpics({ repos: ["web"], dryRun: true })
    const answer = await imported(await importEpics({ repos: ["web"] }))

    expect(await preview.json()).toMatchObject({ unread: 0 })
    expect(answer).toEqual({ epics: 2, issues: 399, skipped: { ...NONE_SKIPPED, unavailable: 1 } })
  })
})

/**
 * acme, whose web holds an open epic for each count of `lists`, from web#1 "Epic 1" on, each
 * listing that many issues of web closed on 2026-09-01, before the Done window, and `fillers`
 * other open issues. With one issue to a page, the labels take 5 pages and the listings
 * 1 + `lists.length` + `fillers`, which leaves 794 - `lists.length` - `fillers` of the 800.
 */
const crowdedWeb = (lists: ReadonlyArray<number>, fillers: number) => {
  const done = { state: "closed" as const, closed_at: "2026-09-01T08:00:00Z" }
  const first = lists.map((_, epic) => 1_000 + lists.slice(0, epic).reduce((a, b) => a + b, 0))
  const children = lists.reduce((a, b) => a + b, 0)
  return acme([
    boardRepo("web", {
      id: WEB,
      issues: [
        ...lists.map((count, epic) =>
          epicIssue("web", 1 + epic, {
            title: `Epic ${1 + epic}`,
            body: Array.from(
              { length: count },
              (_, child) => `- #${(first[epic] ?? 0) + child}`,
            ).join("\n"),
            timeline: [],
          }),
        ),
        ...Array.from({ length: fillers }, (_, filler) => boardIssue("web", 100 + filler)),
        ...Array.from({ length: children }, (_, child) =>
          boardIssue("web", 1_000 + child, { ...done, updated_at: done.closed_at }),
        ),
      ],
    }),
  ])
}

describe("an import whose detector takes the last page", () => {
  it("adds every child the detector looked up", { timeout: 120_000 }, async () => {
    // 153 pages left: one for the epic's timeline and 152 for the detector's lookups.
    const { importEpics, forgejo } = await importing({
      orgs: [crowdedWeb([152], 640)],
      maxPageSize: 1,
    })

    const preview = await importEpics({ repos: ["web"], dryRun: true })
    const read = lookups(forgejo)
    const answer = await imported(await importEpics({ repos: ["web"] }))

    expect(read).toBe(152)
    expect(await preview.json()).toEqual({
      preview: [{ title: "Epic 1", private: true }],
      unread: 0,
    })
    expect(answer).toEqual({ epics: 1, issues: 152, skipped: NONE_SKIPPED })
  })

  it("counts the children past its 200 lookups as unread", { timeout: 120_000 }, async () => {
    // 202 pages left: two for the epics' timelines and 200 for the detector's lookups.
    const { importEpics, forgejo } = await importing({
      orgs: [crowdedWeb([200, 10], 590)],
      maxPageSize: 1,
    })

    const preview = await importEpics({ repos: ["web"], dryRun: true })
    const read = lookups(forgejo)
    const answer = await imported(await importEpics({ repos: ["web"] }))

    expect(read).toBe(200)
    expect(await preview.json()).toEqual({
      preview: [1, 2].map((epic) => ({ title: `Epic ${epic}`, private: true })),
      unread: 10,
    })
    expect(answer).toEqual({ epics: 2, issues: 200, skipped: { ...NONE_SKIPPED, unread: 10 } })
  })
})

describe("a read that fails or is cut short", () => {
  const UNREAD = {
    status: 503,
    code: "import_incomplete",
    error:
      "Tabulo could not read every epic and child of these repositories, so nothing was imported. Choose fewer repositories, or try again.",
  }

  it("answers 503 when a repository's listing fails, and writes nothing", async () => {
    const org = importOrg()
    org.repos.push(boardRepo("broken", { failIssueListing: true }))
    const { importEpics } = await importing({ orgs: [org] })

    const response = await importEpics({ repos: ["web", "api", "broken"] })

    expect(await errorOf(response)).toEqual(UNREAD)
    expect(await everyRow()).toEqual([[], [], []])
  })

  it("answers 503 when an epic's timeline fails, and writes nothing", async () => {
    const { importEpics } = await importing({
      intercept: (_, path) =>
        path.endsWith("/timeline") ? new Response(null, { status: 500 }) : undefined,
    })

    expect(await errorOf(await importEpics())).toEqual(UNREAD)
    expect(await everyRow()).toEqual([[], [], []])
  })

  it.each([
    ["a child's lookup", "/api/v1/repos/acme/api/issues/3"],
    ["the organization's label listing", "/api/v1/orgs/acme/labels"],
  ])("answers 503 when %s fails, and writes nothing", async (_, failing) => {
    const { importEpics } = await importing({
      intercept: (_, path) => (path === failing ? new Response(null, { status: 500 }) : undefined),
    })

    expect(await errorOf(await importEpics({ repos: ["web"] }))).toEqual(UNREAD)
    expect(await everyRow()).toEqual([[], [], []])
  })

  it("answers 503 when a lookup it makes past the detector's fails, and writes nothing", async () => {
    const { importEpics } = await importing({
      orgs: [longDoneEpics(2, 110)],
      intercept: (_, path) =>
        path === "/api/v1/repos/acme/web/issues/1319"
          ? new Response(null, { status: 500 })
          : undefined,
    })

    expect(await errorOf(await importEpics({ repos: ["web"] }))).toEqual(UNREAD)
    expect(await everyRow()).toEqual([[], [], []])
  })

  it("answers 503 when the page budget cuts a listing short, and writes nothing", async () => {
    const names = Array.from({ length: 19 }, (_, index) => `small${index}`)
    const org = importOrg({
      api: Array.from({ length: 2_000 }, (_, index) => boardIssue("api", 100 + index)),
    })
    org.repos.push(...names.map((name) => boardRepo(name)))
    const { importEpics } = await importing({ orgs: [org] })

    expect(await errorOf(await importEpics({ repos: ["api", ...names] }))).toEqual(UNREAD)
    expect(await everyRow()).toEqual([[], [], []])
  })
})

describe("the largest import", () => {
  it("adds 100 epics of 200 issues each in one batch, binding no value of 2,000,000 bytes", {
    timeout: 120_000,
  }, async () => {
    const first = 1_000_000
    const epics = Array.from({ length: 100 }, (_, epic) =>
      epicIssue("big", first + epic, {
        title: `${epic} ${"🚀".repeat(250)}`,
        body: Array.from(
          { length: 200 },
          (_, child) => `- #${first + 100 + epic * 200 + child}`,
        ).join("\n"),
      }),
    )
    const children = Array.from({ length: 20_000 }, (_, child) =>
      boardIssue("big", first + 100 + child),
    )
    const { importEpics, bound } = await importing({
      orgs: [acme([boardRepo("big", { id: 2_000_000_000, issues: [...epics, ...children] })])],
    })

    const answer = await imported(await importEpics({ repos: ["big"] }))

    expect(answer).toEqual({ epics: 100, issues: 20_000, skipped: NONE_SKIPPED })
    const stored = await env.DB.prepare(
      `SELECT count(*) AS plans, count(DISTINCT rank) AS ranks, count(DISTINCT epic_id) AS epics,
           (SELECT max(held) FROM (SELECT count(*) AS held FROM issue_plans GROUP BY epic_id))
             AS most
         FROM issue_plans`,
    ).first()
    expect(stored).toEqual({ plans: 20_000, ranks: 20_000, epics: 100, most: 200 })
    const utf8 = new TextEncoder()
    const sizes = bound.flatMap(({ values }) =>
      values.flatMap((value) => (typeof value === "string" ? [utf8.encode(value).byteLength] : [])),
    )
    expect(Math.max(...sizes)).toBeLessThan(2_000_000)
    const parts = bound.filter(({ sql }) => sql === PLAN_SQL["epic-import-2"])
    expect(parts.length).toBeGreaterThan(1)
  })
})
