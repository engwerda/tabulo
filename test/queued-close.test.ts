import { env } from "cloudflare:workers"
import { focusManager, onlineManager } from "@tanstack/react-query"
import { beforeEach, describe, expect, it } from "vitest"
import { refreshPlanPage } from "../src/client/board/board-sync.ts"
import type { ShownBoard } from "../src/client/board/board-view.ts"
import type { SprintEnd } from "../src/client/board/writes.ts"
import {
  closeFinishedNote,
  closePreview,
  historyQueryKey,
  historyRefreshFailedNote,
  historyView,
  PLAN_REFRESH_MS,
  planLists,
  planQueryKey,
  sprintEndedNotice,
  sprintFailedNotice,
} from "../src/client/plan/plan-view.ts"
import { sprintEndNow } from "../src/client/plan/sprint-ends.ts"
import {
  type BoardSprintList,
  MAX_SPRINT_HISTORY,
  type Plan,
  type Sprint,
} from "../src/shared/api.ts"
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

  it.each([
    ["into Done finishes", "acme/api#1", "done", "api#1", null],
    ["out of Done rolls over", "acme/api#2", "todo", "api#2", "Sprint 2"],
  ] as const)(
    "shows that a move %s an issue of the sprint when it waits before the close, as the server reads Forgejo after it",
    async (_, key, toColumn, issue, list) => {
      const { client, active, next } = await closing()
      client.move("default", { key, toColumn, target: { _tag: "End", end: "top" } })
      client.changeSprint("default", active.id, { rollover: next.id })
      /** The list `issue` shows in: a sprint by name, the backlog, or none, as off the plan. */
      const listOf = (lists: ReturnType<typeof listsOf>) =>
        lists?.backlog.includes(issue)
          ? "backlog"
          : (lists?.sprints.find(([, items]) => items?.includes(issue))?.[0] ?? null)

      const shown = listsOf(client.views().plans.get("default"))
      expect(listOf(shown)).toBe(list)
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      const server = listsOf(await client.fetchPlan("default"))
      expect(listOf(server)).toBe(list)
      expect(shown).toEqual(server)
    },
  )

  it("promises no totals for a sprint whose issue Forgejo closed before the plan's window, which the plan leaves out and the close finishes", async () => {
    const { client, ok, forgejo, active, next } = await closing()
    await ok("/api/plan/place", {
      ...sprintPlacement("api", 3, active.id, { repoId: API }),
      from: [stay(null, 0)],
    })
    await ok("/api/plan/points", { org: "acme", repo: "api", number: 3, repoId: API, points: 3 })
    const old = forgejo.issue("acme", "api", 3)
    if (old === undefined) throw new Error("acme/api#3 is not in the fake")
    old.state = "closed"
    old.closed_at = "2026-01-05T08:00:00Z"
    old.updated_at = "2026-01-05T08:00:00Z"
    const plan = await client.readPlan("default")
    const shown = planLists(plan).active
    if (shown === null) throw new Error("Sprint 1 is active")

    const preview = closePreview(shown)
    expect(preview).toEqual({ finished: 1, points: 0, unfinished: 1, unlisted: 1 })
    expect(closeFinishedNote(preview)).toBe(
      "1 issue listed here is finished, for 0 points. The close counts the issues the plan leaves out as Forgejo has them, so History may show more.",
    )
    client.changeSprint("default", active.id, { rollover: next.id })
    expect(await client.step()).toMatchObject({
      status: "fulfilled",
      value: { kept: 2, sprint: { done: { issues: 2, points: 3 } } },
    })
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

  /**
   * `closing`, with web#1 in Sprint 1, placed while the default board read acme/web, which it then
   * left, so the default plan leaves web#1 out, and the Web board, which reads acme/web.
   */
  const leavingWeb = async () => {
    const context = await closing()
    const { ok, active } = context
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
    return { ...context, web: web.id }
  }

  it("reads again before the next write a cached board that lists an issue of the sprint its answer leaves out", async () => {
    const { client, active, next, requests, web } = await leavingWeb()
    // The Web board, which the client read, still shows web#1 in Sprint 1.
    await client.readBoard(web)
    await client.readPlan("default")
    expect(sprintOfCard(client.views().boards.get(web), "acme/web#1")).toBe(active.id)
    client.changeSprint("default", active.id, { rollover: next.id })
    const asked = requests.length

    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(requests.slice(asked)).toContain("GET /api/board")
    expect(sprintOfCard(client.views().boards.get(web), "acme/web#1")).toBe(next.id)
  })

  it.each([
    ["a plan read before it, which it adds the issue to", false],
    ["the plan read again before it is stored, which counts the issue already", true],
  ])(
    "counts an issue its answer leaves out among those the rollover's plan leaves out, on %s",
    async (_, readsWeb) => {
      const { client, active, next, web } = await leavingWeb()
      // A cached Web board that shows web#1 in Sprint 1 has the plans read again before the store.
      if (readsWeb) await client.readBoard(web)
      await client.readPlan("default")
      expect(client.views().plans.get("default")?.unlisted).toEqual({
        [active.id]: 1,
        [next.id]: 0,
      })
      client.changeSprint("default", active.id, { rollover: next.id })

      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      // As the cache has it, before the read the write's end starts lands.
      const cached = client.queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))
      expect(cached?.unlisted).toEqual({ [next.id]: 1 })
      expect((await client.fetchPlan("default")).unlisted).toEqual({ [next.id]: 1 })
    },
  )
})

describe("a deletion or close whose answer was lost", () => {
  /** Twelve sprints of the default board, closed, which start after Sprint 1. */
  const closeLaterSprints = (count: number) =>
    env.DB.batch(
      Array.from({ length: count }, (_, index) => {
        const day = `2027-01-${String(index + 1).padStart(2, "0")}`
        return env.DB.prepare(
          `INSERT INTO sprints (org, board_id, name, starts_on, ends_on, state, closed_at,
             done_issues, done_points, version, updated_at, updated_by)
           VALUES ('acme', 'default', ?1, ?2, ?2, 'closed', 1, 0, 0, 2, 1, 'grace')`,
        ).bind(`Later ${index + 1}`, day)
      }),
    )

  it("says the sprint closed once the plan read before it ended lists it no more and a history read after it lists it, and offers no Retry", async () => {
    const { client, active, next } = await closing()
    const close = client.changeSprint("default", active.id, { rollover: next.id })

    const ended = await client.lose()
    if (ended.status !== "rejected" || !(ended.reason instanceof Error)) throw new Error("saved")
    expect(client.lostAnswers.at(-1)?.status).toBe(200)
    expect(client.queued()).toEqual([])
    expect(client.endsTold()).toEqual([{ write: close, outcome: "closed" }])
    expect(client.lostEnds()).toEqual([])
    expect(sprintEndedNotice(close as SprintEnd, active.name, next.name, "closed")).toEqual({
      tone: "success",
      title: "Closed Sprint 1",
      key: `sprint:${active.id}`,
    })
    // Until reads decide it, its notice promises nothing of History, which may not list it.
    expect(sprintFailedNotice(ended.reason, close, active.name)).toEqual({
      tone: "warning",
      title: "Could not confirm that Sprint 1 was closed",
      detail: `${ended.reason.message}. If it was, the plan no longer shows it once it reloads.`,
      key: `sprint:${active.id}`,
    })
  })

  it("waits for a read of the history sent after the plan read that lists the sprint no more, so someone's close meanwhile is no deletion", async () => {
    const { client, ok, active, next } = await closing()
    await client.openPlanPage("default")
    await client.landAll()
    await ok("/api/sprints/update", {
      org: "acme",
      sprint: active.id,
      version: active.version,
      ...FIELDS,
      name: "Renamed",
    })
    // The member deletes Sprint 1 at the version the page shows; the server refuses it, and a
    // gateway replaces that answer.
    const deletion = client.changeSprint("default", active.id, "SprintDelete")
    await client.lose()
    expect(client.lostAnswers.at(-1)?.status).toBe(409)
    await client.landAll()
    expect(client.lostEnds()).toEqual([deletion])

    // Someone closes it, and the plan's next read lists it no more.
    await ok("/api/sprints/close", {
      org: "acme",
      sprint: active.id,
      version: active.version + 1,
      rollover: next.id,
    })
    void client.queryClient.refetchQueries({
      queryKey: planQueryKey("acme", "default"),
      exact: true,
    })
    await client.land({ kind: "plan", board: "default" })
    // The cache tells the page of the read in a task of its own.
    await new Promise((resolve) => setTimeout(resolve, 0))
    // The history the page read before cannot tell that close from a deletion; it reads it again.
    expect(client.endsTold()).toEqual([])
    expect(client.reading()).toEqual([{ kind: "history", board: "default" }])
    await client.landAll()

    expect(client.endsTold()).toEqual([{ write: deletion, outcome: "closed" }])
    expect(client.lostEnds()).toEqual([])
    expect(sprintEndedNotice(deletion as SprintEnd, active.name, "", "closed")).toMatchObject({
      title: "Could not delete Sprint 1",
      detail: "It was closed meanwhile, so History lists it.",
    })
  })

  it("decides a deletion whose answer was lost when the history read after the plan's lands, though it answers as the one before", async () => {
    const { client, ok, active, next } = await closing()
    await client.openPlanPage("default")
    await client.landAll()
    // The member's deletion never reaches the server.
    const deletion = client.changeSprint("default", active.id, "SprintDelete")
    await client.failAtGateway()
    await client.landAll()
    expect(client.lostEnds()).toEqual([deletion])

    // Someone closes Sprint 1, and the page's minute reads the plan and History together.
    await ok("/api/sprints/close", {
      org: "acme",
      sprint: active.id,
      version: active.version,
      rollover: next.id,
    })
    client.passTime(PLAN_REFRESH_MS)
    await client.land({ kind: "plan", board: "default" })
    await client.land({ kind: "history", board: "default" })
    await new Promise((resolve) => setTimeout(resolve, 0))
    // That History lists Sprint 1, but was sent before the plan's answer came; the page reads it
    // again, and the answer is the same.
    expect(client.endsTold()).toEqual([])
    expect(client.reading()).toEqual([{ kind: "history", board: "default" }])
    const listed = client.queryClient.getQueryData(historyQueryKey("acme", "default"))
    await client.landAll()

    expect(client.queryClient.getQueryData(historyQueryKey("acme", "default"))).toBe(listed)
    expect(client.endsTold()).toEqual([{ write: deletion, outcome: "closed" }])
    expect(client.lostEnds()).toEqual([])
  })

  it.each([
    [MAX_SPRINT_HISTORY - 1, "closed"],
    [MAX_SPRINT_HISTORY, "undecided"],
  ] as const)(
    "decides nothing of a deletion when History lists %i sprints that started after the one someone closed, but that it is no longer open, unless it lists it",
    async (later, outcome) => {
      const { client, ok, active, next } = await closing()
      await closeLaterSprints(later)
      await ok("/api/sprints/close", {
        org: "acme",
        sprint: active.id,
        version: active.version,
        rollover: next.id,
      })
      // The page still shows Sprint 1, and the server refuses its deletion.
      const deletion = client.changeSprint("default", active.id, "SprintDelete")
      await client.lose()
      expect(client.lostAnswers.at(-1)?.status).toBe(409)

      expect(client.endsTold()).toEqual([{ write: deletion, outcome }])
      expect(client.lostEnds()).toEqual([])
    },
  )

  /**
   * The page showed Sprint 2 planned while Sprint 1 was active, and the plan read after the deletion
   * lists Sprint 1 open and Sprint 2 no more, so Sprint 2 ended before Sprint 1 did, and Sprint 1
   * was active before Sprint 2 ended: Sprint 2 never started, so its deletion ended it, though
   * History, with `MAX_SPRINT_HISTORY` closed sprints, may leave out an older closed one.
   */
  it.each([MAX_SPRINT_HISTORY - 1, MAX_SPRINT_HISTORY])(
    "says a deletion of the planned sprint whose answer was lost deleted it once the plan lists the active sprint still, as the planned one never started, with %i later closed sprints",
    async (later) => {
      const { client, active, next } = await closing()
      await closeLaterSprints(later)
      const deletion = client.changeSprint("default", next.id, "SprintDelete")
      await client.lose()
      expect(client.lostAnswers.at(-1)?.status).toBe(200)
      const plan = client.queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))
      expect(plan?.sprints.map(({ id }) => id)).toEqual([active.id])

      expect(client.endsTold()).toEqual([{ write: deletion, outcome: "deleted" }])
      expect(client.lostEnds()).toEqual([])
    },
  )

  it.each([
    [MAX_SPRINT_HISTORY - 1, "closed"],
    [MAX_SPRINT_HISTORY, "undecided"],
  ] as const)(
    "decides a close whose answer was lost only when History lists it among %i later closed sprints",
    async (later, outcome) => {
      const { client, active, next } = await closing()
      await closeLaterSprints(later)
      const close = client.changeSprint("default", active.id, { rollover: next.id })
      await client.lose()
      expect(client.lostAnswers.at(-1)?.status).toBe(200)

      expect(client.endsTold()).toEqual([{ write: close, outcome }])
      expect(client.lostEnds()).toEqual([])
    },
  )

  it.each([
    ["deletion", "a read of its plan"],
    ["deletion", "the member's settings save of it"],
    ["close", "a read of its plan"],
    ["close", "the member's settings save of it"],
  ] as const)(
    "says only that the sprint is no longer open once a %s of a sprint of another board failed at a gateway, someone deleted the sprint and the board, and the server answered %s 404 board_not_found",
    async (kind, learnt) => {
      const { client, ok } = await setUp()
      const made = await ok<{ board: { id: string } }>("/api/boards", {
        org: "acme",
        name: "Other",
        repos: ["api"],
      })
      const other = made.board.id
      const add = async (fields: typeof FIELDS) =>
        (await ok<{ sprint: Sprint }>("/api/sprints", { org: "acme", board: other, ...fields }))
          .sprint
      const planned = await add(FIELDS)
      const next = await add({ ...FIELDS, name: "Sprint 2" })
      const { sprint: active } = await ok<{ sprint: Sprint }>("/api/sprints/start", {
        org: "acme",
        sprint: planned.id,
        version: planned.version,
      })
      await client.readBoard(other)
      await client.openPlanPage(other)
      await client.landAll()
      const write = client.changeSprint(
        other,
        active.id,
        kind === "deletion" ? "SprintDelete" : { rollover: next.id },
      )
      await client.failAtGateway()
      await client.landAll()
      // The plan, read again, still lists the sprint.
      expect(client.lostEnds()).toEqual([write])

      // Someone deletes the sprint, the other one, and Other, which the server takes only once it
      // has no open sprint, and whose closed sprints go with it.
      for (const each of [active, next]) {
        await ok("/api/sprints/delete", { org: "acme", sprint: each.id, version: each.version })
      }
      await ok("/api/boards/delete", { org: "acme", board: other, version: 1 })
      if (learnt === "a read of its plan") {
        client.passTime(PLAN_REFRESH_MS)
        await client.landAll()
      } else {
        client.saveSettings(other, { hidden: [] })
        expect(await client.step()).toMatchObject({
          status: "rejected",
          reason: { status: 404, code: "board_not_found" },
        })
        await client.landAll()
      }
      expect(client.queryClient.getQueryState(planQueryKey("acme", other))?.error).toMatchObject({
        status: 404,
        code: "board_not_found",
      })

      // The sprint ended, as the server deletes a board only once it has no open sprint, but no
      // read tells how any more.
      expect(client.endsTold()).toEqual([{ write, outcome: "boardDeleted" }])
      expect(client.lostEnds()).toEqual([])
      expect(sprintEndedNotice(write as SprintEnd, active.name, next.name, "boardDeleted")).toEqual(
        {
          tone: "warning",
          title: "Sprint 1 is no longer open",
          detail:
            "Its board was deleted, so this page cannot tell whether it was deleted or closed.",
          key: `sprint:${active.id}`,
        },
      )
    },
  )

  it("says a deletion of a sprint of another board that failed at a gateway closed it once History listed it closed, though someone deleted the board before a plan read left the sprint out", async () => {
    const { client, ok } = await setUp()
    const made = await ok<{ board: { id: string } }>("/api/boards", {
      org: "acme",
      name: "Other",
      repos: ["api"],
    })
    const other = made.board.id
    const add = async (fields: typeof FIELDS) =>
      (await ok<{ sprint: Sprint }>("/api/sprints", { org: "acme", board: other, ...fields }))
        .sprint
    const planned = await add(FIELDS)
    const next = await add({ ...FIELDS, name: "Sprint 2" })
    const { sprint: active } = await ok<{ sprint: Sprint }>("/api/sprints/start", {
      org: "acme",
      sprint: planned.id,
      version: planned.version,
    })
    await client.readBoard(other)
    await client.openPlanPage(other)
    await client.landAll()
    const write = client.changeSprint(other, active.id, "SprintDelete")
    await client.failAtGateway()
    await client.landAll()
    expect(client.lostEnds()).toEqual([write])

    // Someone closes the sprint into the backlog, and History, read alone, lists it closed, while
    // the plan, read before, still lists it open, so the reads do not tell yet.
    await ok("/api/sprints/close", {
      org: "acme",
      sprint: active.id,
      version: active.version,
      rollover: null,
    })
    await client.readHistory(other)
    expect(
      client.queryClient
        .getQueryData<BoardSprintList>(historyQueryKey("acme", other))
        ?.closed.map(({ id }) => id),
    ).toEqual([active.id])
    expect(client.lostEnds()).toEqual([write])

    // Someone deletes the planned sprint and Other, so the plan answers 404.
    await ok("/api/sprints/delete", { org: "acme", sprint: next.id, version: next.version })
    await ok("/api/boards/delete", { org: "acme", board: other, version: 1 })
    client.passTime(PLAN_REFRESH_MS)
    await client.landAll()
    expect(client.queryClient.getQueryState(planQueryKey("acme", other))?.error).toMatchObject({
      status: 404,
      code: "board_not_found",
    })

    // History named the sprint closed, which the server never undoes, so it closed.
    expect(client.endsTold()).toEqual([{ write, outcome: "closed" }])
    expect(client.lostEnds()).toEqual([])
  })

  it("lets a deletion whose answer was lost go, saying nothing, once the member's close of the sprint is saved, which shows it was not", async () => {
    const { client, ok, active, next } = await closing()
    await client.openPlanPage("default")
    await client.landAll()
    await ok("/api/sprints/update", {
      org: "acme",
      sprint: active.id,
      version: active.version,
      ...FIELDS,
      name: "Renamed",
    })
    const deletion = client.changeSprint("default", active.id, "SprintDelete")
    await client.lose()
    await client.landAll()
    // A read of the history sent after that of the plan, as Refresh makes.
    refreshPlanPage(client.queryClient, "acme", "default")
    await client.landAll()
    expect(client.lostEnds()).toEqual([deletion])

    // The page shows the renamed sprint at its new version, which the member closes.
    client.changeSprint("default", active.id, { rollover: next.id })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.lostEnds()).toEqual([])
    await client.landAll()
    expect(client.endsTold()).toEqual([])
  })

  it.each([
    ["spells the organization otherwise", "Acme"],
    ["spells it alike", "acme"],
  ])(
    "lets a deletion whose answer was lost go, saying nothing, once the member's close of the sprint is saved from an address that %s",
    async (_, first) => {
      const { client, active } = await closing()
      // On /plan/<first>, the member's deletion of Sprint 1 never reaches the server.
      await client.openPlanPage("default", first)
      await client.landAll()
      const deletion = client.changeSprint("default", active.id, "SprintDelete", first)
      await client.failAtGateway()
      await client.landAll()
      expect(client.lostEnds()).toEqual([deletion])

      // On /plan/acme, from the organization picker, the plan reads itself, then History.
      client.leavePlanPage("default")
      await client.openPlanPage("default", "acme")
      await client.landAll()
      for (const kind of ["plan", "history"] as const) {
        await client.refresh({ kind, board: "default" })
        await client.land({ kind, board: "default" })
      }
      // The member closes Sprint 1 and leaves before the answer comes.
      client.changeSprint("default", active.id, { rollover: null }, "acme")
      client.leavePlanPage("default")
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      expect(client.lostEnds()).toEqual([])

      // Back on /plan/<first>, which shows the plan and History as cached before they read again.
      await client.openPlanPage("default", first)
      await client.landAll()
      expect(client.endsTold()).toEqual([])
      expect(client.lostEnds()).toEqual([])
    },
  )

  it("takes a plan a store took the sprint off for a read of it then, so a history read before it tells nothing", async () => {
    const { client, active, next } = await closing()
    await client.readHistory("default")
    expect(sprintEndNow(client.queryClient, "acme", "default", active.id)).toBe("open")

    // The member's close is saved; its answer takes Sprint 1 off the plan, which keeps its read.
    client.changeSprint("default", active.id, { rollover: next.id })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(
      client
        .views()
        .plans.get("default")
        ?.sprints.map((sprint) => sprint.id),
    ).toEqual([next.id])

    expect(sprintEndNow(client.queryClient, "acme", "default", active.id)).toBe("unread")
    await client.readHistory("default")
    expect(sprintEndNow(client.queryClient, "acme", "default", active.id)).toBe("closed")
  })

  it("decides a deletion lost on /plan/Acme once /plan/acme reads the plan and History after someone's close", async () => {
    const { client, ok, active, next } = await closing()
    await client.openPlanPage("default", "Acme")
    await client.landAll()
    const deletion = client.changeSprint("default", active.id, "SprintDelete", "Acme")
    await client.failAtGateway()
    await client.landAll()
    expect(client.lostEnds()).toEqual([deletion])
    client.leavePlanPage("default")

    await ok("/api/sprints/close", {
      org: "acme",
      sprint: active.id,
      version: active.version,
      rollover: next.id,
    })
    await client.openPlanPage("default", "acme")
    await client.landAll()
    for (const kind of ["plan", "history"] as const) {
      await client.refresh({ kind, board: "default" })
      await client.land({ kind, board: "default" })
    }
    await client.landAll()
    expect(client.endsTold()).toEqual([{ write: deletion, outcome: "closed" }])
    expect(client.lostEnds()).toEqual([])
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

  it("says it was empty when it last loaded beside a refresh that failed, and shows the close once Retry reads it", async () => {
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
    expect(historyNow()).toEqual({ _tag: "WasEmpty", refreshFailed: "Bad gateway" })
    expect(historyRefreshFailedNote(historyNow())).toBe(
      "Bad gateway. History was empty when it last loaded.",
    )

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
