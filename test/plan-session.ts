import { env } from "cloudflare:workers"
import { expect } from "vitest"
import { type InList, MAX_REPOS, type Plan, type Sprint } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo, type FakeForgejoFixtures } from "./fake-forgejo.ts"
import {
  acme,
  boardIssue,
  boardRepo,
  bug,
  grace,
  inProgress,
  outsider,
  review,
} from "./fixtures.ts"
import { postJson, signIn, tabulo } from "./harness.ts"

type FakeForgejo = ReturnType<typeof createFakeForgejo>

// The organization and sessions the plan tests share: ada and grace are members, grace cannot
// read acme/secret, and linus is no member.

export const clearPlanTables = () =>
  env.DB.batch(
    [
      "DELETE FROM sessions",
      "DELETE FROM oauth_states",
      "DELETE FROM boards",
      "DELETE FROM issue_plans",
      "DELETE FROM sprints",
      "DELETE FROM epics",
    ].map((sql) => env.DB.prepare(sql)),
  )

/**
 * The Forgejo ids of planOrg's repositories, which a plan write names (`repoId`). A repository a
 * test adds gets the next id, after these.
 */
const REPO_IDS = { api: 1, web: 2, secret: 3 } as const
export const PLAN_REPO_IDS: Readonly<Record<string, number | undefined>> = REPO_IDS

export const planOrg = () =>
  acme([
    boardRepo("api", {
      id: REPO_IDS.api,
      issues: [
        boardIssue("api", 1, { title: "Plain open issue" }),
        boardIssue("api", 2, { title: "Retry failed webhooks", labels: [inProgress, bug] }),
        boardIssue("api", 3, {
          title: "Closed yesterday",
          state: "closed",
          closed_at: "2026-11-06T09:00:00Z",
          updated_at: "2026-11-06T09:00:00Z",
        }),
        boardIssue("api", 5, {
          title: "A pull request",
          pull_request: { merged: false, draft: false, html_url: "" },
        }),
      ],
    }),
    boardRepo("web", {
      id: REPO_IDS.web,
      writers: ["grace"],
      issues: [boardIssue("web", 9, { title: "Dark mode toggle", labels: [review] })],
    }),
    boardRepo("secret", {
      id: REPO_IDS.secret,
      hiddenFrom: ["grace"],
      issues: [boardIssue("secret", 4, { title: "Acquisition plans" })],
    }),
  ])

export const session = async (
  fixtures: Partial<FakeForgejoFixtures> = {},
  vars: Partial<Env> = {},
) => {
  const forgejo = createFakeForgejo({
    orgs: [planOrg()],
    otherUsers: [grace, outsider],
    ...fixtures,
  })
  const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock, vars })
  const cookies = {
    ada: await signIn(call, forgejo),
    grace: await signIn(call, forgejo, "grace"),
    linus: await signIn(call, forgejo, "linus"),
  }
  const get = (path: string, cookie = cookies.ada) => call(path, { headers: { cookie } })
  const post = (path: string, body: unknown, cookie = cookies.ada) =>
    postJson(call, cookie, path, body)
  return { forgejo, call, cookies, get, post, readNow: readStays(forgejo) }
}

/**
 * The stays a placement of acme's `repo#number` names when the member who sends it read the plan
 * just now: the one the issue is in, which must be `sprint`, null for the backlog and New.
 */
export const readStays =
  (forgejo: FakeForgejo) =>
  async (repo: string, number: number, sprint: number | null): Promise<ReadonlyArray<InList>> => {
    const row = await env.DB.prepare(
      "SELECT sprint_id, list_changes FROM issue_plans WHERE org = 'acme' AND repo_id = ? AND number = ?",
    )
      .bind(forgejo.issue("acme", repo, number)?.repository.id ?? 0, number)
      .first<{ readonly sprint_id: number | null; readonly list_changes: number }>()
    const stay = { sprint: row?.sprint_id ?? null, listChanges: row?.list_changes ?? 0 }
    expect(stay.sprint, `acme/${repo}#${number} is not in ${sprint}`).toBe(sprint)
    return [stay]
  }

/** A stay of an issue in a list: a sprint or null, after `listChanges` changes of list. */
export const stay = (sprint: number | null, listChanges: number): InList => ({
  sprint,
  listChanges,
})

/** What a placement of an issue without a plan names: the backlog, after no change of list. */
export const FROM_NEW: ReadonlyArray<InList> = [stay(null, 0)]

/** The D1 binding, recording the SQL of each statement prepared on it in `statements`. */
export const recordingDb = (statements: Array<string>): D1Database =>
  new Proxy(env.DB, {
    get: (db, name) => {
      if (name === "prepare") {
        return (sql: string) => {
          statements.push(sql)
          return db.prepare(sql)
        }
      }
      const value = Reflect.get(db, name)
      return typeof value === "function" ? value.bind(db) : value
    },
  })

export const plan = async (response: Response) => {
  expect(response.status).toBe(200)
  return (await response.json()) as Plan
}

/** Every row of the plan table and of the boards. */
export const storedRows = async () =>
  Promise.all(
    [
      "SELECT * FROM issue_plans ORDER BY org, repo_id, number",
      "SELECT * FROM boards ORDER BY org, id",
    ].map(async (sql) => (await env.DB.prepare(sql).all()).results),
  )

/** Stores the default board with the given repositories and hidden columns. */
export const saveDefault = (
  post: (path: string, body: unknown) => Promise<Response>,
  repos: ReadonlyArray<string>,
  hidden: ReadonlyArray<string> = [],
) =>
  post("/api/boards/update", {
    org: "acme",
    board: "default",
    version: 0,
    name: "Board",
    repos,
    columns: [],
    hidden,
    dropUnreadable: false,
  }).then((response) => expect(response.status).toBe(200))

/**
 * A placement of acme's `repo#number`, an issue of planOrg's repositories, at the bottom of the
 * backlog. A placement of another repository's issue names its `repoId` in the fields that follow.
 */
export const backlogPlacement = (repo: string, number: number) => ({
  org: "acme",
  board: "default",
  repo,
  number,
  repoId: PLAN_REPO_IDS[repo],
  from: FROM_NEW,
  toSprint: null,
  place: { _tag: "End", end: "bottom" },
})

/** acme/web becomes legacy, and acme/next, which also has an issue 9, takes the name web. */
const REPLACED: ReadonlyArray<readonly [string, string]> = [
  ["web", "legacy"],
  ["next", "web"],
]

/**
 * A session in which acme/next also has an issue 9, as has the archived acme/attic. Once `rename`
 * is called, Forgejo makes `renames` after Tabulo's next read of acme/web and before it reads
 * `issuesPath`.
 */
export const renamedBetweenReads = async (
  issuesPath: string,
  renames: ReadonlyArray<readonly [string, string]> = REPLACED,
) => {
  const org = planOrg()
  org.repos.push(boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }), {
    ...boardRepo("attic", { issues: [boardIssue("attic", 9, { title: "Archived" })] }),
    archived: true,
  })
  let armed: { readonly read: Promise<void>; readonly resolve: () => void } | undefined
  const intercept: FakeForgejoFixtures["intercept"] = (method, path) => {
    const repoRead = armed
    if (method !== "GET" || repoRead === undefined) return undefined
    if (path === "/api/v1/repos/acme/web") repoRead.resolve()
    if (path !== issuesPath) return undefined
    armed = undefined
    return repoRead.read.then(() => {
      for (const [from, to] of renames) context.forgejo.renameRepo("acme", from, to)
      return undefined
    })
  }
  const context = await session({ orgs: [org], intercept })
  const rename = () => {
    let resolve = () => {}
    const read = new Promise<void>((settle) => {
      resolve = settle
    })
    armed = { read, resolve }
  }
  return { ...context, rename }
}

/** A sprint's fields as a member adds it to the default board, with `fields` in place of those. */
export const sprintRequest = (fields: Record<string, unknown> = {}) => ({
  org: "acme",
  board: "default",
  name: "Sprint 1",
  startsOn: "2026-12-01",
  endsOn: "2026-12-14",
  ...fields,
})

/** Adds a sprint as `post`'s user and answers it; the server must take it. */
export const addSprint = async (
  post: (path: string, body: unknown) => Promise<Response>,
  fields: Record<string, unknown> = {},
) => {
  const response = await post("/api/sprints", sprintRequest(fields))
  expect(response.status).toBe(200)
  return ((await response.json()) as { sprint: Sprint }).sprint
}

/**
 * A placement of `repo#number` into `toSprint`, at the bottom of it unless `fields` say otherwise.
 */
export const sprintPlacement = (
  repo: string,
  number: number,
  toSprint: number | null,
  fields: Record<string, unknown> = {},
) => ({ ...backlogPlacement(repo, number), toSprint, ...fields })

/**
 * A session whose organization also has `count` repositories, repo0 on, numbered after planOrg's,
 * each with issues 1 and 2, and Sprint A of the default board holding issue 1 of each. A placement
 * needs its board to read the issue's repository, and a board reads at most `MAX_REPOS`, so the
 * default board reads them `MAX_REPOS` at a time, and last the final ones.
 */
export const sprintOfRepos = async (count: number) => {
  const org = planOrg()
  const names = Array.from({ length: count }, (_, index) => `repo${index}`)
  org.repos.push(
    ...names.map((name) => boardRepo(name, { issues: [boardIssue(name, 1), boardIssue(name, 2)] })),
  )
  const context = await session({ orgs: [org] })
  const repoId = (name: string) => context.forgejo.issue("acme", name, 1)?.repository.id
  const a = await addSprint(context.post, { name: "A" })
  let version = 0
  for (let start = 0; start < count; start += MAX_REPOS) {
    const repos = names.slice(start, start + MAX_REPOS)
    const saved = await context.post("/api/boards/update", {
      org: "acme",
      board: "default",
      version,
      name: "Board",
      repos,
      columns: [],
      hidden: [],
      dropUnreadable: false,
    })
    expect(saved.status).toBe(200)
    version = ((await saved.json()) as { board: { version: number } }).board.version
    for (const name of repos) {
      const placed = sprintPlacement(name, 1, a.id, { repoId: repoId(name) })
      expect((await context.post("/api/plan/place", placed)).status).toBe(200)
    }
  }
  return { ...context, a, repoId }
}
