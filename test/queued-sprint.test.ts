import { env } from "cloudflare:workers"
import { beforeEach, describe, expect, it } from "vitest"
import { orgQueue } from "../src/client/board/board-sync.ts"
import type { PlaceWrite } from "../src/client/board/writes.ts"
import {
  listsAdded,
  planLists,
  sprintFailedNotice,
  sprintLists,
  unconfirmedAdd,
} from "../src/client/plan/plan-view.ts"
import type { Plan, PlanResult, Sprint } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { defaultBoardRepos, postJson, signIn, tabulo } from "./harness.ts"
import { type OrgClient, orgClient } from "./org-client.ts"
import { addSprint, session, sprintPlacement } from "./plan-session.ts"

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions"),
    env.DB.prepare("DELETE FROM oauth_states"),
    env.DB.prepare("DELETE FROM issue_plans"),
    env.DB.prepare("DELETE FROM sprints"),
    env.DB.prepare("DELETE FROM boards"),
  ])
})

const API = 11
const FIELDS = { name: "Sprint 1", startsOn: "2026-11-09", endsOn: "2026-11-20" }

/**
 * A member of acme whose default board shows api#1 to api#4, the first three in the backlog in
 * that order, api#4 New, with one planned sprint, `sprint`, which holds none of them, and the
 * client's reads of the board and its plan. acme/web, which the board does not show, has web#1.
 */
const setUp = async () => {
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
      fromSprint: null,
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
  return { client, sprint, ok, requests, reading }
}

const short = (key: string) => key.replace("acme/", "")

/** Every plan D1 stores, in a stable order. */
const planRows = async () =>
  (await env.DB.prepare("SELECT * FROM issue_plans ORDER BY repo_id, number").all()).results

const PLAN_CHANGED = { status: "rejected", reason: { status: 409, code: "plan_changed" } }

/**
 * Lets the next write of `client` go, and checks that it was sent once and that the server refused
 * it because the plan changed, saving nothing.
 */
const refusedOnce = async (client: OrgClient) => {
  const rows = await planRows()
  const sent = client.sent.length
  expect(await client.step()).toMatchObject(PLAN_CHANGED)
  expect(client.sent).toHaveLength(sent + 1)
  expect(await planRows()).toEqual(rows)
}

/** The plan's sprints with their issues, then its backlog, in order. */
const listsOf = (plan: Plan | undefined) => {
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

/** Each sprint of the plan with how many of its issues the page says the plan leaves out. */
const unlistedOf = (plan: Plan | undefined) =>
  plan && sprintLists(planLists(plan)).map((each) => [each.sprint.name, each.unlisted])

describe("a placement into a sprint on its way", () => {
  it("shows in the sprint at once, and the server puts it there", async () => {
    const { client, sprint } = await setUp()
    client.place("default", {
      key: "acme/api#2",
      toSprint: sprint.id,
      target: { _tag: "End", end: "bottom" },
    })
    expect(listsOf(client.views().plans.get("default"))).toEqual({
      sprints: [["Sprint 1", ["api#2"]]],
      backlog: ["api#1", "api#3"],
    })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.map(({ body }) => body)).toEqual([
      {
        org: "acme",
        board: "default",
        repo: "api",
        number: 2,
        fromSprint: null,
        toSprint: sprint.id,
        place: { _tag: "End", end: "bottom" },
      },
    ])
    expect(listsOf(await client.fetchPlan("default"))).toEqual({
      sprints: [["Sprint 1", ["api#2"]]],
      backlog: ["api#1", "api#3"],
    })
  })
})

describe("a placement made after the member's placement of its issue into another list", () => {
  it("names that list, and is sent and refused once that placement fails", async () => {
    const { client, sprint } = await setUp()
    // Offline, api#2 goes into the sprint, and then back to the top of the backlog.
    const into = client.place("default", {
      key: "acme/api#2",
      toSprint: sprint.id,
      target: { _tag: "End", end: "bottom" },
    })
    const back = client.place("default", {
      key: "acme/api#2",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })
    expect(listsOf(client.views().plans.get("default"))).toEqual({
      sprints: [["Sprint 1", []]],
      backlog: ["api#2", "api#1", "api#3"],
    })

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    // The page shows api#2 where the server has it, in the backlog, and the move back nowhere.
    expect(listsOf(client.views().plans.get("default"))).toEqual({
      sprints: [["Sprint 1", []]],
      backlog: ["api#1", "api#2", "api#3"],
    })
    await refusedOnce(client)
    expect(client.sent.map(({ body }) => body)).toMatchObject([
      { number: 2, fromSprint: sprint.id, toSprint: null, place: { _tag: "End", end: "top" } },
    ])
    expect(listsOf(client.views().plans.get("default"))).toEqual(
      listsOf(await client.fetchPlan("default")),
    )
    expect(into.fromSprint).toBeNull()
    expect(back.fromSprint).toBe(sprint.id)
    // The move into the sprint says nothing, since the move back decides; the move back's notice
    // offers Retry from the backlog, where the move into the sprint found api#2.
    expect(client.retry(into)).toBeNull()
    const retry = client.retry(back) as PlaceWrite
    expect(retry.fromSprint).toBeNull()
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(listsOf(await client.fetchPlan("default"))?.backlog).toEqual(["api#2", "api#1", "api#3"])
  })

  it("sends every placement after a failed one, and the server takes those from where the issue is", async () => {
    const { client, sprint, ok } = await setUp()
    const { sprint: second } = await ok<{ sprint: Sprint }>("/api/sprints", {
      org: "acme",
      board: "default",
      ...FIELDS,
      name: "Sprint 2",
    })
    await client.readPlan("default")
    const place = (toSprint: number | null) =>
      client.place("default", {
        key: "acme/api#2",
        toSprint,
        target: { _tag: "End", end: toSprint === null ? "top" : "bottom" },
      })
    // Offline, api#2 goes into the sprint, back to the backlog, and into the second sprint.
    const into = place(sprint.id)
    const back = place(null)
    place(second.id)

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    // The move back names the sprint, where api#2 never went, so it shows nowhere; the move into
    // the second sprint names the backlog, where api#2 still is, so it shows.
    expect(listsOf(client.views().plans.get("default"))).toEqual({
      sprints: [
        ["Sprint 1", []],
        ["Sprint 2", ["api#2"]],
      ],
      backlog: ["api#1", "api#3"],
    })
    // A later placement of api#2 on its way decides where it ends, so the page offers no Retry.
    expect(client.retry(into)).toBeNull()
    await refusedOnce(client)
    expect(client.retry(back)).toBeNull()
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(listsOf(client.views().plans.get("default"))).toEqual(
      listsOf(await client.fetchPlan("default")),
    )
    expect(listsOf(await client.fetchPlan("default"))).toEqual({
      sprints: [
        ["Sprint 1", []],
        ["Sprint 2", ["api#2"]],
      ],
      backlog: ["api#1", "api#3"],
    })
  })

  it("does not rest a Retry on a placement of its issue into another list than the Retry's", async () => {
    const { client, sprint } = await setUp()
    const toBottom = client.place("default", {
      key: "acme/api#2",
      toSprint: null,
      target: { _tag: "End", end: "bottom" },
    })
    expect(await client.fail()).toMatchObject({ status: "rejected" })
    client.place("default", {
      key: "acme/api#2",
      toSprint: sprint.id,
      target: { _tag: "End", end: "bottom" },
    })
    // The Retry goes from the backlog, as its notice names, while the placement into the sprint
    // is on its way. It rests on no write that put api#2 in the backlog.
    client.retry(toBottom)
    expect(await client.fail()).toMatchObject({ status: "rejected" })

    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.map(({ body }) => body)).toMatchObject([
      { number: 2, fromSprint: null, toSprint: null, place: { _tag: "End", end: "bottom" } },
    ])
    expect(listsOf(await client.fetchPlan("default"))?.backlog).toEqual(["api#1", "api#3", "api#2"])
  })

  it("is sent once the placement into the sprint was saved", async () => {
    const { client, sprint } = await setUp()
    client.place("default", {
      key: "acme/api#2",
      toSprint: sprint.id,
      target: { _tag: "End", end: "bottom" },
    })
    client.place("default", {
      key: "acme/api#2",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.map(({ body }) => body)).toMatchObject([
      { number: 2, fromSprint: null, toSprint: sprint.id },
      { number: 2, fromSprint: sprint.id, toSprint: null },
    ])
    expect(listsOf(await client.fetchPlan("default"))?.backlog).toEqual(["api#2", "api#1", "api#3"])
  })
})

describe("a Retry of a placement of an issue closed since", () => {
  it("leaves the issue in its sprint while it waits, and the server refuses it", async () => {
    const { client, sprint } = await setUp()
    const key = "acme/api#2"
    const moveTo = (toSprint: number | null) =>
      client.place("default", { key, toSprint, target: { _tag: "End", end: "top" } })
    moveTo(sprint.id)
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    const failed = moveTo(null)
    expect(await client.fail()).toMatchObject({ status: "rejected" })
    client.move("default", { key, toColumn: "done", target: { _tag: "End", end: "top" } })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })

    client.retry(failed)

    const shown = client
      .views()
      .plans.get("default")
      ?.items.find((each) => each.key === key)
    expect(shown).toMatchObject({ state: "closed", plan: { sprint: sprint.id } })
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "issue_closed" },
    })
  })
})

describe("a drop beside an issue that a placement took into an empty sprint", () => {
  it("is sent and refused once that placement fails, though it gave no rank", async () => {
    const { client, sprint } = await setUp()
    // Into the empty sprint, api#1 keeps its rank; then the New api#4 goes directly below it.
    client.place("default", {
      key: "acme/api#1",
      toSprint: sprint.id,
      target: { _tag: "End", end: "bottom" },
    })
    client.place("default", {
      key: "acme/api#4",
      toSprint: sprint.id,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: null },
    })
    expect(listsOf(client.views().plans.get("default"))?.sprints).toEqual([
      ["Sprint 1", ["api#1", "api#4"]],
    ])

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(client.failedRequests.map(({ body }) => body)).toMatchObject([{ number: 1 }])
    await refusedOnce(client)
    expect(listsOf(client.views().plans.get("default"))).toEqual(
      listsOf(await client.fetchPlan("default")),
    )
  })
})

describe("a sprint on its way", () => {
  it("shows at once under an id of its own, and as the server answers it once saved", async () => {
    const { client } = await setUp()
    client.addSprint("default", { name: "Sprint 2", startsOn: "2026-11-23", endsOn: "2026-12-04" })
    const shown = client.views().plans.get("default")?.sprints ?? []
    expect(shown.map((each) => [each.name, each.id < 0, each.state])).toEqual([
      ["Sprint 1", false, "planned"],
      ["Sprint 2", true, "planned"],
    ])
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    const saved = client.views().plans.get("default")?.sprints ?? []
    expect(saved.map((each) => [each.name, each.id > 0, each.version])).toEqual([
      ["Sprint 1", true, 1],
      ["Sprint 2", true, 1],
    ])
  })

  it("shows a deletion's issues in the backlog, and back in the sprint once it fails", async () => {
    const { client, sprint, ok } = await setUp()
    await ok("/api/plan/place", {
      org: "acme",
      board: "default",
      repo: "api",
      number: 2,
      fromSprint: null,
      toSprint: sprint.id,
      place: { _tag: "End", end: "bottom" },
    })
    await client.readPlan("default")
    client.changeSprint("default", sprint.id, "SprintDelete")
    // Made while the deletion is on its way, from the backlog where the page shows api#2.
    client.place("default", {
      key: "acme/api#2",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })
    expect(listsOf(client.views().plans.get("default"))).toEqual({
      sprints: [],
      backlog: ["api#2", "api#1", "api#3"],
    })

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    // The server still has api#2 in the sprint, so it refuses the placement, which names the
    // backlog, and the page shows the sprint as it is.
    await refusedOnce(client)
    expect(listsOf(await client.fetchPlan("default"))).toEqual(
      listsOf(client.views().plans.get("default")),
    )
    expect(listsOf(client.views().plans.get("default"))).toEqual({
      sprints: [["Sprint 1", ["api#2"]]],
      backlog: ["api#1", "api#3"],
    })
  })

  it("sends a placement made after a deletion returned its issue, once the placement into it failed", async () => {
    const { client, sprint, ok } = await setUp()
    const { sprint: second } = await ok<{ sprint: Sprint }>("/api/sprints", {
      org: "acme",
      board: "default",
      ...FIELDS,
      name: "Sprint 2",
    })
    await client.readPlan("default")
    const moveTo = (toSprint: number) =>
      client.place("default", {
        key: "acme/api#2",
        toSprint,
        target: { _tag: "End", end: "bottom" },
      })
    moveTo(sprint.id)
    client.changeSprint("default", sprint.id, "SprintDelete")
    // Made from the backlog, where the deletion shows api#2 whether or not the first move is saved.
    moveTo(second.id)

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(listsOf(await client.fetchPlan("default"))).toEqual({
      sprints: [["Sprint 2", ["api#2"]]],
      backlog: ["api#1", "api#3"],
    })
  })

  it("sends a placement from where a deletion returned its issue, and the server refuses it once the placement before the one into the sprint failed", async () => {
    const { client, sprint, ok } = await setUp()
    const sprintNamed = async (name: string) =>
      (
        await ok<{ sprint: Sprint }>("/api/sprints", {
          org: "acme",
          board: "default",
          ...FIELDS,
          name,
        })
      ).sprint
    const second = await sprintNamed("Sprint 2")
    const third = await sprintNamed("Sprint 3")
    await ok("/api/plan/place", {
      org: "acme",
      board: "default",
      repo: "api",
      number: 2,
      fromSprint: null,
      toSprint: sprint.id,
      place: { _tag: "End", end: "bottom" },
    })
    await client.readPlan("default")
    const place = (toSprint: number | null) =>
      client.place("default", {
        key: "acme/api#2",
        toSprint,
        target: { _tag: "End", end: toSprint === null ? "top" : "bottom" },
      })
    // Offline, api#2 goes from Sprint 1 to the backlog and on to Sprint 2, Sprint 2 is deleted, and
    // api#2 goes from the backlog, where the deletion shows it, to Sprint 3.
    place(null)
    place(second.id)
    client.changeSprint("default", second.id, "SprintDelete")
    place(third.id)

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    await refusedOnce(client)
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    // api#2 never left Sprint 1, so the server refuses the last placement too.
    await refusedOnce(client)
    expect(listsOf(client.views().plans.get("default"))).toEqual({
      sprints: [
        ["Sprint 1", ["api#2"]],
        ["Sprint 3", []],
      ],
      backlog: ["api#1", "api#3"],
    })
  })

  it("sends a move within the backlog made after a deletion returned its issue there", async () => {
    const { client, sprint } = await setUp()
    client.place("default", {
      key: "acme/api#2",
      toSprint: sprint.id,
      target: { _tag: "End", end: "bottom" },
    })
    client.changeSprint("default", sprint.id, "SprintDelete")
    client.place("default", {
      key: "acme/api#2",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })
    expect(listsOf(client.views().plans.get("default"))).toEqual({
      sprints: [],
      backlog: ["api#2", "api#1", "api#3"],
    })

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(listsOf(await client.fetchPlan("default"))).toEqual({
      sprints: [],
      backlog: ["api#2", "api#1", "api#3"],
    })
  })

  it("counts an issue whose repository a settings save on its way takes off the board", async () => {
    const { client, sprint, ok } = await setUp()
    await ok("/api/plan/place", {
      org: "acme",
      board: "default",
      repo: "api",
      number: 2,
      fromSprint: null,
      toSprint: sprint.id,
      place: { _tag: "End", end: "bottom" },
    })
    await client.readPlan("default")

    client.saveSettings("default", { repos: ["web"] })

    const shown = client.views().plans.get("default")
    expect(listsOf(shown)?.sprints).toEqual([["Sprint 1", []]])
    expect(shown?.unlisted).toEqual({ [sprint.id]: 1 })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect((await client.fetchPlan("default")).unlisted).toEqual(shown?.unlisted)
  })

  it("counts an issue of a repository a settings save on its way puts back only once the plan reads itself again", async () => {
    const { client, sprint, ok } = await setUp()
    await ok("/api/plan/place", {
      org: "acme",
      board: "default",
      repo: "api",
      number: 2,
      fromSprint: null,
      toSprint: sprint.id,
      place: { _tag: "End", end: "bottom" },
    })
    const { board: other } = await ok<{ board: { id: string } }>("/api/boards", {
      org: "acme",
      name: "API",
      repos: ["api"],
    })
    await client.readBoard(other.id)
    client.saveSettings("default", { repos: ["web"] })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    await client.readPlan("default")
    expect(client.views().plans.get("default")?.unlisted).toEqual({ [sprint.id]: 1 })

    client.saveSettings("default", { repos: ["api", "web"] })

    // The board API lists api#2, so the plan shows it in the sprint, but the read counted acme/api's
    // issues of the sprint without naming them, so the page cannot count what it leaves out now.
    const shown = client.views().plans.get("default")
    expect(listsOf(shown)?.sprints).toEqual([["Sprint 1", ["api#2"]]])
    expect(unlistedOf(shown)).toEqual([["Sprint 1", null]])
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(unlistedOf(client.views().plans.get("default"))).toEqual([["Sprint 1", null]])
    await client.readPlan("default")
    expect(unlistedOf(client.views().plans.get("default"))).toEqual([["Sprint 1", 0]])
  })

  it("waits with the settings saves in the order the member made them", async () => {
    const { client, sprint } = await setUp()
    client.saveSettings("default", { hidden: ["done"] })
    client.changeSprint("default", sprint.id, {
      name: "Sprint 1",
      startsOn: "2026-11-10",
      endsOn: "2026-11-20",
    })
    client.addSprint("default", { name: "Sprint 2", startsOn: "2026-11-23", endsOn: "2026-12-04" })

    expect(orgQueue(client.queryClient, "acme").changing.map((change) => change._tag)).toEqual([
      "Settings",
      "Sprint",
      "Sprint",
    ])
    expect(await client.settle()).toMatchObject(Array(3).fill({ status: "fulfilled" }))
  })

  it("offers no Retry of an add whose answer a gateway replaced with a coded 502 of its own, and reads the plan again, which lists the one sprint saved", async () => {
    const { client } = await setUp()
    const fields = { name: "Sprint 2", startsOn: "2026-11-23", endsOn: "2026-12-04" }
    const add = client.addSprint("default", fields)

    const lost = await client.lose()
    expect(lost).toMatchObject({
      status: "rejected",
      reason: { status: 502, code: "UPSTREAM_TIMEOUT" },
    })
    if (lost.status !== "rejected" || !(lost.reason instanceof Error)) {
      throw new Error("the add was not lost")
    }
    expect(unconfirmedAdd(lost.reason, add)).toBe(add)
    expect(sprintFailedNotice(lost.reason, add, fields.name, () => {})).not.toHaveProperty("action")
    const rows = await env.DB.prepare("SELECT name FROM sprints WHERE name = ?")
      .bind(fields.name)
      .all()
    expect(rows.results).toHaveLength(1)
    // The plan read itself again before the add ended, and lists the sprint.
    expect(listsAdded(client.views().plans.get("default")?.sprints ?? [], fields)).toBe(true)
  })

  it("leaves a start the server refuses for another active sprint unsent again, as it was", async () => {
    const { client, sprint, ok } = await setUp()
    const { sprint: other } = await ok<{ sprint: Sprint }>("/api/sprints", {
      org: "acme",
      board: "default",
      name: "Sprint 2",
      startsOn: "2026-11-23",
      endsOn: "2026-12-04",
    })
    await client.readPlan("default")
    client.changeSprint("default", sprint.id, "SprintStart")
    // Someone else starts the other sprint first.
    await ok("/api/sprints/start", { org: "acme", sprint: other.id, version: 1 })
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "plan_changed" },
    })
    const states = (await client.fetchPlan("default")).sprints.map((each) => [
      each.name,
      each.state,
    ])
    expect(states).toEqual([
      ["Sprint 2", "active"],
      ["Sprint 1", "planned"],
    ])
    expect(client.queued()).toEqual([])
  })
})

describe("a placement's turn", () => {
  /** The default board's plan with api#2 in `from`, read by the client, and a second sprint. */
  const inSprint = async () => {
    const { client, sprint, ok } = await setUp()
    const { sprint: second } = await ok<{ sprint: Sprint }>("/api/sprints", {
      org: "acme",
      board: "default",
      ...FIELDS,
      name: "Sprint 2",
    })
    await ok("/api/plan/place", {
      org: "acme",
      board: "default",
      repo: "api",
      number: 2,
      fromSprint: null,
      toSprint: sprint.id,
      place: { _tag: "End", end: "bottom" },
    })
    await client.readPlan("default")
    const place = (toSprint: number | null) =>
      client.place("default", {
        key: "acme/api#2",
        toSprint,
        target: { _tag: "End", end: "bottom" },
      })
    return { client, sprint, second, place }
  }

  it("sends a placement from the backlog once the deletion of the issue's sprint returned it there, though the move there failed", async () => {
    const { client, sprint, second, place } = await inSprint()
    // api#2 goes from Sprint 1 to the backlog, Sprint 1 is deleted, and api#2 goes on to Sprint 2.
    place(null)
    client.changeSprint("default", sprint.id, "SprintDelete")
    place(second.id)

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({ fromSprint: null, toSprint: second.id })
    expect(listsOf(await client.fetchPlan("default"))).toEqual({
      sprints: [["Sprint 2", ["api#2"]]],
      backlog: ["api#1", "api#3"],
    })
  })

  it("sends a placement from the backlog once both the move there and the deletion of the issue's sprint failed, and the server refuses it", async () => {
    const { client, sprint, second, place } = await inSprint()
    place(null)
    client.changeSprint("default", sprint.id, "SprintDelete")
    const onward = place(second.id)
    expect(onward.fromSprint).toBeNull()

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(await client.fail()).toMatchObject({ status: "rejected" })
    await refusedOnce(client)
    expect(listsOf(client.views().plans.get("default"))).toEqual(
      listsOf(await client.fetchPlan("default")),
    )
    expect(listsOf(await client.fetchPlan("default"))).toEqual({
      sprints: [
        ["Sprint 1", ["api#2"]],
        ["Sprint 2", []],
      ],
      backlog: ["api#1", "api#3"],
    })
    // Its notice offers Retry from Sprint 1, where the failed move to the backlog found api#2.
    const retry = client.retry(onward) as PlaceWrite
    expect(retry.fromSprint).toBe(sprint.id)
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(listsOf(await client.fetchPlan("default"))).toEqual({
      sprints: [
        ["Sprint 1", []],
        ["Sprint 2", ["api#2"]],
      ],
      backlog: ["api#1", "api#3"],
    })
  })

  it("sends a placement from the backlog once the deletion of the sprint the member's saved placement took the issue to failed, and the server refuses it", async () => {
    const { client, sprint, ok } = await setUp()
    const { sprint: second } = await ok<{ sprint: Sprint }>("/api/sprints", {
      org: "acme",
      board: "default",
      ...FIELDS,
      name: "Sprint 2",
    })
    await client.readPlan("default")
    const place = (toSprint: number) =>
      client.place("default", {
        key: "acme/api#2",
        toSprint,
        target: { _tag: "End", end: "bottom" },
      })
    place(sprint.id)
    client.changeSprint("default", sprint.id, "SprintDelete")
    const onward = place(second.id)
    expect(onward.fromSprint).toBeNull()

    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(await client.fail()).toMatchObject({ status: "rejected" })
    await refusedOnce(client)
    expect(listsOf(client.views().plans.get("default"))).toEqual(
      listsOf(await client.fetchPlan("default")),
    )
    // The member's placement before it was saved, so the plan changed: no Retry.
    expect(client.retry(onward)).toBeNull()
  })

  it("sends a Retry from the backlog once the round trip on its way through another sprint failed", async () => {
    const { client, sprint, ok } = await setUp()
    const { sprint: second } = await ok<{ sprint: Sprint }>("/api/sprints", {
      org: "acme",
      board: "default",
      ...FIELDS,
      name: "Sprint 2",
    })
    await client.readPlan("default")
    const place = (toSprint: number | null) =>
      client.place("default", {
        key: "acme/api#2",
        toSprint,
        target: { _tag: "End", end: toSprint === null ? "top" : "bottom" },
      })
    const into = place(sprint.id)
    expect(await client.fail()).toMatchObject({ status: "rejected" })
    // api#2 goes to Sprint 2 and back to the backlog, and the member retries its move to Sprint 1.
    const trip = place(second.id)
    place(null)
    client.retry(into)

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(trip.placement.toSprint).toBe(second.id)
    await refusedOnce(client)
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({ fromSprint: null, toSprint: sprint.id })
    expect(listsOf(await client.fetchPlan("default"))).toEqual({
      sprints: [
        ["Sprint 1", ["api#2"]],
        ["Sprint 2", []],
      ],
      backlog: ["api#1", "api#3"],
    })
  })
})

describe("a placement's turn after a write whose outcome the client does not know", () => {
  /**
   * The default board's plan with api#1 in Sprint 1, read by the client, a second sprint, and the
   * member's deletion of Sprint 1 on its way, which shows api#1 in the backlog, and their placement
   * of api#1 from there to the bottom of Sprint 2.
   */
  const deletingItsSprint = async () => {
    const { client, sprint, ok, requests, reading } = await setUp()
    const { sprint: second } = await ok<{ sprint: Sprint }>("/api/sprints", {
      org: "acme",
      board: "default",
      ...FIELDS,
      name: "Sprint 2",
    })
    await ok("/api/plan/place", sprintPlacement("api", 1, sprint.id))
    await client.readPlan("default")
    client.changeSprint("default", sprint.id, "SprintDelete")
    const onward = client.place("default", {
      key: "acme/api#1",
      toSprint: second.id,
      target: { _tag: "End", end: "bottom" },
    })
    expect(onward.fromSprint).toBeNull()
    return { client, sprint, second, onward, requests, reading }
  }

  it("reads the plan again before the next write once the deletion's answer was lost, and shows the placement as made", async () => {
    const { client, requests } = await deletingItsSprint()
    const asked = requests.length

    expect(await client.lose()).toMatchObject({ status: "rejected", reason: { status: 502 } })
    expect(listsOf(client.views().plans.get("default"))).toEqual({
      sprints: [["Sprint 2", ["api#1"]]],
      backlog: ["api#2", "api#3"],
    })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    // The plan the writes were made on; no page shows the board, which reads itself when one does.
    expect(requests.slice(asked)).toEqual([
      "POST /api/sprints/delete",
      "GET /api/plan",
      "POST /api/plan/place",
    ])
  })

  it("lets the next write go when the read after a lost answer fails, and the server takes it", async () => {
    const { client, second, reading } = await deletingItsSprint()

    reading.fails = true
    expect(await client.lose()).toMatchObject({ status: "rejected", reason: { status: 502 } })
    reading.fails = false
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({ fromSprint: null, toSprint: second.id })
    expect(listsOf(await client.fetchPlan("default"))).toEqual({
      sprints: [["Sprint 2", ["api#1"]]],
      backlog: ["api#2", "api#3"],
    })
  })

  it("reads the plan again before the next write once a placement's answer was lost", async () => {
    const { client, sprint, requests } = await setUp()
    client.place("default", {
      key: "acme/api#2",
      toSprint: sprint.id,
      target: { _tag: "End", end: "bottom" },
    })
    const asked = requests.length

    expect(await client.lose()).toMatchObject({ status: "rejected", reason: { status: 502 } })
    expect(requests.slice(asked)).toEqual(["POST /api/plan/place", "GET /api/plan"])
    expect(listsOf(client.views().plans.get("default"))).toEqual({
      sprints: [["Sprint 1", ["api#2"]]],
      backlog: ["api#1", "api#3"],
    })
  })

  it("reads nothing again once Tabulo said a write was not saved", async () => {
    const { client, sprint, requests } = await setUp()
    client.place("default", {
      key: "acme/api#2",
      toSprint: sprint.id,
      target: { _tag: "End", end: "bottom" },
    })
    client.changeSprint("default", sprint.id, "SprintStart")
    const asked = requests.length

    expect(await client.fail()).toMatchObject({ status: "rejected", reason: { status: 502 } })
    expect(await client.fail()).toMatchObject({ status: "rejected", reason: { status: 502 } })
    expect(requests.slice(asked)).toEqual([])
  })

  it("sends a placement from the backlog once the deletion of the issue's sprint was saved and its answer lost, and the server saves it", async () => {
    const { client, second } = await deletingItsSprint()

    expect(await client.lose()).toMatchObject({ status: "rejected", reason: { status: 502 } })
    const sent = client.sent.length
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.slice(sent).map(({ body }) => body)).toEqual([
      expect.objectContaining({ fromSprint: null, toSprint: second.id }),
    ])
    expect(listsOf(await client.fetchPlan("default"))).toEqual({
      sprints: [["Sprint 2", ["api#1"]]],
      backlog: ["api#2", "api#3"],
    })
  })

  it("sends a placement from the backlog once a gateway failed the deletion of the issue's sprint before the worker, and shows the server's refusal", async () => {
    const { client } = await deletingItsSprint()

    expect(await client.failAtGateway()).toMatchObject({ status: "rejected" })
    const sent = client.sent.length
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "plan_changed" },
    })
    expect(client.sent).toHaveLength(sent + 1)
    const server = listsOf(await client.fetchPlan("default"))
    expect(server).toEqual({
      sprints: [
        ["Sprint 1", ["api#1"]],
        ["Sprint 2", []],
      ],
      backlog: ["api#2", "api#3"],
    })
    expect(listsOf(client.views().plans.get("default"))).toEqual(server)
  })

  it("sends a placement once the answer to the member's placement of the issue before it was lost", async () => {
    const { client, sprint, ok } = await setUp()
    const { sprint: second } = await ok<{ sprint: Sprint }>("/api/sprints", {
      org: "acme",
      board: "default",
      ...FIELDS,
      name: "Sprint 2",
    })
    await client.readPlan("default")
    const place = (toSprint: number) =>
      client.place("default", {
        key: "acme/api#2",
        toSprint,
        target: { _tag: "End", end: "bottom" },
      })
    place(sprint.id)
    const onward = place(second.id)
    expect(onward.fromSprint).toBe(sprint.id)

    expect(await client.lose()).toMatchObject({ status: "rejected", reason: { status: 502 } })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({ fromSprint: sprint.id, toSprint: second.id })
    expect(listsOf(await client.fetchPlan("default"))).toEqual({
      sprints: [
        ["Sprint 1", []],
        ["Sprint 2", ["api#2"]],
      ],
      backlog: ["api#1", "api#3"],
    })
  })

  it("sends a placement that names another list than a saved one left its issue in, after a lost one, and the server refuses it", async () => {
    const { client, sprint, ok } = await setUp()
    const { sprint: second } = await ok<{ sprint: Sprint }>("/api/sprints", {
      org: "acme",
      board: "default",
      ...FIELDS,
      name: "Sprint 2",
    })
    await client.readPlan("default")
    const place = (toSprint: number | null) =>
      client.place("default", {
        key: "acme/api#2",
        toSprint,
        target: { _tag: "End", end: "bottom" },
      })
    place(sprint.id)
    place(second.id)
    place(null)
    const again = place(sprint.id)
    expect(again.fromSprint).toBeNull()

    expect(await client.lose()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(await client.fail()).toMatchObject({ status: "rejected" })
    await refusedOnce(client)
    expect(listsOf(client.views().plans.get("default"))).toEqual(
      listsOf(await client.fetchPlan("default")),
    )
    // The move to the backlog failed on its way after the saved move to Sprint 2, so Retry goes
    // from Sprint 2, where that move found api#2.
    const retry = client.retry(again) as PlaceWrite
    expect(retry.fromSprint).toBe(second.id)
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(listsOf(await client.fetchPlan("default"))).toEqual({
      sprints: [
        ["Sprint 1", ["api#2"]],
        ["Sprint 2", []],
      ],
      backlog: ["api#1", "api#3"],
    })
  })

  it("sends a placement once the server refused the member's placement of the issue before it because someone else placed the issue first", async () => {
    const { post, cookies, forgejo } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    const b = await addSprint(post, { name: "Sprint B" })
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.readPlan("default")
    const place = (toSprint: number) =>
      client.place("default", {
        key: "acme/api#1",
        toSprint,
        target: { _tag: "End", end: "bottom" },
      })
    place(a.id)
    const onward = place(b.id)
    expect(onward.fromSprint).toBe(a.id)
    // grace puts api#1 in Sprint A before ada's placement of it comes.
    expect(
      (await post("/api/plan/place", sprintPlacement("api", 1, a.id), cookies.grace)).status,
    ).toBe(200)

    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "plan_changed" },
    })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({ fromSprint: a.id, toSprint: b.id })
    const lists = sprintLists(planLists(await client.fetchPlan("default")))
    expect(lists.map((each) => [each.sprint.name, each.items.map((item) => item.key)])).toEqual([
      ["Sprint A", []],
      ["Sprint B", ["acme/api#1"]],
    ])
  })
})

describe("a drop beside an issue that a deletion on its way returned to the backlog", () => {
  /**
   * The default board's plan with api#1 in Sprint 1, read by the client, the member's deletion of
   * Sprint 1 on its way, which shows api#1 back at the top of the backlog at its rank, and their
   * drop of api#3 directly below it.
   */
  const dropped = async () => {
    const { client, sprint, ok } = await setUp()
    await ok("/api/plan/place", sprintPlacement("api", 1, sprint.id))
    await client.readPlan("default")
    const deletion = client.changeSprint("default", sprint.id, "SprintDelete")
    expect(listsOf(client.views().plans.get("default"))).toEqual({
      sprints: [],
      backlog: ["api#1", "api#2", "api#3"],
    })
    const drop = client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#2" },
    })
    expect(listsOf(client.views().plans.get("default"))).toEqual({
      sprints: [],
      backlog: ["api#1", "api#3", "api#2"],
    })
    return { client, deletion, drop }
  }

  it("is sent and refused once the deletion failed, and shows nowhere", async () => {
    const { client, deletion } = await dropped()

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(client.failedRequests.map(({ body }) => body)).toMatchObject([
      { sprint: deletion.sprint },
    ])
    // The page shows api#1 back in Sprint 1, and api#3 where it was.
    const shown = listsOf(client.views().plans.get("default"))
    expect(shown).toEqual({ sprints: [["Sprint 1", ["api#1"]]], backlog: ["api#2", "api#3"] })
    await refusedOnce(client)
    expect(listsOf(await client.fetchPlan("default"))).toEqual(shown)
  })

  it("is sent once the deletion's answer was lost, and the server puts it there", async () => {
    const { client } = await dropped()

    expect(await client.lose()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(listsOf(await client.fetchPlan("default"))).toEqual({
      sprints: [],
      backlog: ["api#1", "api#3", "api#2"],
    })
  })
})

describe("a sprint's issues the plan leaves out once a repository comes back to its board", () => {
  /**
   * ada's client after a saved settings save that took acme/api and acme/secret off the default
   * board and a read of its plan, with a board that still reads acme/api, and `sprint`, which holds
   * `inSprint`.
   */
  const offAndBack = async (inSprint: ReadonlyArray<[string, number]>) => {
    const { post, cookies, forgejo } = await session()
    const sprint = await addSprint(post)
    for (const [repo, number] of inSprint) {
      expect((await post("/api/plan/place", sprintPlacement(repo, number, sprint.id))).status).toBe(
        200,
      )
    }
    const other = await post("/api/boards", { org: "acme", name: "Shared API", repos: ["api"] })
    const { board } = (await other.json()) as { board: { id: string } }
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.readBoard(board.id)
    await client.readBoard("default")
    await client.readPlan("default")
    client.saveSettings("default", { repos: ["web"] })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    await client.readPlan("default")
    return { client, sprint }
  }

  /** The sprint's count as the page says it and the issues the plan lists in it. */
  const sprintOf = (plan: Plan | undefined, sprint: Sprint) => {
    const list = plan && sprintLists(planLists(plan)).find((each) => each.sprint.id === sprint.id)
    return { unlisted: list?.unlisted, listed: list?.items.map((item) => short(item.key)) }
  }

  it("counts none after a saved move of the repository's issue out of the sprint once the plan reads itself again", async () => {
    const { client, sprint } = await offAndBack([["api", 1]])
    expect(sprintOf(client.views().plans.get("default"), sprint)).toEqual({
      unlisted: 1,
      listed: [],
    })
    client.saveSettings("default", { repos: ["api", "web"] })
    client.place("default", {
      key: "acme/api#1",
      toSprint: null,
      target: { _tag: "End", end: "bottom" },
    })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })

    expect(sprintOf(client.views().plans.get("default"), sprint)).toEqual({
      unlisted: null,
      listed: [],
    })
    await client.readPlan("default")
    const shown = sprintOf(client.views().plans.get("default"), sprint)
    expect(shown).toEqual({ unlisted: 0, listed: [] })
    expect(sprintOf(await client.fetchPlan("default"), sprint)).toEqual(shown)
  })

  it("keeps counting an issue the board still leaves out after a saved move into the sprint once the plan reads itself again", async () => {
    const { client, sprint } = await offAndBack([["secret", 4]])
    expect(sprintOf(client.views().plans.get("default"), sprint)).toEqual({
      unlisted: 1,
      listed: [],
    })
    client.saveSettings("default", { repos: ["api", "web"] })
    client.place("default", {
      key: "acme/api#1",
      toSprint: sprint.id,
      target: { _tag: "End", end: "bottom" },
    })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })

    expect(sprintOf(client.views().plans.get("default"), sprint)).toEqual({
      unlisted: null,
      listed: ["api#1"],
    })
    await client.readPlan("default")
    const shown = sprintOf(client.views().plans.get("default"), sprint)
    expect(shown).toEqual({ unlisted: 1, listed: ["api#1"] })
    expect(sprintOf(await client.fetchPlan("default"), sprint)).toEqual(shown)
  })
})
