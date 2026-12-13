import { QueryObserver } from "@tanstack/react-query"
import { beforeEach, describe, expect, it } from "vitest"
import { columnCards, type ShownBoard } from "../src/client/board/board-view.ts"
import { estimatedAgain, NeighbourNotSaved, notSavedBeside } from "../src/client/board/writes.ts"
import {
  dropNeighbours,
  dropPlace,
  estimateSaid,
  planLists,
  planQueryKey,
  type ShownPlan,
} from "../src/client/plan/plan-view.ts"
import { identityKey, MAX_BOARDS, type Plan } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo, review } from "./fixtures.ts"
import { type Call, defaultBoardRepos, postJson, signIn, tabulo } from "./harness.ts"
import { deferred, type OrgClient, orgClient } from "./org-client.ts"
import { clearQueuedPlan } from "./plan-client.ts"
import {
  addSprint,
  PLAN_REPO_IDS,
  planOrg,
  session as planSession,
  sprintPlacement,
} from "./plan-session.ts"

// An estimate set in the Plan page's preview goes in the organization's one queue with the board's
// moves and the Plan page's placements, shows at once on every board and plan through the
// projection, and sends only what the member set.

beforeEach(clearQueuedPlan)

/**
 * A member of acme whose default board shows acme/api, with issues 1 to 4 in Todo. `planned`
 * get plans in this order, one directly after another; the rest are New. The client's requests go
 * through `through`.
 */
const session = async (
  planned: ReadonlyArray<number>,
  through: (call: Call) => Call = (call) => call,
) => {
  const forgejo = createFakeForgejo({
    orgs: [acme([boardRepo("api", { issues: [1, 2, 3, 4].map((n) => boardIssue("api", n)) })])],
  })
  const worker = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
  const call = through(worker)
  const cookie = await signIn(worker, forgejo)
  await defaultBoardRepos(call, "acme")(cookie, ["api"])
  for (const number of planned) {
    const response = await postJson(call, cookie, "/api/plan/place", {
      org: "acme",
      board: "default",
      repo: "api",
      number,
      repoId: forgejo.issue("acme", "api", number)?.repository.id,
      from: [{ sprint: null, listChanges: 0 }],
      toSprint: null,
      place: { _tag: "End", end: "bottom" },
    })
    expect(response.status).toBe(200)
  }
  const client = orgClient(call, cookie)
  await client.readBoard("default")
  await client.readPlan("default")
  return client
}

const short = (key: string) => key.replace("acme/", "")

/** The plan's backlog and New, in order. */
const listsOf = (plan: ShownPlan | undefined) => {
  const lists = planLists(plan ?? { items: [], sprints: [], unlisted: {} })
  return {
    backlog: lists.backlog.map((item) => short(item.key)),
    fresh: lists.fresh.map((item) => short(item.key)),
  }
}

/** The board's planned cards in `column`, in order. */
const plannedIn = (board: ShownBoard | undefined, column = "todo") =>
  columnCards(board?.cards ?? [], column)
    .filter((card) => card.plan !== null)
    .map((card) => short(card.key))

/** The points of each issue `plan` lists, by short key. */
const pointsOf = (plan: ShownPlan | undefined) =>
  Object.fromEntries(
    (plan?.items ?? []).map((item) => [short(item.key), item.plan?.points ?? null]),
  )

const fulfilled = { status: "fulfilled" }

const BOTTOM = { _tag: "End", end: "bottom" } as const

describe("an estimate on its way", () => {
  it("shows a New issue last in the backlog and in its column at once, where the server puts it", async () => {
    const client = await session([1, 2])

    client.estimate("default", "acme/api#3", 5)

    const shown = client.views()
    expect(listsOf(shown.plans.get("default"))).toEqual({
      backlog: ["api#1", "api#2", "api#3"],
      fresh: ["api#4"],
    })
    expect(plannedIn(shown.boards.get("default"))).toEqual(["api#1", "api#2", "api#3"])
    expect(pointsOf(shown.plans.get("default"))).toMatchObject({ "api#3": 5 })
    expect(await client.settle()).toMatchObject([fulfilled])
    expect(client.sent).toEqual([
      {
        path: "/api/plan/points",
        body: { org: "acme", repo: "api", number: 3, repoId: 1, points: 5 },
      },
    ])
    const plan = await client.fetchPlan("default")
    expect(listsOf(plan)).toEqual(listsOf(shown.plans.get("default")))
    expect(pointsOf(plan)).toMatchObject({ "api#3": 5 })
    expect(plannedIn(await client.fetchBoard("default"))).toEqual(["api#1", "api#2", "api#3"])
  })

  it("keeps a planned issue's place, and the card keeps its points through a move on the board", async () => {
    const client = await session([1, 2, 3])

    client.estimate("default", "acme/api#2", 3)
    expect(listsOf(client.views().plans.get("default")).backlog).toEqual([
      "api#1",
      "api#2",
      "api#3",
    ])
    client.move("default", {
      key: "acme/api#2",
      toColumn: review.name,
      target: { _tag: "End", end: "top" },
    })

    const moved = client
      .views()
      .boards.get("default")
      ?.cards.find((c) => c.key === "acme/api#2")
    expect(moved).toMatchObject({ column: review.name, plan: { points: 3 } })
    expect(await client.settle()).toMatchObject([fulfilled, fulfilled])
    const board = await client.fetchBoard("default")
    expect(board.cards.find((card) => card.key === "acme/api#2")).toMatchObject({
      column: review.name,
      plan: { points: 3 },
    })
    expect(pointsOf(await client.fetchPlan("default"))).toMatchObject({ "api#2": 3 })
    expect(pointsOf(client.views().plans.get("default"))).toMatchObject({ "api#2": 3 })
  })

  it("goes before a placement made beside the issue it planned, which saves what the member saw", async () => {
    const client = await session([1])

    client.estimate("default", "acme/api#3", 8)
    client.place("default", {
      key: "acme/api#2",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#3" },
    })
    const seen = listsOf(client.views().plans.get("default"))
    expect(seen).toEqual({ backlog: ["api#1", "api#2", "api#3"], fresh: ["api#4"] })

    // The estimate's answer is stored before the placement queued behind it goes.
    expect(await client.step()).toMatchObject(fulfilled)
    const read = client.queryClient.getQueryData<Plan>(planQueryKey("acme", "default"))
    expect(pointsOf(read)).toMatchObject({ "api#3": 8 })
    expect(client.queued()).toHaveLength(1)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(listsOf(await client.fetchPlan("default"))).toEqual(seen)
  })

  it("shows nothing for a cleared estimate of a New issue, which the server leaves New", async () => {
    const client = await session([1])

    client.estimate("default", "acme/api#3", null)

    expect(listsOf(client.views().plans.get("default"))).toEqual({
      backlog: ["api#1"],
      fresh: ["api#2", "api#3", "api#4"],
    })
    expect(await client.settle()).toMatchObject([
      { status: "fulfilled", value: { key: "acme/api#3", plan: null } },
    ])
    expect(listsOf(await client.fetchPlan("default")).fresh).toEqual(["api#2", "api#3", "api#4"])
  })

  it("lets a later estimate of the same issue decide its points, also once the first fails", async () => {
    const client = await session([1])
    const first = client.estimate("default", "acme/api#1", 3)
    client.estimate("default", "acme/api#1", 8)
    expect(pointsOf(client.views().plans.get("default"))).toMatchObject({ "api#1": 8 })

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    // Its notice says nothing: the later estimate, on its way, decides.
    expect(estimatedAgain(first, client.waiting())).toBe(true)
    expect(await client.step()).toMatchObject(fulfilled)

    expect(pointsOf(await client.fetchPlan("default"))).toMatchObject({ "api#1": 8 })
  })
})

describe("what the page says of a saved estimate of an issue it showed New", () => {
  it.each([false, true])(
    "says it added the issue to the backlog only when the answer is the plan the estimate gave it, grace having placed it in a sprint first: %s",
    async (placed) => {
      const { post, forgejo, cookies } = await planSession()
      const b = await addSprint(post, { name: "Sprint B" })
      const client = orgClient(
        tabulo(forgejo.fetch, { clock: createFakeClock().clock }),
        cookies.ada,
      )
      const plan = await client.readPlan("default")
      expect(plan.items.find((item) => item.key === "acme/api#1")?.plan).toBeNull()
      // grace places api#1 in Sprint B after ada's page read the plan, which still shows it New.
      if (placed) {
        const placement = sprintPlacement("api", 1, b.id)
        expect((await post("/api/plan/place", placement, cookies.grace)).status).toBe(200)
      }

      const write = client.estimate("default", "acme/api#1", 5)
      expect(write.fromNew).toBe(true)
      expect(await client.step()).toMatchObject(fulfilled)

      const issue = { repo: "api", number: 1 }
      expect(client.estimateSaved(write)).toEqual(
        placed
          ? {
              tone: "success",
              title: { before: "Estimated ", issue, after: " at 5 points" },
              detail: "It keeps its place in the plan.",
            }
          : {
              tone: "success",
              title: { before: "Added ", issue, after: " to the backlog" },
              detail: "Estimated at 5 points.",
            },
      )
      const saved = await client.fetchPlan("default")
      expect(saved.items.find((item) => item.key === "acme/api#1")?.plan).toMatchObject({
        sprint: placed ? b.id : null,
        points: 5,
      })
    },
  )

  it("says nothing of an estimate of an issue it showed planned, which its preview tells", async () => {
    const client = await session([1])
    const write = client.estimate("default", "acme/api#1", 3)
    expect(await client.step()).toMatchObject(fulfilled)
    expect(client.estimateSaved(write)).toBeUndefined()
  })
})

describe("a failed estimate", () => {
  it("refuses a drop beside the New issue it planned, whose notice names the estimate", async () => {
    const client = await session([1])
    const estimate = client.estimate("default", "acme/api#3", 8)
    client.place("default", {
      key: "acme/api#2",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#3", beforeKey: null },
    })
    expect(listsOf(client.views().plans.get("default")).backlog).toEqual([
      "api#1",
      "api#3",
      "api#2",
    ])

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    const skipped = await client.step()

    expect(skipped).toMatchObject({ status: "rejected", reason: expect.any(NeighbourNotSaved) })
    const { reason } = skipped as { reason: NeighbourNotSaved }
    expect(reason.neighbour).toBe(estimate)
    expect(notSavedBeside(reason)).toBe(
      "It was placed next to api#3, whose estimate could not be confirmed.",
    )
    expect(client.sent).toEqual([])
    expect(listsOf(client.views().plans.get("default"))).toEqual({
      backlog: ["api#1"],
      fresh: ["api#2", "api#3", "api#4"],
    })
  })

  it("leaves a drop beside a planned issue alone, since the estimate did not place it", async () => {
    const client = await session([1, 2])
    client.estimate("default", "acme/api#2", 5)
    client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#2", beforeKey: null },
    })

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)

    const plan = await client.fetchPlan("default")
    expect(listsOf(plan).backlog).toEqual(["api#1", "api#2", "api#3"])
    expect(pointsOf(plan)).toMatchObject({ "api#2": null })
  })

  it("refuses a drop beside an issue that a placement on its way planned, whatever its estimate did", async () => {
    const client = await session([1])
    // Offline, the New api#2 goes to the top of the backlog; its estimate then keeps that place,
    // and api#3 goes directly below it.
    const placed = client.place("default", {
      key: "acme/api#2",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })
    client.estimate("default", "acme/api#2", 5)
    client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#2", beforeKey: "acme/api#1" },
    })
    expect(listsOf(client.views().plans.get("default")).backlog).toEqual([
      "api#2",
      "api#3",
      "api#1",
    ])

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    // The estimate found api#2 New and planned it last, below api#1.
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject({ status: "rejected", reason: { neighbour: placed } })
    expect(listsOf(await client.fetchPlan("default")).backlog).toEqual(["api#1", "api#2"])
  })

  it("lets a drop go beside the issue once a later placement of it between two issues was saved", async () => {
    const client = await session([1, 2])
    client.estimate("default", "acme/api#3", 8)
    client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#2" },
    })
    client.place("default", {
      key: "acme/api#4",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#3", beforeKey: "acme/api#2" },
    })
    const seen = listsOf(client.views().plans.get("default"))
    expect(seen.backlog).toEqual(["api#1", "api#3", "api#4", "api#2"])

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    // The placement put the issue directly after api#1, where the page showed it, whatever the
    // failed estimate would have done, so the drop beside it fits.
    expect(await client.step()).toMatchObject(fulfilled)

    expect(listsOf(await client.fetchPlan("default"))).toEqual(seen)
  })

  it("lets a drop go beside the issue that a later placement put at an end, where the page showed it", async () => {
    const client = await session([1])
    client.estimate("default", "acme/api#3", 8)
    client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })
    client.place("default", {
      key: "acme/api#2",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#3", beforeKey: "acme/api#1" },
    })
    const seen = listsOf(client.views().plans.get("default"))
    expect(seen.backlog).toEqual(["api#3", "api#2", "api#1"])

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    // The page showed api#3 where the placement put it, at the top, which the server finds.
    expect(await client.step()).toMatchObject(fulfilled)
    expect(await client.step()).toMatchObject(fulfilled)

    expect(listsOf(await client.fetchPlan("default"))).toEqual(seen)
  })

  it("refuses a drop beside the issue after a later estimate of it was saved, which planned it last", async () => {
    const client = await session([1])
    const first = client.estimate("default", "acme/api#3", 8)
    // The page shows the issue planned by the first estimate, so this one names it planned.
    expect(client.estimate("default", "acme/api#3", 5)).toMatchObject({ fromNew: false })
    client.place("default", {
      key: "acme/api#2",
      toSprint: null,
      target: { _tag: "Between", afterKey: "acme/api#3", beforeKey: null },
    })
    expect(listsOf(client.views().plans.get("default")).backlog).toEqual([
      "api#1",
      "api#3",
      "api#2",
    ])

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    // The server plans the issue after every other plan, wherever the writes ahead left that.
    expect(await client.step()).toMatchObject({
      status: "fulfilled",
      value: { key: "acme/api#3", plan: { points: 5 } },
    })
    expect(await client.step()).toMatchObject({ status: "rejected", reason: { neighbour: first } })

    const plan = await client.fetchPlan("default")
    expect(listsOf(plan)).toEqual({ backlog: ["api#1", "api#3"], fresh: ["api#2", "api#4"] })
    expect(pointsOf(plan)).toMatchObject({ "api#3": 5 })
  })

  it("refuses a drop above an issue whose first estimate failed and whose second planned it below another", async () => {
    const client = await session([])
    const first = client.estimate("default", "acme/api#1", 3)
    client.estimate("default", "acme/api#2", 5)
    expect(client.estimate("default", "acme/api#1", 8)).toMatchObject({ fromNew: false })
    client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: { _tag: "Between", afterKey: null, beforeKey: "acme/api#1" },
    })
    expect(listsOf(client.views().plans.get("default")).backlog).toEqual([
      "api#3",
      "api#1",
      "api#2",
    ])

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    // With the first estimate gone, the server plans api#1 after api#2.
    expect(await client.step()).toMatchObject(fulfilled)
    const refused = await client.step()

    expect(refused).toMatchObject({ status: "rejected", reason: expect.any(NeighbourNotSaved) })
    expect((refused as { reason: NeighbourNotSaved }).reason.neighbour).toBe(first)
    expect(notSavedBeside((refused as { reason: NeighbourNotSaved }).reason)).toBe(
      "It was placed next to api#1, whose estimate could not be confirmed.",
    )
    expect(client.sent.map(({ path }) => path)).toEqual(["/api/plan/points", "/api/plan/points"])
    expect(listsOf(await client.fetchPlan("default"))).toEqual({
      backlog: ["api#2", "api#1"],
      fresh: ["api#3", "api#4"],
    })
  })

  it("refuses a drop beside an issue that a later estimate showed planned once the first had failed", async () => {
    const client = await session([])
    client.estimate("default", "acme/api#1", 3)
    const second = client.estimate("default", "acme/api#1", 5)
    client.estimate("default", "acme/api#2", 5)
    client.estimate("default", "acme/api#1", 8)
    expect(await client.fail()).toMatchObject({ status: "rejected" })
    // The page now shows api#1 planned by the second estimate, which named it planned.
    expect(second).toMatchObject({ fromNew: false })
    client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: { _tag: "Between", afterKey: null, beforeKey: "acme/api#1" },
    })
    expect(listsOf(client.views().plans.get("default")).backlog).toEqual([
      "api#3",
      "api#1",
      "api#2",
    ])

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(await client.step()).toMatchObject(fulfilled)
    // The last estimate plans api#1 after api#2, so the drop above it rests on the one that failed.
    expect(await client.step()).toMatchObject(fulfilled)
    const refused = await client.step()

    expect(refused).toMatchObject({ status: "rejected", reason: { neighbour: second } })
    expect(notSavedBeside((refused as { reason: NeighbourNotSaved }).reason)).toBe(
      "It was placed next to api#1, whose estimate could not be confirmed.",
    )
    expect(client.sent.map(({ path }) => path)).not.toContain("/api/plan/place")
    expect(listsOf(await client.fetchPlan("default"))).toEqual({
      backlog: ["api#2", "api#1"],
      fresh: ["api#3", "api#4"],
    })
  })

  it("sends a drop at the top of the backlog as the top, whatever the estimates ahead of it did", async () => {
    const client = await session([])
    client.estimate("default", "acme/api#1", 3)
    client.estimate("default", "acme/api#1", 5)
    client.estimate("default", "acme/api#2", 5)
    client.estimate("default", "acme/api#1", 8)
    expect(await client.fail()).toMatchObject({ status: "rejected" })
    // The member drops api#3 above api#1, the first issue of the backlog, as the page names it.
    const shown = client.views().plans.get("default")
    const backlog = planLists(shown ?? { items: [], sprints: [], unlisted: {} }).backlog
    client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: dropPlace(dropNeighbours(backlog, "acme/api#3", 0)),
    })
    expect(listsOf(client.views().plans.get("default")).backlog).toEqual([
      "api#3",
      "api#1",
      "api#2",
    ])

    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(await client.settle()).toMatchObject([fulfilled, fulfilled, fulfilled])

    expect(client.sent.at(-1)?.body).toMatchObject({ place: { _tag: "End", end: "top" } })
    // It lands at the top, where the page showed it, never between the other two.
    expect(listsOf(await client.fetchPlan("default"))).toEqual({
      backlog: ["api#3", "api#2", "api#1"],
      fresh: ["api#4"],
    })
  })

  it("offers no Retry, whether the server refused it or it may have been saved", async () => {
    const client = await session([1])
    const refused = client.estimate("default", "acme/api#3", 5)
    expect(await client.refuse()).toMatchObject({ status: "rejected" })
    const failed = client.estimate("default", "acme/api#3", 5)
    expect(await client.fail()).toMatchObject({ status: "rejected" })

    expect(client.retry(refused)).toBeNull()
    expect(client.retry(failed)).toBeNull()
    expect(client.queued()).toEqual([])
  })

  it("reads the plan again once one may have been saved, which shows the estimate where the server put it", async () => {
    const client = await session([1])
    const view = { kind: "plan", board: "default" } as const
    await client.open(view)
    await client.land(view)
    client.estimate("default", "acme/api#3", 5)
    expect(await client.lose()).toMatchObject({ status: "rejected" })
    expect(client.lostAnswers.at(-1)?.status).toBe(200)

    const shown = client.views().plans.get("default")
    expect(listsOf(shown).backlog).toEqual(["api#1", "api#3"])
    expect(pointsOf(shown)).toMatchObject({ "api#3": 5 })
  })
})

/**
 * Requests through `through` answer 503, as an unavailable gateway, while their path starts with
 * one of `failing`, which a test fills and empties.
 */
const unavailable = () => {
  const failing = new Set<string>()
  const through =
    (call: Call): Call =>
    (path, init) =>
      [...failing].some((start) => path.startsWith(start))
        ? Promise.resolve(Response.json({ error: "unavailable" }, { status: 503 }))
        : call(path, init)
  return { failing, through }
}

describe("the notice and news of an estimate whose answer was lost", () => {
  it("raises no notice when the plan's read after it, before the notice, shows its points", async () => {
    const client = await session([1])
    const write = client.estimate("default", "acme/api#1", 3)
    expect(await client.lose()).toMatchObject({ status: "rejected" })
    expect(client.lostAnswers.at(-1)?.status).toBe(200)

    expect(pointsOf(client.views().plans.get("default"))).toMatchObject({ "api#1": 3 })
    expect(client.estimateNotice(write)).toBeUndefined()
    const news = client.estimateNews().get(identityKey("acme", write))
    expect(estimateSaid(news, 3)).toBe("3 points saved")
  })

  it("raises no notice when a placement of the issue ahead of it was refused and the read after it shows its points", async () => {
    const { post, forgejo, cookies } = await planSession()
    const a = await addSprint(post, { name: "Sprint A" })
    expect((await post("/api/plan/place", sprintPlacement("api", 1, null))).status).toBe(200)
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    const view = { kind: "plan", board: "default" } as const
    await client.open(view)
    await client.landAll()
    // grace deletes Sprint A after ada's page read the plan. ada places api#1 in A, and sets 5
    // points while the placement waits, when the page shows the plan the placement would give it.
    const deleted = { org: "acme", sprint: a.id, version: a.version }
    expect((await post("/api/sprints/delete", deleted, cookies.grace)).status).toBe(200)
    client.place("default", { key: "acme/api#1", toSprint: a.id, target: BOTTOM })
    const write = client.estimate("default", "acme/api#1", 5)
    expect(await client.step()).toMatchObject({
      status: "rejected",
      reason: { code: "sprint_not_found" },
    })
    // The server saves the estimate, whose answer is lost; the read after it shows its points at
    // the revision the estimate gave the plan, which the refused placement did not raise.
    expect(await client.lose()).toMatchObject({ status: "rejected" })
    expect(client.lostAnswers.at(-1)?.status).toBe(200)

    expect(client.estimateNotice(write)).toBeUndefined()
    const news = client.estimateNews().get(identityKey("acme", write))
    expect(estimateSaid(news, 5)).toBe("5 points saved")
    expect(pointsOf(client.views().plans.get("default"))).toMatchObject({ "api#1": 5 })
    client.close(view)
  })

  it("keeps the notice when the newest plan the page has is from before it, with its points", async () => {
    const { failing, through } = unavailable()
    const client = await session([1], through)
    const three = client.estimate("default", "acme/api#1", 3)
    await client.step()
    expect(client.estimateNews().get(identityKey("acme", three))?.outcome).toBe("saved")
    // The member sets 5 points, then 3 again while the 5 is on its way. The server saves the 5,
    // whose answer is lost, and a gateway answers the 3 before the server; the reads after both
    // fail, so the newest plan the page has is still the one of 3 points from before them.
    client.estimate("default", "acme/api#1", 5)
    const write = client.estimate("default", "acme/api#1", 3)
    failing.add("/api/plan?").add("/api/board?")
    expect(await client.lose()).toMatchObject({ status: "rejected" })
    expect(await client.failAtGateway()).toMatchObject({ status: "rejected" })

    expect(client.estimateNotice(write)).toBe("unknown")
    failing.clear()
    expect(pointsOf(await client.readPlan("default"))).toMatchObject({ "api#1": 5 })
    expect(client.estimateNotice(write)).toBe("unknown")
  })

  it("closes the notice once a later read of the plan shows its points, and says it was saved", async () => {
    // The reads after the lost answer fail, so the notice goes up.
    const { failing, through } = unavailable()
    const client = await session([1], through)
    const write = client.estimate("default", "acme/api#1", 3)
    failing.add("/api/plan?").add("/api/board?")
    expect(await client.lose()).toMatchObject({ status: "rejected" })
    expect(client.lostAnswers.at(-1)?.status).toBe(200)
    expect(client.estimateNotice(write)).toBe("unknown")
    expect(client.estimateNews().get(identityKey("acme", write))?.outcome).toBe("unknown")
    failing.clear()

    await client.readPlan("default")

    expect(client.estimateNotice(write)).toBeUndefined()
    const news = client.estimateNews().get(identityKey("acme", write))
    expect(estimateSaid(news, 3)).toBe("3 points saved")
  })

  it("keeps the notice while reads show the points the issue had, as when a gateway answered before the server", async () => {
    const client = await session([1])
    const write = client.estimate("default", "acme/api#1", 3)
    expect(await client.failAtGateway()).toMatchObject({ status: "rejected" })

    await client.readPlan("default")

    expect(client.estimateNotice(write)).toBe("unknown")
    const news = client.estimateNews().get(identityKey("acme", write))
    expect(estimateSaid(news, null)).toBe("Estimate could not be confirmed")
  })

  it("is not confirmed by the points of an issue that took its issue's name", async () => {
    const org = planOrg()
    org.repos.push(boardRepo("next", { issues: [boardIssue("next", 9)] }))
    const { post, forgejo, cookies } = await planSession({ orgs: [org] })
    const repoId = (name: string) => forgejo.issue("acme", name, 9)?.repository.id
    for (const name of ["web", "next"]) {
      const placement = sprintPlacement(name, 9, null, { repoId: repoId(name) })
      expect((await post("/api/plan/place", placement)).status).toBe(200)
    }
    const points = { org: "acme", repo: "next", repoId: repoId("next"), number: 9, points: 5 }
    expect((await post("/api/plan/points", points)).status).toBe(200)
    const client = orgClient(tabulo(forgejo.fetch, { clock: createFakeClock().clock }), cookies.ada)
    await client.readPlan("default")
    // Ada's 5 points for web#9 meet a gateway, which answers 502 before the server.
    const write = client.estimate("default", "acme/web#9", 5)
    expect(await client.failAtGateway()).toMatchObject({ status: "rejected" })
    // web is renamed away and next, whose #9 has 5 points, takes its name.
    forgejo.renameRepo("acme", "web", "legacy")
    forgejo.renameRepo("acme", "next", "web")

    const read = await client.readPlan("default")

    const replacement = read.items.find((item) => item.key === "acme/web#9")
    expect(replacement).toMatchObject({ repoId: repoId("web"), plan: { points: 5 } })
    expect(read.items.find((item) => item.key === "acme/legacy#9")?.plan?.points).toBeNull()
    const news = client.estimateNews()
    expect(news.get(identityKey("acme", write))).toEqual({ points: 5, outcome: "unknown" })
    const said = replacement === undefined ? "" : news.get(identityKey("acme", replacement))
    expect(estimateSaid(said === "" ? undefined : said, 5)).toBe("")
    expect(client.estimateNotice(write)).toBe("unknown")
  })
})

describe("an estimate another member saved while the page read the board and the plan", () => {
  const boardPage = { kind: "board", board: "default" } as const
  const planPage = { kind: "plan", board: "default" } as const
  const pointsOf = (cards: ReadonlyArray<{ readonly key: string; readonly plan: unknown }>) =>
    (cards.find((card) => card.key === "acme/api#2")?.plan as { points: number | null } | null)
      ?.points
  /**
   * Ada's client of a session in which api#2 is in a sprint, with `hold` deciding which of its
   * requests wait for `release` before they reach the worker, and `grace`, who estimates api#2 at
   * 5 points.
   */
  const reading = async (hold: (path: string) => boolean) => {
    const { post, forgejo, cookies } = await planSession()
    const sprint = await addSprint(post)
    expect((await post("/api/plan/place", sprintPlacement("api", 2, sprint.id))).status).toBe(200)
    const worker = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    const sent = deferred()
    const release = deferred()
    const planRead = deferred()
    const client = orgClient(async (path, init) => {
      if (hold(path)) {
        sent.resolve()
        await release.promise
      }
      const response = await worker(path, init)
      if (path.startsWith("/api/plan?")) planRead.resolve()
      return response
    }, cookies.ada)
    const grace = async () =>
      expect(
        (
          await post(
            "/api/plan/points",
            { org: "acme", repo: "api", number: 2, repoId: PLAN_REPO_IDS.api, points: 5 },
            cookies.grace,
          )
        ).status,
      ).toBe(200)
    return {
      client,
      sent: sent.promise,
      release: release.resolve,
      planRead: planRead.promise,
      grace,
    }
  }
  const settlesOnFive = (client: OrgClient) => {
    const views = client.views()
    expect(client.reading()).toEqual([])
    expect(pointsOf(views.boards.get("default")?.cards ?? [])).toBe(5)
    expect(pointsOf(views.plans.get("default")?.items ?? [])).toBe(5)
  }

  it("shows it on both once the board's read, sent first, reached the server after it", async () => {
    const { client, sent, release, planRead, grace } = await reading((path) =>
      path.startsWith("/api/board?"),
    )
    const board = client.open(boardPage)
    await sent
    client.close(boardPage)
    // The plan's read reaches the server first and answers no points.
    const plan = client.open(planPage)
    await planRead
    try {
      await grace()
    } finally {
      release()
    }
    await Promise.all([board, plan])
    await client.land(planPage)
    await client.land(boardPage)
    settlesOnFive(client)
    client.close(planPage)
  })

  it("shows it on both once the plan's read, which reached the server first, landed last", async () => {
    const { client, grace } = await reading(() => false)
    await client.open(planPage)
    await grace()
    await client.open(boardPage)
    await client.land(boardPage)
    await client.land(planPage)
    settlesOnFive(client)
    client.close(planPage)
    client.close(boardPage)
  })
})

describe("the reads after an estimate whose answer was lost", () => {
  /**
   * Ada's client of a plan session, with every request it sends (`calls`) and the most of them on
   * their way at once (`most`), and `gone`, which adds a board of acme/api that Ada reads and Grace
   * then deletes.
   */
  const reading = async () => {
    const { forgejo, post, cookies } = await planSession()
    const worker = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    const calls: Array<{ readonly path: string; readonly status: number }> = []
    let inFlight = 0
    const most = { reads: 0 }
    const client = orgClient(async (path, init) => {
      inFlight += 1
      most.reads = Math.max(most.reads, inFlight)
      const response = await worker(path, init).finally(() => {
        inFlight -= 1
      })
      calls.push({ path, status: response.status })
      return response
    }, cookies.ada)
    const gone = async (name: string, read: (board: string) => Promise<unknown>) => {
      const made = await post("/api/boards", { org: "acme", name, repos: ["api"] }, cookies.grace)
      expect(made.status).toBe(200)
      const { board } = (await made.json()) as { board: { id: string; version: number } }
      await read(board.id)
      const body = { org: "acme", board: board.id, version: board.version }
      expect((await post("/api/boards/delete", body, cookies.grace)).status).toBe(200)
      return board.id
    }
    return { client, calls, most, gone }
  }
  const reads = <C extends { readonly path: string }>(calls: ReadonlyArray<C>) =>
    calls.filter(({ path }) => path.startsWith("/api/board?") || path.startsWith("/api/plan?"))

  it("reads four at a time, and only the boards that exist once a read found the others gone", async () => {
    const { client, calls, most, gone } = await reading()
    for (let i = 0; i < MAX_BOARDS; i += 1) {
      await gone(`Gone ${i}`, async (board: string) => {
        await client.readPlan(board)
        await client.readBoard(board)
      })
    }
    const page = { kind: "plan", board: "default" } as const
    await client.open(page)
    await client.landAll()
    await client.readBoard("default")

    calls.length = 0
    most.reads = 0
    client.estimate("default", "acme/api#1", 3)
    expect(await client.lose()).toMatchObject({ status: "rejected" })
    await client.landAll()
    // The plan the page shows first, then the rest.
    expect(reads(calls)[0]).toEqual({ path: "/api/plan?org=acme&board=default", status: 200 })
    expect(
      reads(calls).filter(({ path }) => path.includes("board=default")).length,
    ).toBeGreaterThan(1)
    expect(most.reads).toBeLessThanOrEqual(4)

    calls.length = 0
    client.estimate("default", "acme/api#1", 5)
    expect(await client.lose()).toMatchObject({ status: "rejected" })
    await client.landAll()
    expect(reads(calls).length).toBeGreaterThan(0)
    expect(
      reads(calls).every(({ path, status }) => path.includes("board=default") && status === 200),
    ).toBe(true)
    client.close(page)
  })

  it("reads the plan the member went back to during the first reads, which it took for one no page shows", async () => {
    const { forgejo, post, cookies } = await planSession()
    const made = await post("/api/boards", { org: "acme", name: "X", repos: ["web"] })
    const x = ((await made.json()) as { board: { id: string } }).board.id
    const worker = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
    const plansRead: Array<string> = []
    const reached = deferred()
    const go = deferred()
    let holding = false
    const client = orgClient(async (path, init) => {
      const response = await worker(path, init)
      if (holding && path.startsWith("/api/plan?")) {
        const board = new URL(path, "https://tabulo.example").searchParams.get("board") ?? ""
        plansRead.push(board)
        if (board === x) {
          reached.resolve()
          await go.promise
        }
      }
      return response
    }, cookies.ada)
    const plan = { kind: "plan", board: "default" } as const
    const other = { kind: "plan", board: x } as const
    await client.open(plan)
    await client.landAll()
    // ada sets 3 points on api#1, then opens X's plan, which reads only web, before the answer.
    const write = client.estimate("default", "acme/api#1", 3)
    client.close(plan)
    await client.open(other)
    await client.landAll()
    holding = true
    const ended = client.lose()
    await reached.promise
    // While X's plan, the one a page shows, is read first, ada goes back to the default plan, which
    // the page shows from the cache without reading it, as a write is on its way.
    client.close(other)
    const back = new QueryObserver(client.queryClient, {
      queryKey: planQueryKey("acme", "default"),
      queryFn: () => client.fetchPlan("default"),
      refetchOnMount: false,
    })
    const stop = back.subscribe(() => {})
    go.resolve()

    expect(await ended).toMatchObject({ status: "rejected" })
    expect(client.lostAnswers.at(-1)?.status).toBe(200)
    // Each read after the lost answer, once: X's first, as it was shown when they began.
    expect(plansRead.slice(0, 2)).toEqual([x, "default"])
    expect(client.estimateNotice(write)).toBeUndefined()
    expect(pointsOf(client.views().plans.get("default"))).toMatchObject({ "api#1": 3 })
    stop()
    await client.landAll()
  })

  it("does not read again a board a page shows once it answered that it is gone", async () => {
    const { client, calls, gone } = await reading()
    const board = await gone("Shown", async (board: string) => {
      await client.open({ kind: "plan", board })
      await client.landAll()
    })
    const shown = { kind: "plan", board } as const
    await client.readPlan("default")

    client.estimate("default", "acme/api#1", 3)
    expect(await client.lose()).toMatchObject({ status: "rejected" })
    await client.landAll()
    const gonePlan = reads(calls).filter(({ path }) => path.includes(`board=${board}`))
    expect(gonePlan.at(-1)).toMatchObject({ status: 404 })

    calls.length = 0
    client.estimate("default", "acme/api#1", 5)
    expect(await client.lose()).toMatchObject({ status: "rejected" })
    await client.landAll()
    // The plan reads itself again after the lost answer, and the page reads the gone board once no
    // write is on its way, as it reads every board it shows then.
    const second = reads(calls)
    expect(second.filter(({ path }) => path.includes("board=default"))).toHaveLength(1)
    expect(second.filter(({ path }) => path.includes(`board=${board}`))).toHaveLength(1)
    client.close(shown)
  })
})
