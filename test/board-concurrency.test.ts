import { env } from "cloudflare:workers"
import { beforeEach, expect, it } from "vitest"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo, grace, inProgress } from "./fixtures.ts"
import { signIn, tabulo } from "./harness.ts"

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions"),
    env.DB.prepare("DELETE FROM oauth_states"),
    env.DB.prepare("DELETE FROM issue_plans"),
    env.DB.prepare("DELETE FROM boards"),
  ])
})

const raceOrg = () =>
  acme([
    boardRepo("api", {
      writers: ["ada", "grace"],
      issues: [
        boardIssue("api", 1, { updated_at: "2026-11-04T00:00:00Z" }),
        boardIssue("api", 2, { updated_at: "2026-11-01T00:00:00Z" }),
        boardIssue("api", 9, { updated_at: "2026-11-06T00:00:00Z" }),
      ],
    }),
    boardRepo("web", {
      writers: ["ada", "grace"],
      issues: [boardIssue("web", 3, { labels: [inProgress] })],
    }),
  ])

const planRows = async () =>
  (await env.DB.prepare("SELECT * FROM issue_plans ORDER BY repo_id, number").all()).results

it("answers 409 without writing when the card left the column the client saw", async () => {
  const forgejo = createFakeForgejo({ orgs: [raceOrg()], otherUsers: [grace] })
  const clock = createFakeClock()
  const plain = tabulo(forgejo.fetch, { clock: clock.clock })
  const ada = await signIn(plain, forgejo)
  const move = (body: { readonly repo: string; readonly [field: string]: unknown }) =>
    plain("/api/board/move", {
      method: "POST",
      headers: {
        cookie: ada,
        origin: "https://tabulo.example",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        org: "acme",
        board: "default",
        place: { _tag: "End", end: "bottom" },
        repoId: forgejo.repoId("acme", body.repo),
        ...body,
      }),
    })
  await plain("/api/board?org=acme", { headers: { cookie: ada } })
  const planned = await move({ repo: "api", number: 2, fromColumn: "todo", toColumn: "todo" })
  expect(planned.status).toBe(200)
  const before = await planRows()
  const writesBefore = forgejo.requests.length
  // Grace moves api#1 to In Progress in Forgejo itself (or any client) after ada's board loaded.
  const issue = forgejo.issue("acme", "api", 1)
  if (issue === undefined) throw new Error("no api#1")
  issue.labels = [inProgress]

  // Ada still sees api#1 in Todo and drags it above api#2 within Todo.
  const response = await move({
    repo: "api",
    number: 1,
    fromColumn: "todo",
    toColumn: "todo",
    beforeKey: "acme/api#2",
  })
  const writesSent = forgejo.requests
    .slice(writesBefore)
    .filter((r) => r.method !== "GET" && r.path.startsWith("/api/v1/"))
    .map((r) => `${r.method} ${r.path}`)
  expect(response.status).toBe(409)
  expect(await response.json()).toMatchObject({ code: "board_changed" })
  expect(writesSent).toEqual([])
  expect(await planRows()).toEqual(before)
})
