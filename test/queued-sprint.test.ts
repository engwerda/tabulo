import { env } from "cloudflare:workers"
import { beforeEach, describe, expect, it } from "vitest"
import { orgQueue, orgReads } from "../src/client/board/board-sync.ts"
import { identityOf } from "../src/client/board/projection.ts"
import type { SprintWrite } from "../src/client/board/writes.ts"
import {
  listedForAnotherAdd,
  planLists,
  planQueryKey,
  type ShownPlan,
  sprintFailedNotice,
  sprintLists,
  unconfirmedAdd,
} from "../src/client/plan/plan-view.ts"
import type { Plan, SavedBoard, Sprint } from "../src/shared/api.ts"
import { MAX_NAMED_REPOS } from "../src/worker/sprints.ts"
import { createFakeClock } from "./fake-clock.ts"
import { tabulo } from "./harness.ts"
import { deferred, type OrgClient, orgClient, type Settled } from "./org-client.ts"
import {
  API,
  clearQueuedPlan,
  FIELDS,
  listsOf,
  refusedOnce,
  setUp,
  short,
  shownIn,
} from "./plan-client.ts"
import {
  addSprint,
  PLAN_REPO_IDS,
  session,
  sprintOfRepos,
  sprintPlacement,
  stay,
} from "./plan-session.ts"

beforeEach(clearQueuedPlan)

/** Each sprint of the plan with how many of its issues the page says the plan leaves out. */
const unlistedOf = (plan: ShownPlan | undefined) =>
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
        repoId: API,
        from: [stay(null, 0)],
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
  it("goes from the list its issue is still in once that placement fails, and the server takes it", async () => {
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

    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    // api#2 never left the backlog, so the move back goes from there and still shows at its top.
    expect(listsOf(client.views().plans.get("default"))).toEqual({
      sprints: [["Sprint 1", []]],
      backlog: ["api#2", "api#1", "api#3"],
    })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.map(({ body }) => body)).toMatchObject([
      { number: 2, from: [stay(null, 0)], toSprint: null, place: { _tag: "End", end: "top" } },
    ])
    expect(listsOf(client.views().plans.get("default"))).toEqual(
      listsOf(await client.fetchPlan("default")),
    )
    expect(listsOf(await client.fetchPlan("default"))?.backlog).toEqual(["api#2", "api#1", "api#3"])
    // The member made the move back on the page that showed api#2 in the sprint.
    expect(shownIn(into)).toBeNull()
    expect(shownIn(back)).toBe(sprint.id)
    // The move into the sprint says nothing, since the move back decided.
    expect(client.retry(into)).toBeNull()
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

    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    // api#2 never left the backlog, so the move back and the move into the second sprint both go
    // from there, and both show.
    expect(listsOf(client.views().plans.get("default"))).toEqual({
      sprints: [
        ["Sprint 1", []],
        ["Sprint 2", ["api#2"]],
      ],
      backlog: ["api#1", "api#3"],
    })
    // A later placement of api#2 on its way decides where it ends, so the page offers no Retry.
    expect(client.retry(into)).toBeNull()
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.map(({ body }) => body)).toMatchObject([
      { number: 2, from: [stay(null, 0)], toSprint: null },
      { number: 2, from: [stay(null, 0)], toSprint: second.id },
    ])
    expect(shownIn(back)).toBe(sprint.id)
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

  it("takes back the notice of a failed placement and its Retry once the member places its issue again, which decides where it ends", async () => {
    const { post, cookies, forgejo } = await session()
    const x = await addSprint(post, { name: "Sprint X" })
    const a = await addSprint(post, { name: "Sprint A" })
    const c = await addSprint(post, { name: "Sprint C" })
    expect((await post("/api/plan/place", sprintPlacement("api", 1, x.id))).status).toBe(200)
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.readPlan("default")
    const put = (toSprint: number) =>
      client.place("default", {
        key: "acme/api#1",
        toSprint,
        target: { _tag: "End", end: "bottom" },
      })
    const toA = put(a.id)
    expect(await client.refuse()).toMatchObject({ reason: { code: "proxy_refusal" } })
    expect(client.notice(toA)?.retry).toBeDefined()

    const toC = put(c.id)
    // Retry, clicked while the move to C is on its way, would go from X, which the move to C
    // takes api#1 out of, so it sends nothing.
    expect(client.notice(toA)).toBeUndefined()
    expect(client.retry(toA)).toBeNull()
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.queued()).toEqual([])
    expect(client.sent.map(({ body }) => body)).toMatchObject([{ toSprint: c.id }])
    expect(client.notice(toC)).toBeUndefined()
    expect(client.retry(toA)).toBeNull()
    const plan = await client.fetchPlan("default")
    expect(plan.items.find((item) => item.key === "acme/api#1")?.plan).toMatchObject(stay(c.id, 2))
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
      { number: 2, from: [stay(null, 0)], toSprint: sprint.id },
      { number: 2, from: [stay(sprint.id, 1)], toSprint: null },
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
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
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
    await refusedOnce(client, "neighbour_moved")
    expect(listsOf(client.views().plans.get("default"))).toEqual(
      listsOf(await client.fetchPlan("default")),
    )
  })
})

describe("a sprint on its way", () => {
  it("leaves the organization's queue readable at every change of the mutation cache as a page reads it", async () => {
    const { client, sprint } = await setUp()
    const failures: Array<string> = []
    const stop = client.queryClient.getMutationCache().subscribe((event) => {
      try {
        orgQueue(client.queryClient, "acme")
      } catch (error) {
        failures.push(`${event.type}: ${String(error)}`)
      }
    })
    client.changeSprint("default", sprint.id, "SprintStart")
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    stop()
    expect(failures).toEqual([])
  })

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

  it("shows a deletion's issues in the backlog, and a placement made then from the sprint once the deletion fails, which the server takes", async () => {
    const { client, sprint, ok } = await setUp()
    await ok("/api/plan/place", {
      org: "acme",
      board: "default",
      repo: "api",
      number: 2,
      repoId: API,
      from: [stay(null, 0)],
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

    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    // The failed deletion moved nothing, so the placement goes from the sprint api#2 is still in,
    // where the member's read had it, and the server takes it. The sprint shows again, empty.
    expect(listsOf(client.views().plans.get("default"))).toEqual({
      sprints: [["Sprint 1", []]],
      backlog: ["api#2", "api#1", "api#3"],
    })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({
      from: [stay(sprint.id, 1)],
      toSprint: null,
    })
    expect(listsOf(await client.fetchPlan("default"))).toEqual(
      listsOf(client.views().plans.get("default")),
    )
    expect(listsOf(client.views().plans.get("default"))).toEqual({
      sprints: [["Sprint 1", []]],
      backlog: ["api#2", "api#1", "api#3"],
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

  it("sends a placement from where a deletion returned its issue, and the server takes it though the placement before the one into the sprint failed", async () => {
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
      repoId: API,
      from: [stay(null, 0)],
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

    // api#2 never left Sprint 1, so the move to Sprint 2 goes from there, and the last from the
    // backlog, where the deletion of Sprint 2 returned it.
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.map(({ body }) => body)).toMatchObject([
      { number: 2, from: [stay(sprint.id, 1)], toSprint: second.id },
      { sprint: second.id },
      { number: 2, from: [stay(null, 3)], toSprint: third.id },
    ])
    expect(listsOf(client.views().plans.get("default"))).toEqual({
      sprints: [
        ["Sprint 1", []],
        ["Sprint 3", ["api#2"]],
      ],
      backlog: ["api#1", "api#3"],
    })
    expect(listsOf(client.views().plans.get("default"))).toEqual(
      listsOf(await client.fetchPlan("default")),
    )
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
      repoId: API,
      from: [stay(null, 0)],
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
      repoId: API,
      from: [stay(null, 0)],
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

    // The board API lists api#2, so the plan shows it in the sprint, but the read counted
    // acme/api's issues of the sprint without naming them, so the page cannot count what it leaves
    // out now.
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
    expect(sprintFailedNotice(lost.reason, add, fields.name)).not.toHaveProperty("action")
    const rows = await env.DB.prepare("SELECT name FROM sprints WHERE name = ?")
      .bind(fields.name)
      .all()
    expect(rows.results).toHaveLength(1)
    // The plan read itself again before the add ended, and lists the sprint.
    expect(
      client.settles(lost.reason, add, client.views().plans.get("default")?.sprints ?? []),
    ).toBe(true)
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

describe("a sprint write that failed without saying whether it was saved", () => {
  /** The rows D1 stores of the default board's sprints. */
  const sprintRows = async () =>
    (
      await env.DB.prepare(
        "SELECT id, name, starts_on, ends_on, state, version FROM sprints ORDER BY id",
      ).all()
    ).results

  /** The notice the Plan page shows for `made`, or none once the plan's read shows it saved. */
  const noticeOf = (client: OrgClient, made: SprintWrite, ended: Settled, name: string) => {
    if (ended.status !== "rejected" || !(ended.reason instanceof Error)) throw new Error("saved")
    const read = client.queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))
    if (read !== undefined && client.settles(ended.reason, made, read.sprints)) return undefined
    const another = listedForAnotherAdd(made, read?.sprints ?? [], client.addedSprints("default"))
    return sprintFailedNotice(ended.reason, made, name, another)
  }

  it("warns that an add a gateway failed before the worker could not be confirmed, though the plan has a sprint with its name and days", async () => {
    const { client, sprint } = await setUp()
    const rows = await sprintRows()
    const add = client.addSprint("default", FIELDS)

    const ended = await client.failAtGateway()
    expect(client.failedRequests.map(({ path }) => path)).toEqual(["/api/sprints"])
    expect(await sprintRows()).toEqual(rows)
    expect(noticeOf(client, add, ended, FIELDS.name)).toEqual({
      tone: "warning",
      title: "Could not confirm that Sprint 1 was added",
      detail: expect.stringContaining("If it was saved, the plan shows it once it reloads"),
      key: `sprint:${add.sprint}`,
    })
    expect(
      client
        .views()
        .plans.get("default")
        ?.sprints.map((each) => each.id),
    ).toEqual([sprint.id])
  })

  it("warns that the second of two identical adds could not be confirmed once a gateway failed it before the worker, though the plan lists the first", async () => {
    const { client } = await setUp()
    const fields = { ...FIELDS, name: "Sprint 2" }
    const first = client.addSprint("default", fields)
    const second = client.addSprint("default", fields)
    expect(second.known).toContain(first.sprint)

    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    const ended = await client.failAtGateway()
    expect(client.failedRequests.map(({ path }) => path)).toEqual(["/api/sprints"])
    const rows = await sprintRows()
    expect(rows.filter((row) => row.name === "Sprint 2")).toHaveLength(1)
    // The plan read itself again, and lists the sprint the first add was saved as, which its
    // answer took.
    expect(noticeOf(client, second, ended, fields.name)).toEqual({
      tone: "warning",
      title: "Could not confirm another Sprint 2 sprint",
      detail:
        "The plan already lists Sprint 2 with these days. This add may not have been saved: Bad gateway. Add it again if you need another.",
      key: `sprint:${second.sprint}`,
    })
    // A later read of the plan does not take it as saved either.
    if (ended.status !== "rejected" || !(ended.reason instanceof Error)) throw new Error("saved")
    const later = await client.fetchPlan("default")
    expect(client.settles(ended.reason, second, later.sprints)).toBe(false)
  })

  /** Why a write that ended failed, which the test expects. */
  const reasonOf = (ended: Settled) => {
    if (ended.status !== "rejected" || !(ended.reason instanceof Error)) throw new Error("saved")
    return ended.reason
  }

  /** The sprints of the plan as the page has read them, which a write's notice is judged by. */
  const readSprints = (client: OrgClient) =>
    client.queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))?.sprints ?? []

  it("settles only the first of two identical adds by the one sprint saved, once the first's answer was lost and a gateway failed the second", async () => {
    const { client } = await setUp()
    const fields = { name: "Release", startsOn: "2027-01-04", endsOn: "2027-01-15" }
    const first = client.addSprint("default", fields)
    const second = client.addSprint("default", fields)

    const lost = reasonOf(await client.lose())
    expect(client.lostAnswers.at(-1)?.status).toBe(200)
    expect(client.settles(lost, first, readSprints(client))).toBe(true)
    const failed = reasonOf(await client.failAtGateway())
    expect(client.failedRequests.map(({ path }) => path)).toEqual(["/api/sprints"])
    // The read lists the one sprint saved, which the first add took.
    expect((await sprintRows()).filter((row) => row.name === "Release")).toHaveLength(1)
    expect(client.settles(failed, second, readSprints(client))).toBe(false)
    const another = listedForAnotherAdd(second, readSprints(client), client.addedSprints("default"))
    expect(sprintFailedNotice(failed, second, fields.name, another)).toMatchObject({
      title: "Could not confirm another Release sprint",
    })
  })

  for (const handlers of ["its own failure first", "the first's waiting notice first"] as const) {
    it(`settles one of two identical adds by the one sprint saved, once a gateway failed the first and the second's answer was lost, judging ${handlers}`, async () => {
      const { client } = await setUp()
      const fields = { name: "Release", startsOn: "2027-01-04", endsOn: "2027-01-15" }
      const first = client.addSprint("default", fields)
      const second = client.addSprint("default", fields)

      const failed = reasonOf(await client.failAtGateway())
      // Nothing was saved, so the read the first's failure is judged by does not show it saved.
      expect(client.settles(failed, first, readSprints(client))).toBe(false)
      const lost = reasonOf(await client.lose())
      expect(client.lostAnswers.at(-1)?.status).toBe(200)
      const sprints = readSprints(client)
      expect(sprints.filter((sprint) => sprint.name === "Release")).toHaveLength(1)
      // The second's failure and the read that may settle the first's notice, in either order.
      const settled =
        handlers === "its own failure first"
          ? [client.settles(lost, second, sprints), client.settles(failed, first, sprints)]
          : [client.settles(failed, first, sprints), client.settles(lost, second, sprints)]
      expect(settled.filter(Boolean)).toHaveLength(1)
      expect((await sprintRows()).filter((row) => row.name === "Release")).toHaveLength(1)
    })
  }

  it("takes an add whose answer was lost as saved once the plan lists a second sprint with its name and days", async () => {
    const { client, sprint } = await setUp()
    const add = client.addSprint("default", FIELDS)

    const ended = await client.lose()
    expect(client.lostAnswers.at(-1)?.status).toBe(200)
    expect(noticeOf(client, add, ended, FIELDS.name)).toBeUndefined()
    const shown = client.views().plans.get("default")?.sprints ?? []
    expect(shown.map((each) => [each.name, each.id === sprint.id])).toEqual([
      ["Sprint 1", true],
      ["Sprint 1", false],
    ])
    expect(await sprintRows()).toHaveLength(2)
  })

  it("takes a start whose answer was lost as saved once the plan reads it active, with no notice or Retry", async () => {
    const { client, sprint } = await setUp()
    const start = client.changeSprint("default", sprint.id, "SprintStart")

    const ended = await client.lose()
    expect(client.lostAnswers.at(-1)?.status).toBe(200)
    expect(noticeOf(client, start, ended, sprint.name)).toBeUndefined()
    expect(client.views().plans.get("default")?.sprints).toEqual([
      { ...sprint, state: "active", version: 2 },
    ])
    expect(await sprintRows()).toEqual([expect.objectContaining({ state: "active", version: 2 })])
  })

  it("takes a rename whose answer was lost as saved once the plan reads it renamed", async () => {
    const { client, sprint } = await setUp()
    const fields = { ...FIELDS, name: "Launch" }
    const rename = client.changeSprint("default", sprint.id, fields)

    expect(noticeOf(client, rename, await client.lose(), sprint.name)).toBeUndefined()
    expect(client.views().plans.get("default")?.sprints).toEqual([
      { ...sprint, name: "Launch", version: 2 },
    ])
  })

  for (const change of ["SprintStart", "rename"] as const) {
    it(`takes a ${change === "SprintStart" ? "start" : "rename"} whose answer was lost as saved once a later read of the plan shows it, though the read before the next write failed`, async () => {
      const { client, sprint, reading } = await setUp()
      const write = client.changeSprint(
        "default",
        sprint.id,
        change === "SprintStart" ? change : { ...FIELDS, name: "Launch" },
      )

      reading.fails = true
      const ended = await client.lose()
      reading.fails = false
      expect(client.lostAnswers.at(-1)?.status).toBe(200)
      // The page still shows the sprint as it was, and says the write could not be confirmed.
      expect(noticeOf(client, write, ended, sprint.name)).toMatchObject({
        title: `Could not confirm that Sprint 1 was ${change === "SprintStart" ? "started" : "saved"}`,
      })
      // The next read shows it saved, which takes the notice away.
      if (ended.status !== "rejected" || !(ended.reason instanceof Error)) throw new Error("saved")
      const later = await client.readPlan("default")
      expect(client.settles(ended.reason, write, later.sprints)).toBe(true)
      expect(await sprintRows()).toEqual([
        expect.objectContaining(
          change === "SprintStart"
            ? { state: "active", version: 2 }
            : { name: "Launch", version: 2 },
        ),
      ])
    })
  }

  it("offers no Retry of a start a gateway or Tabulo failed, and the member starts it again, which the server takes", async () => {
    const { client, sprint } = await setUp()
    for (const end of [client.failAtGateway, client.fail]) {
      const start = client.changeSprint("default", sprint.id, "SprintStart")
      const notice = noticeOf(client, start, await end(), sprint.name)
      expect(notice).toMatchObject({ title: "Could not confirm that Sprint 1 was started" })
      expect(notice).not.toHaveProperty("action")
    }
    client.changeSprint("default", sprint.id, "SprintStart")
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(await sprintRows()).toEqual([expect.objectContaining({ state: "active", version: 2 })])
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
      repoId: API,
      from: [stay(null, 0)],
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
    expect(client.sent.at(-1)?.body).toMatchObject({
      from: [stay(null, 2)],
      toSprint: second.id,
    })
    expect(listsOf(await client.fetchPlan("default"))).toEqual({
      sprints: [["Sprint 2", ["api#2"]]],
      backlog: ["api#1", "api#3"],
    })
  })

  it("sends a placement from the sprint its issue is still in once both the move to the backlog and the deletion of that sprint failed, and the server takes it", async () => {
    const { client, sprint, second, place } = await inSprint()
    place(null)
    client.changeSprint("default", sprint.id, "SprintDelete")
    const onward = place(second.id)
    expect(shownIn(onward)).toBeNull()

    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    // Neither write moved api#2, so the placement goes from Sprint 1, where the member's read had
    // it, and the server takes it.
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({
      from: [stay(sprint.id, 1)],
      toSprint: second.id,
    })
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

  it("sends a placement from the sprint the member's saved placement took the issue to once the deletion of that sprint failed, and the server takes it", async () => {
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
    expect(shownIn(onward)).toBeNull()

    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    // The saved placement answered where api#2 went, and the failed deletion moved nothing.
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({
      from: [stay(sprint.id, 1)],
      toSprint: second.id,
    })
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

  it("sends no Retry once the member placed its issue again, and the round trip on its way goes from where the issue is", async () => {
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
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    // api#2 goes to Sprint 2 and back to the backlog, and the member then chooses Retry of its
    // move to Sprint 1, which those moves decide against.
    const trip = place(second.id)
    place(null)
    expect(client.retry(into)).toBeNull()

    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(trip.placement.toSprint).toBe(second.id)
    // api#2 never reached Sprint 2, so the move back goes from the backlog.
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(null, 0)], toSprint: null })
    expect(client.queued()).toEqual([])
    expect(listsOf(await client.fetchPlan("default"))).toEqual({
      sprints: [
        ["Sprint 1", []],
        ["Sprint 2", []],
      ],
      backlog: ["api#2", "api#1", "api#3"],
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
    await ok("/api/plan/place", sprintPlacement("api", 1, sprint.id, { repoId: API }))
    await client.readPlan("default")
    client.changeSprint("default", sprint.id, "SprintDelete")
    const onward = client.place("default", {
      key: "acme/api#1",
      toSprint: second.id,
      target: { _tag: "End", end: "bottom" },
    })
    expect(shownIn(onward)).toBeNull()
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
    // The plan the writes were made on first, then the board, whose read from before api#1 went
    // into Sprint 1 lists it, so the deletion may have moved it there too; the plan lists the
    // sprint no more, so the board's history, which tells a deletion from a close, last.
    expect(requests.slice(asked)).toEqual([
      "POST /api/sprints/delete",
      "GET /api/plan",
      "GET /api/board",
      "GET /api/sprints",
      "POST /api/plan/place",
    ])
  })

  it("lets the next write go when the read after a lost answer fails, and the server takes it", async () => {
    const { client, sprint, second, reading } = await deletingItsSprint()

    reading.fails = true
    expect(await client.lose()).toMatchObject({ status: "rejected", reason: { status: 502 } })
    reading.fails = false
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    // The deletion may have been saved, so it names Sprint 1 and the backlog after one more change.
    expect(client.sent.at(-1)?.body).toMatchObject({
      from: [stay(sprint.id, 1), stay(null, 2)],
      toSprint: second.id,
    })
    expect(listsOf(await client.fetchPlan("default"))).toEqual({
      sprints: [["Sprint 2", ["api#1"]]],
      backlog: ["api#2", "api#3"],
    })
  })

  it("reads the plan again before the next write once a placement's answer was lost, and the cached board, which no page shows, since it lists the issue", async () => {
    const { client, sprint, requests } = await setUp()
    client.place("default", {
      key: "acme/api#2",
      toSprint: sprint.id,
      target: { _tag: "End", end: "bottom" },
    })
    const asked = requests.length

    expect(await client.lose()).toMatchObject({ status: "rejected", reason: { status: 502 } })
    expect(requests.slice(asked)).toEqual([
      "POST /api/plan/place",
      "GET /api/plan",
      "GET /api/board",
    ])
    expect(listsOf(client.views().plans.get("default"))).toEqual({
      sprints: [["Sprint 1", ["api#2"]]],
      backlog: ["api#1", "api#3"],
    })
  })

  it("reads nothing again once the server refused a write below 500, and reads again after Tabulo's own 502", async () => {
    const { client, sprint, requests } = await setUp()
    client.place("default", {
      key: "acme/api#2",
      toSprint: sprint.id,
      target: { _tag: "End", end: "bottom" },
    })
    client.changeSprint("default", sprint.id, "SprintStart")
    const asked = requests.length

    expect(await client.refuse()).toMatchObject({ status: "rejected", reason: { status: 403 } })
    expect(await client.refuse()).toMatchObject({ status: "rejected", reason: { status: 403 } })
    expect(requests.slice(asked)).toEqual([])
    // A gateway may answer the same 502 after the server saved the write.
    client.changeSprint("default", sprint.id, "SprintStart")
    expect(await client.fail()).toMatchObject({ status: "rejected", reason: { status: 502 } })
    expect(requests.slice(asked)).toEqual(["GET /api/plan"])
  })

  it("sends a placement from the issue's sprint and the backlog once the deletion of that sprint was saved and its answer lost, and the server saves it", async () => {
    const { client, sprint, second } = await deletingItsSprint()

    expect(await client.lose()).toMatchObject({ status: "rejected", reason: { status: 502 } })
    const sent = client.sent.length
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.slice(sent).map(({ body }) => body)).toEqual([
      expect.objectContaining({ from: [stay(sprint.id, 1), stay(null, 2)], toSprint: second.id }),
    ])
    expect(listsOf(await client.fetchPlan("default"))).toEqual({
      sprints: [["Sprint 2", ["api#1"]]],
      backlog: ["api#2", "api#3"],
    })
  })

  it("sends a placement from the issue's sprint and the backlog once a gateway failed the deletion of that sprint before the worker, and the server takes it from the sprint", async () => {
    const { client, sprint, second } = await deletingItsSprint()

    expect(await client.failAtGateway()).toMatchObject({ status: "rejected" })
    const sent = client.sent.length
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.slice(sent).map(({ body }) => body)).toEqual([
      expect.objectContaining({ from: [stay(sprint.id, 1), stay(null, 2)], toSprint: second.id }),
    ])
    const server = listsOf(await client.fetchPlan("default"))
    expect(server).toEqual({
      sprints: [
        ["Sprint 1", []],
        ["Sprint 2", ["api#1"]],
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
    expect(shownIn(onward)).toBe(sprint.id)

    expect(await client.lose()).toMatchObject({ status: "rejected", reason: { status: 502 } })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    // The first may have been saved, so it names the backlog and Sprint 1 after one more change.
    expect(client.sent.at(-1)?.body).toMatchObject({
      from: [stay(null, 0), stay(sprint.id, 1)],
      toSprint: second.id,
    })
    expect(listsOf(await client.fetchPlan("default"))).toEqual({
      sprints: [
        ["Sprint 1", []],
        ["Sprint 2", ["api#2"]],
      ],
      backlog: ["api#1", "api#3"],
    })
  })

  it("sends a placement from the list a saved one left its issue in, after a lost one and one that failed, and the server takes it", async () => {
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
    expect(shownIn(again)).toBeNull()

    // The client cannot tell whether the first was saved, so the second names both the backlog
    // and Sprint 1. That one was saved and the third was not, so the last goes from Sprint 2, where
    // the second's answer put api#2.
    expect(await client.lose()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({
      from: [stay(null, 0), stay(sprint.id, 1)],
      toSprint: second.id,
    })
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({
      from: [stay(second.id, 2)],
      toSprint: sprint.id,
    })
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
  })

  it("sends a placement from the list the member read its issue in once the server refused their placement before it because someone else placed the issue first, and leaves that member's placement", async () => {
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
    expect(shownIn(onward)).toBe(a.id)
    // grace puts api#1 in Sprint A before ada's placement of it comes.
    expect(
      (await post("/api/plan/place", sprintPlacement("api", 1, a.id), cookies.grace)).status,
    ).toBe(200)

    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "plan_changed" },
    })
    // ada's own placement never put api#1 in Sprint A, so the one after it names the backlog, and
    // the server refuses it rather than move api#1 on from where grace put it.
    await refusedOnce(client)
    expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(null, 0)], toSprint: b.id })
    const lists = sprintLists(planLists(await client.fetchPlan("default")))
    expect(lists.map((each) => [each.sprint.name, each.items.map((item) => item.key)])).toEqual([
      ["Sprint A", ["acme/api#1"]],
      ["Sprint B", []],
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
    await ok("/api/plan/place", sprintPlacement("api", 1, sprint.id, { repoId: API }))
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
    await refusedOnce(client, "neighbour_moved")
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
  const sprintOf = (plan: ShownPlan | undefined, sprint: Sprint) => {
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

describe("a placement after the member's saved deletion of its issue's sprint, whose answer leaves the issue out", () => {
  const side = { kind: "plan", board: "" } as { kind: "plan"; board: string }
  /**
   * Ada's client of a session in which Sprint A of the default board holds acme/api#1, and the
   * plan of a second board, Side, which reads acme/web and acme/api and has Sprint B. Ada deletes
   * A, which waits its turn, so the page's reads land, until `send` lets its request go. Its worker
   * then holds the deletion once `holds` picks a request it makes to Forgejo, after Forgejo
   * answered it, until `release`: by then the worker read the sprint's issues and which of their
   * repositories Ada reads, and has not deleted A.
   */
  const deletingA = async (holds: (path: string) => boolean, setUp: ExtraSetUp = {}) => {
    const { post, forgejo, cookies, readNow } = await session()
    const board = (
      (await (
        await post("/api/boards", { org: "acme", name: "Side", repos: ["web", "api"] })
      ).json()) as { board: { id: string } }
    ).board.id
    const a = await addSprint(post, { name: "A" })
    const b = await addSprint(post, { name: "B", board })
    for (const [repo, number] of setUp.inA ?? [["api", 1] as const]) {
      expect((await post("/api/plan/place", sprintPlacement(repo, number, a.id))).status).toBe(200)
    }
    const held = deferred()
    const release = deferred()
    let armed = false
    const worker = tabulo(
      async (request) => {
        const answer = await forgejo.fetch(request)
        if (armed && holds(new URL(request.url).pathname)) {
          armed = false
          held.resolve()
          await release.promise
        }
        return answer
      },
      { clock: createFakeClock().clock },
    )
    const client = orgClient(worker, cookies.ada)
    await client.readPlan("default")
    client.changeSprint("default", a.id, "SprintDelete")
    /** Lets the deletion's request go, and settles once the worker holds it, with how it ends. */
    const send = async () => {
      armed = true
      const deletion = client.step()
      await held.promise
      return { deletion }
    }
    const view = { ...side, board }
    return { post, forgejo, cookies, readNow, client, a, b, view, send, release: release.resolve }
  }
  type ExtraSetUp = {
    readonly inA?: ReadonlyArray<readonly [string, number]>
  }
  /** Grace puts acme/web#9 into A. */
  const intoA = async (at: Awaited<ReturnType<typeof deletingA>>) => {
    const placement = sprintPlacement("web", 9, at.a.id)
    expect((await at.post("/api/plan/place", placement, at.cookies.grace)).status).toBe(200)
  }
  /** Grace takes acme/web#9 out of A to the backlog. */
  const outOfA = async (at: Awaited<ReturnType<typeof deletingA>>) => {
    const placement = sprintPlacement("web", 9, null, { from: await at.readNow("web", 9, at.a.id) })
    expect((await at.post("/api/plan/place", placement, at.cookies.grace)).status).toBe(200)
  }
  /**
   * A read of a repository by its id, which the deletion makes of each of its issues' repositories.
   */
  const ofARepository = (path: string) => path.startsWith("/api/v1/repositories/")
  const web9 = (plan: Plan) => plan.items.find((item) => item.key === "acme/web#9")
  /** Ada opens Side, whose plan reads acme/web#9 in A. */
  const openSide = async (client: OrgClient, view: { kind: "plan"; board: string }, a: Sprint) => {
    await client.open(view)
    await client.land(view)
    expect(web9(await client.fetchPlan(view.board))?.plan).toMatchObject({
      sprint: a.id,
      listChanges: 1,
    })
  }
  const toB = (client: OrgClient, view: { board: string }, b: Sprint) =>
    client.place(view.board, {
      key: "acme/web#9",
      toSprint: b.id,
      target: { _tag: "End", end: "bottom" },
    })
  const returned = (settled: Settled) =>
    settled.status === "fulfilled"
      ? (settled.value as { returned: ReadonlyArray<{ key: string }> }).returned.map(
          (each) => each.key,
        )
      : undefined

  it.each([
    ["names", false],
    ["leaves out", true],
  ] as const)(
    "sends a placement made while it was on its way from A and the backlog when its answer %s the issue, and the server takes it",
    async (_, takenOut) => {
      const at = await deletingA(ofARepository)
      const { client, a, b, view, send, release } = at
      // Grace puts acme/web#9 into A, and Ada's page reads Side, before the deletion's request goes.
      await intoA(at)
      await openSide(client, view, a)
      const { deletion } = await send()
      let onward: ReturnType<typeof toB> | undefined
      try {
        // Grace takes acme/web#9 out of A after the worker read A's issues, so the deletion leaves
        // it where she put it, and its answer leaves it out.
        if (takenOut) await outOfA(at)
        onward = toB(client, view, b)
      } finally {
        release()
      }
      const deleted = await deletion
      expect(returned(deleted)?.includes("acme/web#9")).toBe(!takenOut)
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      expect(client.sent.at(-1)?.body).toMatchObject({
        from: takenOut ? [stay(a.id, 1), stay(null, 2)] : [stay(null, 2)],
      })
      expect(onward && client.notice(onward)).toBeUndefined()
      expect(web9(await client.fetchPlan(view.board))?.plan).toMatchObject({
        sprint: b.id,
        listChanges: 3,
      })
      client.close(view)
    },
  )

  it("sends a placement made while it was on its way from A and the backlog when Ada could not read the issue as the worker checked, and the server takes it", async () => {
    const { client, forgejo, a, b, view, send, release } = await deletingA(
      (path) => path.startsWith("/api/v1/repos/acme/web/issues"),
      { inA: [["web", 9]] },
    )
    const web = forgejo.repo("acme", "web")
    await openSide(client, view, a)
    // Ada can no longer read acme/web's issues as the deletion's request goes, until the worker
    // checked them.
    if (web !== undefined) web.issuesHiddenFrom = ["ada"]
    const { deletion } = await send()
    let onward: ReturnType<typeof toB> | undefined
    try {
      if (web !== undefined) web.issuesHiddenFrom = []
      onward = toB(client, view, b)
    } finally {
      release()
    }
    expect(returned(await deletion)).toEqual([])
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(a.id, 1), stay(null, 2)] })
    expect(onward && client.notice(onward)).toBeUndefined()
    expect(web9(await client.fetchPlan(view.board))?.plan).toMatchObject({
      sprint: b.id,
      listChanges: 3,
    })
    client.close(view)
  })

  it("reads the plan the page shows again before a placement made once it was saved, which goes from the backlog, and the server takes it", async () => {
    const at = await deletingA(ofARepository)
    const { client, a, b, view, send, release } = at
    await intoA(at)
    await openSide(client, view, a)
    const { deletion } = await send()
    try {
      // Grace takes acme/web#9 out of A after the worker read A's issues: the answer leaves it out.
      await outOfA(at)
    } finally {
      release()
    }
    expect(returned(await deletion)).toEqual(["acme/api#1"])
    // The read every page makes once no write is pending has not landed.
    expect(client.reading()).toContainEqual(view)
    expect(web9(client.views().plans.get(view.board) as Plan)?.plan).toMatchObject({
      sprint: null,
      listChanges: 2,
    })
    const onward = toB(client, view, b)
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(null, 2)] })
    expect(client.notice(onward)).toBeUndefined()
    expect(web9(await client.fetchPlan(view.board))?.plan).toMatchObject({
      sprint: b.id,
      listChanges: 3,
    })
    client.close(view)
  })

  it(`sends a placement of an issue of a repository past the deletion's ${MAX_NAMED_REPOS} from A and the backlog, and the server takes it`, async () => {
    const { post, forgejo, cookies, a } = await sprintOfRepos(MAX_NAMED_REPOS + 2)
    const b = await addSprint(post, { name: "B" })
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.readPlan("default")
    const key = `acme/repo${MAX_NAMED_REPOS + 1}#1`
    client.changeSprint("default", a.id, "SprintDelete")
    const onward = client.place("default", {
      key,
      toSprint: b.id,
      target: { _tag: "End", end: "bottom" },
    })
    const deleted = returned(await client.step())
    expect(deleted).toHaveLength(MAX_NAMED_REPOS)
    expect(deleted).not.toContain(key)
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(a.id, 1), stay(null, 2)] })
    expect(client.notice(onward)).toBeUndefined()
  })

  it("reads again a cached plan no page shows that has an issue its answer leaves out", async () => {
    const { post, forgejo, cookies, a } = await sprintOfRepos(MAX_NAMED_REPOS + 2)
    const left = `repo${MAX_NAMED_REPOS + 1}`
    const key = `acme/${left}#1`
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    // The default board no longer reads the issue's repository; only the side board does.
    const { version } = (await client.fetchBoard("default")).board
    const repos = Array.from({ length: 20 }, (_, index) => `repo${index}`)
    const settings = { name: "Board", columns: [], hidden: [], dropUnreadable: false }
    const update = { org: "acme", board: "default", version, ...settings, repos }
    expect((await post("/api/boards/update", update)).status).toBe(200)
    const side = await post("/api/boards", { org: "acme", name: "Side", repos: [left] })
    const sideId = ((await side.json()) as { board: SavedBoard }).board.id
    // Ada read the side board's plan, which stays cached with no page showing it.
    await client.readPlan(sideId)
    await client.readPlan("default")
    client.changeSprint("default", a.id, "SprintDelete")

    const deleted = returned(await client.step())

    expect(deleted).not.toContain(key)
    const cached = client.queryClient.getQueryData<Plan>(planQueryKey("acme", sideId))
    expect(cached?.items.find((item) => item.key === key)?.plan).toMatchObject({
      sprint: null,
      listChanges: 2,
    })
  })
})

describe("an onward placement on a plan whose read predates the issue's newest plan", () => {
  const key = "acme/api#1"
  const bottom = { _tag: "End", end: "bottom" } as const

  /**
   * Boards X and Y that read api, with Sprint S on X and Sprint B on Y, and Ada's client, whose
   * worker gives api's issues back to her right after the read of api#1 that she could not make.
   * `takeApiOffX` has Grace take api off X, and X reads again with no page showing it, so no
   * cached read but Y's lists api#1 any more.
   */
  const twoBoards = async () => {
    const { post, cookies, forgejo } = await session()
    const make = async (name: string) =>
      (
        (await (await post("/api/boards", { org: "acme", name, repos: ["api"] })).json()) as {
          board: SavedBoard
        }
      ).board
    const x = await make("X")
    const y = await make("Y")
    const s = await addSprint(post, { name: "S", board: x.id })
    const b = await addSprint(post, { name: "B", board: y.id })
    const worker = tabulo(
      async (request) => {
        const response = await forgejo.fetch(request)
        const path = new URL(request.url).pathname
        if (path === "/api/v1/repos/acme/api/issues/1" && response.status === 404) {
          forgejo.repo("acme", "api").issuesHiddenFrom = []
        }
        return response
      },
      { clock: createFakeClock().clock },
    )
    const client = orgClient(worker, cookies.ada)
    const xView = { kind: "plan", board: x.id } as const
    const yView = { kind: "plan", board: y.id } as const
    const shown = (board: string) =>
      client
        .views()
        .plans.get(board)
        ?.items.find((item) => item.key === key)?.plan
    const takeApiOffX = async (version = x.version) => {
      const update = {
        org: "acme",
        board: x.id,
        name: "X",
        version,
        repos: ["web"],
        columns: [],
        hidden: [],
        dropUnreadable: false,
      }
      expect((await post("/api/boards/update", update, cookies.grace)).status).toBe(200)
      await client.open(xView)
      await client.landAll()
      client.close(xView)
      expect(shown(x.id)).toBeUndefined()
    }
    /** Ada opens Y, which shows its cached read, and moves api#1 to the bottom of B at once. */
    const moveOnInY = async () => {
      await client.open(yView)
      const onward = client.place(y.id, { key, toSprint: b.id, target: bottom })
      const ended = await client.step()
      await client.landAll()
      client.close(yView)
      return { onward, ended }
    }
    return {
      post,
      cookies,
      forgejo,
      client,
      x,
      y,
      s,
      b,
      xView,
      yView,
      shown,
      takeApiOffX,
      moveOnInY,
    }
  }

  it.each([
    ["the deletion's answer was lost", "lost", "later"],
    ["the deletion was saved", "saved", "later"],
    [
      "the deletion's answer was lost, and Y's read already had the issue in the sprint",
      "lost",
      "before",
    ],
    [
      "the deletion's answer did not name the issue, which Ada could not read then",
      "omitted",
      "later",
    ],
  ] as const)(
    "is sent from the backlog Ada's deletion of the issue's sprint returned it to when %s, though no page showed Y since",
    async (_, deletion, placed) => {
      const { post, forgejo, client, x, y, s, b, xView, yView, shown, takeApiOffX, moveOnInY } =
        await twoBoards()
      const intoS = async () => {
        const placement = sprintPlacement("api", 1, s.id, { board: x.id })
        expect((await post("/api/plan/place", placement)).status).toBe(200)
      }
      // Ada's read of Y has api#1 in New, or in S; Grace's placement puts it in S on X.
      if (placed === "before") await intoS()
      await client.open(yView)
      await client.landAll()
      client.close(yView)
      if (placed === "later") await intoS()
      await client.open(xView)
      await client.landAll()
      expect(shown(x.id)).toMatchObject(stay(s.id, 1))
      if (deletion === "omitted") forgejo.repo("acme", "api").issuesHiddenFrom = ["ada"]

      client.changeSprint(x.id, s.id, "SprintDelete")
      const deleted = deletion === "lost" ? await client.lose() : await client.step()
      await client.landAll()
      client.close(xView)
      if (deletion === "omitted") {
        expect(deleted).toMatchObject({ status: "fulfilled", value: { returned: [] } })
      }
      await takeApiOffX()
      const { onward, ended } = await moveOnInY()

      expect(onward.from).toEqual([stay(null, 2)])
      expect(ended).toMatchObject({ status: "fulfilled" })
      const server = (await client.fetchPlan(y.id)).items.find((item) => item.key === key)?.plan
      expect(server).toMatchObject(stay(b.id, 3))
    },
  )

  it.each([
    ["under another name of its repository, which X then read", true],
    ["under the name it has", false],
  ] as const)(
    "is sent from the sprint Ada's saved placement %s put the issue in, though no page showed Y since",
    async (_, renamed) => {
      const { post, cookies, forgejo, client, x, s, xView, yView, takeApiOffX, moveOnInY } =
        await twoBoards()
      // Ada's read of Y has api#1 in New.
      await client.open(yView)
      await client.landAll()
      client.close(yView)
      let version = x.version
      if (renamed) {
        forgejo.renameRepo("acme", "api", "legacy")
        const update = {
          org: "acme",
          board: x.id,
          name: "X",
          version: x.version,
          repos: ["legacy"],
          columns: [],
          hidden: [],
          dropUnreadable: false,
        }
        const changed = await post("/api/boards/update", update, cookies.grace)
        expect(changed.status).toBe(200)
        version = ((await changed.json()) as { board: SavedBoard }).board.version
      }
      await client.open(xView)
      await client.landAll()
      const placed = client.place(x.id, {
        key: renamed ? "acme/legacy#1" : key,
        toSprint: s.id,
        target: bottom,
      })
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      await client.landAll()
      client.close(xView)
      if (renamed) {
        forgejo.renameRepo("acme", "legacy", "api")
        // Ada reads a board that reads api: its read says the repository has the name api again,
        // newer than its placement's answer and X's read said legacy, and lists api#1 under it, so
        // Y shows the issue under the name, though Y's own read has it in New.
        const z = (
          (await (
            await post("/api/boards", { org: "acme", name: "Z", repos: ["api"] })
          ).json()) as {
            board: SavedBoard
          }
        ).board
        const read = await client.readBoard(z.id)
        expect(read.cards.map((card) => card.key)).toContain(key)
      }
      await takeApiOffX(version)
      const { onward, ended } = await moveOnInY()

      expect(onward.shown.repoId).toBe(placed.shown.repoId)
      expect(onward.from).toEqual([stay(s.id, 1)])
      expect(ended).toMatchObject({ status: "fulfilled" })
    },
  )

  it("keeps of two answers of one revision the one it has, as the pages show it", async () => {
    const { post, client, x, y } = await twoBoards()
    const placement = sprintPlacement("api", 1, null, { board: x.id })
    expect((await post("/api/plan/place", placement)).status).toBe(200)
    await client.readPlan(x.id)
    const identity = identityOf({ repoId: PLAN_REPO_IDS.api ?? null, number: 1 })
    const known = () => orgReads(client.queryClient, "acme").known.get(identity)
    const first = known()
    expect(first).toMatchObject({ revision: 1 })
    // A write that does not raise the revision, which no statement makes, would answer this.
    await env.DB.prepare("UPDATE issue_plans SET rank = 'zz' WHERE number = 1").run()

    await client.readPlan(y.id)
    expect(known()).toEqual(first)
    const shown = [...client.views().plans.values()].map(
      (plan) => plan.items.find((item) => item.key === key)?.plan,
    )
    expect(shown).toEqual([first, first])
  })
})
