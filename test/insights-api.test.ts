import { env } from "cloudflare:workers"
import { Schema } from "effect"
import { beforeEach, describe, expect, it } from "vitest"
import { attentionPage } from "../src/client/insights/summary.ts"
import { type Activity, Insights } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import {
  createFakeForgejo,
  type FakeActionRun,
  type FakeIssue,
  type FakeOrg,
} from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo, grace } from "./fixtures.ts"
import { signIn, tabulo } from "./harness.ts"

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions"),
    env.DB.prepare("DELETE FROM oauth_states"),
  ])
})

const mergedPull = (repo: string, number: number, created: string, merged: string): FakeIssue =>
  boardIssue(repo, number, {
    title: `Pull ${number}`,
    html_url: `https://forgejo.example/acme/${repo}/pulls/${number}`,
    state: "closed",
    user: { id: 9, login: "grace", avatar_url: grace.avatar_url },
    created_at: created,
    updated_at: merged,
    closed_at: merged,
    pull_request: { merged: true, merged_at: merged, draft: false, html_url: "" },
  })

const actionRun = (
  number: number,
  status: string,
  created: string,
  minutes: number,
): FakeActionRun => {
  const stopped = new Date(Date.parse(created) + minutes * 60_000).toISOString()
  return {
    id: 500 + number,
    title: `Run ${number}`,
    status,
    workflow_id: "ci.yml",
    index_in_repo: number,
    prettyref: "main",
    event: "push",
    html_url: `https://forgejo.example/acme/api/actions/runs/${number}`,
    created,
    updated: stopped,
    started: created,
    stopped,
    duration: minutes * 60 * 1e9,
  }
}

const insightsOrg = () =>
  acme([
    boardRepo("api", {
      issues: [
        boardIssue("api", 1, { title: "Open bug", created_at: "2026-10-20T08:00:00Z" }),
        boardIssue("api", 2, {
          title: "Closed this month",
          state: "closed",
          created_at: "2026-10-01T08:00:00Z",
          closed_at: "2026-10-31T08:00:00Z",
          updated_at: "2026-10-31T08:00:00Z",
          assignees: [
            { id: 9, login: "grace", full_name: "Grace Hopper", avatar_url: grace.avatar_url },
          ],
        }),
        mergedPull("api", 3, "2026-11-02T08:00:00Z", "2026-11-03T08:00:00Z"),
      ],
      // Newest first, as Forgejo lists them; the last is older than both windows.
      actionRuns: [
        actionRun(4, "success", "2026-11-06T10:00:00Z", 12),
        actionRun(3, "failure", "2026-11-05T10:00:00Z", 8),
        actionRun(2, "success", "2026-11-04T10:00:00Z", 10),
        actionRun(1, "success", "2026-01-04T10:00:00Z", 10),
      ],
      languages: { TypeScript: 9000, CSS: 1000 },
      milestones: [
        {
          id: 31,
          title: "1.0",
          description: "",
          state: "open",
          open_issues: 1,
          closed_issues: 1,
          created_at: "2026-09-01T00:00:00Z",
          updated_at: "2026-10-01T00:00:00Z",
          closed_at: null,
          due_on: "2026-11-01T00:00:00Z",
        },
      ],
    }),
    // No actionRuns: Forgejo answers 404, as for a repository with Actions turned off.
    boardRepo("web", { issues: [boardIssue("web", 7, { title: "Web issue" })] }),
    boardRepo("broken", { failIssueListing: true }),
  ])

/** The organization with api's stale assigned issue #7 and failing run 5, which need attention. */
const withStaleApi = (org: FakeOrg): FakeOrg => {
  const api = org.repos[0]
  if (api === undefined) throw new Error("no repository api")
  const repos = [...org.repos]
  repos[0] = {
    ...api,
    issues: [
      ...api.issues,
      boardIssue("api", 7, {
        title: "Stale",
        created_at: "2026-09-01T08:00:00Z",
        updated_at: "2026-09-01T08:00:00Z",
        assignees: [
          { id: 9, login: "grace", full_name: "Grace Hopper", avatar_url: grace.avatar_url },
        ],
      }),
    ],
    actionRuns: [actionRun(5, "failure", "2026-11-07T07:00:00Z", 10), ...(api.actionRuns ?? [])],
  }
  return { ...org, repos }
}

const setup = async (overrides: Parameters<typeof createFakeForgejo>[0] = {}) => {
  const forgejo = createFakeForgejo({ orgs: [insightsOrg()], maxPageSize: 2, ...overrides })
  const call = tabulo(forgejo.fetch, {
    clock: createFakeClock().clock,
    vars: { FORGEJO_URL: forgejo.url },
  })
  const cookie = await signIn(call, forgejo)
  return { forgejo, call, cookie }
}

describe("GET /api/insights", () => {
  it("aggregates the chosen repositories and lists the ones that failed", async () => {
    const { forgejo, call, cookie } = await setup()

    const response = await call(
      "/api/insights?org=acme&repos=api,web,broken&days=30&tz=Europe/Amsterdam",
      { headers: { cookie } },
    )

    expect(response.status).toBe(200)
    const insights = (await response.json()) as Insights
    expect(insights).toMatchObject({ org: "acme", days: 30, tz: "Europe/Amsterdam" })
    expect(insights.failedRepos).toEqual([
      { repo: "broken", message: "Forgejo had a problem (HTTP 500); try again in a moment" },
    ])
    expect(insights.repoStats.map((repo) => repo.name)).toEqual(["api", "web"])
    expect(insights.tiles.openIssues.value).toBe(2)
    expect(insights.tiles.issuesClosed.value).toBe(1)
    expect(insights.tiles.pullsMerged.value).toBe(1)
    expect(insights.tiles.medianPullMergeHours.value).toBe(24)
    expect(
      insights.contributors.map((person) => [
        person.login,
        person.pullsMerged,
        person.issuesClosed,
      ]),
    ).toEqual([["grace", 1, 1]])
    expect(insights.ci).toMatchObject({ runs: 3, medianDurationMinutes: 10 })
    expect(insights.ci?.successRate).toBeCloseTo(2 / 3)
    expect(insights.repoStats.find((repo) => repo.name === "web")?.ci).toBeNull()
    expect(insights.languages).toEqual([
      { name: "TypeScript", bytes: 9000 },
      { name: "CSS", bytes: 1000 },
    ])
    expect(insights.milestones).toEqual([
      {
        repo: "api",
        fullName: "acme/api",
        repoId: forgejo.repoId("acme", "api"),
        title: "1.0",
        url: "https://forgejo.example/acme/api/milestone/31",
        openIssues: 1,
        closedIssues: 1,
        dueOn: "2026-11-01T00:00:00Z",
      },
    ])
    expect(insights.attention.map((item) => item.kind)).toContain("overdue_milestone")

    const forgejoReads = forgejo.requests.filter((request) =>
      request.path.startsWith("/api/v1/repos/"),
    )
    expect(new Set(forgejoReads.map((request) => request.authorization))).toEqual(
      new Set(["Bearer access-1"]),
    )
    // Closed issues and pull requests since the start of the window before the shown one.
    const closedListing = forgejoReads.find(
      (request) =>
        request.path === "/api/v1/repos/acme/api/issues" && request.query.get("state") === "closed",
    )
    // The window starts at midnight on Monday 5 October in Amsterdam, 22:00 UTC the day before.
    expect(closedListing?.query.get("since")).toBe("2026-09-01T11:00:00.000Z")
    expect(closedListing?.query.has("type")).toBe(false)
    // Paging stops at the first page that reaches back past the previous window.
    const runPages = forgejoReads
      .filter((request) => request.path === "/api/v1/repos/acme/api/actions/runs")
      .map((request) => request.query.get("page"))
    expect(runPages).toEqual(["1", "2"])
  })

  it("counts a repository once when two chosen names answer as it, as after a rename", async () => {
    const { forgejo, call, cookie } = await setup()
    forgejo.renameRepo("acme", "api", "core")

    const response = await call("/api/insights?org=acme&repos=core,api&days=30", {
      headers: { cookie },
    })

    expect(response.status).toBe(200)
    const insights = (await response.json()) as Insights
    expect(insights.failedRepos).toEqual([])
    expect(insights.repoStats.map((repo) => repo.name)).toEqual(["core"])
    expect(insights.tiles.openIssues.value).toBe(1)
    expect(insights.tiles.pullsMerged.value).toBe(1)
    expect(insights.ci).toMatchObject({ runs: 3 })
    expect(insights.languages).toEqual([
      { name: "TypeScript", bytes: 9000 },
      { name: "CSS", bytes: 1000 },
    ])
    expect(insights.milestones).toHaveLength(1)
    const rows = insights.attention.map((item) => `${item.kind} ${item.url}`)
    expect(rows).toContain("overdue_milestone https://forgejo.example/acme/core/milestone/31")
    expect(new Set(rows).size).toBe(rows.length)
  })

  it("leaves out a repository renamed or replaced while Tabulo read it, whose runs may be another's", async () => {
    // api is renamed away and next, whose run failed, takes its name as Tabulo lists api's runs.
    let swap: (() => void) | undefined
    const org = insightsOrg()
    org.repos.push(
      boardRepo("next", { actionRuns: [actionRun(9, "failure", "2026-11-06T09:00:00Z", 50)] }),
    )
    const { forgejo, call, cookie } = await setup({
      orgs: [org],
      intercept: (method, path) => {
        if (method === "GET" && path === "/api/v1/repos/acme/api/actions/runs") swap?.()
        return undefined
      },
    })
    swap = () => {
      forgejo.renameRepo("acme", "api", "legacy")
      forgejo.renameRepo("acme", "next", "api")
      swap = undefined
    }

    const response = await call("/api/insights?org=acme&repos=api,web&days=30", {
      headers: { cookie },
    })

    expect(swap).toBeUndefined()
    expect(response.status).toBe(200)
    const insights = (await response.json()) as Insights
    expect(insights.failedRepos).toEqual([
      {
        repo: "api",
        message: "It was renamed or replaced while Tabulo read it; try again in a moment",
      },
    ])
    expect(insights.repoStats.map((repo) => repo.name)).toEqual(["web"])
    expect(insights.ci).toBeNull()
  })

  it("names a repository renamed while Tabulo read it, and links its pages, by its new name", async () => {
    // api is renamed core after Tabulo listed it, as Tabulo reads it again; a stale assigned issue
    // and a failing run link to their pages.
    let reads = 0
    const { forgejo, call, cookie } = await setup({
      orgs: [withStaleApi(insightsOrg())],
      intercept: (method, path) => {
        if (method === "GET" && path === "/api/v1/repos/acme/api" && ++reads === 2) {
          forgejo.renameRepo("acme", "api", "core")
        }
        return undefined
      },
    })

    const response = await call("/api/insights?org=acme&repos=api&days=30", {
      headers: { cookie },
    })

    expect(reads).toBe(2)
    const insights = (await response.json()) as Insights
    expect(insights.failedRepos).toEqual([])
    expect(insights.repoStats.map((repo) => repo.name)).toEqual(["core"])
    expect(insights.attention.map((item) => `${item.kind} ${item.url}`)).toEqual(
      expect.arrayContaining([
        "failing_ci https://forgejo.example/acme/core/actions/runs/5",
        "stale_issue https://forgejo.example/acme/core/issues/7",
      ]),
    )
    expect(JSON.stringify(insights).toLowerCase()).not.toContain("forgejo.example/acme/api")
  })

  it("names the owner a repository was transferred to, whose name its pages' addresses have", async () => {
    // api moved to globex before Tabulo read it, and Forgejo answers its old address with it.
    const globex: FakeOrg = { ...acme([]), name: "globex", full_name: "Globex" }
    const { forgejo, call, cookie } = await setup({ orgs: [withStaleApi(insightsOrg()), globex] })
    forgejo.transferRepo("acme", "api", "globex")

    const response = await call("/api/insights?org=acme&repos=api&days=30", {
      headers: { cookie },
    })

    const insights = (await response.json()) as Insights
    expect(insights.failedRepos).toEqual([])
    expect(insights.attention.map((item) => `${item.kind} ${item.fullName} ${item.url}`)).toEqual(
      expect.arrayContaining([
        "failing_ci globex/api https://forgejo.example/globex/api/actions/runs/5",
        "overdue_milestone globex/api https://forgejo.example/globex/api/milestone/31",
        "stale_issue globex/api https://forgejo.example/globex/api/issues/7",
      ]),
    )
    expect(insights.attention.map((item) => item.fullName)).not.toContain("acme/api")
    expect(insights.repoStats.map((repo) => `${repo.fullName} ${repo.url}`)).toEqual([
      "globex/api https://forgejo.example/globex/api",
    ])
    expect(
      insights.milestones.map((milestone) => `${milestone.fullName} ${milestone.url}`),
    ).toEqual(["globex/api https://forgejo.example/globex/api/milestone/31"])
  })

  it("links the pages of a repository renamed twice while Tabulo read it by its last name", async () => {
    // api is renamed core as Tabulo lists its issues, and core is renamed service as Tabulo reads
    // it again; a stale assigned issue and a failing run link to their pages.
    let listed = false
    let reads = 0
    const org = insightsOrg()
    const api = org.repos[0]
    if (api === undefined) throw new Error("no repository api")
    org.repos[0] = {
      ...api,
      issues: [
        ...api.issues,
        boardIssue("api", 7, {
          title: "Stale",
          created_at: "2026-09-01T08:00:00Z",
          updated_at: "2026-09-01T08:00:00Z",
          assignees: [
            { id: 9, login: "grace", full_name: "Grace Hopper", avatar_url: grace.avatar_url },
          ],
        }),
      ],
      actionRuns: [actionRun(5, "failure", "2026-11-07T07:00:00Z", 10), ...(api.actionRuns ?? [])],
    }
    const { forgejo, call, cookie } = await setup({
      orgs: [org],
      intercept: (method, path) => {
        if (method !== "GET") return undefined
        if (path === "/api/v1/repos/acme/api/issues" && !listed) {
          listed = true
          forgejo.renameRepo("acme", "api", "core")
        }
        if (path === "/api/v1/repos/acme/api" && ++reads === 2) {
          forgejo.renameRepo("acme", "core", "service")
        }
        return undefined
      },
    })

    const response = await call("/api/insights?org=acme&repos=api&days=30", {
      headers: { cookie },
    })

    expect(listed).toBe(true)
    expect(reads).toBe(2)
    const insights = (await response.json()) as Insights
    expect(insights.failedRepos).toEqual([])
    expect(insights.repoStats.map((repo) => `${repo.fullName} ${repo.url}`)).toEqual([
      "acme/service https://forgejo.example/acme/service",
    ])
    expect(
      insights.milestones.map((milestone) => `${milestone.fullName} ${milestone.url}`),
    ).toEqual(["acme/service https://forgejo.example/acme/service/milestone/31"])
    expect(insights.attention.map((item) => `${item.kind} ${item.url}`)).toEqual(
      expect.arrayContaining([
        "failing_ci https://forgejo.example/acme/service/actions/runs/5",
        "stale_issue https://forgejo.example/acme/service/issues/7",
      ]),
    )
    const answer = JSON.stringify(insights).toLowerCase()
    expect(answer).not.toContain("forgejo.example/acme/api")
    expect(answer).not.toContain("forgejo.example/acme/core")
  })

  it("fails a repository whose name another took after Tabulo read it, rather than link to the other's issues", async () => {
    // api loads in full, then is renamed legacy and web takes its name before web's first read;
    // both have an issue 7, and api's is stale and assigned.
    let apiReads = 0
    let swapped = false
    let readApiAgain = () => {}
    const apiReadAgain = new Promise<void>((resolve) => {
      readApiAgain = resolve
    })
    const org = insightsOrg()
    const api = org.repos[0]
    if (api === undefined) throw new Error("no repository api")
    org.repos[0] = {
      ...api,
      issues: [
        ...api.issues,
        boardIssue("api", 7, {
          title: "Stale",
          created_at: "2026-09-01T08:00:00Z",
          updated_at: "2026-09-01T08:00:00Z",
          assignees: [
            { id: 9, login: "grace", full_name: "Grace Hopper", avatar_url: grace.avatar_url },
          ],
        }),
      ],
    }
    const { forgejo, call, cookie } = await setup({
      orgs: [org],
      intercept: async (method, path) => {
        if (method !== "GET" || swapped) return undefined
        if (path === "/api/v1/repos/acme/api" && ++apiReads === 2) readApiAgain()
        if (path !== "/api/v1/repos/acme/web") return undefined
        // Forgejo answers api's last read before the swap.
        await apiReadAgain
        for (let turn = 0; turn < 50; turn++) await Promise.resolve()
        forgejo.renameRepo("acme", "api", "legacy")
        forgejo.renameRepo("acme", "web", "api")
        swapped = true
        return undefined
      },
    })

    const response = await call("/api/insights?org=acme&repos=api,web&days=30", {
      headers: { cookie },
    })

    expect(apiReads).toBe(2)
    expect(swapped).toBe(true)
    const insights = (await response.json()) as Insights
    expect(insights.failedRepos).toEqual([
      {
        repo: "api",
        message: "It was renamed or replaced while Tabulo read it; try again in a moment",
      },
    ])
    expect(insights.repoStats.map((repo) => [repo.name, repo.repoId])).toEqual([
      ["api", forgejo.repoId("acme", "api")],
    ])
    expect(insights.attention.map((item) => item.url)).not.toContain(
      "https://forgejo.example/acme/api/issues/7",
    )
  })

  it("names a repository by a read of another chosen name that then failed", async () => {
    // api loads in full, then is renamed core before core's first read; core's languages fail.
    let apiReads = 0
    let renamed = false
    let readApiAgain = () => {}
    const apiReadAgain = new Promise<void>((resolve) => {
      readApiAgain = resolve
    })
    const org = insightsOrg()
    const api = org.repos[0]
    if (api === undefined) throw new Error("no repository api")
    org.repos[0] = {
      ...api,
      actionRuns: [actionRun(5, "failure", "2026-11-07T07:00:00Z", 10), ...(api.actionRuns ?? [])],
    }
    const { forgejo, call, cookie } = await setup({
      orgs: [org],
      intercept: async (method, path) => {
        if (method !== "GET") return undefined
        if (path === "/api/v1/repos/acme/core/languages") {
          return new Response(JSON.stringify({ message: "internal error" }), { status: 500 })
        }
        if (renamed) return undefined
        if (path === "/api/v1/repos/acme/api" && ++apiReads === 2) readApiAgain()
        if (path !== "/api/v1/repos/acme/core") return undefined
        // Forgejo answers api's last read before the rename.
        await apiReadAgain
        for (let turn = 0; turn < 50; turn++) await Promise.resolve()
        forgejo.renameRepo("acme", "api", "core")
        renamed = true
        return undefined
      },
    })

    const response = await call("/api/insights?org=acme&repos=api,core&days=30", {
      headers: { cookie },
    })

    expect(apiReads).toBe(2)
    expect(renamed).toBe(true)
    const insights = (await response.json()) as Insights
    expect(insights.failedRepos.map((failed) => failed.repo)).toEqual(["core"])
    expect(insights.repoStats.map((repo) => repo.name)).toEqual(["core"])
    expect(insights.attention.map((item) => `${item.kind} ${item.url}`)).toContain(
      "failing_ci https://forgejo.example/acme/core/actions/runs/5",
    )
    expect(JSON.stringify(insights).toLowerCase()).not.toContain("forgejo.example/acme/api")
  })

  it("counts but does not link an issue a listing answered of a repository that held the name between the reads", async () => {
    // web takes api's name as Tabulo lists api's issues, and gives it back before api's last
    // read; web's issue 9 is stale and assigned, and api has none.
    let listed = false
    let reads = 0
    const org = insightsOrg()
    const web = org.repos[1]
    if (web === undefined) throw new Error("no repository web")
    org.repos[1] = {
      ...web,
      issues: [
        ...web.issues,
        boardIssue("web", 9, {
          title: "Stale",
          created_at: "2026-09-01T08:00:00Z",
          updated_at: "2026-09-01T08:00:00Z",
          assignees: [
            { id: 9, login: "grace", full_name: "Grace Hopper", avatar_url: grace.avatar_url },
          ],
        }),
      ],
    }
    const { forgejo, call, cookie } = await setup({
      orgs: [org],
      intercept: (method, path) => {
        if (method !== "GET") return undefined
        if (path === "/api/v1/repos/acme/api/issues" && !listed) {
          listed = true
          forgejo.renameRepo("acme", "api", "moving")
          forgejo.renameRepo("acme", "web", "api")
        }
        if (path === "/api/v1/repos/acme/api" && ++reads === 2) {
          forgejo.renameRepo("acme", "api", "web")
          forgejo.renameRepo("acme", "moving", "api")
        }
        return undefined
      },
    })
    const apiId = forgejo.repoId("acme", "api")

    const response = await call("/api/insights?org=acme&repos=api&days=30", {
      headers: { cookie },
    })

    expect(listed).toBe(true)
    expect(reads).toBe(2)
    expect(forgejo.repoId("acme", "api")).toBe(apiId)
    const insights = (await response.json()) as Insights
    expect(insights.failedRepos).toEqual([])
    expect(insights.repoStats.map((repo) => [repo.name, repo.repoId, repo.openIssues])).toEqual([
      ["api", apiId, 2],
    ])
    expect(insights.attention.filter((item) => item.repoId !== apiId)).toEqual([])
    expect(insights.attention.map((item) => item.url)).not.toContain(
      "https://forgejo.example/acme/api/issues/9",
    )
  })

  it.each([
    ["/", "runs/5/", "actions/runs/5"],
    ["?attempt=1", "runs/5?attempt=1", "actions/runs/5"],
    ["#log", "runs/5#log", "actions/runs/5"],
    ["", "runs/5/jobs/2", "actions/runs/5"],
    ["", "runs/latest", "actions"],
  ])(
    "links the pages of a repository renamed while Tabulo read it by its new name, from addresses ending in %s and %s",
    async (ending, run, runPage) => {
      // api is renamed core as Tabulo reads it again; Forgejo answered its stale assigned issue's
      // address with `ending` after it, and its failing run's with `run`: a run's page that names
      // no number is the repository's runs.
      let reads = 0
      const org = insightsOrg()
      const api = org.repos[0]
      if (api === undefined) throw new Error("no repository api")
      org.repos[0] = {
        ...api,
        issues: [
          ...api.issues,
          boardIssue("api", 7, {
            title: "Stale",
            html_url: `https://forgejo.example/acme/api/issues/7${ending}`,
            created_at: "2026-09-01T08:00:00Z",
            updated_at: "2026-09-01T08:00:00Z",
            assignees: [
              { id: 9, login: "grace", full_name: "Grace Hopper", avatar_url: grace.avatar_url },
            ],
          }),
        ],
        actionRuns: [
          {
            ...actionRun(5, "failure", "2026-11-07T07:00:00Z", 10),
            html_url: `https://forgejo.example/acme/api/actions/${run}`,
          },
          ...(api.actionRuns ?? []),
        ],
      }
      const { forgejo, call, cookie } = await setup({
        orgs: [org],
        intercept: (method, path) => {
          if (method === "GET" && path === "/api/v1/repos/acme/api" && ++reads === 2) {
            forgejo.renameRepo("acme", "api", "core")
          }
          return undefined
        },
      })

      const response = await call("/api/insights?org=acme&repos=api&days=30", {
        headers: { cookie },
      })

      expect(reads).toBe(2)
      const insights = (await response.json()) as Insights
      expect(insights.attention.map((item) => `${item.kind} ${item.url}`)).toEqual(
        expect.arrayContaining([
          `failing_ci https://forgejo.example/acme/core/${runPage}`,
          "stale_issue https://forgejo.example/acme/core/issues/7",
        ]),
      )
      expect(JSON.stringify(insights).toLowerCase()).not.toContain("forgejo.example/acme/api")
    },
  )

  it("links a failing run by its own number on a Forgejo whose own path looks like a run's page", async () => {
    // Forgejo lives under /actions/runs/42, so every address starts with what a run's page ends in.
    const webPath = "/actions/runs/42"
    const org = insightsOrg()
    const api = org.repos[0]
    if (api === undefined) throw new Error("no repository api")
    org.repos[0] = {
      ...api,
      actionRuns: [
        {
          ...actionRun(5, "failure", "2026-11-07T07:00:00Z", 10),
          html_url: `https://forgejo.example${webPath}/acme/api/actions/runs/5/jobs/2`,
        },
        ...(api.actionRuns ?? []),
      ],
    }
    const { call, cookie } = await setup({ orgs: [org], webPath })

    const response = await call("/api/insights?org=acme&repos=api&days=30", {
      headers: { cookie },
    })

    const insights = (await response.json()) as Insights
    expect(
      insights.attention.filter((item) => item.kind === "failing_ci").map((item) => item.url),
    ).toEqual([`https://forgejo.example${webPath}/acme/api/actions/runs/5`])
  })

  it("numbers an idle issue by its own number on a Forgejo whose own path names its repository and another issue", async () => {
    // Forgejo lives under /acme/api/issues/42, so every address of api's starts with what #42's
    // own address is on a Forgejo served at the root.
    const webPath = "/acme/api/issues/42"
    const { call, cookie } = await setup({ orgs: [withStaleApi(insightsOrg())], webPath })

    const response = await call("/api/insights?org=acme&repos=api&days=30", {
      headers: { cookie },
    })

    expect(response.status).toBe(200)
    const insights = Schema.decodeUnknownSync(Insights)(await response.json())
    const idle = insights.attention.find((item) => item.kind === "stale_issue")
    if (idle === undefined) throw new Error("no idle issue")
    expect(attentionPage(idle)).toEqual({
      owner: "acme",
      repo: "api",
      repoId: idle.repoId,
      number: 7,
      url: `https://forgejo.example${webPath}/acme/api/issues/7`,
    })
  })

  it.each(["api,core", "core,api"])(
    "names a repository renamed between two chosen names' reads by its new name, chosen %s",
    async (repos) => {
      // api loads in full as api, then is renamed core before core's first read; a stale assigned
      // issue and a failing run link to their pages.
      let apiReads = 0
      let renamed = false
      let readApiAgain = () => {}
      const apiReadAgain = new Promise<void>((resolve) => {
        readApiAgain = resolve
      })
      const org = insightsOrg()
      const api = org.repos[0]
      if (api === undefined) throw new Error("no repository api")
      org.repos[0] = {
        ...api,
        issues: [
          ...api.issues,
          boardIssue("api", 7, {
            title: "Stale",
            created_at: "2026-09-01T08:00:00Z",
            updated_at: "2026-09-01T08:00:00Z",
            assignees: [
              { id: 9, login: "grace", full_name: "Grace Hopper", avatar_url: grace.avatar_url },
            ],
          }),
        ],
        actionRuns: [
          actionRun(5, "failure", "2026-11-07T07:00:00Z", 10),
          ...(api.actionRuns ?? []),
        ],
      }
      const { forgejo, call, cookie } = await setup({
        orgs: [org],
        intercept: async (method, path) => {
          if (method !== "GET" || renamed) return undefined
          if (path === "/api/v1/repos/acme/api" && ++apiReads === 2) readApiAgain()
          if (path !== "/api/v1/repos/acme/core") return undefined
          // Forgejo answers api's last read before the rename.
          await apiReadAgain
          for (let turn = 0; turn < 50; turn++) await Promise.resolve()
          forgejo.renameRepo("acme", "api", "core")
          renamed = true
          return undefined
        },
      })

      const response = await call(`/api/insights?org=acme&repos=${repos}&days=30`, {
        headers: { cookie },
      })

      expect(apiReads).toBe(2)
      expect(renamed).toBe(true)
      const insights = (await response.json()) as Insights
      expect(insights.failedRepos).toEqual([])
      expect(insights.repoStats.map((repo) => repo.name)).toEqual(["core"])
      expect(insights.attention.map((item) => `${item.kind} ${item.url}`)).toEqual(
        expect.arrayContaining([
          "failing_ci https://forgejo.example/acme/core/actions/runs/5",
          "stale_issue https://forgejo.example/acme/core/issues/7",
        ]),
      )
      expect(JSON.stringify(insights).toLowerCase()).not.toContain("forgejo.example/acme/api")
    },
  )

  it("reads a repository's languages of the repository its first read answered", async () => {
    // api's first read is held until its languages are read, if they are read meanwhile; then
    // api is renamed away and next takes its name before that read answers.
    let languagesAsked = false
    let swapped = false
    const org = insightsOrg()
    org.repos.push(boardRepo("next", { languages: { Go: 500 } }))
    const { forgejo, call, cookie } = await setup({
      orgs: [org],
      intercept: async (method, path) => {
        if (method !== "GET" || swapped) return undefined
        if (path === "/api/v1/repos/acme/api/languages") languagesAsked = true
        if (path !== "/api/v1/repos/acme/api") return undefined
        for (let turn = 0; turn < 200 && !languagesAsked; turn++) await Promise.resolve()
        for (let turn = 0; turn < 50; turn++) await Promise.resolve()
        forgejo.renameRepo("acme", "api", "legacy")
        forgejo.renameRepo("acme", "next", "api")
        swapped = true
        return undefined
      },
    })

    const response = await call("/api/insights?org=acme&repos=api&days=30", {
      headers: { cookie },
    })

    expect(swapped).toBe(true)
    expect(response.status).toBe(200)
    const insights = (await response.json()) as Insights
    expect(insights.failedRepos).toEqual([])
    expect(insights.languages).toEqual([{ name: "Go", bytes: 500 }])
  })

  it("reads every workflow run in the window, without an empty page at the end", async () => {
    // 1,050 runs, newest first and 30 seconds apart: 1,000 passed, then 50 failed.
    const runs = Array.from({ length: 1050 }, (_, index) =>
      actionRun(
        1050 - index,
        index < 1000 ? "success" : "failure",
        new Date(Date.UTC(2026, 10, 7, 8, 0) - index * 30_000).toISOString(),
        1,
      ),
    )
    const { forgejo, call, cookie } = await setup({
      orgs: [acme([boardRepo("api", { actionRuns: runs })])],
      maxPageSize: 50,
    })

    const response = await call("/api/insights?org=acme&repos=api&days=30&tz=UTC", {
      headers: { cookie },
    })

    const insights = (await response.json()) as Insights
    expect(insights.ci?.runs).toBe(1050)
    expect(insights.ci?.successRate).toBeCloseTo(1000 / 1050)
    expect(insights.incomplete).toEqual([])
    const runPages = forgejo.requests.filter(
      (request) => request.path === "/api/v1/repos/acme/api/actions/runs",
    )
    expect(runPages).toHaveLength(21)
  })

  it("shares a page budget fairly between repositories and says what it did not read", async () => {
    const manyRuns = Array.from({ length: 1000 }, (_, index) =>
      actionRun(
        1000 - index,
        "success",
        new Date(Date.UTC(2026, 10, 7, 8, 0) - index * 60_000).toISOString(),
        1,
      ),
    )
    const { forgejo, call, cookie } = await setup({
      orgs: [
        acme([
          boardRepo("api", { actionRuns: manyRuns }),
          boardRepo("web", { actionRuns: manyRuns }),
        ]),
      ],
    })
    const before = forgejo.requests.length

    const response = await call("/api/insights?org=acme&repos=api,web&days=30&tz=UTC", {
      headers: { cookie },
    })

    const insights = (await response.json()) as Insights
    expect(insights.failedRepos).toEqual([])
    expect(insights.incomplete).toEqual([
      { repo: "api", listing: "runs" },
      { repo: "web", listing: "runs" },
    ])
    // Two runs a page: each repository reads most of its half of the 800 listing pages.
    for (const repo of insights.repoStats) expect(repo.ci?.runs).toBeGreaterThan(780)
    const listingPages = forgejo.requests
      .slice(before)
      .filter((request) => /\/(issues|actions\/runs|milestones)$/.test(request.path))
    expect(listingPages).toHaveLength(800)
  })

  it("gives the pages of a repository that failed its first read to the others", async () => {
    // 700 runs at two a page take 350 pages: more than a third of the 800, less than half.
    const manyRuns = Array.from({ length: 700 }, (_, index) =>
      actionRun(
        700 - index,
        "success",
        new Date(Date.UTC(2026, 10, 7, 8, 0) - index * 60_000).toISOString(),
        1,
      ),
    )
    const { call, cookie } = await setup({
      orgs: [acme([boardRepo("api", { actionRuns: manyRuns })])],
    })

    const response = await call("/api/insights?org=acme&repos=gone,lost,api&days=30&tz=UTC", {
      headers: { cookie },
    })

    const insights = (await response.json()) as Insights
    expect(insights.failedRepos.map((failed) => failed.repo)).toEqual(["gone", "lost"])
    expect(insights.incomplete).toEqual([])
    expect(insights.ci?.runs).toBe(700)
  })

  it("keeps one page budget when a late 401 refreshes the token", async () => {
    const manyRuns = Array.from({ length: 1000 }, (_, index) =>
      actionRun(
        1000 - index,
        "success",
        new Date(Date.UTC(2026, 10, 7, 8, 0) - index * 60_000).toISOString(),
        1,
      ),
    )
    let runPages = 0
    const { forgejo, call, cookie } = await setup({
      orgs: [
        acme([
          boardRepo("api", { actionRuns: manyRuns }),
          boardRepo("web", { actionRuns: manyRuns }),
        ]),
      ],
      // Forgejo rejects the token after 600 of the 800 listing pages.
      intercept: (_, path) =>
        path.endsWith("/actions/runs") && ++runPages === 600
          ? new Response(null, { status: 401 })
          : undefined,
    })
    const before = forgejo.requests.length

    const response = await call("/api/insights?org=acme&repos=api,web&days=30&tz=UTC", {
      headers: { cookie },
    })

    expect(response.status).toBe(200)
    const reads = forgejo.requests.slice(before)
    expect(reads.filter(({ path }) => path === "/login/oauth/access_token")).toHaveLength(1)
    const listingPages = reads.filter(({ path }) =>
      /\/(issues|actions\/runs|milestones)$/.test(path),
    )
    expect(listingPages.length).toBeLessThanOrEqual(800)
    expect(reads.length).toBeLessThan(1000)
  })

  it("shows the last 7 days when the request names no range", async () => {
    const { call, cookie } = await setup()
    const response = await call("/api/insights?org=acme&repos=api&tz=UTC", { headers: { cookie } })
    expect(response.status).toBe(200)
    const insights = (await response.json()) as Insights
    expect(insights.days).toBe(7)
    expect(insights.series).toHaveLength(8)
  })

  it("counts the last 24 hours per hour and the last 7 days per day", async () => {
    const { forgejo, call, cookie } = await setup()
    const read = async (days: number) => {
      const response = await call(`/api/insights?org=acme&repos=api&days=${days}&tz=UTC`, {
        headers: { cookie },
      })
      expect(response.status).toBe(200)
      return (await response.json()) as Insights
    }
    const closedSince = () =>
      forgejo.requests
        .filter(
          (request) =>
            request.path === "/api/v1/repos/acme/api/issues" &&
            request.query.get("state") === "closed",
        )
        .map((request) => request.query.get("since"))

    const lastDay = await read(1)

    expect(lastDay.days).toBe(1)
    expect(lastDay.series).toHaveLength(25)
    expect(lastDay.series[0]?.start).toBe("2026-11-06T09:00:00.000Z")
    expect(lastDay.ci?.runs).toBe(1)
    expect(lastDay.ci?.series.flatMap((hour) => (hour.success > 0 ? [hour.start] : []))).toEqual([
      "2026-11-06T10:00:00.000Z",
    ])
    // The window before is the 24 hours before 09:00 yesterday.
    expect(closedSince()).toEqual(["2026-11-05T09:00:00.000Z"])

    const lastWeek = await read(7)

    expect(lastWeek.series.map((day) => day.start)).toEqual([
      "2026-10-31",
      "2026-11-01",
      "2026-11-02",
      "2026-11-03",
      "2026-11-04",
      "2026-11-05",
      "2026-11-06",
      "2026-11-07",
    ])
    expect(lastWeek.tiles.issuesClosed.value).toBe(1)
    expect(lastWeek.tiles.pullsMerged.value).toBe(1)
    expect(lastWeek.series.find((day) => day.pullsMerged > 0)?.start).toBe("2026-11-03")
    expect(closedSince().at(-1)).toBe("2026-10-23T15:00:00.000Z")
  })

  it("narrows the numbers to one person, matching the login in any case", async () => {
    const { call, cookie } = await setup()

    const response = await call("/api/insights?org=acme&repos=api,web&days=30&tz=UTC&user=Grace", {
      headers: { cookie },
    })

    expect(response.status).toBe(200)
    const insights = (await response.json()) as Insights
    expect(insights.user).toBe("Grace")
    expect(insights.people.map((person) => person.login)).toEqual(["ada", "grace"])
    expect(insights.tiles).toMatchObject({
      openIssues: { value: 0 },
      issuesClosed: { value: 1 },
      pullsMerged: { value: 1 },
      ciSuccessRate: { value: null, previous: null },
    })
    expect(insights.ci).toBeNull()
    expect(insights.repoStats.map((repo) => [repo.name, repo.openIssues, repo.ci?.runs])).toEqual([
      ["api", 0, 3],
      ["web", 0, undefined],
    ])
    expect(insights.milestones.map((milestone) => milestone.title)).toEqual(["1.0"])

    const longest = await call(
      `/api/insights?org=acme&repos=api&days=30&tz=UTC&user=${"a.b-c_".repeat(6)}abcd`,
      { headers: { cookie } },
    )
    expect(longest.status).toBe(200)
  })

  it.each([
    ["days=2&tz=UTC", "days must be one of 1, 7, 30, 90, 180, 365"],
    ["days=30&tz=Mars/Olympus_Mons", "tz is not a known time zone"],
    ["days=30&tz=UTC&user=ada%20lovelace", "user is not a Forgejo login"],
    ["days=30&tz=UTC&user=../ada", "user is not a Forgejo login"],
    [`days=30&tz=UTC&user=${"a".repeat(41)}`, "user is not a Forgejo login"],
  ])("answers 400 to %s", async (query, error) => {
    const { forgejo, call, cookie } = await setup()

    const response = await call(`/api/insights?org=acme&repos=api&${query}`, {
      headers: { cookie },
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error })
    expect(forgejo.requests.some((request) => request.path.startsWith("/api/v1/repos/"))).toBe(
      false,
    )
  })

  it("answers 400 to more than 20 repositories", async () => {
    const { call, cookie } = await setup()
    const repos = Array.from({ length: 21 }, (_, index) => `repo${index}`).join(",")

    const response = await call(`/api/insights?org=acme&repos=${repos}&days=30&tz=UTC`, {
      headers: { cookie },
    })

    expect(response.status).toBe(400)
  })

  it("answers 401 without a session", async () => {
    const { call } = await setup()

    expect((await call("/api/insights?org=acme&repos=api&days=30&tz=UTC")).status).toBe(401)
  })
})

describe("GET /api/activity", () => {
  it("sums the signed-in user's heatmap per day in the time zone", async () => {
    const at = (iso: string, contributions: number) => ({
      timestamp: Date.parse(iso) / 1000,
      contributions,
    })
    const { forgejo, call, cookie } = await setup({
      heatmap: [at("2026-11-05T23:30:00Z", 2), at("2026-11-06T08:00:00Z", 3)],
    })

    const response = await call("/api/activity?tz=Asia/Tokyo", { headers: { cookie } })

    expect(response.status).toBe(200)
    const activity = (await response.json()) as Activity
    // 23:30 UTC on 5 November is 6 November in Tokyo.
    expect(activity.days.find((day) => day.date === "2026-11-06")?.count).toBe(5)
    expect(activity).toMatchObject({ total: 5, currentStreak: 1, longestStreak: 1 })
    expect(forgejo.requests.some((request) => request.path === "/api/v1/users/ada/heatmap")).toBe(
      true,
    )
  })

  it("answers 400 to an unknown time zone", async () => {
    const { call, cookie } = await setup()

    expect((await call("/api/activity?tz=Nowhere", { headers: { cookie } })).status).toBe(400)
  })
})
