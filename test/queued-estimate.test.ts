import { env } from "cloudflare:workers"
import { beforeEach, describe, expect, it } from "vitest"
import { columnCards } from "../src/client/board/board-view.ts"
import {
  EstimateOvertaken,
  estimatedAgain,
  itemEstimate,
  madeEstimate,
  NeighbourNotSaved,
  notSavedBeside,
  type PointsWrite,
  retryEstimate,
} from "../src/client/board/writes.ts"
import { dropNeighbours, dropPlace, planLists, planQueryKey } from "../src/client/plan/plan-view.ts"
import type { Board, Plan } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo, review } from "./fixtures.ts"
import { defaultBoardRepos, postJson, signIn, tabulo } from "./harness.ts"
import { orgClient } from "./org-client.ts"

// An estimate set in the Plan page's preview goes in the organization's one queue with the board's
// moves and the Plan page's placements, shows at once on every board and plan through the
// projection, and sends only what the member set.

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions"),
    env.DB.prepare("DELETE FROM oauth_states"),
    env.DB.prepare("DELETE FROM issue_plans"),
    env.DB.prepare("DELETE FROM boards"),
  ])
})

/**
 * A member of acme whose default board shows acme/api, with issues 1 to 4 in Todo. `planned`
 * get plans in this order, one directly after another; the rest are New.
 */
const session = async (planned: ReadonlyArray<number>) => {
  const forgejo = createFakeForgejo({
    orgs: [acme([boardRepo("api", { issues: [1, 2, 3, 4].map((n) => boardIssue("api", n)) })])],
  })
  const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
  const cookie = await signIn(call, forgejo)
  await defaultBoardRepos(call, "acme")(cookie, ["api"])
  for (const number of planned) {
    const response = await postJson(call, cookie, "/api/plan/place", {
      org: "acme",
      board: "default",
      repo: "api",
      number,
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
const listsOf = (plan: Plan | undefined) => {
  const lists = planLists(plan ?? { items: [], sprints: [], unlisted: {} })
  return {
    backlog: lists.backlog.map((item) => short(item.key)),
    fresh: lists.fresh.map((item) => short(item.key)),
  }
}

/** The board's planned cards in `column`, in order. */
const plannedIn = (board: Board | undefined, column = "todo") =>
  columnCards(board?.cards ?? [], column)
    .filter((card) => card.plan !== null)
    .map((card) => short(card.key))

/** The points of each issue `plan` lists, by short key. */
const pointsOf = (plan: Plan | undefined) =>
  Object.fromEntries(
    (plan?.items ?? []).map((item) => [short(item.key), item.plan?.points ?? null]),
  )

const fulfilled = { status: "fulfilled" }

const PLANNED = { rank: "a1", sprint: null, points: 3, epic: null, listChanges: 0 }

describe("retryEstimate", () => {
  const estimateOf = (number: number, points: number | null, fromNew = false): PointsWrite =>
    madeEstimate(
      itemEstimate(
        "acme",
        { key: `acme/api#${number}`, repo: "api", number, plan: fromNew ? null : PLANNED },
        points,
      ),
    )
  const failed = estimateOf(1, 13)

  it("makes the failed estimate again, putting the issue in the backlog as the pages show it", () => {
    expect(retryEstimate(failed, { plan: null }, [])).toEqual({
      org: "acme",
      key: "acme/api#1",
      repo: "api",
      number: 1,
      points: 13,
      fromNew: true,
    })
    expect(retryEstimate(failed, undefined, [])).toMatchObject({ points: 13, fromNew: false })
  })

  it("makes nothing once a later estimate of the issue was saved, which it would undo", () => {
    const later = estimateOf(1, 8)
    const cleared = estimateOf(1, null)
    const overtaken = retryEstimate(failed, { plan: PLANNED }, [estimateOf(2, 5), later, cleared])
    expect(overtaken).toBeInstanceOf(EstimateOvertaken)
    expect((overtaken as EstimateOvertaken).later).toBe(cleared)
    // Another issue's estimate saved since changes nothing.
    expect(retryEstimate(failed, { plan: PLANNED }, [estimateOf(2, 5)])).toMatchObject({
      points: 13,
    })
  })
})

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
      { path: "/api/plan/points", body: { org: "acme", repo: "api", number: 3, points: 5 } },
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
      "It was placed next to api#3, whose estimate could not be saved.",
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
      "It was placed next to api#1, whose estimate could not be saved.",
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
      "It was placed next to api#1, whose estimate could not be saved.",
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

  it("puts nothing in the backlog with Retry once a placement saved since planned the issue", async () => {
    const client = await session([1])
    const estimate = client.estimate("default", "acme/api#3", 5)
    expect(await client.fail()).toMatchObject({ status: "rejected" })
    client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })
    expect(await client.step()).toMatchObject(fulfilled)

    // The issue is planned now, so the estimate's notice says nothing of the backlog.
    expect(client.retry(estimate)).toMatchObject({ _tag: "Points", points: 5, fromNew: false })
    expect(await client.step()).toMatchObject(fulfilled)

    const plan = await client.fetchPlan("default")
    expect(listsOf(plan).backlog).toEqual(["api#3", "api#1"])
    expect(pointsOf(plan)).toMatchObject({ "api#3": 5 })
  })

  it("waits with Retry until no write is pending, so it reads whether the issue is New after them", async () => {
    const client = await session([1])
    const estimate = client.estimate("default", "acme/api#3", 5)
    expect(await client.fail()).toMatchObject({ status: "rejected" })
    client.place("default", {
      key: "acme/api#3",
      toSprint: null,
      target: { _tag: "End", end: "top" },
    })

    // The placement on its way shows the issue planned, but may fail, so Retry waits.
    expect(client.retry(estimate)).toBeUndefined()
    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(client.retry(estimate)).toMatchObject({ _tag: "Points", points: 5, fromNew: true })
    expect(await client.step()).toMatchObject(fulfilled)

    expect(listsOf(await client.fetchPlan("default")).backlog).toEqual(["api#1", "api#3"])
  })

  it("sends nothing with Retry once a later estimate of the issue was saved, which it would undo", async () => {
    const client = await session([1])
    const failed = client.estimate("default", "acme/api#1", 13)
    expect(await client.fail()).toMatchObject({ status: "rejected" })
    const later = client.estimate("default", "acme/api#1", 8)

    // Retry waits while the later estimate is on its way, then finds it saved.
    expect(client.retry(failed)).toBeUndefined()
    expect(await client.step()).toMatchObject(fulfilled)
    const again = client.retry(failed)

    expect(again).toBeInstanceOf(EstimateOvertaken)
    expect((again as EstimateOvertaken).later).toBe(later)
    expect(client.queued()).toEqual([])
    expect(client.sent.map(({ body }) => body)).toEqual([
      { org: "acme", repo: "api", number: 1, points: 8 },
    ])
    expect(pointsOf(await client.fetchPlan("default"))).toMatchObject({ "api#1": 8 })
  })

  it("goes again with Retry from what it named, and the server plans the issue", async () => {
    const client = await session([1])
    const estimate = client.estimate("default", "acme/api#3", 5)
    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(listsOf(client.views().plans.get("default")).backlog).toEqual(["api#1"])

    expect(client.retry(estimate)).toMatchObject({ _tag: "Points", points: 5, fromNew: true })
    expect(listsOf(client.views().plans.get("default")).backlog).toEqual(["api#1", "api#3"])
    expect(await client.step()).toMatchObject(fulfilled)

    expect(client.sent.map(({ body }) => body)).toEqual([
      { org: "acme", repo: "api", number: 3, points: 5 },
    ])
    expect(listsOf(await client.fetchPlan("default")).backlog).toEqual(["api#1", "api#3"])
  })
})
