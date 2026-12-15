import { beforeEach, describe, expect, it } from "vitest"
import { boardQueryKey } from "../src/client/board/board-view.ts"
import { findPreview, type Preview } from "../src/client/dashboard-preview.ts"
import { type EpicPreview, findEpicPreview } from "../src/client/epics/epics-view.ts"
import {
  forgejoPage,
  forgejoUrl,
  type HeldPreview,
  previewNow,
} from "../src/client/issue/preview.ts"
import type { Board, Dashboard, EpicResult, Epics, SavedBoardResult } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo, type FakeIssue } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { postJson, signIn, tabulo } from "./harness.ts"
import { deferred, type OrgClient, orgClient } from "./org-client.ts"
import { clearPlanTables } from "./plan-session.ts"

// Which repository every page takes a name for, and links to Forgejo by it, once a read of any page
// that names repositories by name and id says another repository took it: the organization's
// listing, the dashboard, Epics, insights, and the search, besides boards, plans, and answers.

beforeEach(clearPlanTables)

const FORGEJO = "https://forgejo.example"

/** The Forgejo ids of acme/api, which takes the name legacy, and of acme/service, which takes api. */
const API = 11
const SERVICE = 12

type FakeForgejo = ReturnType<typeof createFakeForgejo>

/** A notification about the issue `repo#number`, as Forgejo lists one unread. */
const notification = (id: number, repo: string, number: number) => ({
  id,
  repository: { id: 100, name: repo, owner: "acme", full_name: `acme/${repo}` },
  subject: {
    title: `Issue ${number} in ${repo}`,
    type: "Issue",
    html_url: `${FORGEJO}/acme/${repo}/issues/${number}`,
  },
  unread: true,
  pinned: false,
  updated_at: "2026-11-06T17:00:00Z",
})

/**
 * A member of acme, whose board Api reads api, with #7, while service has a #7 and a #8 of its own.
 * The member's assigned issues and notifications are `assigned` and `notes`, which a test changes
 * between reads, each fixture by the name its repository had at the start. Forgejo answers
 * `intercept` first, which may hold a request, and runs `answered` once it answered one.
 */
const setUp = async (
  setting: {
    readonly intercept?: (forgejo: FakeForgejo, path: string) => unknown
    readonly answered?: (path: string, query: URLSearchParams) => void
  } = {},
) => {
  const assigned: Array<FakeIssue> = [boardIssue("api", 7)]
  const notes: Array<unknown> = []
  const forgejo: FakeForgejo = createFakeForgejo({
    orgs: [
      acme([
        boardRepo("api", { id: API, issues: [boardIssue("api", 7)] }),
        boardRepo("service", {
          id: SERVICE,
          issues: [boardIssue("service", 7, { id: 2007 }), boardIssue("service", 8, { id: 2008 })],
        }),
      ]),
    ],
    issues: { assigned },
    notifications: notes,
    intercept: async (_, path) => {
      await setting.intercept?.(forgejo, path)
      return undefined
    },
  })
  const call = tabulo(
    async (request) => {
      const response = await forgejo.fetch(request)
      const url = new URL(request.url)
      setting.answered?.(url.pathname, url.searchParams)
      return response
    },
    { clock: createFakeClock().clock },
  )
  const cookie = await signIn(call, forgejo)
  const created = await postJson(call, cookie, "/api/boards", {
    org: "acme",
    name: "Api",
    repos: ["api"],
  })
  expect(created.status).toBe(200)
  const board = ((await created.json()) as SavedBoardResult).board.id
  const client = orgClient(call, cookie)
  const post = async <A>(path: string, body: unknown) => {
    const response = await postJson(call, cookie, path, body)
    expect(response.status, path).toBe(200)
    return (await response.json()) as A
  }
  /** Renames api to legacy, and service to api, which then names service's issues. */
  const replaceApi = () => {
    forgejo.renameRepo("acme", "api", "legacy")
    forgejo.renameRepo("acme", "service", "api")
  }
  /** Gives api its name back, and service its own. */
  const restoreApi = () => {
    forgejo.renameRepo("acme", "api", "service")
    forgejo.renameRepo("acme", "legacy", "api")
  }
  return { forgejo, client, board, assigned, notes, post, replaceApi, restoreApi }
}

/** The address the page links api's #7 by, of the repository `repoId`, as `forgejoLink` gives it. */
const apiSeven = (client: OrgClient, repoId = API) =>
  forgejoUrl(
    client.queryClient,
    forgejoPage("acme/api", { repoId, number: 7, url: `${FORGEJO}/acme/api/issues/7` }),
  )

/** The keys and repository ids of `cards` of issue `number`. */
const numbered = (
  number: number,
  cards: ReadonlyArray<{ key: string; number: number; repoId: number | null }> | undefined,
) => cards?.filter((card) => card.number === number).map((card) => [card.key, card.repoId])

/**
 * A page's preview of `ref`, opened from a row of the repository `repoId`, over successive reads,
 * as `useIssuePreview` holds it (`previewNow`), with the address `O` opens of the issue it shows.
 */
const previewer = <P extends Preview | EpicPreview>(
  client: OrgClient,
  ref: string,
  repoId: number,
) => {
  let held: HeldPreview<P> | null = null
  return (find: (ref: string, repoId: number | undefined) => P | undefined) => {
    const now = previewNow(repoId, held, ref, find)
    held = now.held
    const shown = now.shown
    return {
      shown: shown && [shown.issue.key, shown.issue.repoId],
      url: shown === undefined ? undefined : forgejoUrl(client.queryClient, shown.issue),
    }
  }
}

describe("a board held still, once the organization's listing says another repository took a name", () => {
  it("shows the card under the name no longer, and links no copy of it to Forgejo by the name", async () => {
    const { client, board, replaceApi } = await setUp()
    const read = await client.readBoard(board)
    expect(numbered(7, read.cards)).toEqual([["acme/api#7", API]])
    expect(apiSeven(client)).toBe(`${FORGEJO}/acme/api/issues/7`)
    replaceApi()

    const listing = await client.listing.read()

    expect(listing.map(({ fullName, repoId }) => [fullName, repoId]).sort()).toEqual([
      ["acme/api", SERVICE],
      ["acme/legacy", API],
    ])
    // The board's read still lists api's #7 under api, whose #7 is service's now.
    expect(client.queryClient.getQueryData<Board>(boardQueryKey("acme", board))).toBe(read)
    expect(numbered(7, client.views().boards.get(board)?.cards)).toEqual([])
    expect(apiSeven(client)).toBeNull()
    expect(apiSeven(client, SERVICE)).toBe(`${FORGEJO}/acme/api/issues/7`)
  })

  it("links the card again once a newer read names its repository under the name", async () => {
    const { client, board, replaceApi, restoreApi } = await setUp()
    await client.readBoard(board)
    replaceApi()
    await client.listing.read()
    expect(apiSeven(client)).toBeNull()
    restoreApi()

    await client.listing.read()

    expect(apiSeven(client)).toBe(`${FORGEJO}/acme/api/issues/7`)
    expect(apiSeven(client, SERVICE)).toBeNull()
    expect(numbered(7, client.views().boards.get(board)?.cards)).toEqual([["acme/api#7", API]])
  })

  it("keeps the name a board read sent after it claimed, however late the listing lands", async () => {
    const { client, board, replaceApi, restoreApi } = await setUp()
    await client.readBoard(board)
    replaceApi()
    // The listing is sent while service has the name api, and lands only after a board read that
    // was sent once api had it back.
    const late = await client.listing.fetch()
    restoreApi()
    await client.readBoard(board)

    client.listing.land(late)

    expect(apiSeven(client)).toBe(`${FORGEJO}/acme/api/issues/7`)
    expect(numbered(7, client.views().boards.get(board)?.cards)).toEqual([["acme/api#7", API]])
  })
})

describe("a dashboard preview a refresh no longer lists, once another repository took its name", () => {
  it("links nothing to Forgejo, though the refresh since lists nothing under the name", async () => {
    const { client, assigned, replaceApi, restoreApi } = await setUp()
    const preview = previewer<Preview>(client, "acme/api#7", API)
    const shown = (data: Dashboard) => preview((ref, repoId) => findPreview(data, ref, repoId))
    expect(shown(await client.dashboard.read())).toEqual({
      shown: ["acme/api#7", API],
      url: `${FORGEJO}/acme/api/issues/7`,
    })
    replaceApi()
    // The member is no longer assigned api's #7, and service's #8 is assigned under api now.
    assigned.splice(0, assigned.length, boardIssue("service", 8, { id: 2008 }))
    expect(shown(await client.dashboard.read())).toEqual({ shown: ["acme/api#7", API], url: null })
    assigned.splice(0, assigned.length)

    // A refresh lists nothing: neither the preview's issue nor service's under the name.
    const refreshed = shown(await client.dashboard.read())

    expect(refreshed).toEqual({ shown: ["acme/api#7", API], url: null })
    // A read since that names api's repository under the name again links it again.
    restoreApi()
    assigned.splice(0, assigned.length, boardIssue("api", 7))
    expect(shown(await client.dashboard.read())).toEqual({
      shown: ["acme/api#7", API],
      url: `${FORGEJO}/acme/api/issues/7`,
    })
  })
})

describe("an Epics preview a refresh no longer lists, once another repository took its name", () => {
  it("links nothing to Forgejo, though the refresh since lists nothing under the name", async () => {
    const { client, post, replaceApi, restoreApi } = await setUp()
    const { epic } = await post<EpicResult>("/api/epics", { org: "acme", title: "Speed" })
    const join = (repo: string, repoId: number, number: number, to: number | null) =>
      post("/api/plan/epic", { org: "acme", repo, repoId, number, epic: to })
    await join("api", API, 7, epic.id)
    const preview = previewer<EpicPreview>(client, "acme/api#7", API)
    const shown = (data: Epics) => preview((ref, repoId) => findEpicPreview(data, ref, repoId))
    expect(shown(await client.readEpics())).toEqual({
      shown: ["acme/api#7", API],
      url: `${FORGEJO}/acme/api/issues/7`,
    })
    replaceApi()
    // api's #7 leaves the epic, and service's #8 joins it under the name api.
    await join("legacy", API, 7, null)
    await join("api", SERVICE, 8, epic.id)
    expect(shown(await client.readEpics())).toEqual({ shown: ["acme/api#7", API], url: null })
    await join("api", SERVICE, 8, null)

    const refreshed = shown(await client.readEpics())

    expect(refreshed).toEqual({ shown: ["acme/api#7", API], url: null })
    restoreApi()
    await join("api", API, 7, epic.id)
    expect(shown(await client.readEpics())).toEqual({
      shown: ["acme/api#7", API],
      url: `${FORGEJO}/acme/api/issues/7`,
    })
  })
})

describe("a dashboard read that names two repositories under one name", () => {
  /**
   * A setting whose dashboard read, once `armed`, reads the member's notifications only after
   * Forgejo answered the assigned search, and gives api's name to service in between.
   */
  const splitRead = () => {
    let armed = false
    const searched = deferred()
    return {
      arm: () => {
        armed = true
      },
      intercept: async (forgejo: FakeForgejo, path: string) => {
        if (!armed || path !== "/api/v1/notifications") return
        armed = false
        await searched.promise
        forgejo.renameRepo("acme", "api", "legacy")
        forgejo.renameRepo("acme", "service", "api")
      },
      answered: (path: string, query: URLSearchParams) => {
        if (path === "/api/v1/repos/issues/search" && query.get("assigned") === "true") {
          searched.resolve()
        }
      },
    }
  }

  it("links neither by the name, also once a read since names neither under it", async () => {
    const split = splitRead()
    const { client, board, notes, restoreApi } = await setUp(split)
    notes.push(notification(1, "service", 7))
    await client.readBoard(board)
    expect(apiSeven(client)).toBe(`${FORGEJO}/acme/api/issues/7`)
    split.arm()

    const read = await client.dashboard.read()

    // The assigned search read api as api's, and the notifications api as service's.
    const assigned = read.assigned._tag === "Loaded" ? read.assigned.items : []
    const noted = read.notifications._tag === "Loaded" ? read.notifications.items : []
    expect(assigned.map(({ repo, repoId, number }) => [repo, repoId, number])).toEqual([
      ["acme/api", API, 7],
    ])
    expect(noted.map(({ repo, repoId }) => [repo, repoId])).toEqual([["acme/api", SERVICE]])
    // The palette's Your work, of another organization's page, links api's #7 by the name no more,
    // nor service's #7 by it, nor the board's card.
    const [work] = assigned
    if (work === undefined) throw new Error("no assigned issue")
    expect(forgejoUrl(client.queryClient, forgejoPage(work.repo, work))).toBeNull()
    expect(apiSeven(client, SERVICE)).toBeNull()
    expect(apiSeven(client)).toBeNull()
    // The views show the board's card by the claims, which the read changed nothing of.
    expect(numbered(7, client.views().boards.get(board)?.cards)).toEqual([["acme/api#7", API]])

    // The member reads the notification, and a refresh names nothing under api.
    notes.splice(0, notes.length)
    const assignedNow = (await client.dashboard.read()).assigned
    expect(assignedNow._tag === "Loaded" ? assignedNow.items.map((item) => item.repo) : []).toEqual(
      ["acme/legacy"],
    )
    expect(apiSeven(client)).toBeNull()
    expect(apiSeven(client, SERVICE)).toBeNull()

    // A board read since names api's repository under the name again, which it links by.
    restoreApi()
    await client.readBoard(board)
    expect(apiSeven(client)).toBe(`${FORGEJO}/acme/api/issues/7`)
    expect(apiSeven(client, SERVICE)).toBeNull()
  })

  it("links the repository a read since names under it alone", async () => {
    const split = splitRead()
    const { client, notes } = await setUp(split)
    notes.push(notification(1, "service", 7))
    split.arm()
    await client.dashboard.read()
    expect(apiSeven(client, SERVICE)).toBeNull()

    await client.listing.read()

    expect(apiSeven(client, SERVICE)).toBe(`${FORGEJO}/acme/api/issues/7`)
    expect(apiSeven(client)).toBeNull()
  })

  it("contests nothing once a read sent after it named the name, however late it lands", async () => {
    const split = splitRead()
    const { client, notes } = await setUp(split)
    notes.push(notification(1, "service", 7))
    split.arm()
    const contested = await client.dashboard.fetch()
    await client.listing.read()

    client.dashboard.land(contested)

    expect(apiSeven(client, SERVICE)).toBe(`${FORGEJO}/acme/api/issues/7`)
  })
})

describe("the search and insights, once they say another repository took a name", () => {
  it("links no card of the board by the name the search names another repository's issue under", async () => {
    const { client, board, assigned, replaceApi } = await setUp()
    assigned.push(boardIssue("service", 8, { id: 2008 }))
    await client.readBoard(board)
    replaceApi()

    const found = await client.search("Issue 8")

    expect(found.items.map(({ repo, repoId, number }) => [repo, repoId, number])).toEqual([
      ["acme/api", SERVICE, 8],
    ])
    expect(apiSeven(client)).toBeNull()
    expect(numbered(7, client.views().boards.get(board)?.cards)).toEqual([])
  })

  it("links no card of the board by the name insights read another repository under", async () => {
    const { client, board, replaceApi } = await setUp()
    await client.readBoard(board)
    replaceApi()

    const insights = await client.readInsights(["api"])

    expect(insights.repoStats.map(({ fullName, repoId }) => [fullName, repoId])).toEqual([
      ["acme/api", SERVICE],
    ])
    expect(apiSeven(client)).toBeNull()
    expect(apiSeven(client, SERVICE)).toBe(`${FORGEJO}/acme/api/issues/7`)
  })
})
