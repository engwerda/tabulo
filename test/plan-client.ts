import { env } from "cloudflare:workers"
import { expect } from "vitest"
import type { PlaceWrite } from "../src/client/board/writes.ts"
import { planLists, type ShownPlan, sprintLists } from "../src/client/plan/plan-view.ts"
import type { BoardSprintList, PlanResult, Sprint } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { defaultBoardRepos, postJson, signIn, tabulo } from "./harness.ts"
import { type OrgClient, orgClient } from "./org-client.ts"
import { readStays } from "./plan-session.ts"

// The organization the tests of the Plan page's queued writes share, and how they read its plan.

/** Clears what a test of the Plan page's queued writes stores. */
export const clearQueuedPlan = () =>
  env.DB.batch(
    [
      "DELETE FROM sessions",
      "DELETE FROM oauth_states",
      "DELETE FROM issue_plans",
      "DELETE FROM sprints",
      "DELETE FROM boards",
    ].map((sql) => env.DB.prepare(sql)),
  )

/** The Forgejo id of acme/api, whose issues the member places. */
export const API = 11
export const FIELDS = { name: "Sprint 1", startsOn: "2026-11-09", endsOn: "2026-11-20" }

/**
 * A member of acme whose default board shows api#1 to api#4, the first three in the backlog in
 * that order, api#4 New, with one planned sprint, `sprint`, which holds none of them, and the
 * client's reads of the board and its plan. acme/web, which the board does not show, has web#1.
 */
export const setUp = async () => {
  const forgejo = createFakeForgejo({
    orgs: [
      acme([
        boardRepo("api", { id: API, issues: [1, 2, 3, 4].map((n) => boardIssue("api", n)) }),
        boardRepo("web", { id: API + 1, issues: [boardIssue("web", 1)] }),
      ]),
    ],
  })
  const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
  const cookie = await signIn(call, forgejo)
  await defaultBoardRepos(call, "acme")(cookie, ["api"])
  const ok = async <A>(path: string, body: unknown) => {
    const response = await postJson(call, cookie, path, body)
    expect(response.status, path).toBe(200)
    return (await response.json()) as A
  }
  for (const number of [1, 2, 3]) {
    await ok<PlanResult>("/api/plan/place", {
      org: "acme",
      board: "default",
      repo: "api",
      number,
      repoId: API,
      from: [{ sprint: null, listChanges: 0 }],
      toSprint: null,
      place: { _tag: "End", end: "bottom" },
    })
  }
  const { sprint } = await ok<{ sprint: Sprint }>("/api/sprints", {
    org: "acme",
    board: "default",
    ...FIELDS,
  })
  // What the client asks of the worker, in order, and whether a gateway fails its reads.
  const requests: Array<string> = []
  const reading = { fails: false }
  const client = orgClient(async (path, init) => {
    const method = init?.method ?? "GET"
    requests.push(`${method} ${path.split("?")[0]}`)
    return method === "GET" && reading.fails
      ? Response.json({ error: "Bad gateway" }, { status: 502 })
      : call(path, init)
  }, cookie)
  await client.readBoard("default")
  await client.readPlan("default")
  /** The default board's sprints as `GET /api/sprints` answers them, closed ones among them. */
  const history = async () => {
    const response = await call("/api/sprints?org=acme&board=default", { headers: { cookie } })
    expect(response.status).toBe(200)
    return (await response.json()) as BoardSprintList
  }
  return { client, sprint, ok, requests, reading, forgejo, history, readNow: readStays(forgejo) }
}

export const short = (key: string) => key.replace("acme/", "")

/** The list the page showed a placement's issue in as the member made it: a sprint, or null. */
export const shownIn = (write: PlaceWrite) => write.shown.plan?.sprint ?? null

/** Every plan D1 stores, in a stable order. */
export const planRows = async () =>
  (await env.DB.prepare("SELECT * FROM issue_plans ORDER BY repo_id, number").all()).results

export const PLAN_CHANGED = { status: "rejected", reason: { status: 409, code: "plan_changed" } }

/** How a placement ends that the server refused because an issue it was dropped beside moved. */
export const NEIGHBOUR_MOVED = {
  status: "rejected",
  reason: { status: 409, code: "neighbour_moved" },
}

/**
 * Lets the next write of `client` go, and checks that it was sent once and that the server refused
 * it with 409 `code`, by default because its issue is in none of the lists it names, saving
 * nothing.
 */
export const refusedOnce = async (client: OrgClient, code = "plan_changed") => {
  const rows = await planRows()
  const sent = client.sent.length
  expect(await client.step()).toMatchObject({ status: "rejected", reason: { status: 409, code } })
  expect(client.sent).toHaveLength(sent + 1)
  expect(await planRows()).toEqual(rows)
}

/** The plan's sprints with their issues, then its backlog, in order. */
export const listsOf = (plan: ShownPlan | undefined) => {
  if (plan === undefined) return undefined
  const lists = planLists(plan)
  return {
    sprints: sprintLists(lists).map((each) => [
      each.sprint.name,
      each.items.map((item) => short(item.key)),
    ]),
    backlog: lists.backlog.map((item) => short(item.key)),
  }
}
