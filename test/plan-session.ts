import { env } from "cloudflare:workers"
import { expect } from "vitest"
import type { Plan } from "../src/shared/api.ts"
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

// The organization and sessions the plan tests share: ada and grace are members, grace cannot
// read acme/secret, and linus is no member.

export const clearPlanTables = () =>
  env.DB.batch(
    [
      "DELETE FROM sessions",
      "DELETE FROM oauth_states",
      "DELETE FROM card_ranks",
      "DELETE FROM boards",
      "DELETE FROM issue_plans",
    ].map((sql) => env.DB.prepare(sql)),
  )

export const planOrg = () =>
  acme([
    boardRepo("api", {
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
      writers: ["grace"],
      issues: [boardIssue("web", 9, { title: "Dark mode toggle", labels: [review] })],
    }),
    boardRepo("secret", {
      hiddenFrom: ["grace"],
      issues: [boardIssue("secret", 4, { title: "Acquisition plans" })],
    }),
  ])

export const session = async (fixtures: Partial<FakeForgejoFixtures> = {}) => {
  const forgejo = createFakeForgejo({
    orgs: [planOrg()],
    otherUsers: [grace, outsider],
    ...fixtures,
  })
  const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
  const cookies = {
    ada: await signIn(call, forgejo),
    grace: await signIn(call, forgejo, "grace"),
    linus: await signIn(call, forgejo, "linus"),
  }
  const get = (path: string, cookie = cookies.ada) => call(path, { headers: { cookie } })
  const post = (path: string, body: unknown, cookie = cookies.ada) =>
    postJson(call, cookie, path, body)
  return { forgejo, cookies, get, post }
}

export const plan = async (response: Response) => {
  expect(response.status).toBe(200)
  return (await response.json()) as Plan
}

/** Every row of the plan tables and of the tables a board read used to write. */
export const storedRows = async () =>
  Promise.all(
    [
      "SELECT * FROM issue_plans ORDER BY org, repo_id, number",
      "SELECT * FROM card_ranks ORDER BY org, issue_key",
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

export const backlogPlacement = (repo: string, number: number) => ({
  org: "acme",
  repo,
  number,
  fromSprint: null,
  toSprint: null,
  afterKey: null,
  beforeKey: null,
})
