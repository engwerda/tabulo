import { env } from "cloudflare:workers"
import { beforeEach, describe, expect, it } from "vitest"
import { failedRequestAs, RequestFailed, Unauthenticated } from "../src/client/api.ts"
import { madeSprint, NeighbourNotSaved, type PlaceWrite } from "../src/client/board/writes.ts"
import { sprintFailedNotice } from "../src/client/plan/plan-view.ts"
import type { Plan, Sprint } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { tabulo } from "./harness.ts"
import { type OrgClient, orgClient } from "./org-client.ts"
import {
  clearQueuedPlan,
  FIELDS,
  listsOf,
  PLAN_CHANGED,
  refusedOnce,
  setUp,
} from "./plan-client.ts"
import { addSprint, session, sprintPlacement } from "./plan-session.ts"

// Sequences the reviews of the Plan page's queued writes found the page left wrong or unsent, each
// ending where the server has the issue, with at most one click of the member's.

beforeEach(clearQueuedPlan)

/** The list the plan has `key` in: a sprint's id, null for the backlog, undefined for none. */
const listOf = (plan: Plan | undefined, key: string) =>
  plan?.items.find((item) => item.key === key)?.plan?.sprint

/**
 * Each issue's list in the plan, and the backlog in order: what a write changes. A sprint someone
 * else renamed or deleted shows as it was until the plan reads itself again.
 */
const placesOf = (plan: Plan | undefined) => ({
  lists: Object.fromEntries(
    (plan?.items ?? []).flatMap((item) =>
      item.plan === null ? [] : [[item.key, item.plan.sprint]],
    ),
  ),
  backlog: listsOf(plan)?.backlog,
})

/** That the page shows each issue of the default board's plan where the server has it. */
const showsServer = async (client: OrgClient) =>
  expect(placesOf(client.views().plans.get("default"))).toEqual(
    placesOf(await client.fetchPlan("default")),
  )

describe("a placement after a write whose answer a gateway lost", () => {
  it("is sent from the backlog the saved deletion returned it to, and its Retry too while an estimate waits", async () => {
    const { post, cookies, forgejo } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    const b = await addSprint(post, { name: "Sprint B" })
    await post("/api/plan/place", sprintPlacement("api", 1, a.id))
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.readPlan("default")
    client.changeSprint("default", a.id, "SprintDelete")
    const key = "acme/api#1"
    const original = client.place("default", {
      key,
      toSprint: b.id,
      target: { _tag: "End", end: "bottom" },
    })
    client.estimate("default", "acme/api#2", 3)

    expect((await client.lose()).status).toBe("rejected")
    expect(await client.fail()).toMatchObject({ reason: { code: "forgejo_failed" } })
    const retry = client.retry(original) as PlaceWrite
    expect(retry.fromSprint).toBeNull()
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    const sent = client.sent.length
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent).toHaveLength(sent + 1)
    expect(listOf(await client.fetchPlan("default"), key)).toBe(b.id)
  })

  it("is sent once a gateway answered the saved deletion with a coded error of its own", async () => {
    const { post, cookies, forgejo } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    const b = await addSprint(post, { name: "Sprint B" })
    await post("/api/plan/place", sprintPlacement("api", 1, a.id))
    const worker = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    const client = orgClient(async (path, init) => {
      const response = await worker(path, init)
      return path === "/api/sprints/delete" && response.status === 200
        ? Response.json(
            { error: "Upstream response lost", code: "UPSTREAM_TIMEOUT" },
            { status: 504 },
          )
        : response
    }, cookies.ada)
    await client.readPlan("default")
    client.changeSprint("default", a.id, "SprintDelete")
    client.place("default", {
      key: "acme/api#1",
      toSprint: b.id,
      target: { _tag: "End", end: "bottom" },
    })

    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { code: "UPSTREAM_TIMEOUT", status: 504 },
    })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(listOf(await client.fetchPlan("default"), "acme/api#1")).toBe(b.id)
  })

  it("is sent from the backlog a second deletion returned it to, after the placement into that sprint failed", async () => {
    const { post, cookies, forgejo } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    const b = await addSprint(post, { name: "Sprint B" })
    const c = await addSprint(post, { name: "Sprint C" })
    await post("/api/plan/place", sprintPlacement("api", 1, a.id))
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.readPlan("default")
    const key = "acme/api#1"
    const place = (toSprint: number) =>
      client.place("default", { key, toSprint, target: { _tag: "End", end: "bottom" } })
    client.changeSprint("default", a.id, "SprintDelete")
    place(b.id)

    expect(await client.lose()).toMatchObject({ status: "rejected" })
    expect(listOf(client.views().plans.get("default"), key)).toBe(b.id)
    client.changeSprint("default", b.id, "SprintDelete")
    expect(listOf(client.views().plans.get("default"), key)).toBeNull()
    place(c.id)
    expect(await client.fail()).toMatchObject({ reason: { code: "forgejo_failed" } })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(listOf(await client.fetchPlan("default"), key)).toBe(c.id)
  })

  it("shows a drop beside an issue the lost deletion returned where the server saves it", async () => {
    const { client, sprint, ok } = await setUp()
    await ok("/api/plan/place", sprintPlacement("api", 1, sprint.id))
    await client.readPlan("default")
    client.changeSprint("default", sprint.id, "SprintDelete")
    client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#2" },
    })

    await client.lose()
    expect(listsOf(client.views().plans.get("default"))).toEqual({
      sprints: [],
      backlog: ["api#1", "api#3", "api#2"],
    })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    await showsServer(client)
  })

  it("sends a move made from the row of a drop beside an issue the lost deletion returned", async () => {
    const { client, sprint, ok } = await setUp()
    const add = async (name: string) =>
      (
        await ok<{ sprint: Sprint }>("/api/sprints", {
          org: "acme",
          board: "default",
          ...FIELDS,
          name,
        })
      ).sprint
    const b = await add("B")
    const c = await add("C")
    await ok("/api/plan/place", sprintPlacement("api", 1, sprint.id))
    await ok("/api/plan/place", sprintPlacement("api", 3, b.id))
    await client.readPlan("default")
    client.changeSprint("default", sprint.id, "SprintDelete")
    client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#2" },
    })

    await client.lose()
    expect(listOf(client.views().plans.get("default"), "acme/api#3")).toBeNull()
    const next = client.place("default", {
      key: "acme/api#3",
      toSprint: c.id,
      target: { _tag: "End", end: "bottom" },
    })
    expect(next.fromSprint).toBeNull()
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(listOf(await client.fetchPlan("default"), "acme/api#3")).toBe(c.id)
  })
})

describe("a placement after the member's placement of its issue was refused", () => {
  it("offers Retry as made once it failed on its way, which the server takes, while an estimate waits", async () => {
    const { post, cookies, forgejo } = await session()
    const a = await addSprint(post, { name: "A" })
    const b = await addSprint(post, { name: "B" })
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.readPlan("default")
    const key = "acme/api#1"
    const put = (toSprint: number) =>
      client.place("default", { key, toSprint, target: { _tag: "End", end: "bottom" } })
    put(a.id)
    const onward = put(b.id)
    client.estimate("default", "acme/api#2", 3)
    // grace puts api#1 in A first.
    expect(
      (await post("/api/plan/place", sprintPlacement("api", 1, a.id), cookies.grace)).status,
    ).toBe(200)

    expect(await client.step()).toMatchObject(PLAN_CHANGED)
    expect(await client.fail()).toMatchObject({ reason: { code: "forgejo_failed" } })
    const retry = client.retry(onward) as PlaceWrite
    expect(retry.fromSprint).toBe(a.id)
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(listOf(await client.fetchPlan("default"), key)).toBe(b.id)
  })

  it("offers no Retry once someone deleted the sprint the first went to and the second was refused", async () => {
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
    await ok("/api/sprints/delete", { org: "acme", sprint: sprint.id, version: sprint.version })

    // The server answers plan_changed for a sprint it no longer has before reading anything else.
    expect(await client.step()).toMatchObject(PLAN_CHANGED)
    await refusedOnce(client)
    expect(client.retry(onward)).toBeNull()
    await showsServer(client)
  })
})

describe("a placement made after the member's deletion of its sprint", () => {
  it("is sent and refused once someone renamed the sprint and the deletion was refused", async () => {
    const { client, sprint, ok } = await setUp()
    await ok("/api/plan/place", sprintPlacement("api", 1, sprint.id))
    await client.readPlan("default")
    client.changeSprint("default", sprint.id, "SprintDelete")
    const place = client.place("default", {
      key: "acme/api#1",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })
    await ok("/api/sprints/update", {
      org: "acme",
      sprint: sprint.id,
      version: sprint.version,
      ...FIELDS,
      name: "Renamed",
    })

    expect(await client.step()).toMatchObject(PLAN_CHANGED)
    await refusedOnce(client)
    expect(client.retry(place)).toBeNull()
    // The page shows the sprint's new name once the plan reads itself again.
    expect(listOf(client.views().plans.get("default"), "acme/api#1")).toBe(sprint.id)
    expect(listOf(await client.fetchPlan("default"), "acme/api#1")).toBe(sprint.id)
  })

  it("offers no Retry into a sprint the member's saved deletion removed", async () => {
    const { client, sprint } = await setUp()
    const into = client.place("default", {
      key: "acme/api#2",
      toSprint: sprint.id,
      target: { _tag: "End", end: "bottom" },
    })
    expect(await client.fail()).toMatchObject({ status: "rejected" })
    await client.readPlan("default")
    client.changeSprint("default", sprint.id, "SprintDelete")
    expect(await client.step()).toMatchObject({ status: "fulfilled" })

    const sent = client.sent.length
    expect(client.retry(into)).toBeNull()
    expect(client.queued()).toEqual([])
    expect(client.sent).toHaveLength(sent)
  })
})

describe("a drop beside an issue whose placement on its way was not saved, or whose answer was lost", () => {
  for (const how of ["lose", "fail", "failAtGateway"] as const) {
    // A placement at an end of an empty sprint keeps the issue's rank, so the drop rests on no
    // write and goes: the server takes it when the first placement was saved, and refuses it when
    // the issue it was dropped beside is still in the backlog.
    it(`is sent between two issues placed into an empty sprint after the first one's ${how}`, async () => {
      const { client, sprint } = await setUp()
      const into = (number: number) =>
        client.place("default", {
          key: `acme/api#${number}`,
          toSprint: sprint.id,
          target: { _tag: "End", end: "bottom" },
        })
      into(1)
      into(3)
      const drop = client.place("default", {
        key: "acme/api#2",
        toSprint: sprint.id,
        target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#3" },
      })

      expect(await client[how]()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      if (how === "lose") {
        expect(await client.step()).toMatchObject({ status: "fulfilled" })
      } else {
        await refusedOnce(client)
        expect(client.retry(drop)).toBeNull()
      }
      await showsServer(client)
    })

    it(`is not sent beside an issue reordered in the backlog after its ${how}`, async () => {
      const { client } = await setUp()
      client.place("default", {
        key: "acme/api#3",
        toSprint: null,
        target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#2" },
      })
      const drop = client.place("default", {
        key: "acme/api#4",
        toSprint: null,
        target: { _tag: "Between", afterKey: "acme/api#3", beforeKey: "acme/api#2" },
      })

      expect(await client[how]()).toMatchObject({ status: "rejected" })
      const sent = client.sent.length
      const settled = await client.step()
      expect(settled.status === "rejected" && settled.reason).toBeInstanceOf(NeighbourNotSaved)
      expect(client.sent).toHaveLength(sent)
      expect(client.retry(drop)).toBeNull()
      await showsServer(client)
    })
  }
})

describe("what a failed request says of whether a plan or sprint write was saved", () => {
  it("says not saved only for a refusal or Tabulo's own errors before its write", () => {
    const answers = [
      [new Unauthenticated(), "unknown"],
      [new RequestFailed("Forgejo did not answer", 502, "forgejo_failed"), "notSaved"],
      [new RequestFailed("bad request", 400, undefined), "notSaved"],
      [new RequestFailed("error", 500, undefined), "unknown"],
      [new RequestFailed("The plan changed", 409, "plan_changed"), "notSaved"],
      [new RequestFailed("There is no such sprint", 404, "sprint_not_found"), "notSaved"],
      [new RequestFailed("Upstream response lost", 504, "UPSTREAM_TIMEOUT"), "unknown"],
    ] as const
    expect(answers.map(([error]) => failedRequestAs(error))).toEqual(
      answers.map(([, outcome]) => outcome),
    )
  })

  it("offers no Retry of an add a gateway answered with a coded error of its own, which saved one sprint", async () => {
    const { post, cookies, forgejo } = await session()
    const fields = { name: "Release cut", startsOn: "2027-03-08", endsOn: "2027-03-22" }
    await addSprint(post, fields)
    const notice = sprintFailedNotice(
      new RequestFailed("Upstream response lost", 504, "UPSTREAM_TIMEOUT"),
      madeSprint("acme", "default", fields),
      fields.name,
      () => {},
    )
    expect(notice).not.toHaveProperty("action")
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    const named = (await client.fetchPlan("default")).sprints.filter(
      (sprint) => sprint.name === fields.name,
    )
    expect(named).toHaveLength(1)
    expect(
      (await env.DB.prepare("SELECT id FROM sprints WHERE name = ?").bind(fields.name).all())
        .results,
    ).toHaveLength(1)
  })
})
