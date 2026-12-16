import { env } from "cloudflare:workers"
import { onlineManager } from "@tanstack/react-query"
import { beforeEach, describe, expect, it } from "vitest"
import { failedRequestAs, RequestFailed, Unauthenticated } from "../src/client/api.ts"
import { dragHolds, holdForDrag, refreshPlanPage } from "../src/client/board/board-sync.ts"
import {
  boardQueryKey,
  columnCards,
  isAnswered,
  type ShownBoard,
  type ShownCard,
} from "../src/client/board/board-view.ts"
import {
  madeSprint,
  NeighbourNotSaved,
  type PlaceWrite,
  pickedAs,
} from "../src/client/board/writes.ts"
import { didNotMoveNotice, missedAs, notEstimatedNotice } from "../src/client/plan/place-notices.ts"
import {
  planLists,
  planQueryKey,
  type ShownPlan,
  sprintFailedNotice,
  sprintLists,
} from "../src/client/plan/plan-view.ts"
import type { InList, SavedBoard, Sprint } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { acme, boardIssue, boardRepo, inProgress } from "./fixtures.ts"
import { postJson, tabulo } from "./harness.ts"
import { deferred, type OrgClient, orgClient } from "./org-client.ts"
import {
  API,
  clearQueuedPlan,
  FIELDS,
  listsOf,
  NEIGHBOUR_MOVED,
  PLAN_CHANGED,
  planRows,
  refusedOnce,
  setUp,
  shownIn,
} from "./plan-client.ts"
import {
  addSprint,
  PLAN_REPO_IDS,
  planOrg,
  session,
  sprintPlacement,
  stay,
} from "./plan-session.ts"

// Sequences the reviews of the Plan page's queued writes found the page left wrong or unsent, each
// ending where the server has the issue, with at most one click of the member's.

beforeEach(clearQueuedPlan)

/** The list the plan has `key` in: a sprint's id, null for the backlog, undefined for none. */
const listOf = (plan: ShownPlan | undefined, key: string) =>
  plan?.items.find((item) => item.key === key)?.plan?.sprint

/**
 * Each issue's list in the plan, and the backlog in order: what a write changes. A sprint someone
 * else renamed or deleted shows as it was until the plan reads itself again.
 */
const placesOf = (plan: ShownPlan | undefined) => ({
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
    expect(await client.refuse()).toMatchObject({ reason: { code: "proxy_refusal" } })
    // The deletion may have been saved, so the request named Sprint A and the backlog after one
    // more change, and its Retry does too.
    const retry = client.retry(original) as PlaceWrite
    expect(retry.from).toEqual([stay(a.id, 1), stay(null, 2)])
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
    await ok("/api/plan/place", sprintPlacement("api", 1, sprint.id, { repoId: API }))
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
    await ok("/api/plan/place", sprintPlacement("api", 1, sprint.id, { repoId: API }))
    await ok("/api/plan/place", sprintPlacement("api", 3, b.id, { repoId: API }))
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
    expect(shownIn(next)).toBeNull()
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(listOf(await client.fetchPlan("default"), "acme/api#3")).toBe(c.id)
  })
})

/** The list D1 stores the plan organization's issue `number` in: a sprint, null, or none (New). */
const storedList = async (number: number) => {
  const row = await env.DB.prepare("SELECT sprint_id FROM issue_plans WHERE number = ?")
    .bind(number)
    .first<{ sprint_id: number | null }>()
  return row === null ? undefined : row.sprint_id
}

const BOTTOM = { _tag: "End", end: "bottom" } as const
const WEB_9 = "acme/web#9"

describe("the last of three placements of an issue made at once", () => {
  it("goes from the list the second left the issue in, which went from every list the first, which Tabulo failed, may have left it in", async () => {
    const { post, cookies, forgejo } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    const b = await addSprint(post, { name: "Sprint B" })
    const c = await addSprint(post, { name: "Sprint C" })
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.readPlan("default")
    const put = (toSprint: number) =>
      client.place("default", { key: "acme/api#1", toSprint, target: BOTTOM })
    const first = put(a.id)
    const second = put(b.id)
    const last = put(c.id)
    // The page showed api#1 in A and then in B as the member made the two after the first.
    expect([first, second, last].map(shownIn)).toEqual([null, a.id, b.id])
    expect(await client.fail()).toMatchObject({ reason: { code: "forgejo_failed" } })
    // api#1 never reached A, so the second adds it to B, and the last moves it on from there. A
    // gateway may answer Tabulo's 502 after a save, so the second names A as well.
    expect(listOf(client.views().plans.get("default"), "acme/api#1")).toBe(c.id)
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.map(({ body }) => body)).toMatchObject([
      { from: [stay(null, 0), stay(a.id, 1)], toSprint: b.id },
      { from: [stay(b.id, 1)], toSprint: c.id },
    ])
    // The first says nothing, since the placements after it decided where api#1 ends.
    expect(client.retry(first)).toBeNull()
    expect(await storedList(1)).toBe(c.id)
    await showsServer(client)
  })
})

describe("a cached plan no page shows after a placement whose answer was lost", () => {
  it("is read again, so a drag there once the page shows it goes from where the server has the issue", async () => {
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
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    const onX = { kind: "plan", board: x.id } as const
    const onY = { kind: "plan", board: y.id } as const
    // Ada read Y's plan, which stays cached once she leaves it.
    await client.open(onY)
    await client.land(onY)
    client.close(onY)
    await client.open(onX)
    await client.land(onX)
    const shownOn = (board: string) =>
      client
        .views()
        .plans.get(board)
        ?.items.find((item) => item.key === "acme/api#1")?.plan ?? null
    expect(shownOn(y.id)).toBeNull()
    // On X's plan she adds the New api#1 to S; the server saves it and a gateway loses the answer.
    client.place(x.id, { key: "acme/api#1", toSprint: s.id, target: BOTTOM })
    expect(await client.lose()).toMatchObject({ status: "rejected" })
    await client.land(onX)
    // Grace takes api off X, so X's next read no longer lists api#1.
    const settings = { name: "X", version: x.version, columns: [], hidden: [] }
    const off = { org: "acme", board: x.id, ...settings, repos: ["web"], dropUnreadable: false }
    expect((await post("/api/boards/update", off, cookies.grace)).status).toBe(200)
    await client.refresh(onX)
    await client.land(onX)
    client.close(onX)
    expect(client.waiting()).toEqual([])
    expect(shownOn(y.id)).toMatchObject({ sprint: s.id, listChanges: 1 })

    // Ada opens Y, which shows its cached plan, and drags api#1 to its backlog before Y's read
    // lands.
    await client.open(onY)
    const onward = client.place(y.id, {
      key: "acme/api#1",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })
    const result = await client.step()
    await client.land(onY)
    client.close(onY)

    expect(onward.from).toEqual([stay(s.id, 1)])
    expect(result).toMatchObject({ status: "fulfilled" })
    const server = await client.fetchPlan(y.id)
    expect(server.items.find((item) => item.key === "acme/api#1")?.plan).toMatchObject({
      sprint: null,
    })
  })
})

describe("a placement's notice once the member places its issue again", () => {
  it("goes with its Retry as the member makes the new placement, before it is sent", async () => {
    const { post, cookies, forgejo } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    const b = await addSprint(post, { name: "Sprint B" })
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.readPlan("default")
    const put = (toSprint: number) =>
      client.place("default", { key: "acme/api#1", toSprint, target: BOTTOM })
    const first = put(a.id)
    expect(await client.refuse()).toMatchObject({ reason: { code: "proxy_refusal" } })
    expect(client.notice(first)).toMatchObject({
      tone: "error",
      retry: { placement: { toSprint: a.id } },
    })

    put(b.id)
    expect(client.notice(first)).toBeUndefined()
    expect(client.retry(first)).toBeNull()
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent).toHaveLength(1)
    expect(await storedList(1)).toBe(b.id)
  })
})

describe("a placement saved with its answer lost", () => {
  for (const fromBacklog of [false, true]) {
    it(`offers no Retry, says nothing once the plan read again shows the issue where the member put it, and leaves another member's return of the issue to ${fromBacklog ? "the backlog" : "the sprint it came from"}`, async () => {
      const { post, cookies, forgejo, readNow } = await session()
      const a = await addSprint(post, { name: "Sprint A" })
      const b = await addSprint(post, { name: "Sprint B" })
      const from = fromBacklog ? null : a.id
      const to = fromBacklog ? a.id : b.id
      expect((await post("/api/plan/place", sprintPlacement("api", 1, from))).status).toBe(200)
      const client = orgClient(
        tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
        cookies.ada,
      )
      await client.readPlan("default")
      const key = "acme/api#1"
      const write = client.place("default", { key, toSprint: to, target: BOTTOM })
      expect(await client.lose()).toMatchObject({ status: "rejected" })
      expect(client.lostAnswers.at(-1)?.status).toBe(200)
      // The plan read itself again, and shows api#1 where the server put it, which says it all.
      expect(listOf(client.views().plans.get("default"), key)).toBe(to)
      expect(client.notice(write)).toBeUndefined()
      const back = sprintPlacement("api", 1, from, { from: await readNow("api", 1, to) })
      expect((await post("/api/plan/place", back, cookies.grace)).status).toBe(200)

      // A Retry would send ada's move again, which the server would take now that api#1 is back.
      expect(client.retry(write)).toBeNull()
      expect(client.queued()).toEqual([])
      expect(client.sent).toHaveLength(1)
      expect(await storedList(1)).toBe(from)
    })
  }
})

describe("a placement after the member's placement of its issue was refused", () => {
  const endings = {
    refuse: "a gateway refused the second below 500",
    failAtGateway: "a gateway failed the second before the worker",
    lose: "the server refused the second after someone moved the issue away and back, and its answer was lost",
  } as const
  for (const ending of ["refuse", "failAtGateway", "lose"] as const) {
    for (const returned of [false, true]) {
      const after =
        ending === "refuse"
          ? returned
            ? ", which the server refuses once someone returned the issue to the backlog, since it moved away and back"
            : ", which the server refuses where someone else put the issue"
          : returned
            ? ", and leaves someone's move of the issue on"
            : ""
      it(`${ending === "refuse" ? "offers Retry as made" : "offers no Retry"} once ${endings[ending]}${after}`, async () => {
        const { post, cookies, forgejo, readNow } = await session()
        const a = await addSprint(post, { name: "Sprint A" })
        const b = await addSprint(post, { name: "Sprint B" })
        const client = orgClient(
          tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
          cookies.ada,
        )
        await client.readPlan("default")
        const put = (toSprint: number) =>
          client.place("default", { key: "acme/api#1", toSprint, target: BOTTOM })
        put(a.id)
        const onward = put(b.id)
        expect(shownIn(onward)).toBe(a.id)
        const grace = async (inSprint: number | null, toSprint: number | null) =>
          post(
            "/api/plan/place",
            sprintPlacement("api", 1, toSprint, { from: await readNow("api", 1, inSprint) }),
            cookies.grace,
          )
        // grace puts api#1 in A first, so the server refuses ada's first. Her second names the
        // stay she read api#1 at, New with no change of list, which her first never took it from,
        // and not A, where only grace put it. So the server refuses her second wherever grace has
        // api#1, also once grace returned it to the backlog, which counts two changes of list.
        expect((await grace(null, a.id)).status).toBe(200)
        expect(await client.step()).toMatchObject(PLAN_CHANGED)
        if (ending === "lose") expect((await grace(a.id, null)).status).toBe(200)
        expect(await client[ending]()).toMatchObject({ status: "rejected" })
        if (ending === "lose") expect(client.lostAnswers.at(-1)?.status).toBe(409)
        const at = ending === "lose" ? null : a.id
        expect(await storedList(1)).toBe(at)
        const then = at === null ? a.id : null
        if (returned) expect((await grace(at, then)).status).toBe(200)

        if (ending !== "refuse") {
          // It may have been saved, and the server would take it again were api#1 at the stay it
          // names.
          expect(client.retry(onward)).toBeNull()
          expect(client.queued()).toEqual([])
          expect(await storedList(1)).toBe(returned ? then : at)
          return
        }
        const retry = client.retry(onward) as PlaceWrite
        expect(retry.from).toEqual([stay(null, 0)])
        await refusedOnce(client)
        expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(null, 0)], toSprint: b.id })
        expect(await storedList(1)).toBe(returned ? null : a.id)
      })
    }
  }

  it("goes from the backlog once someone deleted the sprint the first went to and the server refused it, and the server takes it", async () => {
    const { client, sprint, ok } = await setUp()
    const { sprint: second } = await ok<{ sprint: Sprint }>("/api/sprints", {
      org: "acme",
      board: "default",
      ...FIELDS,
      name: "Sprint 2",
    })
    await client.readPlan("default")
    const place = (toSprint: number) =>
      client.place("default", { key: "acme/api#2", toSprint, target: BOTTOM })
    place(sprint.id)
    const onward = place(second.id)
    expect(shownIn(onward)).toBe(sprint.id)
    await ok("/api/sprints/delete", { org: "acme", sprint: sprint.id, version: sprint.version })

    // The server answers sprint_not_found for a sprint it no longer has before reading anything
    // else. The first was not saved, so the one after it goes from the backlog, where api#2 still
    // is.
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "sprint_not_found" },
    })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({
      from: [stay(null, 0)],
      toSprint: second.id,
    })
    expect(client.queued()).toEqual([])
    expect(await storedList(2)).toBe(second.id)
    await showsServer(client)
  })
})

describe("a placement's Retry after placements of its issue made before it failed", () => {
  for (const grace of [false, true]) {
    it(`sends the request that failed again, from the list the member's saved placement before it left the issue in${grace ? ", which the server refuses once someone moved the issue" : ", which the server takes"}`, async () => {
      const { post, cookies, forgejo, readNow } = await session()
      const a = await addSprint(post, { name: "Sprint A" })
      const b = await addSprint(post, { name: "Sprint B" })
      const c = await addSprint(post, { name: "Sprint C" })
      expect((await post("/api/plan/place", sprintPlacement("api", 2, null))).status).toBe(200)
      const client = orgClient(
        tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
        cookies.ada,
      )
      await client.readPlan("default")
      const put = (toSprint: number | null) =>
        client.place("default", { key: "acme/api#2", toSprint, target: BOTTOM })
      put(a.id)
      expect(shownIn(put(b.id))).toBe(a.id)
      expect(await client.fail()).toMatchObject({ reason: { code: "forgejo_failed" } })
      // api#2 never left the backlog, so the placement on to B goes from there and still shows,
      // and from A, since a gateway may answer Tabulo's 502 after a save, and the member places
      // api#2 on from B while it waits.
      const last = put(c.id)
      expect(shownIn(last)).toBe(b.id)
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      expect(client.sent.at(-1)?.body).toMatchObject({
        from: [stay(null, 0), stay(a.id, 1)],
        toSprint: b.id,
      })
      expect(await client.refuse()).toMatchObject({ reason: { code: "proxy_refusal" } })
      if (grace) {
        const into = sprintPlacement("api", 2, a.id, { from: await readNow("api", 2, b.id) })
        expect((await post("/api/plan/place", into, cookies.grace)).status).toBe(200)
      }

      const retry = client.retry(last) as PlaceWrite
      expect(retry.from).toEqual([stay(b.id, 1)])
      if (grace) await refusedOnce(client)
      else expect(await client.step()).toMatchObject({ status: "fulfilled" })
      expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(b.id, 1)], toSprint: c.id })
      expect(await storedList(2)).toBe(grace ? a.id : c.id)
      if (!grace) await showsServer(client)
    })
  }

  it("goes from the backlog, and from where the one into a sprint Tabulo failed may still put the issue once the placement before it went there, which the server takes from the backlog", async () => {
    const { post, cookies, forgejo } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    const c = await addSprint(post, { name: "Sprint C" })
    expect((await post("/api/plan/place", sprintPlacement("api", 2, null))).status).toBe(200)
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.readPlan("default")
    const put = (toSprint: number | null) =>
      client.place("default", { key: "acme/api#2", toSprint, target: BOTTOM })
    put(a.id)
    expect(shownIn(put(null))).toBe(a.id)
    expect(await client.fail()).toMatchObject({ reason: { code: "forgejo_failed" } })
    const last = put(c.id)
    expect(shownIn(last)).toBeNull()
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({
      from: [stay(null, 0), stay(a.id, 1)],
      toSprint: null,
    })
    expect(await client.refuse()).toMatchObject({ reason: { code: "proxy_refusal" } })

    // Tabulo's 502 may be a gateway's while the worker goes on with the first, which may still
    // land after the second's answer, so the Retry names A too, as the failed request did.
    expect((client.retry(last) as PlaceWrite).from).toEqual([stay(null, 0), stay(a.id, 1)])
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({
      from: [stay(null, 0), stay(a.id, 1)],
      toSprint: c.id,
    })
    expect(await storedList(2)).toBe(c.id)
    await showsServer(client)
  })

  it("offers none once the second was saved and its answer lost after Tabulo's 502 for the first, and leaves someone's move of the issue on", async () => {
    const { post, cookies, forgejo, readNow } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    const b = await addSprint(post, { name: "Sprint B" })
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.readPlan("default")
    const put = (toSprint: number) =>
      client.place("default", { key: "acme/api#1", toSprint, target: BOTTOM })
    put(a.id)
    const last = put(b.id)
    const grace = async (inSprint: number | null, toSprint: number | null) =>
      post(
        "/api/plan/place",
        sprintPlacement("api", 1, toSprint, { from: await readNow("api", 1, inSprint) }),
        cookies.grace,
      )
    expect(await client.fail()).toMatchObject({ reason: { code: "forgejo_failed" } })
    // The second goes from every list the first may have left api#1 in. It may have been saved, so
    // its notice offers no Retry, which the server would refuse once grace moved api#1.
    expect(await client.lose()).toMatchObject({ reason: { code: "UPSTREAM_TIMEOUT" } })
    expect(client.lostAnswers.at(-1)?.status).toBe(200)
    expect(client.sent.at(-1)?.body).toMatchObject({
      from: [stay(null, 0), stay(a.id, 1)],
      toSprint: b.id,
    })
    expect(await storedList(1)).toBe(b.id)
    expect((await grace(b.id, null)).status).toBe(200)

    expect(client.retry(last)).toBeNull()
    expect(client.queued()).toEqual([])
    expect(await storedList(1)).toBeNull()
  })
})

describe("a placement's Retry, which sends the request that failed again", () => {
  it("rests on no write of its neighbour the member made after the placement that failed, and goes when that one fails", async () => {
    const { client } = await setUp()
    const drop = client.place("default", {
      key: "acme/api#4",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#2" },
    })
    expect(await client.refuse()).toMatchObject({ reason: { code: "proxy_refusal" } })
    const failed = client.failedRequests.at(-1)?.body
    // The member moves api#1 to the bottom of the backlog, then chooses Retry of the drop.
    client.place("default", { key: "acme/api#1", toSprint: null, target: BOTTOM })
    expect(client.retry(drop)).not.toBeNull()
    expect(await client.fail()).toMatchObject({ reason: { code: "forgejo_failed" } })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toEqual(failed)
    expect(listsOf(await client.fetchPlan("default"))?.backlog).toEqual([
      "api#1",
      "api#4",
      "api#2",
      "api#3",
    ])
  })

  it("goes on from the list a saved placement before it left the issue in, after the first of three failed, and the server takes it", async () => {
    const { post, cookies, forgejo } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    const b = await addSprint(post, { name: "Sprint B" })
    const c = await addSprint(post, { name: "Sprint C" })
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.readPlan("default")
    const put = (toSprint: number) =>
      client.place("default", { key: "acme/api#1", toSprint, target: BOTTOM })
    const first = put(a.id)
    put(b.id)
    const third = put(c.id)
    expect(await client.fail()).toMatchObject({ reason: { code: "forgejo_failed" } })
    // api#1 never reached A, so the second adds it to B, and the third moves it on from there.
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    const thirdEnded = await client.refuse()
    expect(thirdEnded).toMatchObject({ reason: { code: "proxy_refusal" } })
    expect(client.sent.map(({ body }) => body)).toMatchObject([
      { from: [stay(null, 0), stay(a.id, 1)], toSprint: b.id },
    ])
    expect(client.failedRequests.at(-1)?.body).toMatchObject({
      from: [stay(b.id, 1)],
      toSprint: c.id,
    })
    expect(client.notice(first)).toBeUndefined()
    expect(client.notice(third)).toMatchObject({
      tone: "error",
      title: { before: "Could not move ", issue: { repo: "api", number: 1 }, after: "" },
      detail: "Gateway refused the request.",
      retry: { from: [stay(b.id, 1)], placement: { toSprint: c.id } },
    })

    expect(client.retry(third)).not.toBeNull()
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(b.id, 1)], toSprint: c.id })
    expect(await storedList(1)).toBe(c.id)
    await showsServer(client)
  })

  const middles = {
    back: "back to the backlog",
    on: "on to Sprint B",
    taken: "on to Sprint B, after another member put the issue in Sprint B first",
  } as const
  for (const middle of ["back", "on", "taken"] as const) {
    const taken = middle !== "taken"
    it(`${taken ? "is offered, and taken," : "is not offered, nor taken,"} once the third of three placements failed, the second ${middles[middle]}`, async () => {
      const { post, cookies, forgejo, readNow } = await session()
      const a = await addSprint(post, { name: "Sprint A" })
      const b = await addSprint(post, { name: "Sprint B" })
      const c = await addSprint(post, { name: "Sprint C" })
      expect((await post("/api/plan/place", sprintPlacement("api", 2, null))).status).toBe(200)
      const client = orgClient(
        tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
        cookies.ada,
      )
      await client.readPlan("default")
      const put = (toSprint: number | null) =>
        client.place("default", { key: "acme/api#2", toSprint, target: BOTTOM })
      put(a.id)
      put(middle === "back" ? null : b.id)
      const third = put(c.id)
      if (taken) {
        for (let turn = 0; turn < 2; turn += 1) {
          expect(await client.fail()).toMatchObject({ reason: { code: "forgejo_failed" } })
        }
        expect(await client.refuse()).toMatchObject({ reason: { code: "proxy_refusal" } })
      } else {
        const into = sprintPlacement("api", 2, b.id, { from: await readNow("api", 2, null) })
        expect((await post("/api/plan/place", into, cookies.grace)).status).toBe(200)
        for (let turn = 0; turn < 3; turn += 1) await refusedOnce(client)
      }
      // Neither placement before it was saved, so the third went from the backlog, and from where
      // they may have put the issue after Tabulo's 502, which a gateway may answer after a save.
      const sent = (taken ? client.failedRequests : client.sent).at(-1)?.body
      const named = {
        back: [stay(null, 0), stay(a.id, 1), stay(null, 2)],
        on: [stay(null, 0), stay(a.id, 1), stay(b.id, 1), stay(b.id, 2)],
        taken: [stay(null, 0)],
      }
      expect(sent).toMatchObject({ from: named[middle], toSprint: c.id })
      const retry = client.retry(third)

      // The request sent again is taken exactly when the notice offers Retry.
      expect(retry !== null).toBe(taken)
      expect((await post("/api/plan/place", sent)).status).toBe(taken ? 200 : 409)
      expect(await storedList(2)).toBe(taken ? c.id : b.id)
    })
  }

  const firstEndings = {
    refused: "the server refused the first",
    failAtGateway: "a gateway failed the first before the worker",
    lose: "the first was saved and its answer lost",
  } as const
  for (const firstEnding of ["refused", "failAtGateway", "lose"] as const) {
    it(`offers none once the server refused the last of three placements after ${firstEndings[firstEnding]} and Tabulo's 502 for the second, and leaves another member's move`, async () => {
      const { post, cookies, forgejo, readNow } = await session()
      const sa = (await addSprint(post, { name: "Sprint A" })).id
      const sb = (await addSprint(post, { name: "Sprint B" })).id
      const sc = (await addSprint(post, { name: "Sprint C" })).id
      const sd = (await addSprint(post, { name: "Sprint D" })).id
      const client = orgClient(
        tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
        cookies.ada,
      )
      await client.readPlan("default")
      const put = (toSprint: number) =>
        client.place("default", { key: "acme/api#1", toSprint, target: BOTTOM })
      put(sa)
      put(sb)
      const third = put(sc)
      const grace = async (inSprint: number | null, toSprint: number | null) =>
        post(
          "/api/plan/place",
          sprintPlacement("api", 1, toSprint, { from: await readNow("api", 1, inSprint) }),
          cookies.grace,
        )
      if (firstEnding === "lose") {
        expect(await client.lose()).toMatchObject({ status: "rejected" })
        expect(client.lostAnswers.at(-1)?.status).toBe(200)
        expect((await grace(sa, sd)).status).toBe(200)
      } else {
        expect((await grace(null, sd)).status).toBe(200)
        const first = firstEnding === "refused" ? client.step() : client.failAtGateway()
        expect(await first).toMatchObject({ status: "rejected" })
      }
      expect(await client.fail()).toMatchObject({ reason: { code: "forgejo_failed" } })
      await refusedOnce(client)
      expect((await grace(sd, sa)).status).toBe(200)
      const rows = await planRows()

      // Retry would name where ada's writes may have left api#1, which grace moved it from since,
      // and the server would refuse it again.
      expect(client.retry(third)).toBeNull()
      expect(client.queued()).toEqual([])
      expect(await planRows()).toEqual(rows)
      expect(await storedList(1)).toBe(sa)
    })
  }

  for (const lost of [false, true]) {
    it(`goes from the backlog the member's saved deletion returned the issue to${lost ? ", whose answer was lost," : ""} though the move there failed, and the server takes it`, async () => {
      const { post, cookies, forgejo } = await session()
      const a = await addSprint(post, { name: "Sprint A" })
      const b = await addSprint(post, { name: "Sprint B" })
      expect((await post("/api/plan/place", sprintPlacement("api", 1, a.id))).status).toBe(200)
      const client = orgClient(
        tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
        cookies.ada,
      )
      await client.readPlan("default")
      const put = (toSprint: number | null) =>
        client.place("default", { key: "acme/api#1", toSprint, target: BOTTOM })
      put(null)
      client.changeSprint("default", a.id, "SprintDelete")
      const last = put(b.id)
      expect(shownIn(last)).toBeNull()

      expect(await client.fail()).toMatchObject({ reason: { code: "forgejo_failed" } })
      if (lost) {
        expect(await client.lose()).toMatchObject({ status: "rejected" })
        expect(client.lostAnswers.at(-1)?.status).toBe(200)
      } else {
        expect(await client.step()).toMatchObject({ status: "fulfilled" })
      }
      expect(await client.refuse()).toMatchObject({ reason: { code: "proxy_refusal" } })
      expect(await storedList(1)).toBeNull()

      // A deletion that may have been saved leaves api#1 in A or in the backlog after one more
      // change.
      const retry = client.retry(last) as PlaceWrite
      expect(retry.from).toEqual(lost ? [stay(a.id, 1), stay(null, 2)] : [stay(null, 2)])
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      expect(await storedList(1)).toBe(b.id)
      await showsServer(client)
    })
  }

  for (const ending of ["refuse", "failAtGateway"] as const) {
    it(`${ending === "refuse" ? "offers Retry once the server refused both placements below 500, from the backlog, which the server takes" : "offers no Retry once a gateway said before the worker that both placements failed, and a placement from where the page shows the issue saves"}`, async () => {
      const { post, cookies, forgejo } = await session()
      const a = await addSprint(post, { name: "Sprint A" })
      const b = await addSprint(post, { name: "Sprint B" })
      expect((await post("/api/plan/place", sprintPlacement("api", 2, null))).status).toBe(200)
      const client = orgClient(
        tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
        cookies.ada,
      )
      await client.readPlan("default")
      const put = (toSprint: number) =>
        client.place("default", { key: "acme/api#2", toSprint, target: BOTTOM })
      const first = put(a.id)
      const onward = put(b.id)
      expect(await client[ending]()).toMatchObject({ status: "rejected" })
      expect(await client[ending]()).toMatchObject({ status: "rejected" })
      expect(await storedList(2)).toBeNull()

      const issue = { repo: "api", number: 2 }
      expect(client.notice(first)).toBeUndefined()
      const notice = client.notice(onward)
      if (ending === "refuse") {
        // Neither was saved, so Retry sends the request that failed again: from the backlog, where
        // the first placement left api#2.
        const from = [stay(null, 0)]
        expect(notice).toMatchObject({
          tone: "error",
          title: { before: "Could not move ", issue, after: " to Sprint B" },
          detail: "Its move to Sprint A was not saved: Gateway refused the request.",
          retry: { from, placement: { toSprint: b.id } },
        })
        expect((client.retry(onward) as PlaceWrite).from).toEqual(from)
        expect(await client.step()).toMatchObject({ status: "fulfilled" })
        expect(client.sent.at(-1)?.body).toMatchObject({ from, toSprint: b.id })
        expect(await storedList(2)).toBe(b.id)
        await showsServer(client)
        return
      }
      // The client cannot tell whether the first was saved, so the second named the backlog and A,
      // and so would its Retry.
      expect(notice).toEqual({
        tone: "warning",
        title: { before: "Could not confirm the move of ", issue, after: " to Sprint B" },
        detail: "Bad gateway. Its move to Sprint A may not have been saved. Refreshing the plan…",
      })
      expect(client.retry(onward)).toBeNull()
      expect(client.queued()).toEqual([])
      await showsServer(client)
      const again = put(b.id)
      expect(shownIn(again)).toBeNull()
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      expect(await storedList(2)).toBe(b.id)
    })
  }
})

describe("a placement after the member's placement of its issue whose outcome the client does not know", () => {
  /**
   * ada's plan with api#2 in the backlog and two sprints, A and B, and her placements of api#2 into
   * A and on to B, the second made while the first is on its way, so it names A.
   */
  const onToB = async (number = 2) => {
    const { post, cookies, forgejo, readNow } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    const b = await addSprint(post, { name: "Sprint B" })
    if (number === 2)
      expect((await post("/api/plan/place", sprintPlacement("api", 2, null))).status).toBe(200)
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.readPlan("default")
    const key = `acme/api#${number}`
    const put = (toSprint: number) =>
      client.place("default", { key, toSprint, target: { _tag: "End", end: "bottom" } })
    const first = put(a.id)
    const onward = put(b.id)
    expect(shownIn(onward)).toBe(a.id)
    return { client, post, cookies, readNow, a, b, key, first, onward }
  }

  for (const grace of [false, true]) {
    it(`offers Retry as made once the first's answer was lost after it was saved${grace ? ", which the server refuses once someone moved the issue back" : ", which the server takes"}`, async () => {
      const { client, post, cookies, readNow, a, b, key, first, onward } = await onToB()
      expect(await client.lose()).toMatchObject({ status: "rejected" })
      expect(client.lostAnswers.at(-1)?.status).toBe(200)
      expect(await client.refuse()).toMatchObject({ reason: { code: "proxy_refusal" } })
      // The plan read itself again after the lost answer, and shows api#2 where the server has it.
      expect(listOf(client.views().plans.get("default"), key)).toBe(a.id)
      expect(client.notice(first)).toBeUndefined()
      expect(client.notice(onward)).toEqual({
        tone: "error",
        title: {
          before: "Could not move ",
          issue: { repo: "api", number: 2 },
          after: " to Sprint B",
        },
        detail: "Gateway refused the request. Its move to Sprint A may not have been saved.",
        retry: expect.objectContaining({ from: [stay(null, 0), stay(a.id, 1)] }),
      })
      if (grace) {
        const back = sprintPlacement("api", 2, null, { from: await readNow("api", 2, a.id) })
        expect((await post("/api/plan/place", back, cookies.grace)).status).toBe(200)
      }

      const retry = client.retry(onward) as PlaceWrite
      expect(retry.from).toEqual([stay(null, 0), stay(a.id, 1)])
      if (grace) {
        // grace's move stands: the backlog after two changes of list, which ada's Retry does not
        // name.
        await refusedOnce(client)
        expect(listOf(await client.fetchPlan("default"), key)).toBeNull()
      } else {
        expect(await client.step()).toMatchObject({ status: "fulfilled" })
        expect(client.sent.at(-1)?.body).toMatchObject({
          from: [stay(null, 0), stay(a.id, 1)],
          toSprint: b.id,
        })
        expect(listOf(await client.fetchPlan("default"), key)).toBe(b.id)
        await showsServer(client)
      }
    })
  }

  it("says an add whose answer was lost may not have been saved, and its Retry as made takes the issue on", async () => {
    const { client, a, b, key, first, onward } = await onToB(1)
    expect(await client.lose()).toMatchObject({ status: "rejected" })
    expect(await client.refuse()).toMatchObject({ reason: { code: "proxy_refusal" } })
    expect(listOf(client.views().plans.get("default"), key)).toBe(a.id)
    expect(client.notice(first)).toBeUndefined()
    expect(client.notice(onward)).toEqual({
      tone: "error",
      title: { before: "Could not add ", issue: { repo: "api", number: 1 }, after: " to Sprint B" },
      detail: "Gateway refused the request. It may not have been added to Sprint A.",
      retry: expect.objectContaining({ from: [stay(null, 0), stay(a.id, 1)] }),
    })

    expect((client.retry(onward) as PlaceWrite).from).toEqual([stay(null, 0), stay(a.id, 1)])
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(listOf(await client.fetchPlan("default"), key)).toBe(b.id)
    await showsServer(client)
  })

  it("sends the second from New and from A once a gateway failed the first before the worker, and the server takes it from New", async () => {
    const { client, a, b, key, first, onward } = await onToB(1)
    expect(await client.failAtGateway()).toMatchObject({ status: "rejected" })
    expect(client.failedRequests).toHaveLength(1)
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({
      from: [stay(null, 0), stay(a.id, 1)],
      toSprint: b.id,
    })
    // The second decided where api#1 ends, so the first says nothing.
    expect(client.notice(first)).toBeUndefined()
    expect(client.notice(onward)).toBeUndefined()
    expect(client.queued()).toEqual([])
    expect(listOf(await client.fetchPlan("default"), key)).toBe(b.id)
    await showsServer(client)
  })
})

describe("a drop beside an issue of a repository a settings save took off the board since", () => {
  const otherPlan = {
    alone: " to the only plan the member opened, which no longer lists the issue",
    since: "",
    before: ", though a read of another plan made before the issue went into the sprint lists it",
  } as const
  for (const read of ["since", "alone", "before"] as const) {
    it(`shows in the sprint once a read brings those settings${otherPlan[read]}, and the member's next move goes from there`, async () => {
      const { post, cookies, forgejo } = await session()
      const client = orgClient(
        tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
        cookies.ada,
      )
      const created = await post("/api/boards", {
        org: "acme",
        name: "Delivery",
        repos: ["api", "web"],
      })
      const { board } = (await created.json()) as { board: SavedBoard }
      const a = await addSprint(post, { name: "Sprint A", board: board.id })
      const b = await addSprint(post, { name: "Sprint B", board: board.id })
      if (read === "before") await client.readPlan("default")
      for (const [repo, number] of [
        ["web", 9],
        ["api", 1],
      ] as const) {
        const placed = await post(
          "/api/plan/place",
          sprintPlacement(repo, number, a.id, { board: board.id }),
        )
        expect(placed.status).toBe(200)
      }
      if (read === "since") await client.readPlan("default")
      await client.readPlan(board.id)
      const key = "acme/api#2"
      const listShown = () => listOf(client.views().plans.get(board.id), key)
      client.changeSprint(board.id, b.id, "SprintStart")
      const drop = client.place(board.id, {
        key,
        toSprint: a.id,
        target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/api#1" },
      })
      expect(listShown()).toBe(a.id)
      // grace takes web off Delivery, and the plan reads itself again after the start's lost
      // answer.
      const saved = await post(
        "/api/boards/update",
        {
          org: "acme",
          board: board.id,
          version: board.version,
          name: board.name,
          repos: ["api"],
          columns: [],
          hidden: [],
          dropUnreadable: false,
        },
        cookies.grace,
      )
      expect(saved.status).toBe(200)
      expect(await client.failAtGateway()).toMatchObject({ status: "rejected" })
      expect(client.views().plans.get(board.id)?.board.repos).toEqual(["api"])
      // The server takes web#9 as a neighbour where it is, though the page no longer shows it.
      if (read === "alone") expect(client.views().plans.get("default")).toBeUndefined()
      // The other plan shows web#9 in Sprint A, where the server has it, though its own read,
      // made before, does not.
      if (read === "before")
        expect(listOf(client.views().plans.get("default"), "acme/web#9")).toBe(a.id)
      expect(listShown()).toBe(a.id)

      const onward = client.place(board.id, {
        key,
        toSprint: b.id,
        target: { _tag: "End", end: "bottom" },
      })
      expect(shownIn(onward)).toBe(a.id)
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      expect(client.sent.slice(-2).map(({ body }) => body)).toEqual([
        expect.objectContaining({
          from: [stay(null, 0)],
          toSprint: a.id,
          place: {
            ...drop.placement.target,
            afterRepoId: PLAN_REPO_IDS.web,
            beforeRepoId: PLAN_REPO_IDS.api,
          },
        }),
        expect.objectContaining({ from: [stay(a.id, 1)], toSprint: b.id }),
      ])
      const server = await client.fetchPlan(board.id)
      expect(listOf(server, key)).toBe(b.id)
      expect(listsOf(client.views().plans.get(board.id))).toEqual(listsOf(server))
    })
  }

  /**
   * ada's board Delivery, which reads api and web, with sprints A and B, in an organization whose
   * repositories have the issues `api` and `web` name, and grace's save that takes web off it.
   */
  const delivery = async (api: ReadonlyArray<number>, web: ReadonlyArray<number>) => {
    const { post, cookies, forgejo, readNow } = await session({
      orgs: [
        acme([
          boardRepo("api", {
            issues: api.map((n) => boardIssue("api", n, n === 3 ? { labels: [inProgress] } : {})),
          }),
          boardRepo("web", { issues: web.map((n) => boardIssue("web", n)) }),
        ]),
      ],
    })
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    const created = await post("/api/boards", {
      org: "acme",
      name: "Delivery",
      repos: ["api", "web"],
    })
    const { board } = (await created.json()) as { board: SavedBoard }
    const a = await addSprint(post, { name: "Sprint A", board: board.id })
    const b = await addSprint(post, { name: "Sprint B", board: board.id })
    const placeAs = async (repo: string, number: number, toSprint: number | null) =>
      expect(
        (
          await post(
            "/api/plan/place",
            sprintPlacement(repo, number, toSprint, { board: board.id }),
          )
        ).status,
      ).toBe(200)
    const takeWebOff = async () => {
      const update = {
        org: "acme",
        board: board.id,
        version: board.version,
        name: board.name,
        repos: ["api"],
        columns: [],
        hidden: [],
        dropUnreadable: false,
      }
      expect((await post("/api/boards/update", update, cookies.grace)).status).toBe(200)
    }
    const sprintA = (plan: ShownPlan | undefined) =>
      plan &&
      sprintLists(planLists(plan))
        .find((each) => each.sprint.id === a.id)
        ?.items.map((item) => item.key)
    return { post, cookies, forgejo, readNow, client, board, a, b, placeAs, takeWebOff, sprintA }
  }

  it("shows a drop between two issues of the repository in the sprint, though a read of another plan made before they went into it lists them elsewhere, and the server saves it", async () => {
    const { client, board, a, b, placeAs, takeWebOff, sprintA } = await delivery([1, 2], [9, 10])
    await placeAs("web", 9, null)
    await placeAs("web", 10, null)
    await placeAs("api", 1, null)
    await client.readPlan("default")
    await placeAs("web", 9, a.id)
    await placeAs("web", 10, a.id)
    await client.readPlan(board.id)
    client.changeSprint(board.id, b.id, "SprintStart")
    client.place(board.id, {
      key: "acme/api#1",
      toSprint: a.id,
      target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/web#10" },
    })
    expect(sprintA(client.views().plans.get(board.id))).toEqual([
      "acme/web#9",
      "acme/api#1",
      "acme/web#10",
    ])
    await takeWebOff()
    expect(await client.failAtGateway()).toMatchObject({ status: "rejected" })
    expect(sprintA(client.views().plans.get(board.id))).toEqual(["acme/api#1"])
    // The default plan shows web#9 in Sprint A, where the server has it, though its read, made
    // before, has it in the backlog.
    expect(listOf(client.views().plans.get("default"), "acme/web#9")).toBe(a.id)

    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(listOf(await client.fetchPlan(board.id), "acme/api#1")).toBe(a.id)
  })

  for (const alone of [false, true]) {
    it(`keeps the gap of a drop between two issues of the repository${alone ? " on the only plan the member opened" : ""}, and a drop into it saves`, async () => {
      const { client, board, a, b, placeAs, takeWebOff, sprintA } = await delivery(
        [1, 2, 3, 4],
        [9, 10],
      )
      for (const [repo, number] of [
        ["api", 1],
        ["web", 9],
        ["web", 10],
        ["api", 2],
      ] as const) {
        await placeAs(repo, number, a.id)
      }
      if (!alone) await client.readPlan("default")
      await client.readPlan(board.id)
      client.changeSprint(board.id, b.id, "SprintStart")
      const into = (number: number, afterKey: string, beforeKey: string) =>
        client.place(board.id, {
          key: `acme/api#${number}`,
          toSprint: a.id,
          target: { _tag: "Between", afterKey, beforeKey },
        })
      into(3, "acme/web#9", "acme/web#10")
      await takeWebOff()
      expect(await client.failAtGateway()).toMatchObject({ status: "rejected" })
      // The page shows api#3 where the server will put it, between api#1 and api#2.
      expect(sprintA(client.views().plans.get(board.id))).toEqual([
        "acme/api#1",
        "acme/api#3",
        "acme/api#2",
      ])

      into(4, "acme/api#3", "acme/api#2")
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      const server = await client.fetchPlan(board.id)
      expect(sprintA(server)).toEqual(["acme/api#1", "acme/api#3", "acme/api#4", "acme/api#2"])
      expect(sprintA(client.views().plans.get(board.id))).toEqual(sprintA(server))
    })

    it(`keeps a board drop beside the issue such a drop ranked from going once the server refused that drop${alone ? ", with only its plan cached" : ""}`, async () => {
      const { post, cookies, readNow, client, board, a, b, placeAs, takeWebOff } = await delivery(
        [1, 2, 3],
        [9, 10],
      )
      await placeAs("api", 1, null)
      await placeAs("web", 9, a.id)
      await placeAs("web", 10, a.id)
      expect(
        (
          await post("/api/plan/points", {
            org: "acme",
            repo: "api",
            number: 2,
            repoId: PLAN_REPO_IDS.api,
            points: 3,
          })
        ).status,
      ).toBe(200)
      if (!alone) await client.readPlan("default")
      await client.readPlan(board.id)
      client.changeSprint(board.id, b.id, "SprintStart")
      const drop = client.place(board.id, {
        key: "acme/api#1",
        toSprint: a.id,
        target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/web#10" },
      })
      await takeWebOff()
      expect(await client.failAtGateway()).toMatchObject({ status: "rejected" })
      await client.readBoard(board.id)
      const todo = columnCards(client.views().boards.get(board.id)?.cards ?? [], "todo")
      expect(todo.map((card) => card.key)).toEqual(["acme/api#1", "acme/api#2"])
      const move = client.drop(board.id, {
        key: "acme/api#3",
        toColumn: "todo",
        afterKey: "acme/api#1",
        beforeKey: "acme/api#2",
      })
      expect(move?.rests).toContain(drop)
      // grace takes web#9 out of A on the default board, so the server refuses the drop beside it.
      const out = sprintPlacement("web", 9, null, { from: await readNow("web", 9, a.id) })
      expect((await post("/api/plan/place", out, cookies.grace)).status).toBe(200)

      expect(await client.step()).toMatchObject(NEIGHBOUR_MOVED)
      const sent = client.sent.length
      const settled = await client.step()
      expect(settled.status === "rejected" && settled.reason).toBeInstanceOf(NeighbourNotSaved)
      expect(client.sent).toHaveLength(sent)
      const server = await client.fetchBoard(board.id)
      expect(server.cards.find((card) => card.key === "acme/api#3")?.column).toBe(inProgress.name)
    })
  }

  it("shows a drop beside an issue whose placement it rests on was saved before the only read that listed the issue was replaced", async () => {
    const { client, board, a, b, placeAs, takeWebOff, sprintA } = await delivery([1, 2, 3], [9, 10])
    await placeAs("web", 10, a.id)
    await placeAs("web", 9, null)
    await client.readPlan(board.id)
    client.place(board.id, {
      key: "acme/web#9",
      toSprint: a.id,
      target: { _tag: "End", end: "bottom" },
    })
    client.changeSprint(board.id, b.id, "SprintStart")
    const drop = client.place(board.id, {
      key: "acme/api#3",
      toSprint: a.id,
      target: { _tag: "Between", afterKey: "acme/web#10", beforeKey: "acme/web#9" },
    })
    expect(drop.rests).toHaveLength(1)
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    await takeWebOff()
    expect(await client.failAtGateway()).toMatchObject({ status: "rejected" })
    expect(sprintA(client.views().plans.get(board.id))).toEqual(["acme/api#3"])

    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(sprintA(await client.fetchPlan(board.id))).toEqual(["acme/api#3"])
    expect(listOf(await client.fetchPlan(board.id), "acme/api#3")).toBe(a.id)
  })

  it("shows a drop beside an issue whose placement it does not rest on as that placement's answer left the issue, sends it as made, and saves nothing else", async () => {
    const { client, board, a, b, placeAs, takeWebOff, sprintA } = await delivery([1, 2, 3], [9])
    await placeAs("web", 9, null)
    await placeAs("api", 3, null)
    await client.readPlan(board.id)
    // A placement at an end of an empty sprint keeps its issue's rank, so the drop beside it rests
    // on no write, and keeps web#9 as the read had it: in the backlog. The placement's answer, of a
    // later plan, then puts web#9 in the sprint (`answeredLater`).
    client.place(board.id, {
      key: "acme/web#9",
      toSprint: a.id,
      target: { _tag: "End", end: "bottom" },
    })
    client.changeSprint(board.id, b.id, "SprintStart")
    const drop = client.place(board.id, {
      key: "acme/api#3",
      toSprint: a.id,
      target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: null },
    })
    expect(drop.rests).toEqual([])
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    await takeWebOff()
    expect(await client.failAtGateway()).toMatchObject({ status: "rejected" })
    expect(listOf(client.views().plans.get(board.id), "acme/api#3")).toBe(a.id)
    const rows = await planRows()

    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({
      from: [stay(null, 0)],
      toSprint: a.id,
      place: drop.placement.target,
    })
    const changed = (await planRows()).filter(
      (row) => !rows.some((before) => JSON.stringify(before) === JSON.stringify(row)),
    )
    expect(changed).toEqual([expect.objectContaining({ number: 3, sprint_id: a.id })])
    expect(sprintA(client.views().plans.get(board.id))).toEqual(["acme/api#3"])
  })
})

describe("a drop beside an issue someone closed or deleted since, or whose repository the member can no longer read", () => {
  const leaves = {
    closed: "someone closed it",
    deleted: "someone deleted it",
    unreadable: "the member lost access to its repository",
  } as const
  for (const how of ["closed", "deleted", "unreadable"] as const) {
    it(`shows nowhere once a read leaves the issue out, as ${leaves[how]}, and the member's next move goes from where the page shows the issue`, async () => {
      const { post, cookies, forgejo } = await session()
      const a = await addSprint(post, { name: "Sprint A" })
      const b = await addSprint(post, { name: "Sprint B" })
      const c = await addSprint(post, { name: "Sprint C" })
      for (const [repo, number] of [
        ["api", 1],
        ["web", 9],
      ] as const) {
        expect((await post("/api/plan/place", sprintPlacement(repo, number, null))).status).toBe(
          200,
        )
      }
      expect((await post("/api/plan/place", sprintPlacement("api", 2, a.id))).status).toBe(200)
      const client = orgClient(
        tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
        cookies.ada,
      )
      await client.readPlan("default")
      const key = "acme/api#2"
      client.changeSprint("default", c.id, "SprintStart")
      client.place("default", {
        key,
        toSprint: null,
        target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/web#9" },
      })
      expect(listOf(client.views().plans.get("default"), key)).toBeNull()
      // web#9 leaves, and the plan lists it no more once it reads itself again.
      const web = forgejo.repo("acme", "web")
      if (web === undefined) throw new Error("no web")
      if (how === "closed") {
        Object.assign(forgejo.issue("acme", "web", 9) ?? {}, {
          state: "closed",
          closed_at: "2026-11-06T09:00:00Z",
          updated_at: "2026-11-06T09:00:00Z",
        })
      } else if (how === "deleted") {
        web.issues.splice(
          web.issues.findIndex((issue) => issue.number === 9),
          1,
        )
      } else {
        Object.assign(web, { hiddenFrom: ["ada"] })
      }
      expect(await client.failAtGateway()).toMatchObject({ status: "rejected" })
      const read = client.views().plans.get("default")
      if (how === "unreadable") {
        // The default board, whose settings were never saved, reads every repository ada can read.
        expect(read?.board).toMatchObject({ version: 0, repos: ["api", "secret"] })
      }
      expect(listOf(read, key)).toBe(a.id)

      const onward = client.place("default", {
        key,
        toSprint: b.id,
        target: { _tag: "End", end: "bottom" },
      })
      expect(shownIn(onward)).toBe(a.id)
      await refusedOnce(client, "neighbour_moved")
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(a.id, 1)], toSprint: b.id })
      expect(listOf(await client.fetchPlan("default"), key)).toBe(b.id)
      await showsServer(client)
    })
  }

  for (const kept of ["access", "settings"] as const) {
    it(`${kept === "access" ? "shows nowhere" : "shows"} a drop between two issues of a repository ${kept === "access" ? "the member can no longer read" : "a settings save took off the board"}, though the board's newer read no longer lists them, and the server ${kept === "access" ? "refuses" : "saves"} it`, async () => {
      const { post, cookies, forgejo } = await session({
        orgs: [
          acme([
            boardRepo("api", { issues: [boardIssue("api", 1)] }),
            boardRepo("web", { issues: [boardIssue("web", 9), boardIssue("web", 10)] }),
          ]),
        ],
      })
      const created = await post("/api/boards", {
        org: "acme",
        name: "Delivery",
        repos: ["api", "web"],
      })
      const { board } = (await created.json()) as { board: SavedBoard }
      const a = await addSprint(post, { name: "Sprint A", board: board.id })
      const b = await addSprint(post, { name: "Sprint B", board: board.id })
      for (const [repo, number, sprint] of [
        ["web", 9, a.id],
        ["web", 10, a.id],
        ["api", 1, null],
      ] as const) {
        const placed = sprintPlacement(repo, number, sprint, { board: board.id })
        expect((await post("/api/plan/place", placed)).status).toBe(200)
      }
      const client = orgClient(
        tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
        cookies.ada,
      )
      await client.readPlan(board.id)
      const key = "acme/api#1"
      client.changeSprint(board.id, b.id, "SprintStart")
      client.place(board.id, {
        key,
        toSprint: a.id,
        target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/web#10" },
      })
      expect(listOf(client.views().plans.get(board.id), key)).toBe(a.id)
      if (kept === "access") {
        Object.assign(forgejo.repo("acme", "web") ?? {}, { hiddenFrom: ["ada"] })
      } else {
        const update = {
          org: "acme",
          board: board.id,
          version: board.version,
          name: board.name,
          repos: ["api"],
          columns: [],
          hidden: [],
          dropUnreadable: false,
        }
        expect((await post("/api/boards/update", update, cookies.grace)).status).toBe(200)
      }
      expect(await client.failAtGateway()).toMatchObject({ status: "rejected" })
      const read = client.views().plans.get(board.id)
      // The newer read names api alone either way; only a lost access counts web unreadable.
      expect(read?.board).toMatchObject(
        kept === "access"
          ? { version: board.version, repos: ["api"], unreadableRepos: 1 }
          : { version: board.version + 1, repos: ["api"], unreadableRepos: 0 },
      )
      expect(listOf(read, key)).toBe(kept === "access" ? null : a.id)

      if (kept === "access") await refusedOnce(client, "neighbour_moved")
      else expect(await client.step()).toMatchObject({ status: "fulfilled" })
      const server = await client.fetchPlan(board.id)
      expect(listOf(server, key)).toBe(kept === "access" ? null : a.id)
      expect(listsOf(client.views().plans.get(board.id))).toEqual(listsOf(server))
    })
  }

  it("shows nowhere a drop between two issues of a repository the member can no longer read, though they can read another of the board's since and it counts as many unreadable, and the server refuses it", async () => {
    const { post, cookies, forgejo } = await session({
      orgs: [
        acme([
          boardRepo("api", { issues: [boardIssue("api", 1)] }),
          boardRepo("web", { issues: [boardIssue("web", 9), boardIssue("web", 10)] }),
          boardRepo("secret", { issues: [] }),
        ]),
      ],
    })
    const created = await post("/api/boards", {
      org: "acme",
      name: "Delivery",
      repos: ["api", "web", "secret"],
    })
    const { board } = (await created.json()) as { board: SavedBoard }
    const a = await addSprint(post, { name: "Sprint A", board: board.id })
    for (const [repo, number, sprint] of [
      ["web", 9, a.id],
      ["web", 10, a.id],
      ["api", 1, null],
    ] as const) {
      const placed = sprintPlacement(repo, number, sprint, { board: board.id })
      expect((await post("/api/plan/place", placed)).status).toBe(200)
    }
    const web = forgejo.repo("acme", "web")
    const secret = forgejo.repo("acme", "secret")
    if (web === undefined || secret === undefined) throw new Error("no web or secret")
    Object.assign(secret, { hiddenFrom: ["ada"] })
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.readPlan(board.id)
    const key = "acme/api#1"
    client.changeSprint(board.id, a.id, "SprintStart")
    client.place(board.id, {
      key,
      toSprint: a.id,
      target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/web#10" },
    })
    expect(listOf(client.views().plans.get(board.id), key)).toBe(a.id)
    Object.assign(web, { hiddenFrom: ["ada"] })
    Object.assign(secret, { hiddenFrom: [] })
    expect(await client.failAtGateway()).toMatchObject({ status: "rejected" })
    const read = client.views().plans.get(board.id)
    // The newer read names secret instead of web, and counts one unreadable as the first did.
    expect(read?.board).toMatchObject({
      version: board.version,
      repos: ["api", "secret"],
      unreadableRepos: 1,
    })
    expect(listOf(read, key)).toBeNull()

    await refusedOnce(client, "neighbour_moved")
    const server = await client.fetchPlan(board.id)
    expect(listOf(server, key)).toBeNull()
    expect(listsOf(client.views().plans.get(board.id))).toEqual(listsOf(server))
  })
})

describe("the member's next move of an issue dropped beside an issue the board's read no longer names", () => {
  // ada drops api#2 from Sprint A into the backlog between api#1 and web#9; web leaves the board's
  // reads while the drop waits; then ada moves api#2 on to Sprint B. The first drop is refused once
  // the server cannot read web#9 and saved otherwise, and the move on goes from where the first
  // left api#2, whatever the page showed it in meanwhile.
  const changes = {
    revoke: "ada lost access to web",
    archive: "someone archived web",
    swap: "ada lost access to web and gained access to secret",
    settings: "the board's first settings save took web off",
  } as const
  const cases = [
    { stored: true, otherPlan: false, change: "revoke" },
    { stored: true, otherPlan: true, change: "revoke" },
    { stored: false, otherPlan: false, change: "revoke" },
    { stored: false, otherPlan: true, change: "revoke" },
    { stored: false, otherPlan: false, change: "archive" },
    { stored: true, otherPlan: false, change: "swap" },
    { stored: false, otherPlan: false, change: "settings" },
  ] as const
  for (const { stored, otherPlan, change } of cases) {
    const saved = change === "archive" || change === "settings"
    it(`goes on to Sprint B once ${changes[change]} on ${stored ? "a stored board" : "the default board"}${otherPlan ? ", with another board's older plan cached" : ""}, after the server ${saved ? "saved" : "refused"} the drop`, async () => {
      const { post, cookies, forgejo } = await session()
      const created = await post("/api/boards", {
        org: "acme",
        name: "Delivery",
        repos: ["api", "web", "secret"],
      })
      const { board: delivery } = (await created.json()) as { board: SavedBoard }
      const board = stored ? delivery.id : "default"
      const a = await addSprint(post, { board, name: "Sprint A" })
      const b = await addSprint(post, { board, name: "Sprint B" })
      for (const [repo, number, sprint] of [
        ["api", 2, a.id],
        ["api", 1, null],
        ["web", 9, null],
      ] as const) {
        const placed = sprintPlacement(repo, number, sprint, { board })
        expect((await post("/api/plan/place", placed)).status).toBe(200)
      }
      const web = forgejo.repo("acme", "web")
      const secret = forgejo.repo("acme", "secret")
      if (web === undefined || secret === undefined) throw new Error("no web or secret")
      if (change === "swap") Object.assign(secret, { hiddenFrom: ["ada"] })
      const client = orgClient(
        tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
        cookies.ada,
      )
      if (otherPlan) await client.readPlan(stored ? "default" : delivery.id)
      await client.readPlan(board)
      const key = "acme/api#2"
      client.changeSprint(board, b.id, "SprintStart")
      const first = client.place(board, {
        key,
        toSprint: null,
        target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/web#9" },
      })
      expect(shownIn(first)).toBe(a.id)
      if (change === "archive") Object.assign(web, { archived: true })
      else if (change === "settings") {
        const update = {
          org: "acme",
          board,
          version: 0,
          name: "Board",
          repos: ["api"],
          columns: [],
          hidden: [],
          dropUnreadable: false,
        }
        expect((await post("/api/boards/update", update)).status).toBe(200)
      } else {
        Object.assign(web, { hiddenFrom: ["ada"] })
        if (change === "swap") Object.assign(secret, { hiddenFrom: [] })
      }
      // The start of Sprint B fails at a gateway, so the plans read themselves again.
      expect(await client.failAtGateway()).toMatchObject({ status: "rejected" })
      client.place(board, { key, toSprint: b.id, target: BOTTOM })

      if (saved) expect(await client.step()).toMatchObject({ status: "fulfilled" })
      else await refusedOnce(client, "neighbour_moved")
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      expect(client.sent.at(-1)?.body).toMatchObject({
        from: [saved ? stay(null, 2) : stay(a.id, 1)],
        toSprint: b.id,
      })
      const server = await client.fetchPlan(board)
      expect(listOf(server, key)).toBe(b.id)
      expect(listsOf(client.views().plans.get(board))).toEqual(listsOf(server))
    })
  }

  // ada drops api#1 into Sprint A between web#9 and web#10 on the default board, and web changes
  // while the drop waits.
  const outcomes = {
    none: { change: "nothing changes", saved: true },
    archived: { change: "someone archived web", saved: true },
    // Forgejo answers web's old name with site's issues, the ones the drop showed.
    renamed: { change: "someone renamed web", saved: true },
    hidden: { change: "ada lost access to web", saved: false },
    crowded: { change: "a 21st repository leaves web off the board", saved: true },
  } as const
  for (const how of ["none", "archived", "renamed", "hidden", "crowded"] as const) {
    const { change, saved } = outcomes[how]
    it(`goes on to Sprint B from a drop into a sprint between two issues once ${change}, after the server ${saved ? "saved" : "refused"} the drop`, async () => {
      const org = acme([
        boardRepo("api", { issues: [boardIssue("api", 1)] }),
        boardRepo("web", { issues: [boardIssue("web", 9), boardIssue("web", 10)] }),
        ...Array.from({ length: how === "crowded" ? 18 : 0 }, (_, index) =>
          boardRepo(`filler${index}`, { issues: [] }),
        ),
      ])
      const { post, cookies, forgejo } = await session({ orgs: [org] })
      const a = await addSprint(post, { name: "Sprint A" })
      const b = await addSprint(post, { name: "Sprint B" })
      for (const [repo, number, sprint] of [
        ["web", 9, a.id],
        ["web", 10, a.id],
        ["api", 1, null],
      ] as const) {
        expect((await post("/api/plan/place", sprintPlacement(repo, number, sprint))).status).toBe(
          200,
        )
      }
      const client = orgClient(
        tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
        cookies.ada,
      )
      await client.readPlan("default")
      const key = "acme/api#1"
      client.changeSprint("default", b.id, "SprintStart")
      client.place("default", {
        key,
        toSprint: a.id,
        target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/web#10" },
      })
      const web = forgejo.repo("acme", "web")
      if (web === undefined) throw new Error("no web")
      if (how === "archived") Object.assign(web, { archived: true })
      if (how === "hidden") Object.assign(web, { hiddenFrom: ["ada"] })
      if (how === "renamed") forgejo.renameRepo("acme", "web", "site")
      if (how === "crowded") org.repos.push(boardRepo("newcomer", { issues: [] }))
      expect(await client.failAtGateway()).toMatchObject({ status: "rejected" })
      client.place("default", { key, toSprint: b.id, target: BOTTOM })

      if (saved) expect(await client.step()).toMatchObject({ status: "fulfilled" })
      else await refusedOnce(client, "neighbour_moved")
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      expect(client.sent.at(-1)?.body).toMatchObject({
        from: [saved ? stay(a.id, 1) : stay(null, 0)],
        toSprint: b.id,
      })
      expect(listOf(await client.fetchPlan("default"), key)).toBe(b.id)
      await showsServer(client)
    })
  }
})

describe("the member's next move of an issue dropped beside an issue whose estimate waits", () => {
  for (const otherPlan of [false, true]) {
    it(`goes on to Sprint B once a settings save took the estimated issue's repository off the board${otherPlan ? ", with the default board's older plan cached" : ""}, and all three save`, async () => {
      const { post, cookies, forgejo } = await session()
      const created = await post("/api/boards", {
        org: "acme",
        name: "Delivery",
        repos: ["api", "web"],
      })
      const { board } = (await created.json()) as { board: SavedBoard }
      const a = await addSprint(post, { board: board.id, name: "Sprint A" })
      const b = await addSprint(post, { board: board.id, name: "Sprint B" })
      const client = orgClient(
        tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
        cookies.ada,
      )
      // The default board's plan reads web#9 as New.
      if (otherPlan) await client.readPlan("default")
      for (const [repo, number] of [
        ["web", 9],
        ["api", 1],
      ] as const) {
        const placed = sprintPlacement(repo, number, a.id, { board: board.id })
        expect((await post("/api/plan/place", placed)).status).toBe(200)
      }
      await client.readPlan(board.id)
      const key = "acme/api#2"
      client.changeSprint(board.id, b.id, "SprintStart")
      client.estimate(board.id, "acme/web#9", 5)
      client.place(board.id, {
        key,
        toSprint: a.id,
        target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/api#1" },
      })
      const update = {
        org: "acme",
        board: board.id,
        version: board.version,
        name: board.name,
        repos: ["api"],
        columns: [],
        hidden: [],
        dropUnreadable: false,
      }
      expect((await post("/api/boards/update", update, cookies.grace)).status).toBe(200)
      expect(await client.failAtGateway()).toMatchObject({ status: "rejected" })
      client.place(board.id, { key, toSprint: b.id, target: BOTTOM })

      for (let turn = 0; turn < 3; turn += 1) {
        expect(await client.step()).toMatchObject({ status: "fulfilled" })
      }
      expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(a.id, 1)], toSprint: b.id })
      const server = await client.fetchPlan(board.id)
      expect(listOf(server, key)).toBe(b.id)
      expect(listsOf(client.views().plans.get(board.id))).toEqual(listsOf(server))
    })
  }
})

describe("a placement after the member's deletion of its issue's sprint ended", () => {
  /**
   * api#2 in Sprint A. ada deletes A, then moves api#2 on to B from the backlog the deletion shows
   * it in, then on to C from B. The deletion ends as `deleted` answers; Tabulo then says the move
   * to B was not saved, which a gateway may answer after a save, so the move on to C names B as
   * well, and grace moves api#2 out of A, if A is still there, into the backlog.
   */
  const deletedFirst = async (
    deleted: (path: string) => Response | undefined,
    graceDeletes = false,
  ) => {
    const { post, cookies, forgejo, readNow } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    const b = await addSprint(post, { name: "Sprint B" })
    const c = await addSprint(post, { name: "Sprint C" })
    expect((await post("/api/plan/place", sprintPlacement("api", 2, a.id))).status).toBe(200)
    const worker = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    const client = orgClient(async (path, init) => deleted(path) ?? worker(path, init), cookies.ada)
    await client.readPlan("default")
    client.changeSprint("default", a.id, "SprintDelete")
    const put = (toSprint: number) =>
      client.place("default", { key: "acme/api#2", toSprint, target: BOTTOM })
    expect([shownIn(put(b.id)), shownIn(put(c.id))]).toEqual([null, b.id])
    if (graceDeletes) {
      const gone = { org: "acme", sprint: a.id, version: a.version }
      expect((await post("/api/sprints/delete", gone, cookies.grace)).status).toBe(200)
    }
    const deletion = await client.step()
    expect(await client.fail()).toMatchObject({ reason: { code: "forgejo_failed" } })
    if (!graceDeletes) {
      const out = sprintPlacement("api", 2, null, { from: await readNow("api", 2, a.id) })
      expect((await post("/api/plan/place", out, cookies.grace)).status).toBe(200)
    }
    return { client, deletion, a: a.id, b: b.id, c: c.id }
  }

  for (const code of ["sprint_not_found", "UPSTREAM_TIMEOUT"]) {
    it(`goes from A and the backlog once a gateway failed the deletion before the worker with ${code}, and the server takes it from where someone's move left the issue, as the deletion may have`, async () => {
      const { client, deletion, a, b, c } = await deletedFirst((path) =>
        path === "/api/sprints/delete"
          ? Response.json({ error: "Bad gateway", code }, { status: 502 })
          : undefined,
      )
      expect(deletion).toMatchObject({ status: "rejected", reason: { status: 502, code } })
      // grace's one move of api#2 to the backlog left it where the deletion would have, at the same
      // count of list changes, so the server cannot tell them apart.
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      expect(client.sent.at(-1)?.body).toMatchObject({
        from: [stay(a, 1), stay(null, 2), stay(b, 2), stay(b, 3)],
        toSprint: c,
      })
      expect(await storedList(2)).toBe(c)
    })
  }

  it("is refused once the worker answered that someone deleted the sprint first, since that deletion, not the member's, returned the issue", async () => {
    const { client, deletion, a, b, c } = await deletedFirst(() => undefined, true)
    expect(deletion).toMatchObject({
      status: "rejected",
      reason: { status: 404, code: "sprint_not_found" },
    })
    await refusedOnce(client)
    expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(a, 1), stay(b, 2)], toSprint: c })
    expect(await storedList(2)).toBeNull()
  })
})

describe("a placement made after the member's deletion of its sprint", () => {
  it("is sent from the sprint and saved once someone renamed the sprint and the deletion was refused", async () => {
    const { client, sprint, ok } = await setUp()
    await ok("/api/plan/place", sprintPlacement("api", 1, sprint.id, { repoId: API }))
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
    // The refused deletion left api#1 in the sprint, where the member's read had it.
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(sprint.id, 1)], toSprint: null })
    expect(client.retry(place)).toBeNull()
    expect(listOf(client.views().plans.get("default"), "acme/api#1")).toBeNull()
    expect(listOf(await client.fetchPlan("default"), "acme/api#1")).toBeNull()
    await showsServer(client)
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

  it("offers no Retry into a sprint the member's deletion on its way removes", async () => {
    const { client, sprint } = await setUp()
    const into = client.place("default", {
      key: "acme/api#2",
      toSprint: sprint.id,
      target: { _tag: "End", end: "bottom" },
    })
    expect(await client.fail()).toMatchObject({ reason: { code: "forgejo_failed" } })
    client.changeSprint("default", sprint.id, "SprintDelete")

    expect(client.retry(into)).toBeNull()
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.queued()).toEqual([])
    expect(listOf(await client.fetchPlan("default"), "acme/api#2")).toBeNull()
  })
})

describe("a drop beside an issue whose placement on its way was not saved, or whose answer was lost", () => {
  for (const how of ["lose", "fail", "failAtGateway"] as const) {
    // The second placement goes to the end of the sprint, which the first decides: the server
    // finds it when the second comes, so after the first one's failure api#3 may not be directly
    // below api#1, and the drop is not sent.
    it(`is not sent between two issues placed into an empty sprint after the first one's ${how}`, async () => {
      const { client, sprint } = await setUp()
      const into = (number: number) =>
        client.place("default", {
          key: `acme/api#${number}`,
          toSprint: sprint.id,
          target: { _tag: "End", end: "bottom" },
        })
      const first = into(1)
      const second = into(3)
      const drop = client.place("default", {
        key: "acme/api#2",
        toSprint: sprint.id,
        target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#3" },
      })

      expect(await client[how]()).toMatchObject({ status: "rejected" })
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      const sent = client.sent.length
      const settled = await client.step()
      expect(settled).toMatchObject({
        status: "rejected",
        reason: { neighbour: first, outcome: "unconfirmed", end: second },
      })
      expect(settled.status === "rejected" && settled.reason).toBeInstanceOf(NeighbourNotSaved)
      expect(client.sent).toHaveLength(sent)
      expect(client.notice(drop)?.detail).toBe(
        "It was placed next to api#3, whose place at the end of its list depended on the move of api#1, which could not be confirmed.",
      )
      expect(client.retry(drop)).toBeNull()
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
  it("says not saved only for a refusal below 500, never for Tabulo's own errors of 500 and above", () => {
    const answers = [
      [new Unauthenticated(), "unknown"],
      [new RequestFailed("Forgejo did not answer", 502, "forgejo_failed"), "unknown"],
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
      madeSprint("acme", "default", fields, []),
      fields.name,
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

describe("a placement after the member's placement of its issue was saved, made from a read newer than that one's", () => {
  /**
   * ada moves api#2 from the backlog into Sprint A on the Delivery board's plan. The server saves
   * it and holds its answer back. Meanwhile `between` runs, with grace's moves of api#2 at hand,
   * and then ada opens the default board's plan, which she had not loaded: its first read waits
   * until the first answer arrives, as no read goes while a write's request is on its way, then
   * lands, and she moves api#2 on to Sprint C from the list it shows.
   */
  const heldSave = async (
    between: (
      sprints: { readonly a: number; readonly b: number },
      move: (inSprint: number | null, toSprint: number | null) => Promise<void>,
    ) => Promise<void> = async () => {},
  ) => {
    const { post, cookies, forgejo, readNow } = await session()
    const created = await post("/api/boards", { org: "acme", name: "Delivery", repos: ["api"] })
    const delivery = ((await created.json()) as { board: SavedBoard }).board.id
    const a = await addSprint(post, { name: "Sprint A", board: delivery })
    const b = await addSprint(post, { name: "Sprint B" })
    const c = await addSprint(post, { name: "Sprint C" })
    expect((await post("/api/plan/place", sprintPlacement("api", 2, null))).status).toBe(200)
    const worker = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    let held = () => {}
    const saved = new Promise<void>((resolve) => {
      held = resolve
    })
    let deliver = () => {}
    const delivered = new Promise<void>((resolve) => {
      deliver = resolve
    })
    let holding = true
    const client = orgClient(async (path, init) => {
      const response = await worker(path, init)
      if (holding && path === "/api/plan/place") {
        holding = false
        held()
        await delivered
      }
      return response
    }, cookies.ada)
    const move = async (inSprint: number | null, toSprint: number | null) => {
      const placement = sprintPlacement("api", 2, toSprint, {
        from: await readNow("api", 2, inSprint),
      })
      expect((await post("/api/plan/place", placement, cookies.grace)).status).toBe(200)
    }
    await client.readPlan(delivery)
    const key = "acme/api#2"
    client.place(delivery, { key, toSprint: a.id, target: BOTTOM })
    const first = client.step()
    await saved
    const view = { kind: "plan", board: "default" } as const
    try {
      await between({ a: a.id, b: b.id }, move)
      await client.open(view)
      expect(client.reading()).toEqual([])
    } finally {
      deliver()
    }
    expect(await first).toMatchObject({ status: "fulfilled" })
    await client.landAll()
    const onward = client.place("default", { key, toSprint: c.id, target: BOTTOM })
    return { client, move, a: a.id, b: b.id, c: c.id, key, onward }
  }

  it("goes from the list that read shows, where someone moved the issue after it was saved, and the server takes it", async () => {
    const { client, b, c, key, onward } = await heldSave((sprints, move) =>
      move(sprints.a, sprints.b),
    )
    // The read counts two changes of list, more than the saved one's answer, so it is newer.
    expect([shownIn(onward), onward.from]).toEqual([b, [stay(b, 2)]])
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(b, 2)], toSprint: c })
    expect(await storedList(2)).toBe(c)
    expect(listOf(await client.fetchPlan("default"), key)).toBe(c)
  })

  it("is refused once someone returned the issue to the list the saved one put it in, and their return stays", async () => {
    const { client, move, a, b } = await heldSave((sprints, grace) => grace(sprints.a, sprints.b))
    // grace moves api#2 back into Sprint A after ada made her move on from Sprint B.
    await move(b, a)
    await refusedOnce(client)
    expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(b, 2)] })
    expect(await storedList(2)).toBe(a)
  })

  it("goes on from the list the saved one put the issue in when that read shows it there", async () => {
    const { client, a, c, onward } = await heldSave()
    expect(onward.from).toEqual([stay(a, 1)])
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(a, 1)], toSprint: c })
    expect(await storedList(2)).toBe(c)
  })

  it("goes on from the list the saved one put the issue in when that read, made before it was saved, shows the issue where that one took it from", async () => {
    const { post, forgejo, cookies } = await session()
    const created = await post("/api/boards", { org: "acme", name: "Delivery", repos: ["api"] })
    const delivery = ((await created.json()) as { board: SavedBoard }).board.id
    const a = await addSprint(post, { name: "Sprint A", board: delivery })
    const c = await addSprint(post, { name: "Sprint C" })
    expect((await post("/api/plan/place", sprintPlacement("api", 2, null))).status).toBe(200)
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.readPlan(delivery)
    const key = "acme/api#2"
    client.place(delivery, { key, toSprint: a.id, target: BOTTOM })
    const view = { kind: "plan", board: "default" } as const
    await client.open(view)
    await client.land(view)
    const onward = client.place("default", { key, toSprint: c.id, target: BOTTOM })
    expect([onward.from, shownIn(onward)]).toEqual([[stay(null, 0)], a.id])
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(a.id, 1)], toSprint: c.id })
    expect(await storedList(2)).toBe(c.id)
  })
})

describe("a placement after the member's writes before it whose end the client cannot tell", () => {
  for (const lost of [false, true]) {
    it(`${lost ? "is saved from where the move the page could not show, whose answer was lost, may have left the issue" : "says nothing once the move the page could not show was saved"}, when the member moved the issue on`, async () => {
      const { post, cookies, forgejo } = await session()
      const a = await addSprint(post, { name: "Sprint A" })
      const b = await addSprint(post, { name: "Sprint B" })
      for (const [repo, number, to] of [
        ["api", 2, a.id],
        ["api", 1, null],
        ["web", 9, null],
      ] as const) {
        expect((await post("/api/plan/place", sprintPlacement(repo, number, to))).status).toBe(200)
      }
      const client = orgClient(
        tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
        cookies.ada,
      )
      await client.readPlan("default")
      const key = "acme/api#2"
      client.changeSprint("default", b.id, "SprintStart")
      const drop = client.place("default", {
        key,
        toSprint: null,
        target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/web#9" },
      })
      // web is archived, and the read after the start, which a gateway failed, leaves web#9 out,
      // so the page no longer shows the drop beside it, and shows api#2 in Sprint A.
      Object.assign(forgejo.repo("acme", "web") ?? {}, { archived: true })
      await client.failAtGateway()
      const onward = client.place("default", { key, toSprint: b.id, target: BOTTOM })
      expect(shownIn(onward)).toBe(a.id)

      expect(await client[lost ? "lose" : "step"]()).toMatchObject({
        status: lost ? "rejected" : "fulfilled",
      })
      expect(client.notice(drop)).toBeUndefined()
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      // A lost answer may have left api#2 in A or in the backlog after one more change of list.
      expect(client.sent.at(-1)?.body).toMatchObject({
        from: lost ? [stay(a.id, 1), stay(null, 2)] : [stay(null, 2)],
        toSprint: b.id,
      })
      expect(client.notice(onward)).toBeUndefined()
      expect(await storedList(2)).toBe(b.id)
      await showsServer(client)
    })
  }

  /**
   * api#1 in Sprint X. ada moves it into Sprint A, deletes A, and moves it on to C from the backlog
   * the deletion shows it in. The move and the deletion end as `endings` say; the client knows how
   * a write ended only once it was saved or refused below 500, here by a gateway.
   */
  const ENDINGS = {
    saved: "step",
    notSaved: "refuse",
    lostSaved: "lose",
    gatewayNotSaved: "failAtGateway",
  } as const
  type Ending = keyof typeof ENDINGS
  type Sprints = { readonly x: number; readonly a: number }
  /**
   * The stays the move on to C names, by how the move to A and the deletion ended: a move saved
   * puts api#1 in A after two changes of list, one not saved leaves it in X, and one whose end the
   * client cannot tell does either; a saved deletion answers where it returned it, from A to the
   * backlog after three, and names nothing when it was not in A, which the client cannot tell from
   * an issue it returned without naming it, so a deletion that names nothing, and one whose end the
   * client cannot tell, may have returned it.
   */
  const NAMED: Record<`${Ending} ${Ending}`, (sprints: Sprints) => ReadonlyArray<InList>> = {
    "saved saved": () => [stay(null, 3)],
    "saved notSaved": ({ a }) => [stay(a, 2)],
    "saved lostSaved": ({ a }) => [stay(a, 2), stay(null, 3)],
    "saved gatewayNotSaved": ({ a }) => [stay(a, 2), stay(null, 3)],
    "notSaved saved": ({ x }) => [stay(x, 1)],
    "notSaved notSaved": ({ x }) => [stay(x, 1)],
    "notSaved lostSaved": ({ x }) => [stay(x, 1)],
    "notSaved gatewayNotSaved": ({ x }) => [stay(x, 1)],
    "lostSaved saved": () => [stay(null, 3)],
    "lostSaved notSaved": ({ x, a }) => [stay(x, 1), stay(a, 2)],
    "lostSaved lostSaved": ({ x, a }) => [stay(x, 1), stay(a, 2), stay(null, 3)],
    "lostSaved gatewayNotSaved": ({ x, a }) => [stay(x, 1), stay(a, 2), stay(null, 3)],
    "gatewayNotSaved saved": ({ x, a }) => [stay(x, 1), stay(a, 2), stay(null, 3)],
    "gatewayNotSaved notSaved": ({ x, a }) => [stay(x, 1), stay(a, 2)],
    "gatewayNotSaved lostSaved": ({ x, a }) => [stay(x, 1), stay(a, 2), stay(null, 3)],
    "gatewayNotSaved gatewayNotSaved": ({ x, a }) => [stay(x, 1), stay(a, 2), stay(null, 3)],
  }
  for (const moved of Object.keys(ENDINGS) as Array<Ending>) {
    for (const deleted of Object.keys(ENDINGS) as Array<Ending>) {
      it(`names every list the member's writes may have left the issue in, and is saved, once the move into the sprint ended ${moved} and its deletion ${deleted}`, async () => {
        const { post, cookies, forgejo } = await session()
        const x = await addSprint(post, { name: "Sprint X" })
        const a = await addSprint(post, { name: "Sprint A" })
        const c = await addSprint(post, { name: "Sprint C" })
        expect((await post("/api/plan/place", sprintPlacement("api", 1, x.id))).status).toBe(200)
        const client = orgClient(
          tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
          cookies.ada,
        )
        await client.readPlan("default")
        const key = "acme/api#1"
        client.place("default", { key, toSprint: a.id, target: BOTTOM })
        client.changeSprint("default", a.id, "SprintDelete")
        const onward = client.place("default", { key, toSprint: c.id, target: BOTTOM })
        expect(shownIn(onward)).toBeNull()
        await client[ENDINGS[moved]]()
        await client[ENDINGS[deleted]]()
        expect(await client.step()).toMatchObject({ status: "fulfilled" })
        expect(client.sent.at(-1)?.body).toMatchObject({
          from: NAMED[`${moved} ${deleted}`]({ x: x.id, a: a.id }),
          toSprint: c.id,
        })
        expect(client.notice(onward)).toBeUndefined()
        expect(await storedList(1)).toBe(c.id)
        await client.readPlan("default")
        await showsServer(client)
      })
    }
  }

  it("is saved once a gateway failed a move before the worker and refused the one after it", async () => {
    const { post, cookies, forgejo } = await session()
    const x = await addSprint(post, { name: "Sprint X" })
    const a = await addSprint(post, { name: "Sprint A" })
    const b = await addSprint(post, { name: "Sprint B" })
    const c = await addSprint(post, { name: "Sprint C" })
    expect((await post("/api/plan/place", sprintPlacement("api", 1, x.id))).status).toBe(200)
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.readPlan("default")
    const put = (toSprint: number) =>
      client.place("default", { key: "acme/api#1", toSprint, target: BOTTOM })
    put(a.id)
    put(b.id)
    const last = put(c.id)
    await client.failAtGateway()
    expect(await client.refuse()).toMatchObject({ reason: { status: 403 } })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({
      from: [stay(x.id, 1), stay(a.id, 2)],
      toSprint: c.id,
    })
    expect(client.notice(last)).toBeUndefined()
    expect(await storedList(1)).toBe(c.id)
  })
})

describe("a placement after the member's placement whose end the client cannot tell and one a gateway refused", () => {
  for (const how of ["lose", "failAtGateway"] as const) {
    it(`goes from the lists the one not saved was sent from, which the server takes once the first was ${how === "lose" ? "saved" : "not"}`, async () => {
      const { post, cookies, forgejo } = await session()
      const x = await addSprint(post, { name: "Sprint X" })
      const a = await addSprint(post, { name: "Sprint A" })
      const b = await addSprint(post, { name: "Sprint B" })
      const c = await addSprint(post, { name: "Sprint C" })
      expect((await post("/api/plan/place", sprintPlacement("api", 1, x.id))).status).toBe(200)
      const client = orgClient(
        tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
        cookies.ada,
      )
      await client.readPlan("default")
      const put = (toSprint: number) =>
        client.place("default", { key: "acme/api#1", toSprint, target: BOTTOM })
      put(a.id)
      put(b.id)
      const last = put(c.id)
      // The page shows api#1 in B, where nothing of the member's put it once a gateway refused
      // the move to B.
      expect(shownIn(last)).toBe(b.id)
      expect(await client[how]()).toMatchObject({ status: "rejected" })
      expect(await client.refuse()).toMatchObject({ reason: { status: 403 } })
      // The first may have moved api#1 from X to A.
      const named = [stay(x.id, 1), stay(a.id, 2)]
      expect(client.failedRequests.at(-1)?.body).toMatchObject({ from: named, toSprint: b.id })
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      expect(await storedList(1)).toBe(c.id)
      expect(client.sent.at(-1)?.body).toMatchObject({ from: named, toSprint: c.id })
    })
  }
})

describe("an issue whose repository took the name of one renamed away", () => {
  it("is not placed in the stead of the issue a queued placement was made of, which says so and offers no Retry", async () => {
    const org = planOrg()
    org.repos.push(boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }))
    const { post, forgejo, cookies } = await session({ orgs: [org] })
    const a = await addSprint(post, { name: "Sprint A" })
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    // Grace puts web#9 (the original) and next#9 in the backlog.
    for (const name of ["web", "next"]) {
      const placement = sprintPlacement(name, 9, null, {
        repoId: forgejo.issue("acme", name, 9)?.repository.id,
      })
      expect((await post("/api/plan/place", placement, cookies.grace)).status).toBe(200)
    }
    const page = await client.readPlan("default")
    const original = page.items.find((item) => item.repo === "web" && item.number === 9)
    const replacement = page.items.find((item) => item.repo === "next" && item.number === 9)
    await client.open({ kind: "plan", board: "default" })
    await client.landAll()
    // Ada moves the original to Sprint A; before it goes, next takes web's name.
    const write = client.place("default", { key: "acme/web#9", toSprint: a.id, target: BOTTOM })
    forgejo.renameRepo("acme", "web", "legacy")
    forgejo.renameRepo("acme", "next", "web")

    const result = await client.step()

    expect(result).toMatchObject({ status: "rejected", reason: { code: "issue_replaced" } })
    expect(client.sent.at(-1)?.body).toMatchObject({ repo: "web", repoId: original?.repoId })
    // The plan the page shows reads itself again, as its notice says.
    expect(client.reading()).toEqual([{ kind: "plan", board: "default" }])
    const fresh = await client.fetchPlan("default")
    expect(fresh.items.find((item) => item.key === "acme/web#9")?.plan).toEqual(replacement?.plan)
    expect(fresh.items.find((item) => item.key === "acme/legacy#9")?.plan).toEqual(original?.plan)
    expect(client.notice(write)).toEqual({
      tone: "warning",
      title: { before: "Could not move ", issue: { repo: "web", number: 9 }, after: "" },
      detail:
        "acme/web#9 is now another issue: its repository was renamed or replaced meanwhile. Nothing changed. Refreshing the plan…",
    })
  })

  it("places the issue that took the name from its own list, whatever the member's queued placement of the one renamed away left", async () => {
    const org = planOrg()
    org.repos.push(boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }))
    const { post, forgejo, cookies } = await session({ orgs: [org] })
    const side = await post("/api/boards", { org: "acme", name: "Side", repos: ["web"] })
    const sideId = ((await side.json()) as { board: SavedBoard }).board.id
    const a = await addSprint(post, { name: "Sprint A" })
    const b = await addSprint(post, { name: "Sprint B", board: sideId })
    const worker = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    const saved = deferred()
    const release = deferred()
    let holding = true
    let answerHeld = false
    // The server saves the first placement, and its answer waits; no read of a plan goes meanwhile.
    const client = orgClient(async (path, init) => {
      if (path.startsWith("/api/plan?")) expect(answerHeld).toBe(false)
      const answer = await worker(path, init)
      if (holding && path === "/api/plan/place") {
        holding = false
        answerHeld = true
        saved.resolve()
        await release.promise
        answerHeld = false
      }
      return answer
    }, cookies.ada)
    await client.readPlan("default")
    client.place("default", { key: "acme/web#9", toSprint: a.id, target: BOTTOM })
    const first = client.step()
    await saved.promise
    // Meanwhile next takes web's name, and Ada opens the side board's plan, which shows it New: its
    // read waits until the first answer arrives, as no read goes while a write's request is on its
    // way.
    forgejo.renameRepo("acme", "web", "legacy")
    forgejo.renameRepo("acme", "next", "web")
    const reading = client.readPlan(sideId)
    release.resolve()
    expect(await first).toMatchObject({ status: "fulfilled" })
    const newer = await reading
    const replacement = newer.items.find((item) => item.key === "acme/web#9")
    expect(replacement).toMatchObject({ title: "Replacement", plan: null })
    client.place(sideId, { key: "acme/web#9", toSprint: b.id, target: BOTTOM })

    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({
      repoId: replacement?.repoId,
      from: [stay(null, 0)],
      toSprint: b.id,
    })
    const placed = (await client.fetchPlan(sideId)).items.find((item) => item.key === "acme/web#9")
    expect(placed?.plan).toMatchObject({ sprint: b.id, listChanges: 1 })
  })

  it("shows no plan of the issue that had the name, and the member's placement of it goes from New", async () => {
    const org = planOrg()
    org.repos.push(boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }))
    const { post, forgejo, cookies } = await session({ orgs: [org] })
    const a = await addSprint(post, { name: "Sprint A" })
    const c = await addSprint(post, { name: "Sprint C" })
    expect((await post("/api/plan/place", sprintPlacement("web", 9, a.id))).status).toBe(200)
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    // The board's read has the first web#9 in Sprint A; the plan's, made later, has the new one.
    await client.readBoard("default")
    forgejo.renameRepo("acme", "web", "legacy")
    forgejo.renameRepo("acme", "next", "web")
    const latest = await client.readPlan("default")
    expect(latest.items.find((item) => item.key === "acme/web#9")?.plan).toBeNull()

    const shown = client
      .views()
      .plans.get("default")
      ?.items.find((item) => item.key === "acme/web#9")
    expect(shown).toMatchObject({ title: "Replacement", plan: null })
    client.place("default", { key: "acme/web#9", toSprint: c.id, target: BOTTOM })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(null, 0)], toSprint: c.id })
  })
})

describe("a placement of an issue picked up before another issue took its name", () => {
  /**
   * Grace's backlog with web#9 and next#9, two issues of the same title in two repositories, after
   * `before`, and Ada's client; `rename` gives web's name to next, and web another.
   */
  const twoNines = async (before: ReadonlyArray<string> = []) => {
    const org = planOrg()
    org.repos.push(boardRepo("next", { issues: [boardIssue("next", 9, { title: "Dark mode" })] }))
    const { post, forgejo, cookies } = await session({ orgs: [org] })
    const a = await addSprint(post, { name: "Sprint A" })
    for (const key of [...before, "web#9", "next#9"]) {
      const [name = "", number] = key.split("#")
      const repoId = forgejo.issue("acme", name, Number(number))?.repository.id
      const placement = sprintPlacement(name, Number(number), null, { repoId })
      expect((await post("/api/plan/place", placement, cookies.grace)).status).toBe(200)
    }
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    const idOf = (name: string) => forgejo.issue("acme", name, 9)?.repository.id
    const ids = { web: idOf("web"), next: idOf("next") }
    const rename = () => {
      forgejo.renameRepo("acme", "web", "legacy")
      forgejo.renameRepo("acme", "next", "web")
    }
    return { post, cookies, forgejo, client, a, ids, rename }
  }

  it("places nothing when a read during the drag gives the name to another issue, and says so", async () => {
    const { client, a, ids, rename } = await twoNines()
    const view = { kind: "plan", board: "default" } as const
    await client.open(view)
    await client.land(view)
    const shown = () => client.views().plans.get("default")
    // Another issue's estimate is on its way as Ada picks up web#9.
    client.estimate("default", "acme/api#1", 3)
    const picked = shown()?.items.find((item) => item.key === "acme/web#9")
    if (picked === undefined || !isAnswered(picked)) throw new Error("the plan lists no web#9")
    // The drag stops the plan's read; the estimate's end reads it again, which lands mid-drag.
    await client.queryClient.cancelQueries({ queryKey: planQueryKey("acme", "default") })
    rename()
    expect((await client.step()).status).toBe("fulfilled")
    await client.land(view)
    expect(shown()?.items.find((item) => item.key === "acme/web#9")?.repoId).toBe(ids.next)
    const before = await client.fetchPlan("default")
    const sent = client.sent.length

    // Ada drops the row she picked up into the empty Sprint A.
    const placement = { key: "acme/web#9", toSprint: a.id, target: BOTTOM }
    const plan = shown()
    expect(plan === undefined ? "no plan" : pickedAs(plan, picked)).toBeUndefined()
    expect(() => client.place("default", placement, picked)).toThrow("does not fit")

    expect(client.sent.length).toBe(sent)
    expect(placesOf(await client.fetchPlan("default"))).toEqual(placesOf(before))
    client.close(view)
  })

  it.each([
    ["the backlog's top", null],
    ["a sprint", "sprint"],
  ] as const)(
    "takes back the Retry of a refused placement to %s once the member places the issue again under its new name, so a rename back sends nothing",
    async (_, into) => {
      const { forgejo, client, a, ids } = await twoNines(["api#1"])
      await client.readPlan("default")
      const toSprint = into === null ? null : a.id
      const first = client.place("default", {
        key: "acme/web#9",
        toSprint,
        target: { _tag: "End", end: "top" },
      })
      expect((await client.refuse()).status).toBe("rejected")
      expect(client.notice(first)?.retry).toBeDefined()
      // web is renamed; Ada reads the new name and moves the same issue to the backlog's bottom.
      forgejo.renameRepo("acme", "web", "legacy")
      await client.readPlan("default")
      const again = client.place("default", {
        key: "acme/legacy#9",
        toSprint: null,
        target: BOTTOM,
      })
      expect(again.shown.repoId).toBe(first.shown.repoId)
      expect((await client.step()).status).toBe("fulfilled")
      const order = async () =>
        planLists(await client.fetchPlan("default")).backlog.map((item) => item.repoId)
      const saved = await order()
      expect(saved).toEqual([PLAN_REPO_IDS.api, ids.next, ids.web])

      expect(client.notice(first)).toBeUndefined()
      // Once the old name is back, the first placement's request would go through.
      forgejo.renameRepo("acme", "legacy", "web")
      const sent = client.sent.length
      expect(client.retry(first)).toBeNull()
      expect(client.sent.length).toBe(sent)
      expect(await order()).toEqual(saved)
    },
  )

  /**
   * Ada's open plan with web#9 and next#9 at 8 points each, set by Grace, and the web#9 that a
   * preview's picker opens on; `replaced` renames the repositories, so the plan's refresh while the
   * picker is open gives web#9's name to next#9, or nothing changes.
   */
  const pickerOpen = async (replaced: boolean) => {
    const setup = await twoNines()
    const { post, cookies, client, ids, rename } = setup
    for (const [repo, repoId] of [
      ["web", ids.web],
      ["next", ids.next],
    ] as const) {
      const estimate = { org: "acme", repo, repoId, number: 9, points: 8 }
      expect((await post("/api/plan/points", estimate, cookies.grace)).status).toBe(200)
    }
    const view = { kind: "plan", board: "default" } as const
    await client.open(view)
    await client.landAll()
    const shown = () => client.views().plans.get("default")
    const opened = shown()?.items.find((item) => item.key === "acme/web#9")
    if (opened === undefined || !isAnswered(opened)) throw new Error("the plan lists no web#9")
    if (replaced) rename()
    await client.refresh(view)
    await client.landAll()
    expect(shown()?.items.find((item) => item.key === "acme/web#9")?.repoId).toBe(
      replaced ? ids.next : ids.web,
    )
    const plans = async () =>
      Object.fromEntries(
        (await client.fetchPlan("default")).items.map((item) => [item.repoId, item.plan]),
      )
    return { ...setup, view, shown, opened, plans }
  }

  it.each(["points", "sprint"] as const)(
    "sends nothing from the %s picker of a preview opened on an issue whose name another took while it was open, and says so",
    async (picker) => {
      const { client, a, view, shown, opened, plans } = await pickerOpen(true)
      const before = await plans()
      const sent = client.sent.length

      if (picker === "points") {
        expect(() => client.estimate("default", "acme/web#9", 5, opened)).toThrow(
          "as another issue",
        )
      } else {
        const placement = { key: "acme/web#9", toSprint: a.id, target: BOTTOM }
        expect(() => client.place("default", placement, opened)).toThrow("does not fit")
      }

      expect(client.sent.length).toBe(sent)
      expect(await plans()).toEqual(before)
      const plan = shown()
      if (plan === undefined) throw new Error("the plan is not cached")
      // The plan lists the issue the picker opened on under its repository's new name.
      expect(missedAs(plan, opened)).toBe("changed")
      expect(
        (picker === "points" ? notEstimatedNotice : didNotMoveNotice)(opened, "changed").detail,
      ).toBe(
        picker === "points"
          ? "It changed while you estimated it, so nothing was saved. Estimate it again."
          : "It changed while you moved it, so nothing was saved. Move it again.",
      )
      client.close(view)
    },
  )

  it.each(["points", "sprint"] as const)(
    "saves from the %s picker of a preview whose issue kept its name while it was open",
    async (picker) => {
      const { client, a, ids, view, opened, plans } = await pickerOpen(false)
      const before = await plans()

      if (picker === "points") client.estimate("default", "acme/web#9", 5, opened)
      else client.place("default", { key: "acme/web#9", toSprint: a.id, target: BOTTOM }, opened)
      expect(await client.step()).toMatchObject({ status: "fulfilled" })

      expect(client.sent.at(-1)?.body).toMatchObject({ repoId: ids.web })
      const after = await plans()
      expect(after[String(ids.web)]).toMatchObject(
        picker === "points" ? { points: 5 } : { sprint: a.id },
      )
      expect(after[String(ids.next)]).toEqual(before[String(ids.next)])
      client.close(view)
    },
  )

  it.each(["points", "sprint"] as const)(
    "sends nothing from the %s picker of a preview whose issue the plan no longer lists, and says so",
    async (picker) => {
      const { client, a, forgejo, view, shown, opened, plans } = await pickerOpen(false)
      forgejo.repo("acme", "web").issuesHiddenFrom = ["ada"]
      await client.refresh(view)
      await client.landAll()
      expect(shown()?.items.some((item) => item.key === "acme/web#9")).toBe(false)
      const before = await plans()
      const sent = client.sent.length

      if (picker === "points") {
        expect(() => client.estimate("default", "acme/web#9", 5, opened)).toThrow(
          "as another issue",
        )
      } else {
        const placement = { key: "acme/web#9", toSprint: a.id, target: BOTTOM }
        expect(() => client.place("default", placement, opened)).toThrow("does not fit")
      }

      expect(client.sent.length).toBe(sent)
      expect(await plans()).toEqual(before)
      const plan = shown()
      if (plan === undefined) throw new Error("the plan is not cached")
      expect(missedAs(plan, opened)).toBe("gone")
      const notice = (picker === "points" ? notEstimatedNotice : didNotMoveNotice)(opened, "gone")
      expect(notice).toEqual({
        tone: "warning",
        title: {
          before: picker === "points" ? "The estimate of " : "",
          issue: { repo: "web", number: 9 },
          after: picker === "points" ? " was not saved" : " did not move",
        },
        detail: "It is no longer in this plan, so nothing was saved.",
      })
      client.close(view)
    },
  )

  it("sends nothing for a drop beside an issue the plan no longer lists, and says the issues around it changed", async () => {
    const { client, view, shown, opened, plans } = await pickerOpen(false)
    const before = await plans()
    const sent = client.sent.length
    // Ada drops web#9 below next#99, which the plan does not list.
    const placement = {
      key: "acme/web#9",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/next#99", beforeKey: null },
    } as const
    expect(() => client.place("default", placement, opened)).toThrow("does not fit")

    expect(client.sent.length).toBe(sent)
    expect(await plans()).toEqual(before)
    const plan = shown()
    if (plan === undefined) throw new Error("the plan is not cached")
    // The plan still lists the issue Ada picked up, so the page tells her of its neighbours.
    expect(pickedAs(plan, opened)).toBeDefined()
    expect(didNotMoveNotice(opened, "around").detail).toBe(
      "The issues around the place you chose changed before it was saved.",
    )
    client.close(view)
  })
})

describe("the Sprint picker of a preview open across a refresh that planned its issue", () => {
  it.each([false, true])(
    "puts the issue at the end the issue as the plan shows it now takes, grace having planned it: %s",
    async (planned) => {
      const { post, cookies, forgejo } = await session()
      const a = await addSprint(post, { name: "Sprint A" })
      expect((await post("/api/plan/place", sprintPlacement("api", 1, null))).status).toBe(200)
      const client = orgClient(
        tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
        cookies.ada,
      )
      const view = { kind: "plan", board: "default" } as const
      await client.open(view)
      await client.landAll()
      // ada opens web#9's preview while it is New, and its Sprint picker.
      const opened = client
        .views()
        .plans.get("default")
        ?.items.find((item) => item.key === WEB_9)
      if (opened === undefined || !isAnswered(opened)) throw new Error("the plan lists no web#9")
      expect(opened.plan).toBeNull()
      // grace puts web#9 in Sprint A, and the plan's refresh shows it there while the picker is
      // open, which then marks Sprint A as its sprint.
      if (planned) {
        const placement = sprintPlacement("web", 9, a.id)
        expect((await post("/api/plan/place", placement, cookies.grace)).status).toBe(200)
        await client.refresh(view)
        await client.landAll()
      }

      // ada chooses None: a planned issue goes to the top of the backlog, and a New one to its
      // bottom, as Add to backlog puts it.
      client.pickSprint("default", WEB_9, null, opened)
      expect(await client.step()).toMatchObject({ status: "fulfilled" })

      expect(client.sent.at(-1)?.body).toMatchObject({
        from: [planned ? { sprint: a.id, listChanges: 1 } : { sprint: null, listChanges: 0 }],
        toSprint: null,
        place: { _tag: "End", end: planned ? "top" : "bottom" },
      })
      const backlog = planLists(await client.fetchPlan("default")).backlog.map((item) => item.key)
      expect(backlog).toEqual(planned ? [WEB_9, "acme/api#1"] : ["acme/api#1", WEB_9])
      client.close(view)
    },
  )
})

describe("reads on their way together that disagree about an issue", () => {
  const board = { kind: "board", board: "default" } as const
  const plan = { kind: "plan", board: "default" } as const

  /**
   * Ada's client, whose first read of the default board waits before it reaches the worker, or
   * before its answer comes back, as `hold` says, until `release`; `planRead` once the worker
   * answered the first read of the plan.
   */
  const heldBoard = (
    forgejo: { readonly fetch: Parameters<typeof tabulo>[0] },
    cookie: string,
    hold: "before" | "after",
  ) => {
    const worker = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    const sent = deferred()
    const release = deferred()
    const planRead = deferred()
    let holding = true
    const client = orgClient(async (path, init) => {
      const held = holding && path.startsWith("/api/board?")
      if (held) holding = false
      if (held) sent.resolve()
      if (held && hold === "before") await release.promise
      const response = await worker(path, init)
      if (held && hold === "after") await release.promise
      if (path.startsWith("/api/plan?")) planRead.resolve()
      return response
    }, cookie)
    return {
      client,
      sent: sent.promise,
      planRead: planRead.promise,
      release: () => release.resolve(),
    }
  }

  /** The plan of issue `number` as `client`'s views of the default board and plan show it. */
  const shownOf = (client: OrgClient, number: number) => ({
    board: client
      .views()
      .boards.get("default")
      ?.cards.find((card) => card.number === number)?.plan,
    plan: client
      .views()
      .plans.get("default")
      ?.items.find((item) => item.number === number)?.plan,
  })

  /** The plan of issue `number` as the server's default board and plan list it. */
  const serverOf = async (client: OrgClient, number: number) => ({
    board: (await client.fetchBoard("default")).cards.find((card) => card.number === number)?.plan,
    plan: (await client.fetchPlan("default")).items.find((item) => item.number === number)?.plan,
  })

  it("shows an issue a sprint holds as the board's read lists it when the plan's, sent later, reached the worker first, and settles there", async () => {
    const { post, forgejo, cookies } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    const { client, sent, planRead, release } = heldBoard(forgejo, cookies.ada, "before")
    // The board's read waits on its way; the plan's, sent after it, leaves out api#3, closed and
    // in no sprint.
    const boardOpened = client.open(board)
    await sent
    client.close(board)
    const planOpened = client.open(plan)
    await planRead
    // Then someone reopens api#3, puts it in Sprint A, and closes it again; the board's read then
    // reaches the worker and lists it there.
    const issue = forgejo.issue("acme", "api", 3)
    Object.assign(issue ?? {}, { state: "open", closed_at: null })
    expect((await post("/api/plan/place", sprintPlacement("api", 3, a.id))).status).toBe(200)
    Object.assign(issue ?? {}, { state: "closed", closed_at: "2026-11-06T09:00:00Z" })
    release()
    await Promise.all([boardOpened, planOpened])
    await client.land(plan)
    await client.land(board)

    // Either may have reached the worker last, so the views show the issue as the board has it.
    expect(shownOf(client, 3)).toMatchObject({ board: stay(a.id, 1), plan: stay(a.id, 1) })
    await client.landAll()

    expect(client.waiting()).toEqual([])
    expect(shownOf(client, 3)).toEqual(await serverOf(client, 3))
    expect(shownOf(client, 3).plan).toMatchObject(stay(a.id, 1))
    client.close(plan)
  })

  it("shows an issue that closed while someone added it to a sprint as the board's read lists it, and settles there", async () => {
    const { post, forgejo, cookies } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    const { client, sent, planRead, release } = heldBoard(forgejo, cookies.ada, "before")
    // Grace's placement of api#2 reads it open, and its answer waits.
    const read = deferred()
    const go = deferred()
    const placing = tabulo(
      async (request) => {
        const response = await forgejo.fetch(request)
        if (new URL(request.url).pathname === "/api/v1/repos/acme/api/issues/2") {
          read.resolve()
          await go.promise
        }
        return response
      },
      { clock: createFakeClock().clock },
    )
    const saved = postJson(
      placing,
      cookies.grace,
      "/api/plan/place",
      sprintPlacement("api", 2, a.id),
    )
    await read.promise
    Object.assign(forgejo.issue("acme", "api", 2) ?? {}, {
      state: "closed",
      closed_at: "2026-11-07T08:59:58Z",
    })
    // The board's read waits on its way; the plan's leaves out api#2, closed and in no sprint yet.
    const boardOpened = client.open(board)
    await sent
    client.close(board)
    const planOpened = client.open(plan)
    await planRead
    go.resolve()
    expect((await saved).status).toBe(200)
    release()
    await Promise.all([boardOpened, planOpened])
    await client.land(plan)
    await client.land(board)

    expect(shownOf(client, 2)).toMatchObject({ board: stay(a.id, 1), plan: stay(a.id, 1) })
    await client.landAll()

    expect(client.waiting()).toEqual([])
    expect(shownOf(client, 2)).toEqual(await serverOf(client, 2))
    expect(shownOf(client, 2).plan).toMatchObject(stay(a.id, 1))
    client.close(plan)
  })

  it("hides an issue the plan's read, sent later, leaves out once the reads of both views overlap neither, when the board's reached the worker first", async () => {
    const { post, forgejo, cookies } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    expect((await post("/api/plan/place", sprintPlacement("api", 1, a.id))).status).toBe(200)
    const { client, sent, planRead, release } = heldBoard(forgejo, cookies.ada, "after")
    // The board's read lists api#1 in Sprint A, and its answer waits on its way back.
    const boardOpened = client.open(board)
    await sent
    // Then Grace returns api#1 to the backlog and closes it, and the plan's read leaves it out.
    const back = sprintPlacement("api", 1, null, { from: [stay(a.id, 1)] })
    expect((await post("/api/plan/place", back, cookies.grace)).status).toBe(200)
    Object.assign(forgejo.issue("acme", "api", 1) ?? {}, {
      state: "closed",
      closed_at: "2026-11-06T09:00:00Z",
    })
    const planOpened = client.open(plan)
    await planRead
    release()
    await Promise.all([boardOpened, planOpened])
    await client.land(plan)
    await client.land(board)
    await client.landAll()

    expect(client.waiting()).toEqual([])
    const server = await serverOf(client, 1)
    expect(server).toMatchObject({ board: stay(null, 2), plan: undefined })
    expect(shownOf(client, 1)).toEqual(server)
    client.close(board)
    client.close(plan)
  })
  it.each(
    (["active", "planned"] as const).flatMap((sprint) =>
      (["before", "after"] as const).flatMap((hold) =>
        [false, true].flatMap((back) =>
          (["plan", "board"] as const).map((first) => ({ sprint, hold, back, first })),
        ),
      ),
    ),
  )(
    "settles an issue of a $sprint sprint that closed while the board's read waited $hold the worker, returned to the backlog: $back, the $first read landing first",
    async ({ sprint, hold, back, first }) => {
      const { post, forgejo, cookies } = await session()
      const a = await addSprint(post, { name: "Sprint A" })
      if (sprint === "active") {
        const started = { org: "acme", sprint: a.id, version: a.version }
        expect((await post("/api/sprints/start", started)).status).toBe(200)
      }
      expect((await post("/api/plan/place", sprintPlacement("api", 1, a.id))).status).toBe(200)
      const worker = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
      // The board's first read waits before it reaches the worker, or once the worker answered it.
      const boardSent = deferred()
      const release = deferred()
      const planAnswered = deferred()
      let holding = true
      const client = orgClient(async (path, init) => {
        const held = holding && path.startsWith("/api/board?")
        if (held) holding = false
        if (held && hold === "before") boardSent.resolve()
        if (held && hold === "before") await release.promise
        const response = await worker(path, init)
        if (held && hold === "after") boardSent.resolve()
        if (held && hold === "after") await release.promise
        if (path.startsWith("/api/plan?")) planAnswered.resolve()
        return response
      }, cookies.ada)
      // Grace returns api#1 to the backlog, or does not, and someone closes it.
      const change = async () => {
        if (back) {
          const placement = sprintPlacement("api", 1, null, { from: [stay(a.id, 1)] })
          expect((await post("/api/plan/place", placement, cookies.grace)).status).toBe(200)
        }
        Object.assign(forgejo.issue("acme", "api", 1) ?? {}, {
          state: "closed",
          closed_at: "2026-11-07T08:59:58Z",
          updated_at: "2026-11-07T08:59:58Z",
        })
      }
      const boardOpened = client.open(board)
      await boardSent.promise
      client.close(board)
      if (hold === "after") await change()
      const planOpened = client.open(plan)
      await planAnswered.promise
      if (hold === "before") await change()
      release.resolve()
      await Promise.all([boardOpened, planOpened])
      await client.land(first === "plan" ? plan : board)
      await client.land(first === "plan" ? board : plan)
      await client.landAll()

      expect(client.waiting()).toEqual([])
      expect(client.reading()).toEqual([])
      /** api#1 as a board and a plan show it, and the issues of Sprint A with their states. */
      const seen = (shownBoard: ShownBoard | undefined, shownPlan: ShownPlan | undefined) => {
        const of = (cards: ReadonlyArray<ShownCard> | undefined) =>
          cards
            ?.filter((card) => card.key === "acme/api#1")
            .map((card) => [card.state, card.plan?.sprint, card.plan?.revision])
        const sprintA =
          shownPlan === undefined
            ? undefined
            : sprintLists(planLists(shownPlan)).find((each) => each.sprint.id === a.id)
        return {
          board: of(shownBoard?.cards),
          plan: of(shownPlan?.items),
          sprintA: sprintA?.items.map((item) => [item.key, item.state]),
        }
      }
      const views = client.views()
      expect(seen(views.boards.get("default"), views.plans.get("default"))).toEqual(
        seen(await client.fetchBoard("default"), await client.fetchPlan("default")),
      )
      client.close(plan)
    },
  )
})

describe("reads that land in another order than they were sent", () => {
  it("keeps showing an issue a later read lists once an earlier read that leaves it out lands", async () => {
    const { post, forgejo, cookies } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    const early = { kind: "plan", board: "default" } as const
    const later = { kind: "board", board: "default" } as const
    // The plan's read, sent first, leaves out api#3, closed and in no sprint.
    await client.open(early)
    client.close(early)
    // Then someone reopens api#3, puts it in Sprint A, and closes it again, and the board's read,
    // sent later, lists it there.
    const issue = forgejo.issue("acme", "api", 3)
    Object.assign(issue ?? {}, { state: "open", closed_at: null })
    expect((await post("/api/plan/place", sprintPlacement("api", 3, a.id))).status).toBe(200)
    Object.assign(issue ?? {}, { state: "closed", closed_at: "2026-11-06T09:00:00Z" })
    await client.open(later)
    await client.land(later)

    await client.land(early)

    const shown = client
      .views()
      .boards.get("default")
      ?.cards.find((card) => card.number === 3)
    const stored = (await client.fetchPlan("default")).items.find((item) => item.number === 3)
    expect(shown?.plan).toEqual(stored?.plan)
    expect(shown?.plan).toMatchObject(stay(a.id, 1))
  })

  it("shows the rank and estimate of a later read of an issue at the same count of list changes", async () => {
    const { post, forgejo, cookies } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    for (const number of [1, 2]) {
      expect((await post("/api/plan/place", sprintPlacement("api", number, a.id))).status).toBe(200)
    }
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    const early = { kind: "board", board: "default" } as const
    const later = { kind: "plan", board: "default" } as const
    await client.open(early)
    client.close(early)
    // Grace moves api#2 to the top of Sprint A and estimates it, which changes no list.
    const top = { from: [stay(a.id, 1)], place: { _tag: "End", end: "top" } }
    const reorder = sprintPlacement("api", 2, a.id, top)
    expect((await post("/api/plan/place", reorder, cookies.grace)).status).toBe(200)
    const points = { org: "acme", repo: "api", number: 2, repoId: PLAN_REPO_IDS.api, points: 5 }
    expect((await post("/api/plan/points", points, cookies.grace)).status).toBe(200)
    await client.open(later)
    await client.land(later)

    await client.land(early)

    const shown = client
      .views()
      .plans.get("default")
      ?.items.find((item) => item.number === 2)
    const stored = (await client.fetchPlan("default")).items.find((item) => item.number === 2)
    expect(shown?.plan).toEqual(stored?.plan)
    expect(shown?.plan?.points).toBe(5)
  })
})

describe("two reads of one view on their way together", () => {
  const plan = { kind: "plan", board: "default" } as const
  const titleOf = (client: OrgClient, number: number) =>
    client
      .views()
      .plans.get("default")
      ?.items.find((item) => item.number === number)?.title

  for (const renamed of [true, false]) {
    it(
      renamed
        ? "reads the view again once the earlier read, which disagrees, lands last"
        : "reads nothing more when the earlier read, landing last, says the same",
      async () => {
        const { forgejo, cookies } = await session()
        const client = orgClient(
          tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
          cookies.ada,
        )
        // The page's read of the plan takes the worker's answer and waits on its way back.
        await client.open(plan)
        // Someone renames api#1, or does not, and a read of the plan sent since, as after a write
        // whose outcome is unknown, lands first.
        if (renamed) Object.assign(forgejo.issue("acme", "api", 1) ?? {}, { title: "Renamed" })
        await client.readPlan("default")

        await client.land(plan)

        expect(client.reading()).toEqual(renamed ? [plan] : [])
        await client.landAll()
        expect(titleOf(client, 1)).toBe(
          renamed ? "Renamed" : forgejo.issue("acme", "api", 1)?.title,
        )
        client.close(plan)
      },
    )
  }

  for (const writes of [false, true]) {
    it(`reads the view again when a drag stopped its settling read, ${writes ? "at the end of the write the drop makes" : "as it ends with no write"}`, async () => {
      const { forgejo, cookies } = await session()
      const worker = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
      let planReads = 0
      const client = orgClient((path, init) => {
        if (path.startsWith("/api/plan?")) planReads += 1
        return worker(path, init)
      }, cookies.ada)
      await client.open(plan)
      Object.assign(forgejo.issue("acme", "api", 1) ?? {}, { title: "Renamed" })
      await client.readPlan("default")
      await client.land(plan)
      expect(client.reading()).toEqual([plan])

      const end = holdForDrag(client.queryClient, "acme", planQueryKey("acme", "default"))
      expect(client.reading()).toEqual([])
      const before = planReads
      // The page ends the drag before it sends the drop's write.
      end()
      if (writes) client.estimate("default", "acme/api#1", 3)
      await Promise.resolve()
      if (writes) {
        expect(client.reading()).toEqual([])
        await client.step()
      }

      expect(client.reading()).toEqual([plan])
      expect(planReads).toBe(before + 1)
      await client.landAll()
      expect(titleOf(client, 1)).toBe("Renamed")
      client.close(plan)
    })
  }

  it("reads a view a drag holds as the drag ends, though settling another view queued it", async () => {
    const { forgejo, cookies } = await session()
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    const board = { kind: "board", board: "default" } as const
    await client.open(board)
    await client.open(plan)
    Object.assign(forgejo.issue("acme", "api", 1) ?? {}, { title: "Renamed" })
    await client.readBoard("default")
    await client.readPlan("default")
    await client.land(board)
    // Settling reads the board again; the plan, whose earlier read lands now, waits behind it.
    await client.land(plan)
    expect(client.reading()).toEqual([board])

    const end = holdForDrag(client.queryClient, "acme", planQueryKey("acme", "default"))
    await client.land(board)
    expect(client.reading()).toEqual([])
    end()
    await Promise.resolve()

    expect(client.reading()).toEqual([plan])
    await client.landAll()
    expect(titleOf(client, 1)).toBe("Renamed")
    client.close(board)
    client.close(plan)
  })

  it("reads a view a drag holds as the drag ends, not as a write ends meanwhile", async () => {
    const { forgejo, cookies } = await session()
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.open(plan)
    await client.land(plan)
    client.estimate("default", "acme/api#1", 3)
    const end = holdForDrag(client.queryClient, "acme", planQueryKey("acme", "default"))

    await client.step()
    expect(client.reading()).toEqual([])
    end()
    await Promise.resolve()

    expect(client.reading()).toEqual([plan])
    await client.landAll()
    client.close(plan)
  })

  it("reads a view a drag holds as the drag ends, not after a write that may have been saved", async () => {
    const { forgejo, cookies } = await session()
    const worker = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    let planReads = 0
    const client = orgClient((path, init) => {
      if (path.startsWith("/api/plan?")) planReads += 1
      return worker(path, init)
    }, cookies.ada)
    await client.open(plan)
    await client.land(plan)
    client.estimate("default", "acme/api#1", 3)
    const end = holdForDrag(client.queryClient, "acme", planQueryKey("acme", "default"))
    const before = planReads

    await client.failAtGateway()
    expect(planReads).toBe(before)
    expect(client.reading()).toEqual([])
    end()
    await Promise.resolve()

    expect(client.reading()).toEqual([plan])
    expect(planReads).toBe(before + 1)
    await client.landAll()
    client.close(plan)
  })

  it("settles a view whose settling read a drag stopped at the end of the drop's write, though no page shows it by then", async () => {
    const { forgejo, cookies } = await session()
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.open(plan)
    Object.assign(forgejo.issue("acme", "api", 1) ?? {}, { title: "Renamed" })
    await client.readPlan("default")
    await client.land(plan)
    expect(client.reading()).toEqual([plan])
    const end = holdForDrag(client.queryClient, "acme", planQueryKey("acme", "default"))
    // The drag goes on while the read it stopped ends; the page then sends the drop's write, and
    // the member leaves it.
    await client.landAll()
    end()
    client.estimate("default", "acme/api#1", 3)
    client.close(plan)

    await client.step()

    expect(client.reading()).toEqual([plan])
    await client.land(plan)
    expect(titleOf(client, 1)).toBe("Renamed")
  })

  it("reads a view whose settling read failed once, though a drag holds the view its read overlapped", async () => {
    const { forgejo, cookies } = await session()
    const worker = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    const planAnswered = deferred()
    const release = deferred()
    let holding = true
    let boardReads = 0
    let failing = false
    let failures = 0
    const client = orgClient(async (path, init) => {
      if (path.startsWith("/api/plan?")) {
        const response = await worker(path, init)
        if (!holding) return response
        holding = false
        planAnswered.resolve()
        await release.promise
        return response
      }
      if (!path.startsWith("/api/board?")) return worker(path, init)
      boardReads += 1
      if (!failing || failures >= 4) return worker(path, init)
      failures += 1
      return Response.json({ error: "Forgejo did not answer" }, { status: 503 })
    }, cookies.ada)
    const board = { kind: "board", board: "default" } as const
    // The plan's read, answered before someone renamed api#1, and the board's, answered after, are
    // on their way together.
    const planOpened = client.open(plan)
    await planAnswered.promise
    Object.assign(forgejo.issue("acme", "api", 1) ?? {}, { title: "Renamed" })
    const boardOpened = client.open(board)
    release.resolve()
    await Promise.all([planOpened, boardOpened])
    await client.land(plan)
    const end = holdForDrag(client.queryClient, "acme", planQueryKey("acme", "default"))
    failing = true
    await client.land(board)
    await client.landAll()

    // Settling read the board once, which failed, and leaves the plan to the drag's end.
    expect(boardReads).toBe(2)
    end()
    await client.landAll()
    expect(titleOf(client, 1)).toBe("Renamed")
    client.close(board)
    client.close(plan)
  })

  it("reads a view a read after a write that may have been saved passed by during a drag at the end of the drop's write, though no page shows it by then", async () => {
    const { forgejo, cookies } = await session()
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.open(plan)
    await client.land(plan)
    client.estimate("default", "acme/api#1", 3)
    const end = holdForDrag(client.queryClient, "acme", planQueryKey("acme", "default"))
    // The estimate is saved, but its answer is lost, while the member drags; the drop's write
    // follows, and the member leaves the page.
    await client.lose()
    end()
    client.estimate("default", "acme/api#2", 5)
    await Promise.resolve()
    client.close(plan)

    await client.step()

    expect(client.reading()).toEqual([plan])
    await client.landAll()
    const shown = client
      .views()
      .plans.get("default")
      ?.items.find((item) => item.number === 1)
    expect(shown?.plan?.points).toBe(3)
  })

  it("reads a view a drag holds as the drag ends, though a read after a write that may have been saved finds its board gone", async () => {
    const { post, forgejo, cookies } = await session()
    const created = await post("/api/boards", { org: "acme", name: "X", repos: ["api"] })
    const { board } = (await created.json()) as { board: SavedBoard }
    const worker = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    const called = deferred()
    const release = deferred()
    let holding = false
    let planReads = 0
    const client = orgClient(async (path, init) => {
      if (!path.startsWith("/api/plan?")) return worker(path, init)
      planReads += 1
      if (!holding) return worker(path, init)
      holding = false
      called.resolve()
      await release.promise
      return worker(path, init)
    }, cookies.ada)
    const onX = { kind: "plan", board: board.id } as const
    const planKey = planQueryKey("acme", board.id)
    await client.open(onX)
    await client.land(onX)
    client.estimate(board.id, "acme/api#1", 3)
    holding = true
    const lost = client.lose()
    await called.promise
    // The member starts a drag while the read after the lost estimate is on its way, and someone
    // deletes the board before it reaches the server.
    const end = holdForDrag(client.queryClient, "acme", planKey)
    const deleted = await post("/api/boards/delete", {
      org: "acme",
      board: board.id,
      version: board.version,
    })
    expect(deleted.status).toBe(200)
    release.resolve()
    await lost
    await client.landAll()

    // The page reads the plan no more until the drag ends: only the read after the estimate.
    expect(planReads).toBe(2)
    end()
    await client.landAll()
    expect(planReads).toBe(3)
    expect(client.queryClient.getQueryState(planKey)?.error).toMatchObject({
      code: "board_not_found",
    })
    client.close(onX)
  })

  it("reads the plan a drag holds as the drag ends, though the member refreshed the page meanwhile", async () => {
    const { forgejo, cookies } = await session()
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.open(plan)
    await client.landAll()
    const end = holdForDrag(client.queryClient, "acme", planQueryKey("acme", "default"))
    Object.assign(forgejo.issue("acme", "api", 1) ?? {}, { title: "Renamed" })

    refreshPlanPage(client.queryClient, "acme", "default")

    expect(client.reading()).not.toContainEqual(plan)
    end()
    await Promise.resolve()
    expect(client.reading()).toContainEqual(plan)
    await client.landAll()
    expect(titleOf(client, 1)).toBe("Renamed")
    client.close(plan)
  })

  it("tells the board's refresh that a drag holds the board, whose end reads it", async () => {
    const { forgejo, cookies } = await session()
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    const board = { kind: "board", board: "default" } as const
    const boardKey = boardQueryKey("acme", "default")
    await client.open(board)
    await client.land(board)
    expect(dragHolds(client.queryClient, boardKey)).toBe(false)
    const end = holdForDrag(client.queryClient, "acme", boardKey)

    expect(dragHolds(client.queryClient, boardKey)).toBe(true)

    end()
    await Promise.resolve()
    expect(client.reading()).toEqual([board])
    await client.land(board)
    client.close(board)
  })

  for (const org of ["acme", "Acme"]) {
    it(`sends a drop of a drag from the lists a placement whose answer was lost may have left the issue in, though the drag held the plan from its read, in ${org}`, async () => {
      const { post, cookies, forgejo } = await session()
      const a = await addSprint(post, { name: "Sprint A" })
      const b = await addSprint(post, { name: "Sprint B" })
      const client = orgClient(
        tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
        cookies.ada,
        org,
      )
      await client.open(plan)
      await client.landAll()
      const key = "acme/api#1"
      client.place("default", { key, toSprint: a.id, target: { _tag: "End", end: "bottom" } })
      // The member starts another drag while the placement is on its way, whose answer a gateway
      // loses; the drag holds the plan from the read after it.
      const end = holdForDrag(client.queryClient, org, planQueryKey(org, "default"))
      expect(await client.lose()).toMatchObject({ status: "rejected" })
      await client.landAll()

      // The drag ends, and the page makes its drop, which puts the issue in Sprint B.
      end()
      client.place("default", { key, toSprint: b.id, target: { _tag: "End", end: "bottom" } })
      expect(await client.step()).toMatchObject({ status: "fulfilled" })

      expect(listOf(await client.fetchPlan("default"), key)).toBe(b.id)
      await client.landAll()
      // Once the plan's read landed, the page lets go of the writes that ended.
      expect(client.queryClient.getMutationCache().getAll()).toEqual([])
      client.close(plan)
    })
  }

  it("tells no failure of a placement that ended before the member placed the issue again, though a drag held the plan from the read after it", async () => {
    const { post, cookies, forgejo } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    const b = await addSprint(post, { name: "Sprint B" })
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.open(plan)
    await client.landAll()
    const key = "acme/api#1"
    client.place("default", { key, toSprint: a.id, target: BOTTOM })
    // A drag holds the plan from the read after the placement, whose answer a gateway loses.
    const end = holdForDrag(client.queryClient, "acme", planQueryKey("acme", "default"))
    expect(await client.lose()).toMatchObject({ status: "rejected" })
    await client.landAll()
    end()
    client.place("default", { key, toSprint: b.id, target: BOTTOM })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })

    // Before the plan's read lands, the member puts the issue back, which a gateway refuses.
    const back = client.place("default", { key, toSprint: null, target: BOTTOM }) as PlaceWrite
    expect(await client.refuse()).toMatchObject({ status: "rejected" })

    expect(client.notice(back)).toMatchObject({ detail: "Gateway refused the request." })
    await client.landAll()
    client.close(plan)
  })

  it("sends a drop of a drag from the lists a sprint deletion whose answer was lost may have left the issue in, though the drag held the plan from its read", async () => {
    const { post, cookies, forgejo } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    const b = await addSprint(post, { name: "Sprint B" })
    await post("/api/plan/place", sprintPlacement("api", 1, a.id))
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.open(plan)
    await client.landAll()
    const key = "acme/api#1"
    expect(listOf(client.views().plans.get("default"), key)).toBe(a.id)
    client.changeSprint("default", a.id, "SprintDelete")
    // The member starts a drag while the deletion is on its way, whose answer a gateway loses; the
    // drag holds the plan from the read after it.
    const end = holdForDrag(client.queryClient, "acme", planQueryKey("acme", "default"))
    expect(await client.lose()).toMatchObject({ status: "rejected" })
    await client.landAll()

    // The drag ends, and the page makes its drop, which puts the issue in Sprint B.
    end()
    client.place("default", { key, toSprint: b.id, target: BOTTOM })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })

    expect(listOf(await client.fetchPlan("default"), key)).toBe(b.id)
    await client.landAll()
    expect(client.queryClient.getMutationCache().getAll()).toEqual([])
    client.close(plan)
  })

  it("sends a drop of a drag from the lists a saved sprint deletion whose answer leaves the issue out may have left it in, though the drag held the plan from its read", async () => {
    let unreadable = false
    const { post, cookies, forgejo } = await session({
      intercept: (method, path) =>
        unreadable && method === "GET" && path === "/api/v1/repos/acme/api/issues/1"
          ? new Response(JSON.stringify({ message: "Not found" }), { status: 404 })
          : undefined,
    })
    const a = await addSprint(post, { name: "Sprint A" })
    const b = await addSprint(post, { name: "Sprint B" })
    await post("/api/plan/place", sprintPlacement("api", 1, a.id))
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.open(plan)
    await client.landAll()
    const key = "acme/api#1"
    client.changeSprint("default", a.id, "SprintDelete")
    // The member starts a drag while the deletion is on its way, which Forgejo saves without
    // answering the issue, so its answer leaves the issue out; the drag holds the plan from the read
    // after it.
    const end = holdForDrag(client.queryClient, "acme", planQueryKey("acme", "default"))
    unreadable = true
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    unreadable = false
    await client.landAll()

    // The drag ends, and the page makes its drop, which puts the issue in Sprint B.
    end()
    client.place("default", { key, toSprint: b.id, target: BOTTOM })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })

    expect(listOf(await client.fetchPlan("default"), key)).toBe(b.id)
    await client.landAll()
    expect(client.queryClient.getMutationCache().getAll()).toEqual([])
    client.close(plan)
  })

  it("reads a view a drag owed a read at the end of a later write that stopped that read, though no page shows it by then", async () => {
    const { forgejo, cookies } = await session()
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.open(plan)
    await client.land(plan)
    client.estimate("default", "acme/api#1", 3)
    const end = holdForDrag(client.queryClient, "acme", planQueryKey("acme", "default"))
    await client.lose()
    end()
    client.estimate("default", "acme/api#2", 5)
    await Promise.resolve()
    client.close(plan)
    await client.step()
    expect(client.reading()).toEqual([plan])

    // Another estimate stops that read before it lands.
    client.estimate("default", "acme/api#2", 8)
    await client.step()

    expect(client.reading()).toEqual([plan])
    await client.landAll()
    const shown = client
      .views()
      .plans.get("default")
      ?.items.find((item) => item.number === 1)
    expect(shown?.plan?.points).toBe(3)
  })

  for (const offline of [false, true]) {
    it(`lets go of the writes that ended once the member's refresh lands, which replaced the read a drag's end owed its view${offline ? " while offline" : ""}`, async () => {
      const { forgejo, cookies } = await session()
      const client = orgClient(
        tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
        cookies.ada,
      )
      // Mounted as the page's is, so a read that waits offline goes once the connection is back.
      client.queryClient.mount()
      await client.open(plan)
      await client.land(plan)
      client.estimate("default", "acme/api#1", 3)
      const end = holdForDrag(client.queryClient, "acme", planQueryKey("acme", "default"))
      await client.lose()
      // Another estimate waits its turn as the drag ends, so the plan is read at its end.
      client.estimate("default", "acme/api#2", 5)
      end()
      await Promise.resolve()
      expect(client.reading()).toEqual([])
      await client.step()
      expect(client.reading()).toEqual([plan])

      // The member refreshes the page, whose read replaces the one on its way, and which waits for
      // the connection when it is gone.
      onlineManager.setOnline(!offline)
      try {
        refreshPlanPage(client.queryClient, "acme", "default")
        await new Promise((resolve) => setTimeout(resolve, 0))
      } finally {
        onlineManager.setOnline(true)
      }
      await client.landAll()

      expect(client.queryClient.getMutationCache().getAll()).toEqual([])
      client.close(plan)
    })
  }

  for (const how of ["stopped", "removed"] as const) {
    it(`${how === "stopped" ? "reads again the view a drag's end owed a read, once that read is stopped with none in its place" : "owes no read to a view the cache no longer holds"}`, async () => {
      const { forgejo, cookies } = await session()
      const client = orgClient(
        tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
        cookies.ada,
      )
      const planKey = planQueryKey("acme", "default")
      await client.open(plan)
      await client.land(plan)
      client.estimate("default", "acme/api#1", 3)
      const end = holdForDrag(client.queryClient, "acme", planKey)
      await client.lose()
      end()
      await Promise.resolve()
      expect(client.reading()).toEqual([plan])

      // A store stops the read, as one of a view no page shows, or the page leaves and the cache
      // lets the view go.
      if (how === "stopped") await client.queryClient.cancelQueries({ queryKey: planKey })
      else {
        client.close(plan)
        client.queryClient.removeQueries({ queryKey: planKey, exact: true })
      }
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(client.reading()).toEqual(how === "stopped" ? [plan] : [])
      await client.landAll()
      expect(client.queryClient.getMutationCache().getAll()).toEqual([])
      if (how === "stopped") client.close(plan)
    })
  }

  it("reads the view again once, though that read says the same as the earlier read", async () => {
    const { forgejo, cookies } = await session()
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    const title = forgejo.issue("acme", "api", 1)?.title
    await client.open(plan)
    Object.assign(forgejo.issue("acme", "api", 1) ?? {}, { title: "Renamed" })
    await client.readPlan("default")
    // Someone renames it back before the view is read again, whose read answers as the earlier one.
    Object.assign(forgejo.issue("acme", "api", 1) ?? {}, { title })
    await client.land(plan)
    expect(client.reading()).toEqual([plan])

    await client.land(plan)

    expect(client.reading()).toEqual([])
    expect(titleOf(client, 1)).toBe(title)
    client.close(plan)
  })
  for (const kept of [false, true]) {
    it(`reads the view again once the write on its way ends, though ${kept ? "the page that keeps it reads it no more" : "no page shows it by then"}`, async () => {
      const { forgejo, cookies } = await session()
      const client = orgClient(
        tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
        cookies.ada,
      )
      const observer = await client.open(plan)
      await client.land(plan)
      // An estimate waits its turn while the page reads the plan again.
      client.estimate("default", "acme/api#1", 3)
      await client.refresh(plan)
      Object.assign(forgejo.issue("acme", "api", 1) ?? {}, { title: "Renamed" })
      await client.readPlan("default")
      await client.land(plan)
      expect(client.reading()).toEqual([])
      // A board keeps its plan's query, disabled, once its card panel closes.
      if (kept) observer.setOptions({ ...observer.options, enabled: false })
      else client.close(plan)

      await client.step()

      expect(client.reading()).toEqual([plan])
      // Another estimate stops that read; its end reads the view again.
      client.estimate("default", "acme/api#1", 5)
      expect(client.reading()).toEqual([])
      await client.step()

      expect(client.reading()).toEqual([plan])
      await client.land(plan)
      expect(titleOf(client, 1)).toBe("Renamed")
      client.close(plan)
    })
  }

  it("reads the view again when a write stops its settling read, which waited offline", async () => {
    const { forgejo, cookies } = await session()
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.open(plan)
    await client.land(plan)
    client.estimate("default", "acme/api#1", 3)
    await client.refresh(plan)
    Object.assign(forgejo.issue("acme", "api", 1) ?? {}, { title: "Renamed" })
    await client.readPlan("default")
    await client.land(plan)
    client.close(plan)
    try {
      // The estimate was sent before the connection went; settling's read waits for it.
      onlineManager.setOnline(false)
      await client.step()
      expect(client.reading()).toEqual([])
      // Another estimate stops that read before the connection is back.
      client.estimate("default", "acme/api#1", 5)
    } finally {
      onlineManager.setOnline(true)
    }
    await client.step()

    expect(client.reading()).toEqual([plan])
    await client.land(plan)
    expect(titleOf(client, 1)).toBe("Renamed")
  })

  it("reads a view a page shows once when the write on its way ends", async () => {
    const { forgejo, cookies } = await session()
    const worker = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    let planReads = 0
    const client = orgClient((path, init) => {
      if (path.startsWith("/api/plan?")) planReads += 1
      return worker(path, init)
    }, cookies.ada)
    await client.open(plan)
    await client.land(plan)
    client.estimate("default", "acme/api#1", 3)
    await client.refresh(plan)
    Object.assign(forgejo.issue("acme", "api", 1) ?? {}, { title: "Renamed" })
    await client.readPlan("default")
    await client.land(plan)
    const before = planReads

    await client.step()

    expect(client.reading()).toEqual([plan])
    expect(planReads).toBe(before + 1)
    await client.landAll()
    expect(titleOf(client, 1)).toBe("Renamed")
    client.close(plan)
  })
  it("reads each view once when the write on its way ends, though a page shows only one", async () => {
    const { forgejo, cookies } = await session()
    const worker = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    let planReads = 0
    const client = orgClient((path, init) => {
      if (path.startsWith("/api/plan?")) planReads += 1
      return worker(path, init)
    }, cookies.ada)
    const board = { kind: "board", board: "default" } as const
    for (const view of [board, plan]) {
      await client.open(view)
      await client.land(view)
    }
    client.estimate("default", "acme/api#1", 3)
    await client.refresh(board)
    await client.refresh(plan)
    Object.assign(forgejo.issue("acme", "api", 1) ?? {}, { title: "Renamed" })
    await client.readBoard("default")
    await client.readPlan("default")
    await client.land(board)
    await client.land(plan)
    client.close(board)
    const before = planReads

    // The write's end reads the plan, which the page shows, and settling the board, which it does
    // not; the plan's read lands first.
    await client.step()
    expect([...client.reading()].sort((a, b) => a.kind.localeCompare(b.kind))).toEqual([
      board,
      plan,
    ])
    await client.land(plan)
    await client.land(board)

    expect(client.reading()).toEqual([])
    expect(planReads).toBe(before + 1)
    expect(titleOf(client, 1)).toBe("Renamed")
    client.close(plan)
  })
})

describe("a drop beside an issue whose repository the organization renamed since, which a newer plan read lists", () => {
  it("shows the drop where the server puts it", async () => {
    // Round 128: the default board, whose settings were never saved, reads every repository of the
    // organization, so its plan read after web was renamed site names site. The drop's copy of
    // web#9 took that for lost access, though the read lists site#9 and the server reads web#9 at
    // its old name, which Forgejo redirects.
    const { post, cookies, forgejo } = await session()
    for (const [repo, number] of [
      ["web", 9],
      ["api", 2],
    ] as const) {
      expect((await post("/api/plan/place", sprintPlacement(repo, number, null))).status).toBe(200)
    }
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.readPlan("default")
    const drop = client.place("default", {
      key: "acme/api#1",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/api#2" },
    })
    forgejo.renameRepo("acme", "web", "site")
    await client.readPlan("default")

    expect(client.views().placedBy.get("acme/api#1")?.rank).toBe(drop)
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
  })
})

describe("a drop beside an issue whose repository's name a refusal said another repository took", () => {
  it("shows it nowhere once the server refused an estimate of that repository's issue so", async () => {
    // Round 122: an estimate of web#9 came back 409 issue_replaced while a drop beside web#9 waited
    // behind it; the page kept the drop where the plan read put web#9, though the server reads the
    // key as the repository that took the name and refuses the drop.
    const org = planOrg()
    org.repos.push(boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }))
    const { post, cookies, forgejo } = await session({ orgs: [org] })
    for (const [repo, number] of [
      ["web", 9],
      ["api", 2],
    ] as const) {
      expect((await post("/api/plan/place", sprintPlacement(repo, number, null))).status).toBe(200)
    }
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.readPlan("default")
    client.estimate("default", "acme/web#9", 3)
    client.place("default", {
      key: "acme/api#1",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/web#9", beforeKey: "acme/api#2" },
    })
    expect(client.views().placedBy.get("acme/api#1")).toBeDefined()
    forgejo.renameRepo("acme", "web", "legacy")
    forgejo.renameRepo("acme", "next", "web")

    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "issue_replaced" },
    })

    expect(client.views().placedBy.get("acme/api#1")).toBeUndefined()
    await refusedOnce(client, "neighbour_moved")
  })

  it("shows a placement of that repository's issue nowhere once the server refused an estimate of it so", async () => {
    // Round 123: an estimate of web#9 came back 409 issue_replaced while a placement of web#9 at the
    // top of Sprint A waited behind it; the page kept web#9 in the sprint, though the server reads
    // web as the repository that took the name and refuses the placement.
    const org = planOrg()
    org.repos.push(boardRepo("next", { issues: [boardIssue("next", 9, { title: "Replacement" })] }))
    const { post, cookies, forgejo } = await session({ orgs: [org] })
    const a = await addSprint(post, { name: "Sprint A" })
    expect((await post("/api/plan/place", sprintPlacement("web", 9, null))).status).toBe(200)
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.readPlan("default")
    const key = "acme/web#9"
    client.estimate("default", key, 3)
    client.place("default", { key, toSprint: a.id, target: { _tag: "End", end: "top" } })
    expect(listOf(client.views().plans.get("default"), key)).toBe(a.id)
    forgejo.renameRepo("acme", "web", "legacy")
    forgejo.renameRepo("acme", "next", "web")

    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "issue_replaced" },
    })

    expect(listOf(client.views().plans.get("default"), key)).toBeUndefined()
    expect(client.views().placedBy.get(key)).toBeUndefined()
    await refusedOnce(client, "issue_replaced")
  })
})
