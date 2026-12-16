import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fetchBoard, fetchCardPullRequests } from "../src/client/api.ts"
import {
  orgQueue,
  orgReads,
  readAfterRequests,
  subscribeNameClaims,
} from "../src/client/board/board-sync.ts"
import { boardQueryKey } from "../src/client/board/board-view.ts"
import { nextOrgViews } from "../src/client/board/org-views.ts"
import { findPreview, type Preview } from "../src/client/dashboard-preview.ts"
import { type EpicPreview, findEpicPreview } from "../src/client/epics/epics-view.ts"
import {
  forgejoPage,
  forgejoUrl,
  type HeldPreview,
  previewNow,
} from "../src/client/issue/preview.ts"
import type {
  Board,
  CardPullRequests,
  Dashboard,
  EpicResult,
  Epics,
  SavedBoardResult,
} from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo, type FakeIssue } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { postJson, signIn, tabulo } from "./harness.ts"
import { deferred, type OrgClient, orgClient, type TurnHooks } from "./org-client.ts"
import { clearPlanTables } from "./plan-session.ts"

// Which repository every page takes a name for, and links to Forgejo by it, once a read of any page
// that names repositories by name and id says another repository took it: the organization's
// listing, the dashboard, Epics, insights, and the search, besides boards, plans, and answers.

beforeEach(clearPlanTables)
afterEach(() => {
  vi.unstubAllGlobals()
})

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

/** service's pull request #9, which api's #7 names service's under the name api once it has it. */
const pullNine = () => {
  const html_url = `${FORGEJO}/acme/service/pulls/9`
  return boardIssue("service", 9, {
    id: 2009,
    title: "Pull 9 in service",
    html_url,
    pull_request: { merged: false, merged_at: null, draft: false, html_url },
  })
}

/**
 * A member of acme, whose board Api reads api, with #7, while service has a #7 and a #8 of its own,
 * and a pull request #9, which api's #7's timeline references by the name api: the fake reads it
 * only once service has that name (`replaceApi`). The member's assigned issues and notifications
 * are `assigned` and `notes`, which a test changes between reads, each fixture by the name its
 * repository had at the start. Forgejo answers `intercept` first, which may hold a request, and
 * runs `answered` once it answered one. The member's writes go as `hooks` say.
 */
const setUp = async (
  setting: {
    readonly intercept?: (forgejo: FakeForgejo, path: string) => unknown
    readonly answered?: (path: string, query: URLSearchParams) => void
    readonly hooks?: TurnHooks
  } = {},
) => {
  const assigned: Array<FakeIssue> = [boardIssue("api", 7)]
  const notes: Array<unknown> = []
  const forgejo: FakeForgejo = createFakeForgejo({
    orgs: [
      acme([
        boardRepo("api", {
          id: API,
          issues: [
            boardIssue("api", 7, {
              timeline: [{ type: "pull_ref", from: { owner: "acme", repo: "api", number: 9 } }],
            }),
          ],
        }),
        boardRepo("service", {
          id: SERVICE,
          issues: [
            boardIssue("service", 7, { id: 2007 }),
            boardIssue("service", 8, { id: 2008 }),
            pullNine(),
          ],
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
  const client = orgClient(call, cookie, "acme", setting.hooks)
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
  /**
   * Lets the page's own reads (`src/client/api.ts`) reach Tabulo as the member, as a browser does,
   * each answer held until what `held` returns for it settles, as a slow network brings it late.
   */
  const browse = (held: () => Promise<void> = async () => {}) =>
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      const response = await call(path, { ...init, headers: { ...init?.headers, cookie } })
      await held()
      return response
    })
  return { forgejo, client, board, assigned, notes, post, replaceApi, restoreApi, browse }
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

describe("a panel's read of the pull requests that reference an issue", () => {
  /** api's #7 under the name legacy, which its repository has once service took api. */
  const legacySeven = { owner: "acme", repo: "legacy", repoId: API, number: 7 }

  /** The `owner/name`, repository id, and number of each pull request `read` lists. */
  const pullsOf = (read: unknown) =>
    (read as CardPullRequests).pullRequests.map(({ repo, repoId, number }) => [
      repo,
      repoId,
      number,
    ])

  it("takes the name a pull request's repository answers under, so no page links api's #7 by it", async () => {
    const { client, board, replaceApi } = await setUp()
    await client.readBoard(board)
    expect(apiSeven(client)).toBe(`${FORGEJO}/acme/api/issues/7`)
    replaceApi()

    const read = await client.readPulls(legacySeven)

    // The panel lists service's pull request under api, which the board held still lists api's
    // #7 under.
    expect(pullsOf(read)).toEqual([["acme/api", SERVICE, 9]])
    expect(apiSeven(client)).toBeNull()
    expect(apiSeven(client, SERVICE)).toBe(`${FORGEJO}/acme/api/issues/7`)
  })

  it("links api's #7 again once a read since names its repository under the name", async () => {
    const { client, board, replaceApi, restoreApi } = await setUp()
    await client.readBoard(board)
    replaceApi()
    await client.readPulls(legacySeven)
    expect(apiSeven(client)).toBeNull()
    restoreApi()

    await client.listing.read()

    expect(apiSeven(client)).toBe(`${FORGEJO}/acme/api/issues/7`)
    expect(apiSeven(client, SERVICE)).toBeNull()
  })

  it("takes no name from a read sent after it, however late it lands", async () => {
    const { client, board, replaceApi, restoreApi } = await setUp()
    await client.readBoard(board)
    replaceApi()
    // The panel's read is answered while service has the name api, and lands only after a board
    // read that was sent once api had it back.
    const late = client.holdNextRead()
    const pulls = client.readPulls(legacySeven)
    await late.answered
    restoreApi()
    await client.readBoard(board)

    late.land()

    expect(pullsOf(await pulls)).toEqual([["acme/api", SERVICE, 9]])
    expect(apiSeven(client)).toBe(`${FORGEJO}/acme/api/issues/7`)
    expect(apiSeven(client, SERVICE)).toBeNull()
  })
})

describe("a board read the page does not keep, as the settings dialog's after a conflict", () => {
  it("links no card of the board held still by a name it read another repository under", async () => {
    const { client, board, replaceApi } = await setUp()
    const read = await client.readBoard(board)
    replaceApi()

    // The dialog reads the board past its cache, and the board's own refresh does not come.
    const theirs = await client.fetchBoard(board)

    expect(theirs.readRepos).toEqual([{ repo: "api", repoId: SERVICE }])
    expect(client.queryClient.getQueryData<Board>(boardQueryKey("acme", board))).toBe(read)
    expect(apiSeven(client)).toBeNull()
    expect(apiSeven(client, SERVICE)).toBe(`${FORGEJO}/acme/api/issues/7`)
    expect(numbered(7, client.views().boards.get(board)?.cards)).toEqual([])
  })

  it("tells every page that follows the claims, which then links nothing by the name", async () => {
    const { client, board, replaceApi } = await setUp()
    await client.readBoard(board)
    replaceApi()
    let told = 0
    const stop = subscribeNameClaims(client.queryClient, () => {
      told += 1
    })

    await client.fetchBoard(board)

    stop()
    expect(told).toBeGreaterThan(0)
    expect(apiSeven(client)).toBeNull()
  })

  it("takes no name from it once a read sent after it named the name, however late it lands", async () => {
    const { client, board, replaceApi, restoreApi } = await setUp()
    await client.readBoard(board)
    replaceApi()
    const late = client.holdNextRead()
    const theirs = client.fetchBoard(board)
    await late.answered
    restoreApi()
    await client.listing.read()

    late.land()

    expect((await theirs).readRepos).toEqual([{ repo: "api", repoId: SERVICE }])
    expect(apiSeven(client)).toBe(`${FORGEJO}/acme/api/issues/7`)
    expect(apiSeven(client, SERVICE)).toBeNull()
  })
})

describe("the settings dialog's reload after a conflict, through the gate of every board read", () => {
  /**
   * The member's session with the board read under api's first name, after which api takes the
   * name legacy and service the name api. `reload` reads the board again as the settings dialog
   * does after a 409 (`readAfterRequests` of `fetchBoard`), its first read's answer held until
   * `land`, and `attempts` are its reads; `holdMove` lets the member's move of api's #7 go and holds
   * its answer, its request on its way, until `answer`. `told` counts the claims the session told.
   */
  const reloading = async () => {
    const moveReached = deferred()
    const moveAnswer = deferred()
    let holdingMove = false
    const all = await setUp({
      hooks: {
        answered: async () => {
          if (!holdingMove) return
          holdingMove = false
          moveReached.resolve()
          await moveAnswer.promise
        },
      },
    })
    const { client, board, replaceApi, browse } = all
    const read = await client.readBoard(board)
    replaceApi()
    const reloadAnswered = deferred()
    const reloadLands = deferred()
    let reads = 0
    browse(async () => {
      reads += 1
      if (reads > 1) return
      reloadAnswered.resolve()
      await reloadLands.promise
    })
    const told = { count: 0 }
    const stop = subscribeNameClaims(client.queryClient, () => {
      told.count += 1
    })
    const attempts: Array<Promise<Board>> = []
    const queryClient = client.queryClient
    const reload = (signal?: AbortSignal) =>
      readAfterRequests(
        queryClient,
        "acme",
        (stopped) => {
          const attempt = fetchBoard(queryClient, "acme", board, stopped)
          attempts.push(attempt)
          return attempt
        },
        signal,
      )
    const column = read.columns.find(
      (each) => each.key !== read.cards.find((card) => card.number === 7)?.column,
    )?.key
    return {
      ...all,
      told,
      stop,
      attempts,
      reload,
      reloadAnswered: reloadAnswered.promise,
      land: reloadLands.resolve,
      holdMove: async () => {
        client.move(board, {
          key: "acme/api#7",
          toColumn: String(column),
          target: { _tag: "End", end: "top" },
        })
        holdingMove = true
        const ended = client.step()
        await moveReached.promise
        return { ended }
      },
      answer: moveAnswer.resolve,
    }
  }

  it("hears no answer that comes while a move's request is on its way, and reads again once its answer came", async () => {
    const { client, told, stop, attempts, reload, reloadAnswered, land, holdMove, answer } =
      await reloading()
    const theirs = reload()
    await reloadAnswered
    const { ended } = await holdMove()
    const queue = orgQueue(client.queryClient, "acme")
    const views = nextOrgViews(null, orgReads(client.queryClient, "acme"), queue)

    land()

    await expect(attempts[0]).rejects.toThrow()
    expect(told.count).toBe(0)
    expect(apiSeven(client)).toBe(`${FORGEJO}/acme/api/issues/7`)
    expect(apiSeven(client, SERVICE)).toBeNull()
    expect(nextOrgViews(views, orgReads(client.queryClient, "acme"), queue)).toBe(views)
    expect(attempts).toHaveLength(1)

    answer()
    await ended
    const read = await theirs
    stop()
    expect(attempts).toHaveLength(2)
    expect(read.readRepos).toEqual([{ repo: "api", repoId: SERVICE }])
    expect(told.count).toBeGreaterThan(0)
    expect(apiSeven(client, SERVICE)).toBe(`${FORGEJO}/acme/api/issues/7`)
  })

  it("hears its answer as it comes when no write's request goes meanwhile, which the dialog rebases onto", async () => {
    const { client, told, stop, attempts, reload, reloadAnswered, land } = await reloading()
    const theirs = reload()
    await reloadAnswered

    land()

    const read = await theirs
    stop()
    expect(attempts).toHaveLength(1)
    expect(read.readRepos).toEqual([{ repo: "api", repoId: SERVICE }])
    expect(told.count).toBeGreaterThan(0)
    expect(apiSeven(client)).toBeNull()
    expect(apiSeven(client, SERVICE)).toBe(`${FORGEJO}/acme/api/issues/7`)
  })

  it("hears no read of the board's cache that a move's request stops, nor sends it again", async () => {
    const { client, board, told, stop, reloadAnswered, land, holdMove, answer } = await reloading()
    const queryClient = client.queryClient
    const before = queryClient.getQueryData(boardQueryKey("acme", board))
    const attempts: Array<Promise<Board>> = []
    const cached = queryClient.fetchQuery({
      queryKey: boardQueryKey("acme", board),
      queryFn: ({ client: cache, signal }) => {
        const attempt = fetchBoard(cache, "acme", board, signal)
        attempts.push(attempt)
        return attempt
      },
    })
    await reloadAnswered
    const { ended } = await holdMove()

    land()

    // The cache keeps the read it had, as a stopped read's query does.
    expect(await cached).toBe(before)
    await expect(attempts[0]).rejects.toThrow()
    expect(told.count).toBe(0)
    expect(apiSeven(client)).toBe(`${FORGEJO}/acme/api/issues/7`)
    expect(queryClient.getQueryData(boardQueryKey("acme", board))).toBe(before)
    answer()
    await ended
    stop()
    expect(attempts).toHaveLength(1)
  })

  it("sends nothing once the dialog closes while a move's request is on its way", async () => {
    const { told, stop, attempts, reload, holdMove, answer } = await reloading()
    const { ended } = await holdMove()
    const closing = new AbortController()
    const theirs = reload(closing.signal)

    closing.abort()

    await expect(theirs).rejects.toThrow()
    expect(attempts).toEqual([])
    expect(told.count).toBe(0)
    answer()
    await ended
    stop()
    expect(attempts).toEqual([])
  })
})

describe("the page's own reads past the cache", () => {
  it("take the name a panel's pull requests read under, as the panel reads them", async () => {
    const { client, board, replaceApi, browse } = await setUp()
    await client.readBoard(board)
    replaceApi()
    browse()

    const read = await fetchCardPullRequests(client.queryClient, {
      owner: "acme",
      repo: "legacy",
      repoId: API,
      number: 7,
    })

    expect(read.pullRequests.map(({ repo, repoId }) => [repo, repoId])).toEqual([
      ["acme/api", SERVICE],
    ])
    expect(apiSeven(client)).toBeNull()
  })

  it("take the names a board read past its cache read, as the settings dialog's after a conflict", async () => {
    const { client, board, replaceApi, browse } = await setUp()
    const cached = await client.readBoard(board)
    replaceApi()
    browse()

    const theirs = await fetchBoard(client.queryClient, "acme", board)

    expect(theirs.readRepos).toEqual([{ repo: "api", repoId: SERVICE }])
    expect(client.queryClient.getQueryData<Board>(boardQueryKey("acme", board))).toBe(cached)
    expect(apiSeven(client)).toBeNull()
  })
})

describe("a dashboard read that names one repository under two names", () => {
  /**
   * A setting whose dashboard read, once `armed`, reads the member's notifications only after
   * Forgejo answered the assigned search, and gives service api's name in between, once api took
   * the name legacy: the read names service under service, then under api, and api under neither.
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

  it("links no issue of another repository by either name, while the board shows as before", async () => {
    const split = splitRead()
    const { client, board, assigned, notes } = await setUp(split)
    const preview = previewer<Preview>(client, "acme/api#7", API)
    const shown = (data: Dashboard) => preview((ref, repoId) => findPreview(data, ref, repoId))
    expect(shown(await client.dashboard.read())).toEqual({
      shown: ["acme/api#7", API],
      url: `${FORGEJO}/acme/api/issues/7`,
    })
    await client.readBoard(board)
    // The member is assigned service's #8, not api's #7, and has a notification about service's #7.
    assigned.splice(0, assigned.length, boardIssue("service", 8, { id: 2008 }))
    notes.push(notification(1, "service", 7))
    split.arm()

    const read = await client.dashboard.read()

    const items = read.assigned._tag === "Loaded" ? read.assigned.items : []
    const noted = read.notifications._tag === "Loaded" ? read.notifications.items : []
    expect(items.map(({ repo, repoId }) => [repo, repoId])).toEqual([["acme/service", SERVICE]])
    expect(noted.map(({ repo, repoId }) => [repo, repoId])).toEqual([["acme/api", SERVICE]])
    // The preview holds api's #7, which the read lists nowhere: service had the name api as it
    // read the notifications, so its address by that name may open service's #7.
    expect(shown(read)).toEqual({ shown: ["acme/api#7", API], url: null })
    expect(apiSeven(client)).toBeNull()
    // service had the name service as the read began, which another repository may have since.
    const serviceEight = forgejoPage("acme/service", {
      repoId: SERVICE,
      number: 8,
      url: `${FORGEJO}/acme/service/issues/8`,
    })
    expect(forgejoUrl(client.queryClient, serviceEight)).toBe(`${FORGEJO}/acme/service/issues/8`)
    expect(
      forgejoUrl(
        client.queryClient,
        forgejoPage("acme/service", {
          repoId: 99,
          number: 8,
          url: `${FORGEJO}/acme/service/issues/8`,
        }),
      ),
    ).toBeNull()
    // The views go by the claims, which the read changed nothing of.
    expect(numbered(7, client.views().boards.get(board)?.cards)).toEqual([["acme/api#7", API]])
  })

  it("links api's #7 again once a read since names api under the name", async () => {
    const split = splitRead()
    const { client, assigned, notes, restoreApi } = await setUp(split)
    assigned.splice(0, assigned.length, boardIssue("service", 8, { id: 2008 }))
    notes.push(notification(1, "service", 7))
    split.arm()
    await client.dashboard.read()
    expect(apiSeven(client)).toBeNull()
    restoreApi()

    await client.listing.read()

    expect(apiSeven(client)).toBe(`${FORGEJO}/acme/api/issues/7`)
  })

  it("is cleared by no read sent before it, however late it lands", async () => {
    const split = splitRead()
    const { client, assigned, notes } = await setUp(split)
    assigned.splice(0, assigned.length, boardIssue("service", 8, { id: 2008 }))
    notes.push(notification(1, "service", 7))
    // A listing sent before the dashboard's read, which names api as api's, lands after it.
    const late = client.holdNextRead()
    const listing = client.listing.read()
    await late.answered
    split.arm()
    await client.dashboard.read()
    late.land()
    await listing

    expect(apiSeven(client)).toBeNull()
    expect(apiSeven(client, SERVICE)).toBe(`${FORGEJO}/acme/api/issues/7`)
  })

  it("contests no name once a read sent after it named the name, however late it lands", async () => {
    const split = splitRead()
    const { client, assigned, notes, restoreApi } = await setUp(split)
    assigned.splice(0, assigned.length, boardIssue("service", 8, { id: 2008 }))
    notes.push(notification(1, "service", 7))
    split.arm()
    // The dashboard's read names service under both names; a listing sent after it, once api has
    // its name back, names api as api's, and lands first.
    const late = client.holdNextRead()
    const dashboard = client.dashboard.read()
    await late.answered
    restoreApi()
    await client.listing.read()
    late.land()
    const read = await dashboard

    const noted = read.notifications._tag === "Loaded" ? read.notifications.items : []
    expect(noted.map(({ repo, repoId }) => [repo, repoId])).toEqual([["acme/api", SERVICE]])
    expect(apiSeven(client)).toBe(`${FORGEJO}/acme/api/issues/7`)
    expect(apiSeven(client, SERVICE)).toBeNull()
  })
})
