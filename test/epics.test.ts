import { env } from "cloudflare:workers"
import { Schema } from "effect"
import { generateNKeysBetween } from "fractional-indexing"
import { beforeEach, describe, expect, it } from "vitest"
import { epicPreviewMiss, findEpicPreview } from "../src/client/epics/epics-view.ts"
import { type EpicResult, Epics } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo, type FakeForgejoFixtures, type FakeOrg } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo, grace, inProgress, outsider, review } from "./fixtures.ts"
import { postJson, signIn, tabulo } from "./harness.ts"
import { clearPlanTables, PLAN_REPO_IDS, planOrg } from "./plan-session.ts"

beforeEach(clearPlanTables)

const DAY = 24 * 60 * 60 * 1000

/** Globex, a second organization of which ada and grace are members. */
const globex = (): FakeOrg => ({ ...acme([]), name: "globex", full_name: "Globex" })

const setup = async (fixtures: Partial<FakeForgejoFixtures> = {}) => {
  const forgejo = createFakeForgejo({
    orgs: [planOrg(), globex()],
    otherUsers: [grace, outsider],
    ...fixtures,
  })
  const time = createFakeClock()
  const hooks: { afterResponse?: ((path: string) => void) | undefined } = {}
  const call = tabulo(
    async (request) => {
      const response = await forgejo.fetch(request)
      hooks.afterResponse?.(new URL(request.url).pathname)
      return response
    },
    { clock: time.clock },
  )
  const cookies = {
    ada: await signIn(call, forgejo),
    grace: await signIn(call, forgejo, "grace"),
  }
  const get = (path: string, cookie = cookies.ada) => call(path, { headers: { cookie } })
  const post = (path: string, body: unknown, cookie = cookies.ada) =>
    postJson(call, cookie, path, body)
  const addEpic = async (title: string) => {
    const response = await post("/api/epics", { org: "acme", title })
    expect(response.status).toBe(200)
    return ((await response.json()) as EpicResult).epic
  }
  const repoId = (repo: string) => PLAN_REPO_IDS[repo] ?? forgejo.repo("acme", repo).id
  const addTo = async (epic: number, repo: string, number: number) => {
    const response = await post("/api/plan/epic", {
      org: "acme",
      repo,
      number,
      repoId: repoId(repo),
      epic,
    })
    expect(response.status, `${repo}#${number} joins epic ${epic}`).toBe(200)
  }
  const estimate = async (repo: string, number: number, points: number) => {
    const response = await post("/api/plan/points", {
      org: "acme",
      repo,
      number,
      repoId: repoId(repo),
      points,
    })
    expect(response.status).toBe(200)
  }
  const readEpics = async (cookie = cookies.ada) => {
    const response = await get("/api/epics?org=acme", cookie)
    expect(response.status, "the epics read succeeds").toBe(200)
    const text = await response.text()
    return { data: Schema.decodeUnknownSync(Epics)(JSON.parse(text)), text }
  }
  return { forgejo, time, hooks, cookies, get, post, addEpic, addTo, estimate, readEpics }
}

type Answer = typeof Epics.Type

const firstEpic = (data: Answer) => {
  const epic = data.epics[0]
  if (epic === undefined) throw new Error("no epic")
  return epic
}

const epicTitled = (data: Answer, title: string) => {
  const epic = data.epics.find((candidate) => candidate.title === title)
  if (epic === undefined) throw new Error(`no epic ${title}`)
  return epic
}

const issueKeys = (epic: Answer["epics"][number]) =>
  epic.issues.map((issue) => (issue._tag === "Issue" ? issue.key : issue._tag))

const issueReads = (forgejo: ReturnType<typeof createFakeForgejo>) =>
  forgejo.requests.filter(
    ({ method, path }) =>
      method === "GET" && /^\/api\/v1\/repos\/[^/]+\/[^/]+\/issues\/\d+$/.test(path),
  )

/**
 * Puts acme's issues `numbers` of the repository `repoId` into `epic` straight in D1: more issues
 * than the tests add over HTTP.
 */
const fillEpic = (repoId: number, epic: number, numbers: ReadonlyArray<number>) =>
  env.DB.batch(
    generateNKeysBetween(null, null, numbers.length).map((rank, index) =>
      env.DB.prepare(
        `INSERT INTO issue_plans (org, repo_id, number, rank, epic_id, updated_at, updated_by)
         VALUES ('acme', ?1, ?2, ?3, ?4, 0, 'ada')`,
      ).bind(repoId, numbers[index], rank, epic),
    ),
  )

/**
 * An open epic that describes acme's `repo#number`, as the import of labeled epics added them,
 * straight in D1: no route adds an epic that describes an issue.
 */
const importedEpic = async (
  title: string,
  repo: string,
  number: number,
  time: ReturnType<typeof createFakeClock>,
) => {
  const row = await env.DB.prepare(
    `INSERT INTO epics (org, title, state, issue_repo_id, issue_number, version, updated_at,
       updated_by)
     VALUES ('acme', ?1, 'open', ?2, ?3, 1, ?4, 'ada') RETURNING id`,
  )
    .bind(title, PLAN_REPO_IDS[repo], number, time.clock.currentTimeMillisUnsafe())
    .first<{ readonly id: number }>()
  if (row === null) throw new Error(`no epic ${title}`)
  return row.id
}

/** An issue of `repo` closed 60 days before the fake clock's start, outside every listing. */
const closedLongAgo = (repo: string, number: number) =>
  boardIssue(repo, number, {
    title: `Closed long ago ${number}`,
    state: "closed",
    closed_at: "2026-09-08T00:00:00Z",
    updated_at: "2026-09-08T00:00:00Z",
  })

describe("GET /api/epics?org=", () => {
  it("lists open epics and those closed within the Done window, with their issues in plan order, columns, and points", async () => {
    const { time, post, addEpic, addTo, estimate, readEpics } = await setup()
    const stored = await post("/api/boards/update", {
      org: "acme",
      board: "default",
      version: 0,
      name: "Board",
      repos: ["api", "web"],
      columns: ["done", review.name, "todo"],
      hidden: [inProgress.name, "todo"],
      dropUnreadable: false,
    })
    expect(stored.status).toBe(200)
    const old = await addEpic("Old")
    const close = async (epic: EpicResult["epic"]) => {
      const response = await post("/api/epics/update", {
        org: "acme",
        epic: epic.id,
        version: epic.version,
        title: epic.title,
        state: "closed",
      })
      expect(response.status).toBe(200)
    }
    await close(old)
    time.advance(15 * DAY)
    const checkout = await addEpic("Checkout")
    const billing = await addEpic("Billing")
    await close(billing)
    await addTo(checkout.id, "web", 9)
    await addTo(checkout.id, "api", 2)
    await addTo(checkout.id, "api", 1)
    await addTo(checkout.id, "api", 3)
    await estimate("web", 9, 3)
    await estimate("api", 2, 2)
    await estimate("api", 3, 5)

    const { data } = await readEpics()

    // The Done window, 14 days back from 15 days after the clock's start.
    expect(data.closedSince).toBe("2026-11-08T09:00:00.000Z")
    expect(data.closedDays).toBe(14)
    expect(data.columns.map(({ key }) => key)).toEqual([
      "Status/Backlog",
      inProgress.name,
      "done",
      review.name,
      "todo",
    ])
    expect(data.epics.map(({ title, state }) => [title, state])).toEqual([
      ["Billing", "closed"],
      ["Checkout", "open"],
    ])
    const epic = epicTitled(data, "Checkout")
    expect(issueKeys(epic)).toEqual(["acme/web#9", "acme/api#2", "acme/api#1", "acme/api#3"])
    expect(epic.progress).toEqual({
      total: 4,
      done: 1,
      byColumn: {
        "Status/Backlog": 0,
        [inProgress.name]: 1,
        done: 1,
        [review.name]: 1,
        todo: 1,
      },
      points: { total: 10, done: 5 },
    })
    expect(epic.issues[0]).toMatchObject({
      _tag: "Issue",
      repo: "acme/web",
      repoId: PLAN_REPO_IDS.web,
      number: 9,
      title: "Dark mode toggle",
      state: "open",
      column: review.name,
      points: 3,
    })
    expect(epic.issue).toBeNull()
    expect(epicTitled(data, "Billing").progress).toMatchObject({ total: 0, done: 0 })
  })

  it("reads an issue closed 60 days ago on its own, and counts it Done", async () => {
    const org = planOrg()
    org.repos[0]?.issues.push(closedLongAgo("api", 7))
    const { forgejo, addEpic, addTo, readEpics } = await setup({ orgs: [org, globex()] })
    const epic = await addEpic("Checkout")
    await addTo(epic.id, "api", 7)
    forgejo.requests.length = 0

    const { data } = await readEpics()

    expect(data.epics[0]?.issues[0]).toMatchObject({
      _tag: "Issue",
      key: "acme/api#7",
      state: "closed",
      column: "done",
    })
    expect(data.epics[0]?.progress).toMatchObject({ total: 1, done: 1 })
    expect(issueReads(forgejo).map(({ path }) => path)).toEqual(["/api/v1/repos/acme/api/issues/7"])
    expect(data.incomplete).toEqual({ children: 0 })
  })

  it("counts an issue the user cannot read without naming it anywhere", async () => {
    const { cookies, addEpic, addTo, estimate, readEpics } = await setup()
    const epic = await addEpic("Acquisition")
    await addTo(epic.id, "secret", 4)
    await addTo(epic.id, "api", 1)
    await estimate("secret", 4, 8)

    const { data, text } = await readEpics(cookies.grace)

    expect(data.epics[0]?.issues).toEqual([
      { _tag: "Unavailable" },
      expect.objectContaining({ _tag: "Issue", key: "acme/api#1" }),
    ])
    expect(data.epics[0]?.progress).toMatchObject({ total: 2, done: 0 })
    expect(text).not.toMatch(/secret/i)
    expect(text).not.toContain("Acquisition plans")
    expect(text).not.toContain(`"repoId":${PLAN_REPO_IDS.secret}`)
    expect(text).not.toContain('"number":4')
    expect(data.incomplete).toEqual({ children: 0 })
    expect(issueKeys(firstEpic((await readEpics()).data))).toEqual(["acme/secret#4", "acme/api#1"])
  })

  it("shows an issue of a renamed repository under its new name, never one that took the old", async () => {
    const org = planOrg()
    org.repos.push(boardRepo("next", { issues: [boardIssue("next", 1, { title: "Impostor" })] }))
    const { forgejo, addEpic, addTo, readEpics } = await setup({ orgs: [org, globex()] })
    const epic = await addEpic("Checkout")
    await addTo(epic.id, "api", 1)
    forgejo.renameRepo("acme", "api", "core")
    forgejo.renameRepo("acme", "next", "api")

    const { data, text } = await readEpics()

    expect(data.epics[0]?.issues[0]).toMatchObject({
      _tag: "Issue",
      key: "acme/core#1",
      repo: "acme/core",
      repoId: PLAN_REPO_IDS.api,
      title: "Plain open issue",
    })
    expect(text).not.toContain("Impostor")
  })

  it("shows an issue of a repository transferred to another organization under its new owner", async () => {
    const { forgejo, addEpic, addTo, readEpics } = await setup()
    const epic = await addEpic("Checkout")
    await addTo(epic.id, "web", 9)
    forgejo.transferRepo("acme", "web", "globex")
    forgejo.requests.length = 0

    const { data } = await readEpics()

    expect(data.epics[0]?.issues[0]).toMatchObject({
      _tag: "Issue",
      key: "globex/web#9",
      repo: "globex/web",
      repoId: PLAN_REPO_IDS.web,
      url: "https://forgejo.example/globex/web/issues/9",
    })
    expect(forgejo.requests.map(({ path }) => path)).toContain(
      `/api/v1/repositories/${PLAN_REPO_IDS.web}`,
    )
  })

  it("reads an issue under a name that changes hands between the reads by its repository's id", async () => {
    const { forgejo, hooks, addEpic, addTo, readEpics } = await setup()
    const epic = await addEpic("Checkout")
    await addTo(epic.id, "api", 1)
    await addTo(epic.id, "web", 9)
    hooks.afterResponse = (path) => {
      if (path !== "/api/v1/orgs/acme/repos") return
      hooks.afterResponse = undefined
      forgejo.renameRepo("acme", "api", "legacy")
      forgejo.renameRepo("acme", "web", "api")
    }

    const { data } = await readEpics()

    expect(firstEpic(data).issues).toEqual([
      expect.objectContaining({ key: "acme/legacy#1", repoId: PLAN_REPO_IDS.api, number: 1 }),
      expect.objectContaining({ key: "acme/api#9", repoId: PLAN_REPO_IDS.web, number: 9 }),
    ])
  })

  it("never shows an issue under a name that changes hands before the issue's read", async () => {
    const org = planOrg()
    org.repos[0]?.issues.push(closedLongAgo("api", 7))
    const elsewhere: FakeOrg = {
      ...globex(),
      repos: [boardRepo("next", { issues: [boardIssue("next", 7, { title: "Impostor" })] })],
    }
    const { forgejo, hooks, addEpic, addTo, readEpics } = await setup({ orgs: [org, elsewhere] })
    const epic = await addEpic("Checkout")
    await addTo(epic.id, "api", 7)
    forgejo.transferRepo("acme", "api", "globex")
    hooks.afterResponse = (path) => {
      if (path !== `/api/v1/repositories/${PLAN_REPO_IDS.api}`) return
      hooks.afterResponse = undefined
      forgejo.renameRepo("globex", "api", "old")
      forgejo.renameRepo("globex", "next", "api")
    }

    const { data, text } = await readEpics()

    expect(firstEpic(data).issues).toEqual([{ _tag: "Unavailable" }])
    expect(data.incomplete).toEqual({ children: 1 })
    expect(text).not.toContain("Impostor")
  })

  it("counts the issues past 200 reads of their own as incomplete", async () => {
    const org = planOrg()
    const numbers = Array.from({ length: 201 }, (_, i) => 100 + i)
    org.repos[0]?.issues.push(...numbers.map((number) => closedLongAgo("api", number)))
    const { forgejo, addEpic, readEpics } = await setup({ orgs: [org, globex()] })
    const first = await addEpic("First")
    const second = await addEpic("Second")
    await fillEpic(PLAN_REPO_IDS.api ?? 0, first.id, numbers.slice(0, 200))
    await fillEpic(PLAN_REPO_IDS.api ?? 0, second.id, numbers.slice(200))
    forgejo.requests.length = 0

    const { data } = await readEpics()

    expect(data.incomplete).toEqual({ children: 1 })
    expect(issueReads(forgejo)).toHaveLength(200)
    expect(
      data.epics.flatMap((epic) => epic.issues).filter(({ _tag }) => _tag === "Unavailable"),
    ).toHaveLength(1)
    // The unread issue is Unavailable too, though the member can read it: the notice says only
    // that Tabulo could not read every issue, never that one is not available to the member.
    expect(epicPreviewMiss(data, "acme/api#299")).toEqual({
      title: "This page cannot show acme/api#299",
      detail:
        "Tabulo could not read every issue of these epics, so it may be one of them. The page lists open epics and those closed in the last 14 days.",
    })
    expect(data.epics.flatMap((epic) => epic.progress.total)).toEqual([1, 200])
  })

  it("reads 200 issues of a repository it finds by its id, which takes a page of the pool, not a read of an issue", async () => {
    const numbers = Array.from({ length: 201 }, (_, i) => 100 + i)
    const elsewhere: FakeOrg = {
      ...globex(),
      repos: [
        boardRepo("remote", {
          id: 72,
          issues: numbers.map((number) => boardIssue("remote", number)),
        }),
      ],
    }
    const { forgejo, addEpic, readEpics } = await setup({ orgs: [planOrg(), elsewhere] })
    await fillEpic(72, (await addEpic("First")).id, numbers.slice(0, 200))
    await fillEpic(72, (await addEpic("Second")).id, numbers.slice(200))
    forgejo.requests.length = 0

    const { data } = await readEpics()

    expect(forgejo.requests.filter(({ path }) => path === "/api/v1/repositories/72")).toHaveLength(
      1,
    )
    expect(issueReads(forgejo)).toHaveLength(200)
    expect(data.incomplete).toEqual({ children: 1 })
  })

  it.each([199, 200])(
    "reads a readable issue before %i issues of a repository the user cannot read, on every read",
    async (hidden) => {
      const org = planOrg()
      org.repos[0]?.issues.push(closedLongAgo("api", 7))
      const numbers = Array.from({ length: hidden }, (_, i) => 100 + i)
      org.repos[2]?.issues.push(...numbers.map((number) => boardIssue("secret", number)))
      const { forgejo, addEpic, readEpics, cookies } = await setup({ orgs: [org, globex()] })
      await fillEpic(PLAN_REPO_IDS.api ?? 0, (await addEpic("Visible")).id, [7])
      await fillEpic(PLAN_REPO_IDS.secret ?? 0, (await addEpic("Restricted")).id, numbers)

      for (const _ of [1, 2]) {
        forgejo.requests.length = 0
        const { data, text } = await readEpics(cookies.grace)

        expect(issueKeys(epicTitled(data, "Visible"))).toEqual(["acme/api#7"])
        expect(epicTitled(data, "Visible").progress.done).toBe(1)
        expect(issueKeys(epicTitled(data, "Restricted"))).toEqual(numbers.map(() => "Unavailable"))
        expect(data.incomplete).toEqual({ children: 0 })
        expect(issueReads(forgejo).map(({ path }) => path)).toEqual([
          "/api/v1/repos/acme/api/issues/7",
        ])
        expect(text).not.toMatch(/secret|"number":1\d\d/i)
      }
    },
  )

  it("reads no issue alone of a repository whose issue listing Forgejo denies, as for a hidden one, on every read", async () => {
    const org = planOrg()
    org.repos[0]?.issues.push(closedLongAgo("api", 7))
    const numbers = Array.from({ length: 200 }, (_, i) => 100 + i)
    const secret = org.repos[2]
    if (secret === undefined) throw new Error("no secret")
    // Grace sees the repository, but not its issues, as a team with only the code unit.
    secret.hiddenFrom = []
    secret.issuesHiddenFrom = ["grace"]
    secret.issues.push(...numbers.map((number) => boardIssue("secret", number)))
    const { forgejo, addEpic, readEpics, cookies } = await setup({ orgs: [org, globex()] })
    await fillEpic(PLAN_REPO_IDS.api ?? 0, (await addEpic("Visible")).id, [7])
    await fillEpic(PLAN_REPO_IDS.secret ?? 0, (await addEpic("Restricted")).id, numbers)

    for (const _ of [1, 2]) {
      forgejo.requests.length = 0
      const { data, text } = await readEpics(cookies.grace)

      expect(issueKeys(epicTitled(data, "Visible"))).toEqual(["acme/api#7"])
      expect(epicTitled(data, "Visible").progress.done).toBe(1)
      expect(issueKeys(epicTitled(data, "Restricted"))).toEqual(numbers.map(() => "Unavailable"))
      expect(data.incomplete).toEqual({ children: 0 })
      // The denial is the user's access, not a failure to read again.
      expect(data.failedRepos).toEqual([])
      expect(issueReads(forgejo).map(({ path }) => path)).toEqual([
        "/api/v1/repos/acme/api/issues/7",
      ])
      expect(text).not.toMatch(/secret|"number":1\d\d|Acquisition/i)
    }
  })

  it.each([
    ["Forgejo denies its issue listing", { hiddenFrom: [], issuesHiddenFrom: ["grace"] }],
    ["the user cannot see the repository", { hiddenFrom: ["grace"] }],
  ] as const)(
    "closes a preview of an issue a listed epic holds as unavailable saying it may be one of them, as when %s",
    async (_, access) => {
      const org = planOrg()
      const secret = org.repos[2]
      if (secret === undefined) throw new Error("no secret")
      Object.assign(secret, access)
      secret.issues.push(boardIssue("secret", 5))
      const { addEpic, readEpics, cookies } = await setup({ orgs: [org, globex()] })
      await fillEpic(PLAN_REPO_IDS.secret ?? 0, (await addEpic("Restricted")).id, [5])

      const { data } = await readEpics(cookies.grace)

      expect(issueKeys(epicTitled(data, "Restricted"))).toEqual(["Unavailable"])
      expect(data.failedRepos).toEqual([])
      expect(data.incomplete).toEqual({ children: 0 })
      expect(findEpicPreview(data, "acme/secret#5")).toBeUndefined()
      // The answer cannot say whether the issue is that unavailable one, so the notice says neither.
      expect(epicPreviewMiss(data, "acme/secret#5")).toEqual({
        title: "This page cannot show acme/secret#5",
        detail:
          "Some issues of these epics are not available to you, so it may be one of them. The page lists open epics and those closed in the last 14 days.",
      })
    },
  )

  it("names a repository whose listing fails, and reads its issues on their own", async () => {
    const org = planOrg()
    const web = org.repos.find(({ name }) => name === "web")
    if (web !== undefined) web.failIssueListing = true
    const { addEpic, addTo, readEpics } = await setup({ orgs: [org, globex()] })
    const epic = await addEpic("Checkout")
    await addTo(epic.id, "web", 9)

    const { data } = await readEpics()

    expect(data.failedRepos).toEqual([{ repo: "web", message: expect.any(String) }])
    expect(data.epics[0]?.issues[0]).toMatchObject({ _tag: "Issue", key: "acme/web#9" })
  })

  it("counts an issue whose read fails as incomplete, and refreshes a refused token", async () => {
    const org = planOrg()
    org.repos[0]?.issues.push(closedLongAgo("api", 7), closedLongAgo("api", 8))
    const armed = { failing: false, refusing: false }
    const { forgejo, addEpic, addTo, readEpics } = await setup({
      orgs: [org, globex()],
      intercept: (_, path) => {
        if (armed.failing && path === "/api/v1/repos/acme/api/issues/7") {
          return new Response(null, { status: 500 })
        }
        if (armed.refusing && path === "/api/v1/repos/acme/api/issues/8") {
          armed.refusing = false
          forgejo.revokeAccessTokens()
        }
        return undefined
      },
    })
    const epic = await addEpic("Checkout")
    await addTo(epic.id, "api", 8)
    await addTo(epic.id, "api", 7)
    armed.failing = true
    armed.refusing = true

    const { data } = await readEpics()

    expect(armed.refusing).toBe(false)
    expect(firstEpic(data).issues).toEqual([
      expect.objectContaining({ _tag: "Issue", key: "acme/api#8" }),
      { _tag: "Unavailable" },
    ])
    expect(data.incomplete).toEqual({ children: 1 })
  })

  it("lists the 20 repositories that hold the most issues and reads the others' issues on their own", async () => {
    const names = Array.from({ length: 21 }, (_, i) => `r${i}`)
    const org = acme(
      names.map((name, index) =>
        boardRepo(name, { id: 50 + index, issues: [boardIssue(name, 1), boardIssue(name, 2)] }),
      ),
    )
    const { forgejo, addEpic, readEpics } = await setup({ orgs: [org, globex()] })
    const epic = await addEpic("Everywhere")
    await fillEpic(50, epic.id, [1, 2])
    for (const [index] of names.entries()) if (index > 0) await fillEpic(50 + index, epic.id, [1])
    forgejo.requests.length = 0

    const { data } = await readEpics()

    expect(data.epics[0]?.progress.total).toBe(22)
    expect(data.epics[0]?.issues.every(({ _tag }) => _tag === "Issue")).toBe(true)
    const listed = new Set(
      forgejo.requests.flatMap(
        ({ path }) => /^\/api\/v1\/repos\/acme\/(r\d+)\/issues$/.exec(path)?.[1] ?? [],
      ),
    )
    expect(listed.size).toBe(20)
    expect(listed.has("r0")).toBe(true)
    expect(listed.has("r20")).toBe(false)
    expect(issueReads(forgejo).map(({ path }) => path)).toEqual(["/api/v1/repos/acme/r20/issues/1"])
  })

  it("reads at most four issues on their own at once", async () => {
    const org = planOrg()
    const numbers = [11, 12, 13, 14, 15, 16]
    org.repos[0]?.issues.push(...numbers.map((number) => closedLongAgo("api", number)))
    const forgejo = createFakeForgejo({ orgs: [org], otherUsers: [grace] })
    let active = 0
    let peak = 0
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let gated = false
    const call = tabulo(
      async (request) => {
        if (!gated || !/\/issues\/1\d$/.test(new URL(request.url).pathname)) {
          return forgejo.fetch(request)
        }
        active++
        peak = Math.max(peak, active)
        if (active === 4) release()
        await gate
        const response = await forgejo.fetch(request)
        active--
        return response
      },
      { clock: createFakeClock().clock },
    )
    const cookie = await signIn(call, forgejo)
    const added = await postJson(call, cookie, "/api/epics", { org: "acme", title: "Checkout" })
    const epic = ((await added.json()) as EpicResult).epic
    await fillEpic(PLAN_REPO_IDS.api ?? 0, epic.id, numbers)
    gated = true

    expect((await call("/api/epics?org=acme", { headers: { cookie } })).status).toBe(200)
    expect(peak).toBe(4)
  })

  it("shows an imported epic's title, and its issue as unavailable to a user who cannot read it", async () => {
    const { time, cookies, addTo, estimate, readEpics } = await setup()
    await estimate("secret", 4, 13)
    await addTo(await importedEpic("Acquisition plans", "secret", 4, time), "api", 1)

    const { data, text } = await readEpics(cookies.grace)

    expect(data.epics).toHaveLength(1)
    expect(data.epics[0]).toMatchObject({
      title: "Acquisition plans",
      issue: { _tag: "Unavailable" },
    })
    expect(data.epics[0]?.issue).toEqual({ _tag: "Unavailable" })
    expect(issueKeys(firstEpic(data))).toEqual(["acme/api#1"])
    expect(text).not.toMatch(/secret/i)
    expect(text).not.toMatch(/"points":13/)
    expect((await readEpics()).data.epics[0]?.issue).toMatchObject({
      _tag: "Issue",
      key: "acme/secret#4",
      points: 13,
    })
  })

  it("answers the estimate and epic of the issue that describes an epic, after its epic leaves the list", async () => {
    const { time, post, addEpic, addTo, estimate, readEpics } = await setup()
    const old = await addEpic("Old")
    await addTo(old.id, "web", 9)
    await estimate("web", 9, 8)
    const closed = await post("/api/epics/update", {
      org: "acme",
      epic: old.id,
      version: 1,
      title: "Old",
      state: "closed",
    })
    expect(closed.status).toBe(200)
    time.advance(16 * DAY)
    await addTo(await importedEpic("Dark mode toggle", "web", 9, time), "api", 1)

    const { data } = await readEpics()

    expect(data.epics.map(({ title }) => title)).toEqual(["Dark mode toggle"])
    expect(firstEpic(data).issue).toMatchObject({
      _tag: "Issue",
      key: "acme/web#9",
      points: 8,
      epic: { id: old.id, title: "Old" },
    })
  })

  it("answers an organization without epics with none", async () => {
    const { forgejo, readEpics } = await setup()
    forgejo.requests.length = 0

    const { data } = await readEpics()

    expect(data).toMatchObject({
      org: "acme",
      epics: [],
      failedRepos: [],
      incomplete: { children: 0 },
    })
    expect(forgejo.requests.some(({ path }) => path.includes("/issues"))).toBe(false)
  })

  it("answers 404 for an organization the user cannot see, 400 without one, and 401 without a session", async () => {
    const { get, cookies } = await setup()
    expect((await get("/api/epics?org=initech", cookies.ada)).status).toBe(404)
    expect((await get("/api/epics", cookies.ada)).status).toBe(400)
    expect((await tabulo(createFakeForgejo().fetch)("/api/epics?org=acme")).status).toBe(401)
  })
})
