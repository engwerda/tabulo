import { focusManager, onlineManager } from "@tanstack/react-query"
import { beforeEach, describe, expect, it } from "vitest"
import { refreshPlanPage } from "../src/client/board/board-sync.ts"
import type { ShownBoard } from "../src/client/board/board-view.ts"
import type { SprintWrite } from "../src/client/board/writes.ts"
import {
  historyQueryKey,
  historyView,
  PLAN_REFRESH_MS,
  planQueryKey,
  sprintFailedNotice,
} from "../src/client/plan/plan-view.ts"
import type { BoardSprintList, Plan, Sprint } from "../src/shared/api.ts"
import type { OrgClient } from "./org-client.ts"
import { API, clearQueuedPlan, FIELDS, listsOf, setUp } from "./plan-client.ts"
import { sprintPlacement, stay } from "./plan-session.ts"

beforeEach(clearQueuedPlan)

/**
 * The default board's plan with api#1 and api#2 in Sprint 1, which is active, api#2 then closed in
 * Forgejo, Sprint 2 planned after it, and the client's reads of the board and the plan.
 */
const closing = async () => {
  const context = await setUp()
  const { client, sprint, ok, forgejo } = context
  const { sprint: next } = await ok<{ sprint: Sprint }>("/api/sprints", {
    org: "acme",
    board: "default",
    ...FIELDS,
    name: "Sprint 2",
    startsOn: "2026-11-23",
    endsOn: "2026-12-04",
  })
  for (const number of [1, 2]) {
    await ok("/api/plan/place", {
      ...sprintPlacement("api", number, sprint.id, { repoId: API }),
      from: [stay(null, 0)],
    })
  }
  const { sprint: active } = await ok<{ sprint: Sprint }>("/api/sprints/start", {
    org: "acme",
    sprint: sprint.id,
    version: sprint.version,
  })
  const issue = forgejo.issue("acme", "api", 2)
  if (issue === undefined) throw new Error("acme/api#2 is not in the fake")
  issue.state = "closed"
  issue.closed_at = "2026-11-07T08:00:00Z"
  issue.updated_at = "2026-11-07T08:00:00Z"
  await client.readBoard("default")
  await client.readPlan("default")
  return { ...context, active, next }
}

const sprintOfCard = (board: ShownBoard | undefined, key: string) =>
  board?.cards.find((card) => card.key === key)?.plan?.sprint

describe("a close of the active sprint on its way", () => {
  it("shows its open issues in the sprint they roll over to and its closed ones off the plan, as the server then has them", async () => {
    const { client, active, next } = await closing()
    expect(listsOf(client.views().plans.get("default"))).toEqual({
      sprints: [
        ["Sprint 1", ["api#1", "api#2"]],
        ["Sprint 2", []],
      ],
      backlog: ["api#3"],
    })

    client.changeSprint("default", active.id, { rollover: next.id })

    expect(listsOf(client.views().plans.get("default"))).toEqual({
      sprints: [["Sprint 2", ["api#1"]]],
      backlog: ["api#3"],
    })
    expect(sprintOfCard(client.views().boards.get("default"), "acme/api#1")).toBe(next.id)
    expect(sprintOfCard(client.views().boards.get("default"), "acme/api#2")).toBeNull()
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)).toEqual({
      path: "/api/sprints/close",
      body: { org: "acme", sprint: active.id, version: active.version, rollover: next.id },
    })
    const server = listsOf(await client.fetchPlan("default"))
    expect(server).toEqual({ sprints: [["Sprint 2", ["api#1"]]], backlog: ["api#3"] })
    expect(listsOf(client.views().plans.get("default"))).toEqual(server)
  })

  it("sends a placement made while it waits from the list the saved close answered, and the server takes it", async () => {
    const { client, active, next } = await closing()
    client.changeSprint("default", active.id, { rollover: next.id })
    client.place("default", {
      key: "acme/api#1",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })

    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(next.id, 2)], toSprint: null })
    expect(listsOf(await client.fetchPlan("default"))).toEqual({
      sprints: [["Sprint 2", []]],
      backlog: ["api#1", "api#3"],
    })
  })

  it("sends a placement made while it waits from the sprint, the rollover, and the backlog once its answer was lost and the read after it failed, and the server takes it", async () => {
    const { client, active, next, reading } = await closing()
    client.changeSprint("default", active.id, { rollover: next.id })
    client.place("default", {
      key: "acme/api#1",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })

    reading.fails = true
    expect(await client.lose()).toMatchObject({ status: "rejected", reason: { status: 502 } })
    reading.fails = false
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    // The close may have been saved, and the client cannot tell whether Forgejo had api#1 closed
    // then, so it names the rollover and the backlog after one more change.
    expect(client.sent.at(-1)?.body).toMatchObject({
      from: [stay(active.id, 1), stay(next.id, 2), stay(null, 2)],
      toSprint: null,
    })
    expect(listsOf(await client.fetchPlan("default"))).toEqual({
      sprints: [["Sprint 2", []]],
      backlog: ["api#1", "api#3"],
    })
  })

  it("says the sprint is being closed when it withholds Retry of a placement out of it, refused while the close waits", async () => {
    const { client, active, next } = await closing()
    const out = client.place("default", {
      key: "acme/api#1",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })
    client.changeSprint("default", active.id, { rollover: next.id })

    expect(await client.refuse()).toMatchObject({ reason: { code: "proxy_refusal" } })
    expect(client.notice(out)).toEqual({
      tone: "error",
      title: { before: "Could not move ", issue: { repo: "api", number: 1 }, after: "" },
      detail:
        "Gateway refused the request. The sprint is being closed, so Retry would change nothing.",
    })
    expect(client.retry(out)).toBeNull()
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(listsOf(await client.fetchPlan("default"))).toEqual({
      sprints: [["Sprint 2", ["api#1"]]],
      backlog: ["api#3"],
    })
  })

  it("says a close whose answer was lost could not be confirmed, offers no Retry, and takes it as saved once the board's history lists the sprint", async () => {
    const { client, active, next, history } = await closing()
    const close = client.changeSprint("default", active.id, { rollover: next.id })

    const ended = await client.lose()
    if (ended.status !== "rejected" || !(ended.reason instanceof Error)) throw new Error("saved")
    expect(client.lostAnswers.at(-1)?.status).toBe(200)
    expect(sprintFailedNotice(ended.reason, close, active.name)).toEqual({
      tone: "warning",
      title: "Could not confirm that Sprint 1 was closed",
      detail: `${ended.reason.message}. If it was, the plan no longer shows it, and History lists it, once they reload.`,
      key: `sprint:${active.id}`,
    })
    expect(client.queued()).toEqual([])
    // The plan read after it lists the sprint no more, which a deletion also leaves; only the
    // board's history tells that it was closed.
    const plan = await client.readPlan("default")
    expect(client.settles(ended.reason, close, plan.sprints)).toBe(false)
    const { closed } = await history()
    expect(closed.map((each) => [each.id, each.done])).toEqual([
      [active.id, { issues: 1, points: 0 }],
    ])
    expect(client.settles(ended.reason, close, plan.sprints, closed)).toBe(true)
    const deletion: SprintWrite = {
      _tag: "SprintDelete",
      org: "acme",
      board: "default",
      sprint: active.id,
      version: active.version,
    }
    expect(client.settles(ended.reason, deletion, plan.sprints, closed)).toBe(false)
  })

  it("reads again before the next write a cached board that lists an issue of the sprint its answer leaves out", async () => {
    const { client, active, next, ok, requests } = await closing()
    // web#1 joins Sprint 1 while the default board reads acme/web, which it then leaves, and the
    // Web board, which the client read, still shows it in Sprint 1.
    const board = await ok<{ board: { version: number } }>("/api/boards/update", {
      org: "acme",
      board: "default",
      version: 1,
      name: "Board",
      repos: ["api", "web"],
      columns: [],
      hidden: [],
      dropUnreadable: false,
    })
    await ok("/api/plan/place", {
      ...sprintPlacement("web", 1, active.id, { repoId: API + 1 }),
      from: [stay(null, 0)],
    })
    await ok("/api/boards/update", {
      org: "acme",
      board: "default",
      version: board.board.version,
      name: "Board",
      repos: ["api"],
      columns: [],
      hidden: [],
      dropUnreadable: false,
    })
    const { board: web } = await ok<{ board: { id: string } }>("/api/boards", {
      org: "acme",
      name: "Web",
      repos: ["web"],
    })
    await client.readBoard(web.id)
    await client.readPlan("default")
    expect(sprintOfCard(client.views().boards.get(web.id), "acme/web#1")).toBe(active.id)
    client.changeSprint("default", active.id, { rollover: next.id })
    const asked = requests.length

    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(requests.slice(asked)).toContain("GET /api/board")
    expect(sprintOfCard(client.views().boards.get(web.id), "acme/web#1")).toBe(next.id)
  })
})

describe("the Plan page's History", () => {
  /** The closed sprints the client's History shows, by id, and the open sprints its plan lists. */
  const shown = (client: OrgClient) => ({
    history: client.queryClient
      .getQueryData<BoardSprintList>(historyQueryKey("acme", "default"))
      ?.closed.map((sprint) => [sprint.id, sprint.done]),
    plan: client.queryClient
      .getQueryData<Plan>(planQueryKey("acme", "default"))
      ?.sprints.map((sprint) => sprint.id),
  })

  it.each([
    ["its minute passes", (client: OrgClient) => client.passTime(PLAN_REFRESH_MS)],
    [
      "the window gets focus again",
      () => {
        focusManager.setFocused(false)
        focusManager.setFocused(true)
      },
    ],
    [
      "the browser is back online",
      () => {
        onlineManager.setOnline(false)
        onlineManager.setOnline(true)
      },
    ],
    [
      "the member refreshes the page",
      (client: OrgClient) => refreshPlanPage(client.queryClient, "acme", "default"),
    ],
  ])("shows another member's close when %s, as the plan does", async (_, refresh) => {
    const { client, ok, active, next } = await closing()
    await client.openPlanPage("default")
    await client.landAll()
    expect(shown(client)).toEqual({ history: [], plan: [active.id, next.id] })
    await ok("/api/sprints/close", {
      org: "acme",
      sprint: active.id,
      version: active.version,
      rollover: next.id,
    })

    try {
      refresh(client)
      await client.landAll()
    } finally {
      focusManager.setFocused(undefined)
    }

    expect(shown(client)).toEqual({
      history: [[active.id, { issues: 1, points: 0 }]],
      plan: [next.id],
    })
  })

  it("keeps the sprints it last read beside a refresh that failed, and shows the close once Retry reads it", async () => {
    const { client, ok, reading, active, next } = await closing()
    await client.openPlanPage("default")
    await client.landAll()
    await ok("/api/sprints/close", {
      org: "acme",
      sprint: active.id,
      version: active.version,
      rollover: next.id,
    })
    const historyNow = () =>
      historyView(
        client.queryClient.getQueryState(historyQueryKey("acme", "default")) ?? {
          data: undefined,
          error: null,
        },
      )

    reading.fails = true
    client.passTime(PLAN_REFRESH_MS)
    await client.landAll()
    expect(historyNow()).toEqual({ _tag: "Shown", closed: [], refreshFailed: "Bad gateway" })

    reading.fails = false
    void client.queryClient.refetchQueries({
      queryKey: historyQueryKey("acme", "default"),
      exact: true,
    })
    await client.landAll()
    expect(historyNow()).toMatchObject({
      _tag: "Shown",
      closed: [{ id: active.id, done: { issues: 1, points: 0 } }],
      refreshFailed: null,
    })
  })

  it("stops its first read in flight as the member's close starts, and reads it again once the close is saved", async () => {
    const { client, active, next } = await closing()
    await client.openPlanPage("default")
    // The first read of History has the server's answer from before the close, and holds it.
    await client.land({ kind: "plan", board: "default" })
    expect(client.reading()).toEqual([{ kind: "history", board: "default" }])

    client.changeSprint("default", active.id, { rollover: next.id })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.queued()).toEqual([])
    await client.landAll()

    expect(shown(client)).toEqual({
      history: [[active.id, { issues: 1, points: 0 }]],
      plan: [next.id],
    })
  })
})
