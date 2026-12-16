import { env } from "cloudflare:workers"
import { generateNKeysBetween } from "fractional-indexing"
import { beforeEach, describe, expect, it } from "vitest"
import { orgQueue } from "../src/client/board/board-sync.ts"
import { endedAs, isSprintDelete, type PlaceWrite } from "../src/client/board/writes.ts"
import type { ShownPlan } from "../src/client/plan/plan-view.ts"
import {
  type InList,
  MAX_FROM_LISTS,
  planList,
  type SavedBoard,
  type Sprint,
} from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { tabulo } from "./harness.ts"
import { type OrgClient, orgClient } from "./org-client.ts"
import { clearQueuedPlan, PLAN_CHANGED, refusedOnce, setUp, shownIn } from "./plan-client.ts"
import { addSprint, PLAN_REPO_IDS, session, sprintPlacement, stay } from "./plan-session.ts"

// Where a placement says its issue is, against another member's moves, a gateway's answers, and the
// member's own writes whose end the client cannot tell: each sequence a review found, ending where
// the server has the issue and what the page says.

beforeEach(clearQueuedPlan)

const BOTTOM = { _tag: "End", end: "bottom" } as const
const READS_AGAIN = "Refreshing the plan…"

/** The list the plan has `key` in: a sprint's id, null for the backlog, undefined for none. */
const listOf = (plan: ShownPlan | undefined, key: string) =>
  plan?.items.find((item) => item.key === key)?.plan?.sprint

describe("a placement from a read newer than the member's drop of its issue on its way", () => {
  const KEY = "acme/api#2"

  /**
   * ada's board Delivery, which reads api and web, has Sprint A, and the default board Sprint C.
   * api#2 is in the backlog, and api#1 and web#9 in A. ada drops api#2 into A between them on
   * Delivery's plan, and the drop waits until the test lets it go (`release`): after the server
   * saved it, with its answer held back, or before it reaches the server, its turn not come yet
   * (`saved`). Meanwhile ada opens the default board's plan, which she had not loaded, and moves
   * api#2 on to C (`onward`). No read goes while a write's request is on its way, so the plan's
   * first read lands once the saved drop's answer came, and at once while the drop waits its turn.
   */
  const heldDrop = async (saved: boolean) => {
    const { post, cookies, forgejo, readNow } = await session()
    const created = await post("/api/boards", {
      org: "acme",
      name: "Delivery",
      repos: ["api", "web"],
    })
    const delivery = ((await created.json()) as { board: SavedBoard }).board.id
    const a = await addSprint(post, { name: "Sprint A", board: delivery })
    const c = await addSprint(post, { name: "Sprint C" })
    expect((await post("/api/plan/place", sprintPlacement("api", 2, null))).status).toBe(200)
    for (const [repo, number] of [
      ["api", 1],
      ["web", 9],
    ] as const) {
      expect((await post("/api/plan/place", sprintPlacement(repo, number, a.id))).status).toBe(200)
    }
    const worker = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    let reach = () => {}
    const reached = new Promise<void>((resolve) => {
      reach = resolve
    })
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    let holding = saved
    const client = orgClient(async (path, init) => {
      const held = holding && path === "/api/plan/place"
      if (held) holding = false
      const response = await worker(path, init)
      if (held) {
        expect(response.status).toBe(200)
        reach()
        await released
      }
      return response
    }, cookies.ada)
    await client.readPlan(delivery)
    /** grace moves `repo#number` from the list it is in, `inSprint`, to `toSprint`. */
    const grace = async (
      repo: string,
      number: number,
      inSprint: number | null,
      toSprint: number | null,
    ) => {
      const from = await readNow(repo, number, inSprint)
      const placement = sprintPlacement(repo, number, toSprint, { from })
      expect((await post("/api/plan/place", placement, cookies.grace)).status).toBe(200)
    }
    client.place(delivery, {
      key: KEY,
      toSprint: a.id,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/web#9" },
    })
    const first = saved ? client.step() : released.then(() => client.step())
    if (saved) await reached
    const onward = async () => {
      const view = { kind: "plan", board: "default" } as const
      await client.open(view)
      if (saved) {
        // The read waits while the drop's answer is on its way.
        expect(client.reading()).toEqual([])
        release()
        expect(await first).toMatchObject({ status: "fulfilled" })
      }
      await client.landAll()
      return client.place("default", { key: KEY, toSprint: c.id, target: BOTTOM })
    }
    return {
      client,
      post,
      cookies,
      grace,
      a: a.id,
      version: a.version,
      c: c.id,
      first,
      release,
      onward,
    }
  }

  for (const back of [false, true]) {
    it(`goes from the backlog the read has the issue in after someone returned it there${back ? ", and is refused once they moved it back into A, whose move stays" : ", and the server takes it"}`, async () => {
      const { client, grace, a, c, first, release, onward } = await heldDrop(true)
      let second: PlaceWrite | undefined
      try {
        await grace("api", 2, a, null)
        // grace also takes a neighbour of the drop out of A, so the page shows the drop nowhere.
        await grace("web", 9, a, null)
        second = await onward()
        // The read counts two changes of list, more than the drop's answer did.
        expect([shownIn(second), second.from]).toEqual([null, [stay(null, 2)]])
        if (back) await grace("api", 2, null, a)
      } finally {
        release()
      }
      expect(await first).toMatchObject({ status: "fulfilled" })
      const ended = await client.step()
      expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(null, 2)], toSprint: c })
      if (back) {
        expect(ended).toMatchObject(PLAN_CHANGED)
        expect(client.notice(second)).toEqual({
          tone: "warning",
          title: { before: "", issue: { repo: "api", number: 2 }, after: " did not move" },
          detail: `Its place in the plan no longer matches the move. ${READS_AGAIN}`,
        })
      } else {
        expect(ended).toMatchObject({ status: "fulfilled" })
      }
      expect(listOf(await client.fetchPlan("default"), KEY)).toBe(back ? a : c)
    })
  }

  it("goes from A once the drop, held before the server, is saved there after someone took its neighbour out of A and back", async () => {
    const { client, grace, a, c, first, release, onward } = await heldDrop(false)
    let second: PlaceWrite | undefined
    try {
      await grace("web", 9, a, null)
      second = await onward()
      expect([shownIn(second), second.from]).toEqual([null, [stay(null, 0)]])
      await grace("web", 9, null, a)
    } finally {
      release()
    }
    expect(await first).toMatchObject({ status: "fulfilled" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(a, 1)], toSprint: c })
    expect(listOf(await client.fetchPlan("default"), KEY)).toBe(c)
  })

  it("goes from the backlog the read has the issue in after someone deleted the sprint the saved drop put it in", async () => {
    const { client, post, cookies, a, version, c, first, release, onward } = await heldDrop(true)
    try {
      const deleted = await post(
        "/api/sprints/delete",
        { org: "acme", sprint: a, version },
        cookies.grace,
      )
      expect(deleted.status).toBe(200)
      const second = await onward()
      expect([shownIn(second), second.from]).toEqual([null, [stay(null, 2)]])
    } finally {
      release()
    }
    expect(await first).toMatchObject({ status: "fulfilled" })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(null, 2)], toSprint: c })
    expect(listOf(await client.fetchPlan("default"), KEY)).toBe(c)
  })
})

describe("a placement after the member's deletion of its sprint that a gateway refused", () => {
  for (const code of ["proxy_refusal", "sprint_not_found"]) {
    it(`takes a 403 with ${code} as not saved, so the placement names no backlog the deletion would have returned the issue to, and is refused once someone moved the issue there`, async () => {
      const { post, cookies, forgejo, readNow } = await session()
      const a = await addSprint(post, { name: "Sprint A" })
      const b = await addSprint(post, { name: "Sprint B" })
      const c = await addSprint(post, { name: "Sprint C" })
      expect((await post("/api/plan/place", sprintPlacement("api", 2, a.id))).status).toBe(200)
      const worker = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
      const client = orgClient(
        async (path, init) =>
          path === "/api/sprints/delete"
            ? Response.json(
                { error: "Gateway could not complete the request", code },
                { status: 403 },
              )
            : worker(path, init),
        cookies.ada,
      )
      await client.readPlan("default")
      const deletion = client.changeSprint("default", a.id, "SprintDelete")
      if (!isSprintDelete(deletion)) throw new Error("not a deletion")
      const put = (toSprint: number) =>
        client.place("default", { key: "acme/api#2", toSprint, target: BOTTOM })
      const previous = put(b.id)
      const last = put(c.id)
      expect([shownIn(previous), shownIn(last)]).toEqual([null, b.id])

      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { status: 403, code },
      })
      const issue = { repoId: PLAN_REPO_IDS.api ?? 0, number: 2 }
      expect(endedAs(orgQueue(client.queryClient, "acme"))(deletion, issue)).toEqual({
        _tag: "notSaved",
      })
      expect(await client.fail()).toMatchObject({ reason: { code: "forgejo_failed" } })
      const out = sprintPlacement("api", 2, null, { from: await readNow("api", 2, a.id) })
      expect((await post("/api/plan/place", out, cookies.grace)).status).toBe(200)

      await refusedOnce(client)
      // The move to B that Tabulo failed may have been saved behind a gateway's same answer.
      expect(client.sent.at(-1)?.body).toMatchObject({
        from: [stay(a.id, 1), stay(b.id, 2)],
        toSprint: c.id,
      })
      const plan = await client.fetchPlan("default")
      expect(listOf(plan, "acme/api#2")).toBeNull()
      expect(plan.sprints.map((sprint) => sprint.id)).toContain(a.id)
    })
  }
})

describe("a placement after the member's deletion of the sprint its issue was in", () => {
  /**
   * api#2 is in Sprint A. ada deletes A and then moves api#2 on to Sprint C, which the page shows
   * from the backlog, where the deletion on its way puts it. Before the deletion reaches the
   * server, grace moves api#2 to the backlog herself (`graceMoves`), and may then delete A first
   * (`graceDeletes`).
   */
  const deletedThenPlaced = async (graceMoves: boolean, graceDeletes: boolean) => {
    const { post, cookies, forgejo, readNow } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    const c = await addSprint(post, { name: "Sprint C" })
    expect((await post("/api/plan/place", sprintPlacement("api", 2, a.id))).status).toBe(200)
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.readPlan("default")
    client.changeSprint("default", a.id, "SprintDelete")
    const onward = client.place("default", { key: "acme/api#2", toSprint: c.id, target: BOTTOM })
    expect(shownIn(onward)).toBeNull()
    if (graceMoves) {
      const out = sprintPlacement("api", 2, null, { from: await readNow("api", 2, a.id) })
      expect((await post("/api/plan/place", out, cookies.grace)).status).toBe(200)
    }
    if (graceDeletes) {
      const deleted = { org: "acme", sprint: a.id, version: a.version }
      expect((await post("/api/sprints/delete", deleted, cookies.grace)).status).toBe(200)
    }
    return { client, onward, a, c }
  }

  it("is refused, and grace's move stays, once grace moved the issue out of the sprint before ada's deletion and deleted the sprint first, so ada's deletion answers 404", async () => {
    const { client, onward } = await deletedThenPlaced(true, true)

    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 404, code: "sprint_not_found" },
    })
    await refusedOnce(client)
    expect(client.notice(onward)).toEqual({
      tone: "warning",
      title: { before: "", issue: { repo: "api", number: 2 }, after: " did not move" },
      detail: `Its place in the plan no longer matches the move. ${READS_AGAIN}`,
    })
    const plan = await client.fetchPlan("default")
    expect(plan.items.find((item) => item.key === "acme/api#2")?.plan).toMatchObject(stay(null, 2))
  })

  // By design: the deletion names no issue, yet it may have returned api#2 to the backlog itself,
  // as it does an issue that joined the sprint after the server read it, so ada's placement names
  // the backlog one change of list on, where grace's single move left the issue.
  it("is taken, though grace moved the issue to the backlog before ada's deletion was saved, which then returned no issue", async () => {
    const { client, onward, a, c } = await deletedThenPlaced(true, false)

    expect(await client.step()).toMatchObject({ status: "fulfilled", value: { returned: [] } })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({
      from: [stay(a.id, 1), stay(null, 2)],
      toSprint: c.id,
    })
    expect(client.notice(onward)).toBeUndefined()
    const plan = await client.fetchPlan("default")
    expect(plan.items.find((item) => item.key === "acme/api#2")?.plan).toMatchObject(stay(c.id, 3))
  })

  it("goes from the backlog the deletion's answer returned the issue to, and the server takes it", async () => {
    const { client, c } = await deletedThenPlaced(false, false)

    expect(await client.step()).toMatchObject({
      status: "fulfilled",
      value: { returned: [{ key: "acme/api#2", plan: stay(null, 2) }] },
    })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(null, 2)], toSprint: c.id })
    const plan = await client.fetchPlan("default")
    expect(plan.items.find((item) => item.key === "acme/api#2")?.plan).toMatchObject(stay(c.id, 3))
  })

  it("shows an issue its read had as New in the backlog once its deletion's answer names it, and the next placement goes from there", async () => {
    const { post, cookies, forgejo } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    const c = await addSprint(post, { name: "Sprint C" })
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.readPlan("default")
    // Grace plans api#2 after ada read the plan, which has it New.
    const planned = sprintPlacement("api", 2, a.id)
    expect((await post("/api/plan/place", planned, cookies.grace)).status).toBe(200)
    client.changeSprint("default", a.id, "SprintDelete")

    expect(await client.step()).toMatchObject({
      status: "fulfilled",
      value: { returned: [{ key: "acme/api#2", plan: stay(null, 2) }] },
    })
    const stored = await client.fetchPlan("default")
    const shown = client.views().plans.get("default")
    expect(shown?.items.find((item) => item.key === "acme/api#2")?.plan).toEqual(
      stored.items.find((item) => item.key === "acme/api#2")?.plan,
    )
    client.place("default", { key: "acme/api#2", toSprint: c.id, target: BOTTOM })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(null, 2)], toSprint: c.id })
  })

  it("is refused once grace's deletion of the sprint first returned the issue, which ada's deletion then cannot", async () => {
    const { client, onward, a } = await deletedThenPlaced(false, true)

    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 404, code: "sprint_not_found" },
    })
    await refusedOnce(client)
    expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(a.id, 1)] })
    expect(client.notice(onward)?.detail).toBe(
      `Its place in the plan no longer matches the move. ${READS_AGAIN}`,
    )
  })
})

describe("a placement's notice after a gateway's answer", () => {
  /**
   * ada moves api#2 from the backlog to Sprint A, then on to Sprint B, which the server saves and a
   * gateway answers 502 with `code`, and fails the plan's reads while `readsFail`.
   */
  const lostOnward = async (code: string, readsFail: boolean) => {
    const { post, cookies, forgejo } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    const b = await addSprint(post, { name: "Sprint B" })
    expect((await post("/api/plan/place", sprintPlacement("api", 2, null))).status).toBe(200)
    const worker = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    let placed = 0
    const reads = { fail: false }
    const client = orgClient(async (path, init) => {
      if (reads.fail && path.startsWith("/api/plan?")) {
        return Response.json({ error: "Bad gateway" }, { status: 502 })
      }
      const response = await worker(path, init)
      if (path !== "/api/plan/place" || ++placed !== 2) return response
      expect(response.status).toBe(200)
      reads.fail = readsFail
      return Response.json({ error: "Gateway lost the upstream response", code }, { status: 502 })
    }, cookies.ada)
    await client.readPlan("default")
    const put = (toSprint: number) =>
      client.place("default", { key: "acme/api#2", toSprint, target: BOTTOM })
    put(a.id)
    const onward = put(b.id)
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { status: 502, code },
    })
    return { client, onward, reads, b }
  }

  for (const code of ["sprint_not_found", "UPSTREAM_TIMEOUT"]) {
    it(`says a placement saved behind a gateway's 502 with ${code} could not be confirmed, until a read of the plan shows the issue where ada put it`, async () => {
      const { client, onward, reads, b } = await lostOnward(code, true)

      expect(client.notice(onward)).toEqual({
        tone: "warning",
        title: {
          before: "Could not confirm the move of ",
          issue: { repo: "api", number: 2 },
          after: "",
        },
        detail: "Gateway lost the upstream response. Refreshing the plan…",
      })
      reads.fail = false
      const plan = await client.readPlan("default")
      expect(listOf(plan, "acme/api#2")).toBe(b.id)
      expect(client.notice(onward)).toBeUndefined()
    })
  }

  it("says nothing of a placement saved behind a gateway's 502 once the plan, read again as it ended, shows the issue where ada put it", async () => {
    const { client, onward, b } = await lostOnward("UPSTREAM_TIMEOUT", false)

    expect(listOf(client.views().plans.get("default"), "acme/api#2")).toBe(b.id)
    expect(client.notice(onward)).toBeUndefined()
  })

  it("says the sprint is being deleted when it withholds Retry into a sprint the member's deletion on its way removes, which may still fail", async () => {
    const { client, sprint } = await setUp()
    const into = client.place("default", { key: "acme/api#2", toSprint: sprint.id, target: BOTTOM })
    client.changeSprint("default", sprint.id, "SprintDelete")
    expect(await client.refuse()).toMatchObject({ reason: { code: "proxy_refusal" } })
    expect(client.notice(into)).toEqual({
      tone: "error",
      title: { before: "Could not move ", issue: { repo: "api", number: 2 }, after: "" },
      detail:
        "Gateway refused the request. The sprint is being deleted, so Retry would change nothing.",
    })
    expect(client.retry(into)).toBeNull()
    expect(await client.fail()).toMatchObject({ reason: { code: "forgejo_failed" } })
    const plan = await client.fetchPlan("default")
    expect(plan.sprints.map((each) => each.id)).toContain(sprint.id)
  })
})

describe("a placement after the member's placements whose request named only some of the lists", () => {
  /**
   * ada moves api#2 from the backlog through Sprints 1 to 17, and a gateway fails the first sixteen
   * before the worker, so the move into Sprint 17 may find api#2 in many lists and names only the
   * `MAX_FROM_LISTS` with the most list changes: not the backlog, where api#2 still is.
   */
  const trimmed = async (count: number) => {
    const { post, cookies, forgejo } = await session()
    const sprints: Array<Sprint> = []
    for (let n = 1; n <= count; n += 1) sprints.push(await addSprint(post, { name: `Sprint ${n}` }))
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.readPlan("default")
    const put = (sprint: Sprint) =>
      client.place("default", { key: "acme/api#2", toSprint: sprint.id, target: BOTTOM })
    const writes = sprints.slice(0, 17).map(put)
    for (let turn = 0; turn < 16; turn += 1) {
      expect(await client.failAtGateway()).toMatchObject({ status: "rejected" })
    }
    return { client, post, cookies, sprints, writes, put }
  }

  it("says the issue's place no longer matches the move when the one that named only some is refused", async () => {
    const { client, writes } = await trimmed(17)

    await refusedOnce(client)
    const sent = client.sent.at(-1)?.body as { from: ReadonlyArray<InList> }
    expect(sent.from).toHaveLength(MAX_FROM_LISTS)
    expect(sent.from).not.toContainEqual(stay(null, 0))
    expect(client.notice(writes[16] as PlaceWrite)?.detail).toBe(
      `Its place in the plan no longer matches the move. Its move to Sprint 16 may not have been saved. ${READS_AGAIN}`,
    )
  })

  it("sends a Retry of the one that named only some from the same lists, and words its refusal as any other", async () => {
    const { client, writes } = await trimmed(17)
    expect(await client.refuse()).toMatchObject({ reason: { code: "proxy_refusal" } })
    const failed = client.failedRequests.at(-1)?.body as { from: ReadonlyArray<InList> }
    expect(failed.from).toHaveLength(MAX_FROM_LISTS)

    const retry = client.retry(writes[16] as PlaceWrite)
    expect(retry).toMatchObject({ _tag: "Place" })
    await refusedOnce(client)
    expect(client.sent.at(-1)?.body).toMatchObject({ from: failed.from })
    expect(client.notice(retry as PlaceWrite)?.detail).toBe(
      `Its place in the plan no longer matches the move. ${READS_AGAIN}`,
    )
  })

  it("takes the earlier one, whose answer was lost, to have moved the issue only from the lists it named, so it is refused, and grace's move stays, once grace moved the issue from a list that one did not name", async () => {
    const { client, post, cookies, sprints, put } = await trimmed(18)
    const last = put(sprints[17] as Sprint)
    expect(last.before).toHaveLength(1)

    // The server refuses the move into Sprint 17, which does not name the backlog, and the answer
    // is lost.
    expect(await client.lose()).toMatchObject({ status: "rejected" })
    const earlier = client.sent.at(-1)?.body as { from: ReadonlyArray<InList> }
    expect(earlier.from).not.toContainEqual(stay(null, 0))
    const into17 = sprintPlacement("api", 2, (sprints[16] as Sprint).id)
    expect((await post("/api/plan/place", into17, cookies.grace)).status).toBe(200)

    // The sixteen placements before it, whose answers were lost, may still land after the read it
    // was made on, so it names the lists they may leave the issue in, more than a request names,
    // and none where grace's move put it.
    await refusedOnce(client)
    const sent = client.sent.at(-1)?.body as { from: ReadonlyArray<InList> }
    expect(sent.from).toHaveLength(MAX_FROM_LISTS)
    expect(sent.from).not.toContainEqual(stay((sprints[16] as Sprint).id, 1))
    const plan = await client.fetchPlan("default")
    expect(plan.items.find((item) => item.key === "acme/api#2")?.plan).toMatchObject(
      stay((sprints[16] as Sprint).id, 1),
    )
  })
})

describe("a placement after reads and answers that land in another order than they were made", () => {
  const KEY = "acme/api#2"
  /** The list and count the views have api#2 in. */
  const shownStay = (client: OrgClient) => {
    const plan = client.views().plans.get("default")
    return planList(plan?.items.find((item) => item.key === KEY)?.plan ?? null)
  }

  it("shows the issue as the read with the most list changes has it once a read made before it lands after it, and goes from there", async () => {
    const { post, cookies, forgejo } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    const b = await addSprint(post, { name: "Sprint B" })
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    const board = { kind: "board", board: "default" } as const
    const plan = { kind: "plan", board: "default" } as const
    // The board's read takes its answer with api#2 in the backlog, and lands only after grace moved
    // api#2 into A and the plan's read, made after that, landed.
    await client.open(board)
    client.close(board)
    const into = sprintPlacement("api", 2, a.id)
    expect((await post("/api/plan/place", into, cookies.grace)).status).toBe(200)
    await client.open(plan)
    await client.land(plan)
    expect(shownStay(client)).toEqual(stay(a.id, 1))
    await client.land(board)
    expect([client.reading(), client.queued()]).toEqual([[], []])

    expect(shownStay(client)).toEqual(stay(a.id, 1))
    const onward = client.place("default", { key: KEY, toSprint: b.id, target: BOTTOM })
    expect(onward.from).toEqual([stay(a.id, 1)])
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(shownStay(client)).toEqual(stay(b.id, 2))
  })

  it("keeps the plan a newer read has, which waits for the answer to a board move made before it, and goes from there", async () => {
    const { post, cookies, forgejo, readNow } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    const b = await addSprint(post, { name: "Sprint B" })
    const c = await addSprint(post, { name: "Sprint C" })
    const worker = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    let reach = () => {}
    const reached = new Promise<void>((resolve) => {
      reach = resolve
    })
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const client = orgClient(async (path, init) => {
      const response = await worker(path, init)
      if (path === "/api/board/move") {
        reach()
        await released
      }
      return response
    }, cookies.ada)
    await client.readPlan("default")
    client.place("default", { key: KEY, toSprint: a.id, target: BOTTOM })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    await client.readBoard("default")
    // ada moves api#2 to To do on the board; the server saves it, and its answer, with api#2 in A,
    // is held back while grace moves api#2 on to B and ada opens the plan, whose read waits for it.
    client.move("default", { key: KEY, toColumn: "todo", target: { _tag: "End", end: "top" } })
    const moved = client.step()
    await reached
    const plan = { kind: "plan", board: "default" } as const
    try {
      const on = sprintPlacement("api", 2, b.id, { from: await readNow("api", 2, a.id) })
      expect((await post("/api/plan/place", on, cookies.grace)).status).toBe(200)
      await client.open(plan)
      expect(client.reading()).toEqual([])
    } finally {
      release()
    }
    expect(await moved).toMatchObject({ status: "fulfilled" })
    await client.landAll()

    expect(shownStay(client)).toEqual(stay(b.id, 2))
    const onward = client.place("default", { key: KEY, toSprint: c.id, target: BOTTOM })
    expect(onward.from).toEqual([stay(b.id, 2)])
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.notice(onward)).toBeUndefined()
    const server = await client.fetchPlan("default")
    expect(server.items.find((item) => item.key === KEY)?.plan).toMatchObject(stay(c.id, 3))
  })
})

describe("a placement after the member's placement that failed with one of Tabulo's own errors of 500 and above", () => {
  /**
   * api#2 in the backlog. ada moves it into A, then on to B while the first is on its way. The
   * first ends with `answer`, by `how`: a gateway that answers it in place of the server's saved
   * answer, or Tabulo before the server writes anything.
   */
  const onward = async (answer: { status: number; code: string }, how: "saved" | "before") => {
    const { post, cookies, forgejo } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    const b = await addSprint(post, { name: "Sprint B" })
    expect((await post("/api/plan/place", sprintPlacement("api", 2, null))).status).toBe(200)
    const worker = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    let first = true
    const client = orgClient(async (path, init) => {
      if (path !== "/api/plan/place" || !first) return worker(path, init)
      first = false
      if (how === "saved") expect((await worker(path, init)).status).toBe(200)
      return Response.json({ error: "Upstream failed", code: answer.code }, answer)
    }, cookies.ada)
    await client.readPlan("default")
    const put = (toSprint: number) =>
      client.place("default", { key: "acme/api#2", toSprint, target: BOTTOM })
    put(a.id)
    const last = put(b.id)
    expect(await client.step()).toMatchObject({ status: "rejected", reason: answer })
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    expect(client.sent.at(-1)?.body).toMatchObject({
      from: [stay(null, 0), stay(a.id, 1)],
      toSprint: b.id,
    })
    expect(client.notice(last)).toBeUndefined()
    const plan = await client.fetchPlan("default")
    return { plan: plan.items.find((item) => item.key === "acme/api#2")?.plan, b: b.id }
  }

  for (const answer of [
    { status: 502, code: "forgejo_failed" },
    { status: 503, code: "board_read_failed" },
  ]) {
    it(`takes it as one that may have been saved, so the next goes from where it put the issue too, once a gateway answered ${answer.status} ${answer.code} after the server saved it`, async () => {
      const { plan, b } = await onward(answer, "saved")
      expect(plan).toMatchObject(stay(b, 2))
    })

    it(`goes from where the issue stayed too, once Tabulo answered ${answer.status} ${answer.code} before the server wrote anything`, async () => {
      const { plan, b } = await onward(answer, "before")
      expect(plan).toMatchObject(stay(b, 1))
    })
  }
})

describe("a placement's notice after one of Tabulo's own errors of 500 and above over a saved write", () => {
  it("offers no Retry of a reorder within a sprint, which would undo another member's later reorder", async () => {
    const { post, cookies, forgejo } = await session()
    const a = await addSprint(post, { name: "Sprint A" })
    for (const number of [1, 2]) {
      expect((await post("/api/plan/place", sprintPlacement("api", number, a.id))).status).toBe(200)
    }
    const worker = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    const order = async () =>
      (await client.fetchPlan("default")).items
        .filter((item) => item.plan?.sprint === a.id)
        .sort((x, y) => ((x.plan?.rank ?? "") < (y.plan?.rank ?? "") ? -1 : 1))
        .map((item) => item.number)
    // grace puts api#2 back below api#1, which keeps its list and count, before the plan reads
    // itself again, so the read shows api#2 where ada's lost move did not put it.
    const back = sprintPlacement("api", 2, a.id, { from: [stay(a.id, 1)], place: BOTTOM })
    let lose = true
    const client = orgClient(async (path, init) => {
      const answer = await worker(path, init)
      if (path !== "/api/plan/place" || !lose) return answer
      lose = false
      expect(answer.status).toBe(200)
      expect(await order()).toEqual([2, 1])
      expect((await post("/api/plan/place", back, cookies.grace)).status).toBe(200)
      return Response.json(
        { error: "Forgejo did not answer.", code: "forgejo_failed" },
        { status: 502 },
      )
    }, cookies.ada)
    await client.readPlan("default")
    const first = client.place("default", {
      key: "acme/api#2",
      toSprint: a.id,
      target: { _tag: "End", end: "top" },
    })
    expect(await client.step()).toMatchObject({ reason: { status: 502 } })

    expect(client.notice(first)).toMatchObject({
      tone: "warning",
      title: { before: "Could not confirm the move of " },
    })
    expect(client.retry(first)).toBeNull()
    expect(client.queued()).toEqual([])
    expect(await order()).toEqual([1, 2])
  })
})

describe("a Retry of a placement after the member's write before it ended", () => {
  for (const cause of ["deletion", "placement"] as const) {
    it(`sends the request that failed again, which the server saves, after the member's ${cause === "deletion" ? "deletion of the issue's sprint that Tabulo failed" : "placement a gateway failed"}`, async () => {
      const { post, cookies, forgejo } = await session()
      const a = await addSprint(post, { name: "Sprint A" })
      const b = await addSprint(post, { name: "Sprint B" })
      const start = cause === "deletion" ? a.id : null
      expect((await post("/api/plan/place", sprintPlacement("api", 2, start))).status).toBe(200)
      const client = orgClient(
        tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
        cookies.ada,
      )
      await client.readPlan("default")
      const place = (toSprint: number) =>
        client.place("default", { key: "acme/api#2", toSprint, target: BOTTOM })
      if (cause === "deletion") client.changeSprint("default", a.id, "SprintDelete")
      else place(a.id)
      const onward = place(b.id)
      if (cause === "deletion") {
        expect(await client.fail()).toMatchObject({ reason: { code: "forgejo_failed" } })
      } else {
        expect(await client.failAtGateway()).toMatchObject({ status: "rejected" })
      }
      expect(await client.refuse()).toMatchObject({ reason: { code: "proxy_refusal" } })
      // The deletion may have returned api#2 from A to the backlog, since a gateway may answer
      // Tabulo's own 502 after a save; the placement may have moved it to A from the backlog.
      const from =
        cause === "deletion" ? [stay(a.id, 1), stay(null, 2)] : [stay(null, 0), stay(a.id, 1)]
      expect(client.failedRequests.at(-1)?.body).toMatchObject({ from, toSprint: b.id })
      expect(client.notice(onward)?.retry).toMatchObject({ from })

      const retry = client.retry(onward) as PlaceWrite
      expect(retry).toMatchObject({ _tag: "Place", from })
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      expect(client.sent.at(-1)?.body).toMatchObject({ from, toSprint: b.id })
      expect(client.notice(retry)).toBeUndefined()
      expect(listOf(await client.fetchPlan("default"), "acme/api#2")).toBe(b.id)
    })
  }
})

describe("the notice of a Retry the server refused for the list the failed placement named", () => {
  // The Retry names the list the first try named, from before the page's last read, so its notice
  // names neither who moved the issue nor when: only that its place no longer matches the move.
  it.each([true, false])(
    "says only that the issue's place no longer matches the move, also when the page read grace's move before the Retry (%s)",
    async (readFirst) => {
      const { post, cookies, forgejo } = await session()
      const a = await addSprint(post, { name: "Sprint A" })
      const b = await addSprint(post, { name: "Sprint B" })
      const grace = async (number: number, toSprint: number | null) => {
        const placement = sprintPlacement("api", number, toSprint, { from: [stay(null, 0)] })
        expect((await post("/api/plan/place", placement, cookies.grace)).status).toBe(200)
      }
      // api#1 is in the backlog, and 199 issues of a repository the board does not read fill A
      // but one.
      await grace(1, null)
      await env.DB.batch(
        generateNKeysBetween(null, "a0", 199).map((rank, index) =>
          env.DB.prepare(
            `INSERT INTO issue_plans (org, repo_id, number, rank, sprint_id, list_changes,
               updated_at, updated_by)
             VALUES ('acme', 999999, ?1, ?2, ?3, 1, 0, 'grace')`,
          ).bind(index + 1, rank, a.id),
        ),
      )
      const client = orgClient(
        tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
        cookies.ada,
      )
      const view = { kind: "plan", board: "default" } as const
      await client.open(view)
      await client.landAll()
      // grace's api#2 fills A, so ada's move of api#1 there is refused and offers Retry.
      await grace(2, a.id)
      const first = client.place("default", { key: "acme/api#1", toSprint: a.id, target: BOTTOM })
      expect(await client.step()).toMatchObject({
        status: "rejected",
        reason: { code: "sprint_full" },
      })
      await client.landAll()
      expect(client.notice(first)?.retry).toBeDefined()
      // grace moves api#1 to B, before or after the read that ada's move of api#2 out of A ends
      // with, so the page shows api#1 in B or in the backlog when ada chooses Retry.
      if (readFirst) await grace(1, b.id)
      client.place("default", { key: "acme/api#2", toSprint: null, target: BOTTOM })
      expect(await client.step()).toMatchObject({ status: "fulfilled" })
      await client.landAll()
      if (!readFirst) await grace(1, b.id)
      const shown = listOf(client.views().plans.get("default"), "acme/api#1")
      expect(shown).toBe(readFirst ? b.id : null)

      const retry = client.retry(first) as PlaceWrite
      expect(await client.step()).toMatchObject(PLAN_CHANGED)
      expect(client.sent.at(-1)?.body).toMatchObject({ from: [stay(null, 0)], toSprint: a.id })
      expect(client.notice(retry)).toEqual({
        tone: "warning",
        title: { before: "", issue: { repo: "api", number: 1 }, after: " did not move" },
        detail: `Its place in the plan no longer matches the move. ${READS_AGAIN}`,
      })
      await client.landAll()
      expect(listOf(await client.fetchPlan("default"), "acme/api#1")).toBe(b.id)
      client.close(view)
    },
  )
})

describe("the notice of a placement someone else's change refused after the member's placement before it", () => {
  const causes = {
    targetDeleted: "deleted the sprint it goes to",
    movedBack: "moved the issue back",
    neighbourMoved: "moved the issue it was dropped beside",
  } as const
  /** What the server answers for each cause, and what the notice says of it. */
  const refusals = {
    targetDeleted: {
      reason: { status: 409, code: "sprint_not_found" },
      title: "The sprint was deleted before the move could be saved",
      said: "Someone deleted it meanwhile",
      readsAgain: false,
    },
    movedBack: {
      reason: { status: 409, code: "plan_changed" },
      title: { before: "", issue: { repo: "api", number: 1 }, after: " did not move" },
      said: "Its place in the plan no longer matches the move",
      readsAgain: true,
    },
    neighbourMoved: {
      reason: { status: 409, code: "neighbour_moved" },
      title: "The plan changed before the move could be saved",
      said: "An issue it was dropped beside moved meanwhile",
      readsAgain: true,
    },
  } as const
  for (const firstEnd of ["step", "lose"] as const) {
    for (const cause of ["targetDeleted", "movedBack", "neighbourMoved"] as const) {
      it(`says why once someone else ${causes[cause]}, after the member's placement before it ${firstEnd === "step" ? "was saved" : "was saved and its answer lost"}`, async () => {
        const { post, cookies, forgejo, readNow } = await session()
        const x = await addSprint(post, { name: "Sprint X" })
        const a = await addSprint(post, {
          name: "Sprint A",
          startsOn: "2026-11-23",
          endsOn: "2026-12-04",
        })
        const c = await addSprint(post, {
          name: "Sprint C",
          startsOn: "2026-12-07",
          endsOn: "2026-12-18",
        })
        expect((await post("/api/plan/place", sprintPlacement("api", 1, x.id))).status).toBe(200)
        expect((await post("/api/plan/place", sprintPlacement("api", 2, c.id))).status).toBe(200)
        const client = orgClient(
          tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
          cookies.ada,
        )
        await client.readPlan("default")
        const key = "acme/api#1"
        client.place("default", { key, toSprint: a.id, target: BOTTOM })
        const onward = client.place("default", {
          key,
          toSprint: c.id,
          target:
            cause === "neighbourMoved"
              ? { _tag: "Between", afterKey: "acme/api#2", beforeKey: null }
              : BOTTOM,
        })
        expect(await client[firstEnd]()).toMatchObject({
          status: firstEnd === "step" ? "fulfilled" : "rejected",
        })
        if (cause === "targetDeleted") {
          const version = (await client.fetchPlan("default")).sprints.find(
            (each) => each.id === c.id,
          )?.version
          const deleted = { org: "acme", sprint: c.id, version }
          expect((await post("/api/sprints/delete", deleted, cookies.grace)).status).toBe(200)
        } else {
          const [repo, number, inSprint, toSprint] =
            cause === "movedBack"
              ? (["api", 1, a.id, x.id] as const)
              : (["api", 2, c.id, null] as const)
          const from = await readNow(repo, number, inSprint)
          const placement = sprintPlacement(repo, number, toSprint, { from })
          expect((await post("/api/plan/place", placement, cookies.grace)).status).toBe(200)
        }

        const refused = refusals[cause]
        expect(await client.step()).toMatchObject({ status: "rejected", reason: refused.reason })
        const readsAgain = refused.readsAgain ? ` ${READS_AGAIN}` : ""
        const unsure = "Its move to Sprint A may not have been saved."
        expect(client.notice(onward)).toEqual(
          firstEnd === "step"
            ? {
                tone: "warning",
                title: refused.title,
                // A refusal of the lists it named says why of the issue, which the title names.
                detail:
                  cause === "movedBack"
                    ? `${refused.said}.${readsAgain}`
                    : `${refused.said}, so api#1 did not move.${readsAgain}`,
              }
            : cause === "targetDeleted"
              ? {
                  tone: "warning",
                  title: refused.title,
                  detail: `${refused.said}, so api#1 did not move. ${unsure}`,
                }
              : {
                  tone: "warning",
                  title: {
                    before: "Could not move ",
                    issue: { repo: "api", number: 1 },
                    after: " to Sprint C",
                  },
                  detail: `${refused.said}. ${unsure}${readsAgain}`,
                },
        )
      })
    }
  }
})

describe("a placement's Retry into a sprint as both reads of its board show it", () => {
  /**
   * A member who read the default board's plan while it had no sprint, and whose page then learns
   * of Sprint A by a read of the board alone. Someone adds Sprint A, fills it but for one place
   * with 199 issues of a repository the board does not read, and starts it; and the page reads the
   * board, which shows it active. grace's api#2 then fills it.
   */
  const startedSinceThePlan = async () => {
    const { post, cookies, forgejo } = await session()
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    expect((await client.readPlan("default")).sprints).toEqual([])
    const a = await addSprint(post, { name: "Sprint A" })
    await env.DB.batch(
      generateNKeysBetween(null, "a0", 199).map((rank, index) =>
        env.DB.prepare(
          `INSERT INTO issue_plans (org, repo_id, number, rank, sprint_id, list_changes,
             updated_at, updated_by)
           VALUES ('acme', 999999, ?1, ?2, ?3, 1, 0, 'grace')`,
        ).bind(index + 1, rank, a.id),
      ),
    )
    expect(
      (await post("/api/sprints/start", { org: "acme", sprint: a.id, version: a.version })).status,
    ).toBe(200)
    expect((await client.readBoard("default")).sprint?.id).toBe(a.id)
    const placement = sprintPlacement("api", 2, a.id, { from: [stay(null, 0)] })
    expect((await post("/api/plan/place", placement, cookies.grace)).status).toBe(200)
    return { client, post, a }
  }

  it("offers Retry into a sprint that only a newer read of the board shows started, which the server refused as full", async () => {
    const { client, a } = await startedSinceThePlan()
    // The Plan page shows Sprint A, which the plan's read does not list.
    expect(
      client
        .views()
        .plans.get("default")
        ?.sprints.map((sprint) => sprint.id),
    ).toEqual([a.id])
    const first = client.place("default", { key: "acme/api#1", toSprint: a.id, target: BOTTOM })
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { code: "sprint_full" },
    })
    expect(client.notice(first)).toMatchObject({
      detail: expect.stringContaining("Sprint A is full"),
      retry: { placement: { toSprint: a.id } },
    })
    expect(client.retry(first)).toMatchObject({ _tag: "Place", placement: { toSprint: a.id } })
  })

  it("withholds Retry into a sprint a newer read of the board shows ended, which the plan's read lists active", async () => {
    const { client, post, a } = await startedSinceThePlan()
    await client.readPlan("default")
    const first = client.place("default", { key: "acme/api#1", toSprint: a.id, target: BOTTOM })
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { code: "sprint_full" },
    })
    expect(client.notice(first)?.retry).toBeDefined()
    // Someone closes Sprint A, and the page reads the board, not the plan, which still lists it.
    const close = { org: "acme", sprint: a.id, version: a.version + 1, rollover: null }
    expect((await post("/api/sprints/close", close)).status).toBe(200)
    expect((await client.readBoard("default")).sprint).toBeNull()
    expect(client.views().plans.get("default")?.sprints).toEqual([])

    expect(client.retry(first)).toBeNull()
    expect(client.queued()).toEqual([])
  })
})
