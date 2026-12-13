import { env } from "cloudflare:workers"
import { beforeEach, describe, expect, it } from "vitest"
import { storeEpic } from "../src/client/board/board-sync.ts"
import { columnCards, type ShownBoard } from "../src/client/board/board-view.ts"
import type { OrgViews } from "../src/client/board/projection.ts"
import { NeighbourNotSaved, notSavedBeside } from "../src/client/board/writes.ts"
import {
  type EpicDialogState,
  epicFailedOutcome,
  epicUpdate,
  rebaseRename,
  renameNotice,
  seenEpic,
} from "../src/client/epics/epic-writes.ts"
import { epicsQueryKey, openEpicsQueryKey } from "../src/client/epics/epics-view.ts"
import { epicFailedNotice } from "../src/client/plan/epic-notices.ts"
import { PLAN_REFRESH_MS, planLists, type ShownPlan } from "../src/client/plan/plan-view.ts"
import type { EpicResult, Epics, OpenEpics } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { type Call, defaultBoardRepos, postJson, signIn, tabulo } from "./harness.ts"
import { type OrgClient, orgClient } from "./org-client.ts"
import { clearQueuedPlan } from "./plan-client.ts"

// An epic chosen in an issue's preview goes in the organization's one queue with the board's
// moves, the Plan page's placements, and the estimates, shows at once on every card and row
// through the projection, and sends only the epic the member chose. A rename or deletion of an
// epic goes in the same queue, and no read from before it puts the old title or the deleted epic
// back on a chip.

beforeEach(async () => {
  await clearQueuedPlan()
  await env.DB.prepare("DELETE FROM epics").run()
})

const BOARD = { kind: "board", board: "default" } as const
const PLAN = { kind: "plan", board: "default" } as const

/**
 * A member of acme whose default board shows acme/api, with issues 1 to 4 in Todo, `planned` in
 * the backlog in this order, the rest New, and the open epics `titles`. The client's requests go
 * through `through`.
 */
const session = async (
  planned: ReadonlyArray<number>,
  titles: ReadonlyArray<string> = ["Checkout", "Search"],
  through: (call: Call) => Call = (call) => call,
) => {
  const forgejo = createFakeForgejo({
    orgs: [acme([boardRepo("api", { issues: [1, 2, 3, 4].map((n) => boardIssue("api", n)) })])],
  })
  const time = createFakeClock()
  const worker = tabulo(forgejo.fetch, { clock: time.clock })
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
  const epics: Array<EpicResult["epic"]> = []
  for (const title of titles) {
    const response = await postJson(worker, cookie, "/api/epics", { org: "acme", title })
    expect(response.status).toBe(200)
    epics.push(((await response.json()) as EpicResult).epic)
  }
  const client = orgClient(call, cookie)
  await client.readBoard("default")
  await client.readPlan("default")
  const post = (path: string, body: unknown) => postJson(worker, cookie, path, body)
  /** The epic added `index`th, by `titles`. */
  const epic = (index: number) => {
    const added = epics[index]
    if (added === undefined) throw new Error(`no epic ${index}`)
    return added
  }
  return { client, epic, post, time }
}

const short = (key: string) => key.replace("acme/", "")

/** The epic title each issue shows, by short key, on the plan and on the board. */
const epicsOn = (views: Pick<OrgViews, "boards" | "plans">) => {
  const titles = (cards: ReadonlyArray<{ readonly key: string; readonly plan: unknown }>) =>
    Object.fromEntries(
      cards.map((card) => [
        short(card.key),
        (card.plan as { readonly epic: { readonly title: string } | null } | null)?.epic?.title ??
          null,
      ]),
    )
  return {
    plan: titles(views.plans.get("default")?.items ?? []),
    board: titles(views.boards.get("default")?.cards ?? []),
  }
}

/** The plan's backlog and New, in order. */
const listsOf = (plan: ShownPlan | undefined) => {
  const lists = planLists(plan ?? { items: [], sprints: [], unlisted: {} })
  return {
    backlog: lists.backlog.map((item) => short(item.key)),
    fresh: lists.fresh.map((item) => short(item.key)),
  }
}

/** The board's planned cards in Todo, in order. */
const plannedIn = (board: ShownBoard | undefined) =>
  columnCards(board?.cards ?? [], "todo")
    .filter((card) => card.plan !== null)
    .map((card) => short(card.key))

/** What the server's plan and board show of each issue's epic now. */
const serverEpics = async (client: OrgClient) =>
  epicsOn({
    plans: new Map([["default", await client.fetchPlan("default")]]),
    boards: new Map([["default", await client.fetchBoard("default")]]),
  })

const fulfilled = { status: "fulfilled" }

describe("an epic chosen in a preview, on its way", () => {
  it("shows a New issue last in the backlog with its epic at once, where the server puts it", async () => {
    const { client, epic } = await session([1, 2])
    const checkout = epic(0)

    client.chooseEpic("default", "acme/api#3", { id: checkout.id, title: checkout.title })

    const shown = client.views()
    expect(listsOf(shown.plans.get("default"))).toEqual({
      backlog: ["api#1", "api#2", "api#3"],
      fresh: ["api#4"],
    })
    expect(plannedIn(shown.boards.get("default"))).toEqual(["api#1", "api#2", "api#3"])
    expect(epicsOn(shown)).toMatchObject({
      plan: { "api#3": "Checkout", "api#1": null },
      board: { "api#3": "Checkout", "api#1": null },
    })
    expect(await client.settle()).toMatchObject([fulfilled])
    expect(client.sent).toEqual([
      {
        path: "/api/plan/epic",
        body: { org: "acme", repo: "api", number: 3, repoId: 1, epic: checkout.id },
      },
    ])
    expect(await serverEpics(client)).toEqual(epicsOn(client.views()))
    expect(listsOf(await client.fetchPlan("default"))).toEqual(listsOf(shown.plans.get("default")))
  })

  it("keeps a planned issue's place, and takes it out of its epic with None", async () => {
    const { client, epic } = await session([1, 2])
    const checkout = epic(0)
    const search = epic(1)
    client.chooseEpic("default", "acme/api#1", { id: checkout.id, title: checkout.title })
    client.chooseEpic("default", "acme/api#1", { id: search.id, title: search.title })
    expect(epicsOn(client.views()).plan["api#1"]).toBe("Search")
    client.chooseEpic("default", "acme/api#1", null)

    expect(epicsOn(client.views()).plan["api#1"]).toBeNull()
    expect(listsOf(client.views().plans.get("default")).backlog).toEqual(["api#1", "api#2"])
    expect(await client.settle()).toMatchObject([fulfilled, fulfilled, fulfilled])
    expect(client.sent.map(({ body }) => (body as { epic: number | null }).epic)).toEqual([
      checkout.id,
      search.id,
      null,
    ])
    expect(await serverEpics(client)).toEqual(epicsOn(client.views()))
    expect(listsOf(await client.fetchPlan("default")).backlog).toEqual(["api#1", "api#2"])
  })

  it("shows nothing for None on a New issue, which the server leaves New", async () => {
    const { client } = await session([1])
    client.chooseEpic("default", "acme/api#3", null)

    expect(listsOf(client.views().plans.get("default")).fresh).toEqual(["api#2", "api#3", "api#4"])
    expect(await client.settle()).toMatchObject([fulfilled])
    expect(listsOf(await client.fetchPlan("default")).fresh).toEqual(["api#2", "api#3", "api#4"])
  })

  it("refuses a drop beside the New issue it planned once it failed, whose notice names the epic", async () => {
    const { client, epic } = await session([1])
    const checkout = epic(0)
    const chosen = client.chooseEpic("default", "acme/api#3", {
      id: checkout.id,
      title: checkout.title,
    })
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
    expect(reason.neighbour).toBe(chosen)
    expect(notSavedBeside(reason)).toBe(
      "It was placed next to api#3, whose epic could not be confirmed.",
    )
    expect(client.sent).toEqual([])
    expect(client.epicNotice(chosen)).toBe("unknown")
  })
})

describe("a refused epic choice", () => {
  it("says a closed epic takes no issue, offers no Retry, and shows the epic the issue had", async () => {
    const { client, epic, post } = await session([1])
    const checkout = epic(0)
    // Someone closes the epic after the page listed it as open.
    const closed = await post("/api/epics/update", {
      org: "acme",
      epic: checkout.id,
      version: checkout.version,
      title: checkout.title,
      state: "closed",
    })
    expect(closed.status).toBe(200)
    const write = client.chooseEpic("default", "acme/api#1", {
      id: checkout.id,
      title: checkout.title,
    })

    const [ended] = await client.settle()
    expect(ended).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "plan_changed" },
    })
    expect(client.epicNotice(write)).toBe("failed")
    expect(client.retry(write)).toBeNull()
    expect(epicsOn(client.views()).plan["api#1"]).toBeNull()
  })

  it("says why a choice was not saved, never where the issue is now, which the picker shows once read", async () => {
    const { client, epic, post } = await session([])
    const [first, second] = [epic(0), epic(1)]
    // Another member puts the New issue in Search, then closes Checkout, before the member's
    // choice of Checkout, made on the issue as New, reaches the server.
    const placed = await post("/api/plan/epic", {
      org: "acme",
      repo: "api",
      number: 1,
      repoId: client
        .views()
        .plans.get("default")
        ?.items.find(({ key }) => key === "acme/api#1")?.repoId,
      epic: second.id,
    })
    expect(placed.status).toBe(200)
    const closed = await post("/api/epics/update", {
      org: "acme",
      epic: first.id,
      version: first.version,
      title: first.title,
      state: "closed",
    })
    expect(closed.status).toBe(200)
    const write = client.chooseEpic("default", "acme/api#1", { id: first.id, title: first.title })

    const [ended] = await client.settle()

    expect(ended?.status).toBe("rejected")
    const reason = (ended as PromiseRejectedResult).reason as Error
    expect(epicFailedNotice(write, reason, "failed")).toEqual({
      tone: "warning",
      title: {
        before: "Could not add ",
        issue: { repo: "api", number: 1 },
        after: " to “Checkout”",
      },
      detail: "The epic is closed, and a closed epic takes no issue.",
    })
    await client.readPlan("default")
    expect(epicsOn(client.views()).plan["api#1"]).toBe("Search")
  })

  it("names a deleted epic's refusal, and leaves a New issue New", async () => {
    const { client, epic, post } = await session([])
    const checkout = epic(0)
    expect(
      (
        await post("/api/epics/delete", {
          org: "acme",
          epic: checkout.id,
          version: checkout.version,
        })
      ).status,
    ).toBe(200)
    const write = client.chooseEpic("default", "acme/api#2", {
      id: checkout.id,
      title: checkout.title,
    })

    const [ended] = await client.settle()
    expect(ended).toMatchObject({ status: "rejected", reason: { code: "epic_not_found" } })
    expect(client.epicNotice(write)).toBe("failed")
    expect(
      epicFailedNotice(write, (ended as PromiseRejectedResult).reason as Error, "failed").detail,
    ).toBe("The epic was deleted.")
    expect(listsOf(client.views().plans.get("default")).fresh).toContain("api#2")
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

describe("an epic choice whose answer was lost", () => {
  it("raises no notice when the reads after it show the issue in the epic", async () => {
    const { client, epic } = await session([1])
    const checkout = epic(0)
    await client.open(PLAN)
    await client.land(PLAN)
    const write = client.chooseEpic("default", "acme/api#3", {
      id: checkout.id,
      title: checkout.title,
    })
    expect(await client.lose()).toMatchObject({ status: "rejected" })
    expect(client.lostAnswers.at(-1)?.status).toBe(200)

    expect(client.epicNotice(write)).toBeUndefined()
    expect(epicsOn(client.views()).plan["api#3"]).toBe("Checkout")
    expect(listsOf(client.views().plans.get("default")).backlog).toEqual(["api#1", "api#3"])
    client.close(PLAN)
  })

  it("says it could not be confirmed until a read of the plan shows the issue in the epic", async () => {
    const { failing, through } = unavailable()
    const { client, epic } = await session([1], undefined, through)
    const checkout = epic(0)
    const write = client.chooseEpic("default", "acme/api#1", {
      id: checkout.id,
      title: checkout.title,
    })
    failing.add("/api/plan?").add("/api/board?")
    expect(await client.lose()).toMatchObject({ status: "rejected" })
    expect(client.epicNotice(write)).toBe("unknown")
    failing.clear()

    await client.readPlan("default")

    expect(client.epicNotice(write)).toBeUndefined()
  })

  it("keeps the notice while reads show the epic the issue had, as when a gateway answered first", async () => {
    const { client, epic } = await session([1])
    const checkout = epic(0)
    const write = client.chooseEpic("default", "acme/api#1", {
      id: checkout.id,
      title: checkout.title,
    })
    expect(await client.failAtGateway()).toMatchObject({ status: "rejected" })

    await client.readPlan("default")

    expect(client.epicNotice(write)).toBe("unknown")
    expect(epicsOn(client.views()).plan["api#1"]).toBeNull()
  })
})

describe("a rename or deletion of an epic", () => {
  /** Ada's session with api#1 in Checkout and both pages open and read. */
  const chosen = async (through?: (call: Call) => Call) => {
    const opened = await session([1], ["Checkout"], through)
    const checkout = opened.epic(0)
    opened.client.chooseEpic("default", "acme/api#1", { id: checkout.id, title: checkout.title })
    expect(await opened.client.settle()).toMatchObject([fulfilled])
    await opened.client.open(BOARD)
    await opened.client.land(BOARD)
    await opened.client.open(PLAN)
    await opened.client.land(PLAN)
    expect(epicsOn(opened.client.views())).toMatchObject({
      plan: { "api#1": "Checkout" },
      board: { "api#1": "Checkout" },
    })
    return { ...opened, checkout }
  }
  const renamed = (checkout: EpicResult["epic"], title: string) =>
    ({
      _tag: "EpicUpdate",
      org: "acme",
      epic: checkout.id,
      version: checkout.version,
      title,
      state: "open",
      was: { title: checkout.title, state: "open" },
    }) as const

  it("drops the reads on their way when it starts, and shows the new title once it ends", async () => {
    const { client, checkout } = await chosen()
    // Reads that took the server's answer before the rename, which would land after it.
    await client.refresh(BOARD)
    await client.refresh(PLAN)
    expect(client.reading()).toEqual([BOARD, PLAN])

    client.writeEpic(renamed(checkout, "Payments"))
    expect(await client.step()).toMatchObject(fulfilled)

    await client.landAll()
    expect(epicsOn(client.views())).toMatchObject({
      plan: { "api#1": "Payments" },
      board: { "api#1": "Payments" },
    })
    client.close(BOARD)
    client.close(PLAN)
  })

  it("never shows the old title again once a read from before the rename lands after it", async () => {
    // The board's read is answered before the rename, and its answer arrives after it.
    let held: Response | undefined
    let replay = false
    const through =
      (call: Call): Call =>
      async (path, init) => {
        if (replay && held !== undefined && path.startsWith("/api/board?")) return held.clone()
        const response = await call(path, init)
        if (path.startsWith("/api/board?")) held = response.clone()
        return response
      }
    const { client, checkout } = await chosen(through)
    await client.readBoard("default")
    client.close(BOARD)
    client.close(PLAN)

    client.writeEpic(renamed(checkout, "Payments"))
    expect(await client.step()).toMatchObject(fulfilled)
    await client.readPlan("default")
    replay = true
    await client.readBoard("default")

    expect(epicsOn(client.views())).toMatchObject({
      plan: { "api#1": "Payments" },
      board: { "api#1": "Payments" },
    })
  })

  it("never shows a deleted epic again once a read from before the deletion lands after it", async () => {
    let held: Response | undefined
    let replay = false
    const through =
      (call: Call): Call =>
      async (path, init) => {
        if (replay && held !== undefined && path.startsWith("/api/board?")) return held.clone()
        const response = await call(path, init)
        if (path.startsWith("/api/board?")) held = response.clone()
        return response
      }
    const { client, checkout } = await chosen(through)
    await client.readBoard("default")
    client.close(BOARD)
    client.close(PLAN)

    client.writeEpic({
      _tag: "EpicDelete",
      org: "acme",
      epic: checkout.id,
      version: checkout.version,
      title: checkout.title,
    })
    expect(await client.step()).toMatchObject(fulfilled)
    await client.readPlan("default")
    replay = true
    await client.readBoard("default")

    expect(epicsOn(client.views())).toMatchObject({
      plan: { "api#1": null },
      board: { "api#1": null },
    })
    expect(listsOf(client.views().plans.get("default")).backlog).toEqual(["api#1"])
  })

  it("reads again the cached views no page shows that list an issue of the epic, before the next write", async () => {
    const { client, checkout } = await chosen()
    // The member leaves both pages, whose reads stay cached as they were.
    client.close(BOARD)
    client.close(PLAN)

    client.writeEpic(renamed(checkout, "Payments"))
    expect(await client.step()).toMatchObject(fulfilled)

    expect(client.reading()).toEqual([])
    expect(epicsOn(client.views())).toMatchObject({
      plan: { "api#1": "Payments" },
      board: { "api#1": "Payments" },
    })
  })

  it("reads them again once a deletion may have been saved, which shows the issue in no epic", async () => {
    const { client, checkout } = await chosen()
    client.close(BOARD)
    client.close(PLAN)

    client.writeEpic({
      _tag: "EpicDelete",
      org: "acme",
      epic: checkout.id,
      version: checkout.version,
      title: checkout.title,
    })
    expect(await client.lose()).toMatchObject({ status: "rejected" })

    expect(epicsOn(client.views())).toMatchObject({
      plan: { "api#1": null },
      board: { "api#1": null },
    })
  })

  it("is never sent again after a failure that may have been saved, nor is a choice before it", async () => {
    const { client, checkout } = await chosen()
    client.close(BOARD)
    client.close(PLAN)
    client.chooseEpic("default", "acme/api#2", { id: checkout.id, title: checkout.title })
    client.writeEpic(renamed(checkout, "Payments"))
    expect(await client.fail()).toMatchObject({ status: "rejected" })
    expect(await client.fail()).toMatchObject({ status: "rejected" })

    expect(client.queued()).toEqual([])
    expect(client.failedRequests.map(({ path }) => path)).toEqual([
      "/api/plan/epic",
      "/api/epics/update",
    ])
  })
})

describe("the Epics page's writes of an epic", () => {
  /** Ada's session with the open epics Checkout and Search, and the Epics page read. */
  const onPage = async () => {
    const opened = await session([1], ["Checkout", "Search"])
    await opened.client.readEpics()
    const [checkout, search] = [opened.epic(0), opened.epic(1)]
    opened.client.queryClient.setQueryData<OpenEpics>(openEpicsQueryKey("acme"), {
      epics: [checkout, search].map(({ id, title }) => ({ id, title })),
    })
    /** The epic `id` as the page shows it now. */
    const shown = (id: number) => {
      const epic = opened.client.queryClient
        .getQueryData<Epics>(epicsQueryKey("acme"))
        ?.epics.find((each) => each.id === id)
      if (epic === undefined) throw new Error(`the page shows no epic ${id}`)
      return epic
    }
    const pickerTitles = () =>
      opened.client.queryClient
        .getQueryData<OpenEpics>(openEpicsQueryKey("acme"))
        ?.epics.map(({ title }) => title)
    return { ...opened, checkout, shown, pickerTitles }
  }

  it("names the version the server answered when the member closes an epic right after renaming it", async () => {
    const { client, checkout, shown, pickerTitles } = await onPage()

    client.writeEpic(epicUpdate("acme", seenEpic(shown(checkout.id)), { title: "Payments" }))
    expect(await client.step()).toMatchObject({ status: "fulfilled" })
    // Before the page reads again, it shows the epic as the server answered it.
    expect(shown(checkout.id)).toMatchObject({ title: "Payments", version: 2 })
    expect(pickerTitles()).toEqual(["Payments", "Search"])

    client.writeEpic(epicUpdate("acme", seenEpic(shown(checkout.id)), { state: "closed" }))
    expect(await client.step()).toMatchObject({
      status: "fulfilled",
      value: { title: "Payments", state: "closed", version: 3 },
    })
    expect(shown(checkout.id)).toMatchObject({ state: "closed", version: 3 })
    expect(pickerTitles()).toEqual(["Search"])
  })

  it("never lowers the version of an epic a read since the write shows", async () => {
    const { client, checkout, shown, post } = await onPage()
    const write = epicUpdate("acme", seenEpic(shown(checkout.id)), { title: "Payments" })
    client.writeEpic(write)
    const saved = await client.step()
    expect(saved.status).toBe("fulfilled")
    // Someone renames it again, and the page reads that before the answer is stored again.
    const again = await post("/api/epics/update", {
      org: "acme",
      epic: checkout.id,
      version: 2,
      title: "Later",
      state: "open",
    })
    expect(again.status).toBe(200)
    await client.readEpics()

    storeEpic(client.queryClient, "acme", write, (saved as PromiseFulfilledResult<never>).value)

    expect(shown(checkout.id)).toMatchObject({ title: "Later", version: 3 })
  })

  it("sends a rename at the version its dialog opened with, though the page read someone else's change meanwhile", async () => {
    const { client, checkout, shown, post } = await onPage()
    const opened: EpicDialogState = {
      _tag: "Rename",
      seen: seenEpic(shown(checkout.id)),
      draft: "Draft",
    }
    const other = await post("/api/epics/update", {
      org: "acme",
      epic: checkout.id,
      version: 1,
      title: "Other member",
      state: "open",
    })
    expect(other.status).toBe(200)
    await client.readEpics()
    expect(shown(checkout.id).title).toBe("Other member")
    const dialog = rebaseRename(opened, [shown(checkout.id)])
    if (dialog?._tag !== "Rename") throw new Error("the dialog closed")

    const write = epicUpdate("acme", dialog.seen, { title: dialog.draft })
    client.writeEpic(write)
    const refused = await client.step()

    expect(refused).toMatchObject({ status: "rejected", reason: { status: 409 } })
    expect((await client.readEpics()).epics).toContainEqual(
      expect.objectContaining({ id: checkout.id, title: "Other member", version: 2 }),
    )
    // The dialog keeps the draft, names what the other member made, and sends against it.
    const { again } = epicFailedOutcome(write, (refused as PromiseRejectedResult).reason)
    const rebased = rebaseRename(again ?? null, [shown(checkout.id)])
    if (rebased?._tag !== "Rename") throw new Error("the dialog did not open again")
    expect(renameNotice(rebased).message).toContain("The epic is now “Other member”")
    client.writeEpic(epicUpdate("acme", rebased.seen, { title: rebased.draft }))
    expect(await client.step()).toMatchObject({
      status: "fulfilled",
      value: { title: "Draft", version: 3 },
    })
  })

  it("says a refused rename was made on an older version, though the page read the newer one before the member sent it", async () => {
    const { client, checkout, shown, post } = await onPage()
    const opened: EpicDialogState = {
      _tag: "Rename",
      seen: seenEpic(shown(checkout.id)),
      draft: "Draft",
    }
    // Someone renames it, and the page's refresh shows that behind the open dialog.
    const other = await post("/api/epics/update", {
      org: "acme",
      epic: checkout.id,
      version: 1,
      title: "Second",
      state: "open",
    })
    expect(other.status).toBe(200)
    await client.readEpics()
    expect(shown(checkout.id)).toMatchObject({ title: "Second", version: 2 })

    const write = epicUpdate("acme", opened.seen, { title: opened.draft })
    client.writeEpic(write)
    const refused = await client.step()
    expect(refused).toMatchObject({
      status: "rejected",
      reason: { status: 409, code: "plan_changed" },
    })

    const { notice, again } = epicFailedOutcome(write, (refused as PromiseRejectedResult).reason)
    if (again?._tag !== "Rename") throw new Error("the dialog did not open again")
    const reading = renameNotice(again)
    const rebased = rebaseRename(again, (await client.readEpics()).epics)
    if (rebased?._tag !== "Rename") throw new Error("the dialog closed")
    const changed = renameNotice(rebased)

    expect(notice).toEqual({
      tone: "warning",
      title: "Could not rename “Checkout”",
      detail:
        "This change was made on an older version of the epic. Tabulo reads the epic again; look at it, then try again.",
    })
    expect(reading).toEqual({
      message: "Your rename was made on an older version of the epic. Tabulo reads the epic again…",
      sends: false,
    })
    expect(changed).toEqual({
      message:
        "Your rename was made on an older version of the epic. The epic is now “Second”; Rename gives it your title in place of that.",
      sends: true,
    })
    expect(rebased.draft).toBe("Draft")
    // The page read the change before the member sent, so no notice says when, or by whom.
    for (const said of [notice.detail, reading.message, changed.message]) {
      expect(said).not.toMatch(/since|last read|someone|meanwhile/i)
    }
  })

  const DAY = 24 * 60 * 60 * 1000

  it.each([
    [
      "its close passes out of the days the page lists",
      { closedBefore: true, deleted: false, state: "closed", version: 3 },
    ],
    ["someone deletes it", { closedBefore: false, deleted: true, state: null, version: null }],
  ] as const)(
    "keeps a rename's draft and sends nothing while the page lists its epic no longer, as when %s",
    async (_, { closedBefore, deleted, state, version }) => {
      const { client, checkout, shown, post, time } = await onPage()
      const update = (at: number, title: string, epicState: "open" | "closed") =>
        post("/api/epics/update", {
          org: "acme",
          epic: checkout.id,
          version: at,
          title,
          state: epicState,
        })
      if (closedBefore) {
        expect((await update(1, "Checkout", "closed")).status).toBe(200)
        time.advance(14 * DAY - 10_000)
        await client.readEpics()
      }
      const seen = seenEpic(shown(checkout.id))
      const opened: EpicDialogState = { _tag: "Rename", seen, draft: "Draft" }
      // Someone else renames it, and it stays as it was otherwise.
      expect((await update(seen.version, "Other member", seen.state)).status).toBe(200)
      time.advance(11_000)
      const write = epicUpdate("acme", opened.seen, { title: opened.draft })
      client.writeEpic(write)
      const refused = await client.step()
      expect(refused).toMatchObject({ status: "rejected", reason: { status: 409 } })
      if (deleted) {
        const gone = await post("/api/epics/delete", {
          org: "acme",
          epic: checkout.id,
          version: seen.version + 1,
        })
        expect(gone.status).toBe(200)
      }

      const { again } = epicFailedOutcome(write, (refused as PromiseRejectedResult).reason)
      const read = await client.readEpics()
      expect(read.epics.map(({ id }) => id)).not.toContain(checkout.id)
      const dialog = rebaseRename(again ?? null, read.epics)
      if (dialog?._tag !== "Rename") throw new Error("the dialog closed")

      // The read cannot tell a deletion from an older close, so the dialog claims neither.
      expect(dialog.draft).toBe("Draft")
      expect(renameNotice(dialog)).toEqual({
        message:
          "Your rename was made on an older version of the epic, and the page lists the epic no longer: it may be deleted, or closed longer ago than the page lists closed epics. Rename waits until the page lists it again.",
        sends: false,
      })
      const row = await env.DB.prepare("SELECT title, state, version FROM epics WHERE id = ?")
        .bind(checkout.id)
        .first()
      expect(row).toEqual(deleted ? null : { title: "Other member", state, version })
    },
  )

  it("names nobody when a write right after one whose answer a gateway lost finds the epic changed", async () => {
    const { client, checkout, shown } = await onPage()
    const rename = epicUpdate("acme", seenEpic(shown(checkout.id)), { title: "Payments" })
    client.writeEpic(rename)
    const lost = await client.lose()
    expect(lost).toMatchObject({ status: "rejected" })
    expect(client.lostAnswers.at(-1)?.status).toBe(200)
    expect(epicFailedOutcome(rename, (lost as PromiseRejectedResult).reason).notice).toEqual({
      tone: "warning",
      title: "Could not confirm that “Checkout” was renamed",
      detail: "Tabulo reads the epics again to show whether it was saved.",
    })

    // Until the page reads again, it shows the version the member's own rename replaced.
    const close = epicUpdate("acme", seenEpic(shown(checkout.id)), { state: "closed" })
    client.writeEpic(close)
    const refused = await client.step()

    expect(refused).toMatchObject({ status: "rejected", reason: { code: "plan_changed" } })
    const notice = epicFailedOutcome(close, (refused as PromiseRejectedResult).reason).notice
    expect(notice).toEqual({
      tone: "warning",
      title: "Could not close “Checkout”",
      detail:
        "This change was made on an older version of the epic. Tabulo reads the epic again; look at it, then try again.",
    })
    expect(notice.detail).not.toMatch(/since|last read|someone|meanwhile/i)
  })
})

describe("an open epic picker", () => {
  it("reads the open epics again at the page's interval, so it names an epic as the plan does", async () => {
    const { client, epic, post } = await session([1])
    const checkout = epic(0)
    const picker = await client.openEpicPicker()
    expect(picker.titles()).toEqual(["Checkout", "Search"])
    // Someone renames Checkout in a request of their own while the picker is open.
    const renamed = await post("/api/epics/update", {
      org: "acme",
      epic: checkout.id,
      version: 1,
      title: "Later",
      state: "open",
    })
    expect(renamed.status).toBe(200)

    client.passTime(PLAN_REFRESH_MS)
    await picker.settle()

    expect(picker.reads()).toBe(2)
    expect(picker.titles()).toEqual(["Later", "Search"])
    picker.close()
  })

  it("reads nothing while a write of the organization is on its way, and reads again once it ends", async () => {
    const { client, epic, post } = await session([1])
    const checkout = epic(0)
    const picker = await client.openEpicPicker()
    client.chooseEpic("default", "acme/api#2", { id: checkout.id, title: checkout.title })
    const renamed = await post("/api/epics/update", {
      org: "acme",
      epic: checkout.id,
      version: 1,
      title: "Later",
      state: "open",
    })
    expect(renamed.status).toBe(200)

    client.passTime(PLAN_REFRESH_MS)
    await picker.settle()
    expect(picker.reads()).toBe(1)

    expect(await client.step()).toMatchObject(fulfilled)
    await picker.settle()
    expect(picker.reads()).toBe(2)
    expect(picker.titles()).toEqual(["Later", "Search"])
    picker.close()
  })

  it.each([
    ["for the first time", false],
    ["again, with the open epics it read before", true],
  ] as const)(
    "reads nothing as it opens %s while a write of the organization is on its way, and reads once it ends",
    async (_, before) => {
      const { client, epic, post } = await session([1])
      const checkout = epic(0)
      if (before) (await client.openEpicPicker()).close()
      client.chooseEpic("default", "acme/api#2", { id: checkout.id, title: checkout.title })
      const renamed = await post("/api/epics/update", {
        org: "acme",
        epic: checkout.id,
        version: 1,
        title: "Later",
        state: "open",
      })
      expect(renamed.status).toBe(200)

      const picker = await client.openEpicPicker()
      expect(picker.reads()).toBe(0)
      expect(picker.titles()).toEqual(before ? ["Checkout", "Search"] : undefined)
      client.passTime(PLAN_REFRESH_MS)
      await picker.settle()
      expect(picker.reads()).toBe(0)

      expect(await client.step()).toMatchObject(fulfilled)
      await picker.settle()
      expect(picker.reads()).toBe(1)
      expect(picker.titles()).toEqual(["Later", "Search"])
      picker.close()
    },
  )
})
