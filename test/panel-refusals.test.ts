import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  addComment,
  fetchCardDetail,
  fetchCardPullRequests,
  fetchIssueOptions,
} from "../src/client/api.ts"
import { subscribeNameClaims } from "../src/client/board/board-sync.ts"
import { commentDraftKey, drafts } from "../src/client/board/drafts.ts"
import { forgejoPage, forgejoUrl } from "../src/client/issue/preview.ts"
import type { SavedBoardResult } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo, bug } from "./fixtures.ts"
import { APP_URL, postJson, signIn, tabulo } from "./harness.ts"
import { deferred, type OrgClient, orgClient, type PanelRef } from "./org-client.ts"
import { clearPlanTables } from "./plan-session.ts"

// The server's word that another repository took the name a panel read the issue by reaches every
// Forgejo link as its answer comes, and so does a read since that answers the issue under it,
// whatever the query cache does with either: a read it stopped included.

beforeEach(clearPlanTables)
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const FORGEJO = "https://forgejo.example"

/** The Forgejo ids of acme/api, which takes the name legacy, and of acme/service, which takes api. */
const API = 11
const SERVICE = 12

/** api's #7 by the name api, as the board shows it. */
const seven: PanelRef = { owner: "acme", repo: "api", repoId: API, number: 7 }

const SEVEN_URL = `${FORGEJO}/acme/api/issues/7`

/** api's pull request #8, which closes #7, by the name api. */
const eight: PanelRef = { owner: "acme", repo: "api", repoId: API, number: 8 }

const EIGHT_URL = `${FORGEJO}/acme/api/pulls/8`

/** The server's words of a request of api's `number` once service has the name. */
const refusedWords = (number: number) =>
  `acme/api#${number} is now another issue: its repository was renamed or replaced meanwhile`

/** How long TanStack Query keeps a panel's reads once no panel shows them. */
const GC_TIME = 5 * 60 * 1000

/** Forgejo's address of the repository by the name api. */
const API_PATH = "/api/v1/repos/acme/api"

/** Forgejo's address of the comments of the issue `number` of the repository by the name api. */
const commentsPath = (number: number) => `${API_PATH}/issues/${number}/comments`

/**
 * A member of acme, whose board Api reads api, with #7, while service has a #7 of its own. Once
 * `holdNext` is called, Forgejo holds its next read of `path`, the repository by the name api
 * unless it names another, until the test lets it go, or fails it as an outage does, as a slow
 * network holds a read on its way. Once `failNext` is called, Forgejo fails its next read of
 * `path`, the repository by the name api unless it names another.
 */
const setUp = async () => {
  let armed: {
    readonly path: string
    readonly reached: () => void
    /** Whether Forgejo fails the read once the test lets it go. */
    readonly released: Promise<boolean>
  } | null = null
  let failing: string | null = null
  const forgejo = createFakeForgejo({
    orgs: [
      acme([
        boardRepo("api", {
          id: API,
          issues: [
            boardIssue("api", 7, { body: "The login fails" }),
            boardIssue("api", 8, {
              title: "Rate limit the login",
              html_url: EIGHT_URL,
              pull_request: { merged: false, draft: false, html_url: EIGHT_URL },
              body: "Closes #7",
            }),
          ],
        }),
        boardRepo("service", { id: SERVICE, issues: [boardIssue("service", 7, { id: 2007 })] }),
      ]),
    ],
    intercept: async (method, path) => {
      if (method === "GET" && path === failing) {
        failing = null
        return new Response("Forgejo is down", { status: 500 })
      }
      const hold = armed
      if (hold === null || method !== "GET" || path !== hold.path) return undefined
      armed = null
      hold.reached()
      return (await hold.released) ? new Response("Forgejo is down", { status: 500 }) : undefined
    },
  })
  const call = tabulo((request) => forgejo.fetch(request), { clock: createFakeClock().clock })
  const cookie = await signIn(call, forgejo)
  const created = await postJson(call, cookie, "/api/boards", {
    org: "acme",
    name: "Api",
    repos: ["api"],
  })
  expect(created.status).toBe(200)
  const board = ((await created.json()) as SavedBoardResult).board.id
  const client = orgClient(call, cookie)
  /**
   * Holds Forgejo's next read of `path`: `reached` once it came. `release` lets it go, and `fail`
   * fails it, as an outage does.
   */
  const holdNext = (path = API_PATH) => {
    const reached = deferred()
    const released = deferred()
    let fails = false
    armed = { path, reached: reached.resolve, released: released.promise.then(() => fails) }
    return {
      reached: reached.promise,
      release: released.resolve,
      fail: () => {
        fails = true
        released.resolve()
      },
    }
  }
  /** Fails Forgejo's next read of `path`, as an outage does. */
  const failNext = (path = API_PATH) => {
    failing = path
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
  const seventh = forgejo.issue("acme", "api", 7)
  /** Changes the description of repository 11's #7, as its author does, whatever its name. */
  const describeSeven = (body: string) => {
    if (seventh === undefined) throw new Error("no api#7")
    seventh.body = body
  }
  /** Lets the page's own requests (`src/client/api.ts`) reach Tabulo as the member, as a browser does. */
  const browse = () =>
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) =>
      call(path, { ...init, headers: { ...init?.headers, cookie, origin: APP_URL } }),
    )
  return { client, board, holdNext, failNext, replaceApi, restoreApi, describeSeven, browse }
}

/** The address every page links api's #7 by, as `forgejoLink` gives it. */
const sevenLink = (client: OrgClient) =>
  forgejoUrl(
    client.queryClient,
    forgejoPage("acme/api", { repoId: API, number: 7, url: SEVEN_URL }),
  )

/** The address every page links api's pull request #8 by. */
const eightLink = (client: OrgClient) =>
  forgejoUrl(
    client.queryClient,
    forgejoPage("acme/api", { repoId: API, number: 8, url: EIGHT_URL }),
  )

/** How often the session told the pages that follow the names, as the Forgejo links do. */
const toldOf = (client: OrgClient) => {
  let told = 0
  const stop = subscribeNameClaims(client.queryClient, () => {
    told += 1
  })
  return { told: () => told, stop }
}

/** Gives the page a tab's session storage, where comment drafts are kept (`drafts`). */
const keepDrafts = () => {
  const memory = new Map<string, string>()
  vi.stubGlobal("sessionStorage", {
    get length() {
      return memory.size
    },
    key: (index: number) => [...memory.keys()][index] ?? null,
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => {
      memory.set(key, value)
    },
    removeItem: (key: string) => {
      memory.delete(key)
    },
  })
}

describe("a panel's read that the page stopped on its way", () => {
  it("takes the issue's link once it answers that another repository has the name", async () => {
    // Repository 11's cached api#7: a comment is saved while the panel reads the issue again, which
    // the stored comment stops and reads again, offline. The stopped read then reaches Forgejo once
    // repository 12 took api.
    const { client, board, holdNext, replaceApi } = await setUp()
    await client.readBoard(board)
    const panel = await client.openPanel(seven)
    expect(sevenLink(client)).toBe(SEVEN_URL)
    const held = holdNext()
    panel.refresh()
    await held.reached
    await client.comment(seven, "On it", client.goOffline)
    const heard = toldOf(client)

    replaceApi()
    held.release()
    await client.panelReadsHeard()

    // The cache never took the answer: it holds the detail with the comment, and the failure. The
    // panel shows the refusal, which came after them, in their place.
    expect(panel.detail().isError).toBe(true)
    expect(panel.detail().data?.comments).toEqual([expect.objectContaining({ repoId: API })])
    expect(panel.shows()).toEqual({ refused: refusedWords(7) })
    expect(sevenLink(client)).toBeNull()
    expect(heard.told()).toBeGreaterThan(0)
    heard.stop()
  })

  it("gives the issue its link back once it answers the issue, sent after the refusal came", async () => {
    const { client, board, holdNext, replaceApi, restoreApi } = await setUp()
    await client.readBoard(board)
    // Forgejo saves the member's comment on #7 while api is repository 11's; its answer is slow.
    const reached = deferred()
    const landing = deferred()
    const commented = client.comment(seven, "On it", async () => {
      reached.resolve()
      await landing.promise
      client.goOffline()
    })
    await reached.promise
    replaceApi()
    const panel = await client.openPanel(seven)
    expect(panel.shows()).toEqual({ refused: refusedWords(7) })
    expect(sevenLink(client)).toBeNull()
    // api has its name back; the panel reads the issue again, which the comment, stored as it
    // lands, stops. The comment, sent before the refusal came, gives nothing back.
    restoreApi()
    const held = holdNext()
    panel.refresh()
    await held.reached
    landing.resolve()
    await commented
    expect(sevenLink(client)).toBeNull()
    const heard = toldOf(client)

    held.release()
    await client.panelReadsHeard()

    // The cache took neither answer, but the read the server answered since says the name is the
    // issue's: the panel shows its read, which failed offline.
    expect(panel.shows()).toEqual({ failed: "Failed to fetch" })
    expect(panel.detail().isError).toBe(true)
    expect(sevenLink(client)).toBe(SEVEN_URL)
    expect(heard.told()).toBeGreaterThan(0)
    heard.stop()
  })
})

describe("a panel's read that the cache takes", () => {
  it("gives the issue its link back once a read sent after the refusal came answers it", async () => {
    const { client, board, replaceApi, restoreApi } = await setUp()
    await client.readBoard(board)
    replaceApi()
    const panel = await client.openPanel(seven)
    expect(sevenLink(client)).toBeNull()
    restoreApi()

    panel.refresh()
    await client.panelReadsHeard()

    expect(panel.shows()).toEqual({ detail: expect.objectContaining({ key: "acme/api#7" }) })
    expect(sevenLink(client)).toBe(SEVEN_URL)
  })

  it("keeps the link taken through a read sent before the refusal came, however late it lands", async () => {
    const { client, board, replaceApi } = await setUp()
    await client.readBoard(board)
    // The pull requests read is answered while api has its name, and lands only after the
    // detail's read answered that service has it.
    const late = client.holdNextRead()
    const pulls = client.readPulls(seven)
    await late.answered
    replaceApi()
    await client.openPanel(seven)
    expect(sevenLink(client)).toBeNull()

    late.land()
    await pulls
    await client.panelReadsHeard()

    expect(sevenLink(client)).toBeNull()
  })
})

describe("the page's own requests that name an issue's repository by its name and id", () => {
  it.each([
    [
      "a panel's read of the issue",
      (client: OrgClient) => fetchCardDetail(client.queryClient, seven),
    ],
    [
      "a card panel's read of the repository's options",
      (client: OrgClient) => fetchIssueOptions(client.queryClient, "acme", "api", API),
    ],
    [
      "a comment",
      (client: OrgClient) =>
        addComment(client.queryClient, {
          org: "acme",
          repo: "api",
          repoId: API,
          number: 7,
          body: "On it",
        }),
    ],
  ])("tell every link of %s that the server refused, though no cache keeps it", async (_, send) => {
    const { client, board, replaceApi, browse } = await setUp()
    await client.readBoard(board)
    replaceApi()
    browse()
    const heard = toldOf(client)

    await expect(send(client)).rejects.toMatchObject({ status: 409 })

    expect(sevenLink(client)).toBeNull()
    expect(heard.told()).toBeGreaterThan(0)
    heard.stop()
  })
})

describe("a panel opened again on an issue whose answers the cache keeps", () => {
  it("shows the server's refusal that came after them in their place, and reads the issue again", async () => {
    // Repository 11's api#7 is read into a panel, which the member closes. Repository 12 takes api,
    // and the member's comment on #7 is refused; the member opens the panel again within the
    // 30 seconds its reads stay fresh.
    const { client, board, replaceApi } = await setUp()
    await client.readBoard(board)
    const first = await client.openPanel(seven)
    expect(first.shows()).toEqual({ detail: expect.objectContaining({ key: "acme/api#7" }) })
    first.close()
    replaceApi()
    await expect(client.comment(seven, "On it")).rejects.toMatchObject({ status: 409 })

    const again = client.showPanel(seven)

    // No description, comments, or comment box under the name meanwhile.
    expect(again.shows()).toEqual({ refused: refusedWords(7) })
    await again.landed()
    expect(again.readsSent()).toBe(2)
    expect(again.shows()).toEqual({ refused: refusedWords(7) })
    expect(sevenLink(client)).toBeNull()
  })

  it("shows answers read after the newest refusal without reading the issue again", async () => {
    const { client, board, replaceApi, restoreApi } = await setUp()
    await client.readBoard(board)
    replaceApi()
    const first = await client.openPanel(seven)
    expect(first.shows()).toEqual({ refused: refusedWords(7) })
    restoreApi()
    first.retry()
    await first.landed()
    expect(first.shows()).toEqual({ detail: expect.objectContaining({ key: "acme/api#7" }) })
    first.close()

    const again = await client.openPanel(seven)

    expect(again.readsSent()).toBe(0)
    expect(again.shows()).toEqual({ detail: expect.objectContaining({ key: "acme/api#7" }) })
    expect(sevenLink(client)).toBe(SEVEN_URL)
  })

  it("shows the issue once a read since answered it, sent after the refusal came", async () => {
    const { client, board, replaceApi, restoreApi, browse } = await setUp()
    await client.readBoard(board)
    const first = await client.openPanel(seven)
    first.close()
    replaceApi()
    await expect(client.comment(seven, "On it")).rejects.toMatchObject({ status: 409 })
    // Another page reads #7 past the cache once api has its name back.
    restoreApi()
    browse()
    await fetchCardDetail(client.queryClient, seven)

    const again = await client.openPanel(seven)

    expect(again.shows()).toEqual({ detail: expect.objectContaining({ key: "acme/api#7" }) })
    expect(sevenLink(client)).toBe(SEVEN_URL)
  })
})

describe("a pull request's panel, which reads no pull requests of its own", () => {
  it("shows the pull request once its read answers it, after a refusal whose reads the cache let go", async () => {
    // The panel of api's pull request #8 is refused once service took api. The member closes it,
    // the cache lets its reads go, api gets its name back, and the member opens #8 again.
    const { client, board, replaceApi, restoreApi } = await setUp()
    await client.readBoard(board)
    replaceApi()
    const first = await client.openPanel(eight, "pull")
    expect(first.shows()).toEqual({ refused: refusedWords(8) })
    first.close()
    client.passTime(GC_TIME)
    restoreApi()

    const again = await client.openPanel(eight, "pull")

    expect(again.readsSent()).toBe(1)
    expect(again.pulls().fetchStatus).toBe("idle")
    expect(again.shows()).toEqual({ detail: expect.objectContaining({ key: "acme/api#8" }) })
    expect(eightLink(client)).toBe(EIGHT_URL)
  })

  it("reads its description again on Retry, and shows it once it answers", async () => {
    const { client, board, replaceApi, restoreApi } = await setUp()
    await client.readBoard(board)
    replaceApi()
    const panel = await client.openPanel(eight, "pull")
    expect(panel.shows()).toEqual({ refused: refusedWords(8) })
    restoreApi()

    panel.retry()
    await panel.landed()

    expect(panel.readsSent()).toBe(2)
    expect(panel.shows()).toEqual({ detail: expect.objectContaining({ key: "acme/api#8" }) })
    expect(eightLink(client)).toBe(EIGHT_URL)
  })
})

describe("a panel's read sent before a refusal the panel shows", () => {
  /**
   * The panel of api's pull request #8 reads it while api has its name, and the member closes the
   * panel while Forgejo holds that read. Service then takes api, a read of #7 is refused, and api
   * gets its name back: the session keeps the refusal of the name, which the held read, sent before
   * it came, can never take away (`learnAsked`).
   */
  const closedOnHeldRead = async () => {
    const setup = await setUp()
    const { client, board, holdNext, replaceApi } = setup
    await client.readBoard(board)
    const held = holdNext()
    const first = client.showPanel(eight, "pull")
    await held.reached
    first.close()
    replaceApi()
    ;(await client.openPanel(seven)).close()
    expect(eightLink(client)).toBeNull()
    return { ...setup, held }
  }

  it("is not what the panel opened again waits on: it reads the issue again and shows it", async () => {
    const { client, held, restoreApi } = await closedOnHeldRead()
    restoreApi()

    const again = client.showPanel(eight, "pull")
    await again.landed()

    // The held read is still on its way.
    expect(again.readsSent()).toBe(1)
    expect(again.shows()).toEqual({ detail: expect.objectContaining({ key: "acme/api#8" }) })
    expect(eightLink(client)).toBe(EIGHT_URL)
    held.release()
    await client.panelReadsHeard()
  })

  it("still tells the session its answer once it comes, though the cache stopped it", async () => {
    const { client, held, replaceApi, restoreApi } = await closedOnHeldRead()
    restoreApi()
    const again = client.showPanel(eight, "pull")
    await again.landed()
    expect(eightLink(client)).toBe(EIGHT_URL)

    // Service takes api again before Forgejo answers the held read, which it then refuses.
    replaceApi()
    held.release()
    await client.panelReadsHeard()

    expect(eightLink(client)).toBeNull()
    expect(again.shows()).toEqual({ refused: refusedWords(8) })
    // The cache kept the answer of the panel's own read.
    expect(again.detail().isError).toBe(false)
    expect(again.detail().data).toEqual(expect.objectContaining({ key: "acme/api#8" }))
  })

  it("takes nothing away once it answers the issue, however late", async () => {
    const { client, held, restoreApi } = await closedOnHeldRead()
    // The panel opened again reads the issue while service still has api.
    const again = client.showPanel(eight, "pull")
    await again.landed()
    expect(again.readsSent()).toBe(1)
    expect(again.shows()).toEqual({ refused: refusedWords(8) })

    restoreApi()
    held.release()
    await client.panelReadsHeard()

    expect(eightLink(client)).toBeNull()
    expect(again.shows()).toEqual({ refused: refusedWords(8) })
    expect(again.detail().data).toBeUndefined()
  })

  it("is read again once it answers, when the refusal came while the panel waited on it", async () => {
    const { client, board, holdNext, replaceApi, restoreApi } = await setUp()
    await client.readBoard(board)
    const panel = await client.openPanel(seven)
    const held = holdNext()
    panel.refresh()
    await held.reached
    replaceApi()
    await expect(client.comment(seven, "On it")).rejects.toMatchObject({ status: 409 })
    expect(panel.shows()).toEqual({ refused: expect.any(String) })

    restoreApi()
    held.release()
    await client.panelReadsHeard()

    // The description's first read, the held one, and the one sent after the refusal came, which
    // took the refusal away; and the pull requests' first read, sent before the refusal came, and
    // their read again once it was taken away.
    expect(panel.detailReadsSent()).toBe(3)
    expect(panel.pullsReadsSent()).toBe(2)
    expect(panel.shows()).toEqual({ detail: expect.objectContaining({ key: "acme/api#7" }) })
    expect(sevenLink(client)).toBe(SEVEN_URL)
  })

  it("is read no more once its own answer is the refusal, while the name stays taken", async () => {
    const { client, board, holdNext, replaceApi } = await setUp()
    await client.readBoard(board)
    const panel = await client.openPanel(seven)
    const held = holdNext()
    panel.refresh()
    await held.reached
    replaceApi()
    await expect(client.comment(seven, "On it")).rejects.toMatchObject({ status: 409 })

    held.release()
    await client.panelReadsHeard()

    expect(panel.readsSent()).toBe(3)
    expect(panel.shows()).toEqual({ refused: refusedWords(7) })
    expect(sevenLink(client)).toBeNull()
  })

  it("is not what Retry waits on: Retry stops it and reads the issue again", async () => {
    const { client, board, holdNext, replaceApi, restoreApi } = await setUp()
    await client.readBoard(board)
    const held = holdNext()
    const panel = client.showPanel(eight, "pull")
    await held.reached
    replaceApi()
    ;(await client.openPanel(seven)).close()
    expect(panel.shows()).toEqual({ refused: null })
    restoreApi()

    panel.retry()
    held.release()
    await client.panelReadsHeard()

    expect(panel.readsSent()).toBe(2)
    expect(panel.shows()).toEqual({ detail: expect.objectContaining({ key: "acme/api#8" }) })
    expect(eightLink(client)).toBe(EIGHT_URL)
  })
})

describe("a panel's read sent after the refusal came", () => {
  it("is what a panel opened on the issue meanwhile waits on, never sent again", async () => {
    const { client, board, holdNext, replaceApi, restoreApi } = await setUp()
    await client.readBoard(board)
    replaceApi()
    ;(await client.openPanel(eight, "pull")).close()
    restoreApi()
    const held = holdNext()
    const second = client.showPanel(eight, "pull")
    await held.reached
    second.close()

    const third = client.showPanel(eight, "pull")
    held.release()
    await client.panelReadsHeard()

    expect(second.readsSent()).toBe(1)
    expect(third.readsSent()).toBe(0)
    expect(third.shows()).toEqual({ detail: expect.objectContaining({ key: "acme/api#8" }) })
    expect(eightLink(client)).toBe(EIGHT_URL)
  })
})

describe("a panel read whose last answer was a refusal the session let go of", () => {
  it("shows as on its way, not as the refusal, and is read again", async () => {
    // Service has api when the panel of api's #7 opens, while a read of #7's pull requests, sent
    // before, is on its way: the panel's read of the detail is refused. api gets its name back, and
    // the pull requests' read, read again once it answers, takes the refusal away.
    const { client, board, holdNext, replaceApi, restoreApi } = await setUp()
    await client.readBoard(board)
    replaceApi()
    const pullsHeld = holdNext()
    const pulls = client.readPulls(seven)
    await pullsHeld.reached
    const panel = client.showPanel(seven)
    await panel.landed()
    expect(panel.shows()).toEqual({ refused: refusedWords(7) })
    restoreApi()
    const detailHeld = holdNext(commentsPath(7))

    pullsHeld.release()
    await pulls
    await detailHeld.reached

    // The detail's last answer was the refusal, which the session no longer keeps.
    expect(panel.detail().fetchStatus).toBe("fetching")
    expect(panel.shows()).toEqual({ loading: true })
    expect(sevenLink(client)).toBe(SEVEN_URL)
    detailHeld.release()
    await client.panelReadsHeard()
    // The detail's refused read, the pull requests' read sent after the refusal came, which took it
    // away, and the detail's read again.
    expect(panel.readsSent()).toBe(3)
    expect(panel.shows()).toEqual({ detail: expect.objectContaining({ key: "acme/api#7" }) })
    expect(panel.showsPulls()).toEqual({ pulls: expect.objectContaining({ complete: true }) })
  })

  it("shows the answer the panel kept, without the refusal, while it is read again", async () => {
    // The panel of api's #7 refreshes its detail once service took api, which is refused. api gets
    // its name back, and another page reads #7's pull requests past the cache.
    const { client, board, holdNext, replaceApi, restoreApi, browse } = await setUp()
    await client.readBoard(board)
    const panel = await client.openPanel(seven)
    replaceApi()
    panel.refresh()
    await panel.landed()
    expect(panel.shows()).toEqual({ refused: refusedWords(7) })
    restoreApi()
    browse()
    const held = holdNext(commentsPath(7))

    await fetchCardPullRequests(client.queryClient, seven)
    await held.reached

    expect(panel.detail().error).toMatchObject({ status: 409, code: "issue_replaced" })
    expect(panel.shows()).toEqual({ detail: expect.objectContaining({ key: "acme/api#7" }) })
    expect(sevenLink(client)).toBe(SEVEN_URL)
    held.release()
    await client.panelReadsHeard()
    // Each read again once the refusal was taken away: the description's refused refresh, and the
    // pull requests' first read, sent before the refusal came.
    expect(panel.detailReadsSent()).toBe(3)
    expect(panel.pullsReadsSent()).toBe(2)
    expect(panel.detail().error).toBeNull()
    expect(panel.shows()).toEqual({ detail: expect.objectContaining({ key: "acme/api#7" }) })
  })

  it("keeps showing the refusal its read again answers, and reads no more while the name stays taken", async () => {
    const { client, board, replaceApi, restoreApi, browse } = await setUp()
    await client.readBoard(board)
    replaceApi()
    const panel = await client.openPanel(seven)
    expect(panel.readsSent()).toBe(2)
    // Another page reads #7 past the cache once api has its name back, which takes the refusal
    // away; service takes api again before the panel's reads, read again, reach Forgejo.
    restoreApi()
    browse()
    await fetchCardDetail(client.queryClient, seven)
    replaceApi()
    await client.panelReadsHeard()

    expect(panel.readsSent()).toBe(4)
    expect(panel.shows()).toEqual({ refused: refusedWords(7) })
    expect(sevenLink(client)).toBeNull()
    await client.panelReadsHeard()
    expect(panel.readsSent()).toBe(4)
  })

  it("of a card panel's options shows only while the session keeps it, and is read again", async () => {
    const { client, board, holdNext, replaceApi, restoreApi, browse } = await setUp()
    await client.readBoard(board)
    replaceApi()
    const options = await client.openOptions("api", API)
    expect(options.shows()).toEqual({ refused: null })
    restoreApi()
    browse()
    const held = holdNext(`${API_PATH}/labels`)

    await fetchCardDetail(client.queryClient, seven)
    await held.reached

    expect(options.shows()).toEqual({ loading: true })
    held.release()
    await client.panelReadsHeard()
    expect(options.readsSent()).toBe(2)
    expect(options.shows()).toEqual(apiOptions)
  })
})

describe("a panel's Retry", () => {
  it("is the member's to press while a read sent before the refusal is on its way, and waits on its own reads alone", async () => {
    // As the panel of api's #7 shows its refusal, a read of #7's pull requests, sent before the
    // refusal came, stays on its way. api gets its name back.
    const { client, board, holdNext, replaceApi, restoreApi } = await setUp()
    await client.readBoard(board)
    replaceApi()
    const pullsHeld = holdNext()
    void client.readPulls(seven).catch(() => {})
    await pullsHeld.reached
    const panel = client.showPanel(seven)
    await panel.landed()
    restoreApi()
    expect(panel.shows()).toEqual({ refused: refusedWords(7) })
    expect(panel.canRetry()).toBe(true)

    const detailHeld = holdNext(commentsPath(7))
    const retried = panel.retry()
    await detailHeld.reached
    expect(panel.canRetry()).toBe(false)
    detailHeld.release()
    await retried

    expect(panel.shows()).toEqual({ detail: expect.objectContaining({ key: "acme/api#7" }) })
    expect(panel.showsPulls()).toEqual({ pulls: expect.objectContaining({ complete: true }) })
    expect(sevenLink(client)).toBe(SEVEN_URL)
    pullsHeld.release()
    await client.panelReadsHeard()
    expect(panel.shows()).toEqual({ detail: expect.objectContaining({ key: "acme/api#7" }) })
  })

  it("offers any other failure again, and shows the read it sent as on its way", async () => {
    const { client, board, holdNext, failNext } = await setUp()
    await client.readBoard(board)
    failNext()
    const panel = await client.openPanel(eight, "pull")
    expect(panel.shows()).toEqual({ failed: expect.any(String) })
    expect(panel.canRetry()).toBe(true)

    const held = holdNext(commentsPath(8))
    const retried = panel.retry()
    await held.reached
    expect(panel.shows()).toEqual({ loading: true })
    held.release()
    await retried

    expect(panel.readsSent()).toBe(2)
    expect(panel.shows()).toEqual({ detail: expect.objectContaining({ key: "acme/api#8" }) })
    expect(eightLink(client)).toBe(EIGHT_URL)
  })

  it("offers a failed refresh again beside the answer it keeps, and waits on the read it sent", async () => {
    const { client, board, holdNext, failNext } = await setUp()
    await client.readBoard(board)
    const panel = await client.openPanel(eight, "pull")
    failNext()
    panel.refresh()
    await panel.landed()
    const refreshFailed = {
      detail: expect.objectContaining({ key: "acme/api#8" }),
      refreshFailed: expect.any(String),
    }
    expect(panel.shows()).toEqual(refreshFailed)
    expect(panel.canRetry()).toBe(true)

    const held = holdNext(commentsPath(8))
    const retried = panel.retry()
    await held.reached
    expect(panel.shows()).toEqual(refreshFailed)
    expect(panel.canRetry()).toBe(false)
    expect(() => panel.retry()).toThrow()
    held.release()
    await retried

    expect(panel.readsSent()).toBe(3)
    expect(panel.shows()).toEqual({ detail: expect.objectContaining({ key: "acme/api#8" }) })
  })
})

/** api's #7 once api is renamed legacy: the same issue of repository 11, under its new name. */
const legacySeven: PanelRef = { owner: "acme", repo: "legacy", repoId: API, number: 7 }

/** Forgejo's address of the repository by the name legacy. */
const LEGACY_PATH = "/api/v1/repos/acme/legacy"

/** api's #7 as a panel shows its description and comments. */
const sevenShown = { detail: expect.objectContaining({ key: "acme/api#7" }) }

/** api's #7's pull requests as a panel shows them. */
const sevenPulls = { pulls: expect.objectContaining({ key: "acme/api#7", complete: true }) }

/** api's options as a card panel's pickers offer them. */
const apiOptions = { options: expect.objectContaining({ assignees: expect.any(Array) }) }

describe("a card panel's options", () => {
  it("show the refusal with Retry in place of the choices kept, once their refresh is refused", async () => {
    // A card panel of api's #7 read api's options, which went stale. Service takes api, and the
    // options' read again is refused.
    const { client, board, replaceApi, restoreApi } = await setUp()
    await client.readBoard(board)
    const options = await client.openOptions("api", API)
    expect(options.shows()).toEqual(apiOptions)
    replaceApi()

    options.refresh()
    await options.landed()

    expect(options.shows()).toEqual({ refused: null })
    expect(options.canRetry()).toBe(true)
    // Retry reads them again: refused while service has api, offered once api has it back.
    await options.retry()
    expect(options.shows()).toEqual({ refused: null })
    restoreApi()
    await options.retry()
    expect(options.readsSent()).toBe(4)
    expect(options.shows()).toEqual(apiOptions)
    expect(options.canRetry()).toBe(false)
  })

  it("show the refusal the session keeps of the name, though their own read answered before it", async () => {
    const { client, board, replaceApi } = await setUp()
    await client.readBoard(board)
    const options = await client.openOptions("api", API)
    replaceApi()

    ;(await client.openPanel(seven)).close()

    expect(options.readsSent()).toBe(1)
    expect(options.shows()).toEqual({ refused: null })
    expect(options.canRetry()).toBe(true)
  })

  it("keep offering the choices a refresh answers", async () => {
    const { client, board } = await setUp()
    await client.readBoard(board)
    const options = await client.openOptions("api", API)

    options.refresh()
    await options.landed()

    expect(options.readsSent()).toBe(2)
    expect(options.shows()).toEqual(apiOptions)
    expect(options.canRetry()).toBe(false)
  })

  it("show any other failure with Retry, and the choices once Retry answers", async () => {
    const { client, board, failNext } = await setUp()
    await client.readBoard(board)
    failNext(`${API_PATH}/labels`)

    const options = await client.openOptions("api", API)

    expect(options.shows()).toEqual({ failed: expect.any(String) })
    expect(options.canRetry()).toBe(true)
    await options.retry()
    expect(options.shows()).toEqual(apiOptions)
  })

  it("keep the choices beside a failed refresh's warning and Retry", async () => {
    const { client, board, holdNext, failNext } = await setUp()
    await client.readBoard(board)
    const options = await client.openOptions("api", API)
    failNext(`${API_PATH}/labels`)

    options.refresh()
    await options.landed()

    const refreshFailed = { ...apiOptions, refreshFailed: expect.any(String) }
    expect(options.shows()).toEqual(refreshFailed)
    expect(options.canRetry()).toBe(true)
    const held = holdNext(`${API_PATH}/labels`)
    const retried = options.retry()
    await held.reached
    expect(options.shows()).toEqual(refreshFailed)
    expect(options.canRetry()).toBe(false)
    held.release()
    await retried
    expect(options.shows()).toEqual(apiOptions)
  })
})

describe("an issue panel's pull requests", () => {
  it("stay beside a failed refresh's warning and Retry", async () => {
    const { client, board, holdNext, failNext } = await setUp()
    await client.readBoard(board)
    const panel = await client.openPanel(seven)
    expect(panel.showsPulls()).toEqual(sevenPulls)
    failNext(`${API_PATH}/issues/7/timeline`)

    panel.refreshPulls()
    await panel.landed()

    const refreshFailed = { ...sevenPulls, refreshFailed: expect.any(String) }
    expect(panel.showsPulls()).toEqual(refreshFailed)
    expect(panel.canRetryPulls()).toBe(true)
    // The description's notice offers nothing: its read did not fail.
    expect(panel.shows()).toEqual(sevenShown)
    expect(panel.canRetry()).toBe(false)
    const held = holdNext(`${API_PATH}/issues/7/timeline`)
    const retried = panel.retryPulls()
    await held.reached
    expect(panel.showsPulls()).toEqual(refreshFailed)
    expect(panel.canRetryPulls()).toBe(false)
    held.release()
    await retried
    expect(panel.showsPulls()).toEqual(sevenPulls)
    expect(panel.canRetryPulls()).toBe(false)
  })

  it("show the refusal's place in the panel once their refresh is refused, with the description's Retry", async () => {
    const { client, board, replaceApi } = await setUp()
    await client.readBoard(board)
    const panel = await client.openPanel(seven)
    replaceApi()

    panel.refreshPulls()
    await panel.landed()

    expect(panel.showsPulls()).toEqual({ refused: refusedWords(7) })
    expect(panel.shows()).toEqual({ refused: refusedWords(7) })
    expect(panel.canRetry()).toBe(true)
  })
})

describe("a panel's Retry once a read gives the issue its repository's new name", () => {
  /**
   * The panel of api's #7 shows its refusal once service took api, and the member presses Retry,
   * whose read of api#7 Forgejo holds. A read then gives #7 its repository's new name, legacy:
   * the page keeps the panel's mount and gives it the issue as legacy#7, whose detail read fails.
   */
  const retriedThenRenamed = async () => {
    const setup = await setUp()
    const { client, board, holdNext, failNext, replaceApi } = setup
    await client.readBoard(board)
    replaceApi()
    const panel = await client.openPanel(seven)
    expect(panel.shows()).toEqual({ refused: refusedWords(7) })
    const held = holdNext()
    const firstRetry = panel.retry()
    await held.reached
    expect(panel.canRetry()).toBe(false)
    failNext(`${LEGACY_PATH}/issues/7/comments`)
    await panel.showAs(legacySeven)
    return { ...setup, panel, held, firstRetry }
  }

  it("is the member's to press for the reads the panel makes now, whatever Retry of the old name is on its way", async () => {
    const { client, panel, held, firstRetry } = await retriedThenRenamed()

    expect(panel.shows()).toEqual({ failed: expect.any(String) })
    expect(panel.canRetry()).toBe(true)
    // Retry reads legacy#7, and answers while the read under the old name is still on its way.
    await panel.retry()
    expect(panel.shows()).toEqual({ detail: expect.objectContaining({ key: "acme/legacy#7" }) })
    expect(panel.showsPulls()).toEqual({
      pulls: expect.objectContaining({ key: "acme/legacy#7", complete: true }),
    })
    held.release()
    await firstRetry
    await client.panelReadsHeard()
    expect(panel.shows()).toEqual({ detail: expect.objectContaining({ key: "acme/legacy#7" }) })
  })

  it("is disabled while the read it sent of the reads the panel makes now is on its way", async () => {
    const { client, holdNext, panel, held, firstRetry } = await retriedThenRenamed()

    const again = holdNext(LEGACY_PATH)
    const retried = panel.retry()
    await again.reached
    expect(panel.shows()).toEqual({ loading: true })
    expect(panel.canRetry()).toBe(false)
    expect(() => panel.retry()).toThrow()
    again.release()
    await retried

    expect(panel.shows()).toEqual({ detail: expect.objectContaining({ key: "acme/legacy#7" }) })
    held.release()
    await firstRetry
    await client.panelReadsHeard()
  })

  it("keeps the panel's mount and its comment draft", async () => {
    keepDrafts()
    const { client, board, failNext } = await setUp()
    await client.readBoard(board)
    const panel = await client.openPanel(seven)
    const mounted = panel.mountKey()
    drafts.write(commentDraftKey(seven), "On it")
    failNext(`${LEGACY_PATH}/issues/7/comments`)

    await panel.showAs(legacySeven)

    expect(panel.mountKey()).toBe(mounted)
    expect(panel.commentDraft()).toBe("On it")
    expect(panel.canRetry()).toBe(true)
  })
})

describe("a panel's Retry, each of whose reads ends on its own", () => {
  it("is the member's to press for a read that ended, while another read the same press sent is on its way", async () => {
    // A card panel of api's #7. Its options' refresh is refused once service took api, and api
    // gets its name back. The member presses the description's Retry: Forgejo fails its read of
    // #7 and holds its read of the pull requests. The options' Retry then answers.
    const { client, board, holdNext, failNext, replaceApi, restoreApi } = await setUp()
    await client.readBoard(board)
    const options = await client.openOptions("api", API)
    const panel = await client.openPanel(seven)
    replaceApi()
    options.refresh()
    await options.landed()
    expect(panel.shows()).toEqual({ refused: null })
    restoreApi()

    failNext(commentsPath(7))
    const pullsHeld = holdNext(`${API_PATH}/issues/7/timeline`)
    const sentBefore = panel.readsSent()
    const retried = panel.retry()
    await pullsHeld.reached
    // Its read of the description, sent first, failed.
    await panel.landed(sentBefore, sentBefore + 1)
    // The refusal's notice names both reads, and one is on its way.
    expect(panel.shows()).toEqual({ refused: null })
    expect(panel.canRetry()).toBe(false)

    await options.retry()

    expect(options.shows()).toEqual(apiOptions)
    expect(panel.shows()).toEqual({ ...sevenShown, refreshFailed: expect.any(String) })
    expect(panel.canRetry()).toBe(true)
    await panel.retry()
    expect(panel.shows()).toEqual(sevenShown)
    pullsHeld.release()
    await retried
    expect(panel.showsPulls()).toEqual(sevenPulls)
  })

  it("stays disabled while any read it sent of the reads its notice names is on its way, and only then", async () => {
    const { client, board, holdNext, failNext, replaceApi, restoreApi } = await setUp()
    await client.readBoard(board)
    replaceApi()
    const panel = await client.openPanel(seven)
    expect(panel.shows()).toEqual({ refused: refusedWords(7) })
    restoreApi()

    failNext(`${API_PATH}/issues/7/timeline`)
    const detailHeld = holdNext(commentsPath(7))
    const sentBefore = panel.readsSent()
    const retried = panel.retry()
    await detailHeld.reached
    // Its read of the pull requests, sent second, failed.
    await panel.landed(sentBefore + 1, sentBefore + 2)
    expect(panel.shows()).toEqual({ refused: refusedWords(7) })
    expect(panel.canRetry()).toBe(false)

    detailHeld.fail()
    await retried

    expect(panel.shows()).toEqual({ refused: refusedWords(7) })
    expect(panel.canRetry()).toBe(true)
  })

  it("is the member's to press again once a refresh replaced the read it sent, and then waits on its new read alone", async () => {
    const { client, board, holdNext, failNext } = await setUp()
    await client.readBoard(board)
    const panel = await client.openPanel(eight, "pull")
    failNext(commentsPath(8))
    panel.refresh()
    await panel.landed()
    const refreshFailed = {
      detail: expect.objectContaining({ key: "acme/api#8" }),
      refreshFailed: expect.any(String),
    }
    expect(panel.shows()).toEqual(refreshFailed)

    // Forgejo holds the read Retry sent, which a refresh of the panel then replaces.
    const first = holdNext(commentsPath(8))
    void panel.retry()
    await first.reached
    expect(panel.canRetry()).toBe(false)
    const refreshed = holdNext(commentsPath(8))
    const renders = panel.retryRenders()
    panel.refresh()
    await refreshed.reached

    expect(panel.retryRenders()).toBeGreaterThan(renders)
    expect(panel.shows()).toEqual(refreshFailed)
    expect(panel.canRetry()).toBe(true)

    // Pressed again, Retry stops the refresh and sends a read of its own, which alone it waits on:
    // the first read and the refresh, which land before it, change nothing.
    const second = holdNext(commentsPath(8))
    const sentBefore = panel.readsSent()
    const retried = panel.retry()
    await second.reached
    expect(panel.canRetry()).toBe(false)
    first.release()
    refreshed.release()
    await panel.landed(0, sentBefore)
    expect(panel.shows()).toEqual(refreshFailed)
    expect(panel.canRetry()).toBe(false)

    second.fail()
    await retried

    expect(panel.shows()).toEqual(refreshFailed)
    expect(panel.canRetry()).toBe(true)
  })

  it("is the member's to press again once a panel opened on the issue stopped its read, sent before a newer refusal", async () => {
    const { client, board, holdNext, replaceApi, restoreApi } = await setUp()
    await client.readBoard(board)
    replaceApi()
    const panel = await client.openPanel(eight, "pull")
    expect(panel.shows()).toEqual({ refused: refusedWords(8) })
    restoreApi()
    const held = holdNext(commentsPath(8))
    void panel.retry()
    await held.reached
    expect(panel.canRetry()).toBe(false)

    // service takes api again, and the server refuses the options under it. A panel that opens on
    // #8 then stops the read Retry sent before that refusal, and reads the pull request again.
    replaceApi()
    ;(await client.openOptions("api", API)).close()
    const other = await client.openPanel(eight, "pull")

    expect(panel.shows()).toEqual({ refused: refusedWords(8) })
    expect(panel.canRetry()).toBe(true)
    held.release()
    await client.panelReadsHeard()
    expect(panel.shows()).toEqual({ refused: refusedWords(8) })
    expect(panel.canRetry()).toBe(true)
    other.close()
  })
})

/** api's #7 as a panel shows it once its description says the login fails on Safari. */
const sevenOnSafari = {
  detail: expect.objectContaining({
    key: "acme/api#7",
    bodyHtml: expect.stringContaining("The login fails on Safari"),
  }),
}

/** The member's comment on api's #7, as a panel shows it among the comments. */
const onIt = expect.objectContaining({ bodyHtml: expect.stringContaining("On it") })

describe("a panel's read whose refusal a comment stored since stands on", () => {
  /**
   * The panel of api's #7 shows the issue while the member's comment on it is on its way: Forgejo
   * saved it, and its answer is slow to come. Service then takes api, and the panel's refresh of the
   * description is refused, which the session keeps.
   */
  const refusedUnderComment = async () => {
    const setup = await setUp()
    const { client, board, replaceApi } = setup
    await client.readBoard(board)
    const panel = await client.openPanel(seven)
    const reached = deferred()
    const landing = deferred()
    const commented = client.comment(seven, "On it", () => {
      reached.resolve()
      return landing.promise
    })
    await reached.promise
    replaceApi()
    panel.refresh()
    await panel.landed()
    expect(panel.shows()).toEqual({ refused: refusedWords(7) })
    /** Lets the comment's answer come, which the page stores on the panel's cached detail. */
    const land = async () => {
      landing.resolve()
      await commented
    }
    return { ...setup, panel, land }
  }

  it("is read again once a read since takes the refusal away, though the comment landed on it", async () => {
    // The comment lands, api gets its name back with a new description, and the panel's pull
    // requests, read again, take the refusal away.
    const { client, panel, land, restoreApi, describeSeven } = await refusedUnderComment()
    await land()
    describeSeven("The login fails on Safari")
    restoreApi()

    panel.refreshPulls()
    await client.panelReadsHeard()

    // Its first read, the refused refresh, and the read again.
    expect(panel.detailReadsSent()).toBe(3)
    expect(panel.shows()).toEqual(sevenOnSafari)
    expect(panel.detail().data?.comments).toEqual([onIt])
    expect(sevenLink(client)).toBe(SEVEN_URL)
  })

  it("is read again once a read since takes the refusal away, with no comment", async () => {
    const { client, board, replaceApi, restoreApi, describeSeven } = await setUp()
    await client.readBoard(board)
    const panel = await client.openPanel(seven)
    replaceApi()
    panel.refresh()
    await panel.landed()
    expect(panel.shows()).toEqual({ refused: refusedWords(7) })
    describeSeven("The login fails on Safari")
    restoreApi()

    panel.refreshPulls()
    await client.panelReadsHeard()

    expect(panel.detailReadsSent()).toBe(3)
    expect(panel.shows()).toEqual(sevenOnSafari)
  })

  it("keeps showing the refusal once the comment lands while it stands, and reads nothing more", async () => {
    const { client, panel, land } = await refusedUnderComment()
    const sent = panel.readsSent()

    await land()
    await client.panelReadsHeard()

    expect(panel.shows()).toEqual({ refused: refusedWords(7) })
    expect(panel.canRetry()).toBe(true)
    expect(panel.readsSent()).toBe(sent)
    expect(sevenLink(client)).toBeNull()
  })

  it("is read no more once its read sent after the refusal came answers, whatever took the refusal away first", async () => {
    // The panel reads the description again once api has its name back, which Forgejo holds, and
    // its pull requests, read again meanwhile, take the refusal away first.
    const { client, panel, land, holdNext, restoreApi } = await refusedUnderComment()
    await land()
    restoreApi()
    const held = holdNext(commentsPath(7))
    const sentBefore = panel.readsSent()
    panel.refresh()
    await held.reached
    panel.refreshPulls()
    await panel.landed(sentBefore + 1, sentBefore + 2)

    // The description and comments it keeps, the stored comment among them, while its read is on
    // its way.
    expect(panel.detail().fetchStatus).toBe("fetching")
    expect(panel.shows()).toEqual(sevenShown)
    held.release()
    await client.panelReadsHeard()

    expect(panel.detailReadsSent()).toBe(3)
    expect(panel.shows()).toEqual(sevenShown)
    expect(panel.detail().data?.comments).toEqual([onIt])
  })

  it("is read again once its panel opens again, when a read elsewhere took the refusal away meanwhile", async () => {
    // The member closes the panel; the comment lands on its cached detail, api gets its name back
    // with a new description, and another page reads #7's pull requests past the cache.
    const { client, panel, land, restoreApi, describeSeven, browse } = await refusedUnderComment()
    panel.close()
    await land()
    describeSeven("The login fails on Safari")
    restoreApi()
    browse()
    await fetchCardPullRequests(client.queryClient, seven)

    const again = await client.openPanel(seven)

    // Both reads it keeps were sent before the refusal came.
    expect(again.detailReadsSent()).toBe(1)
    expect(again.pullsReadsSent()).toBe(1)
    expect(again.shows()).toEqual(sevenOnSafari)
    expect(sevenLink(client)).toBe(SEVEN_URL)
  })
})

describe("a panel's answer read before a refusal that a read since took away", () => {
  it("is read again, whichever of the panel's reads took it away", async () => {
    // The member's comment on api's #7 is refused once service took api. api gets its name back,
    // and the panel reads the description again, which takes the refusal away: its pull requests,
    // read before the refusal came, are older than it.
    const { client, board, replaceApi, restoreApi } = await setUp()
    await client.readBoard(board)
    const panel = await client.openPanel(seven)
    replaceApi()
    await expect(client.comment(seven, "On it")).rejects.toMatchObject({ status: 409 })
    expect(panel.shows()).toEqual({ refused: refusedWords(7) })
    restoreApi()

    panel.refresh()
    await client.panelReadsHeard()

    expect(panel.detailReadsSent()).toBe(2)
    expect(panel.pullsReadsSent()).toBe(2)
    expect(panel.shows()).toEqual(sevenShown)
    expect(panel.showsPulls()).toEqual(sevenPulls)
  })

  it("is read again once it lands after the refusal was taken away, when it was on its way", async () => {
    // The panel's refresh of api's #7 was answered before service took api, and its answer lands
    // only once the member's comment was refused, api has its name back with a new description,
    // and another page's read took the refusal away.
    const { client, board, replaceApi, restoreApi, describeSeven, browse } = await setUp()
    await client.readBoard(board)
    const panel = await client.openPanel(seven)
    const late = client.holdNextRead()
    panel.refresh()
    await late.answered
    replaceApi()
    await expect(client.comment(seven, "On it")).rejects.toMatchObject({ status: 409 })
    describeSeven("The login fails on Safari")
    restoreApi()
    browse()
    await fetchCardPullRequests(client.queryClient, seven)

    late.land()
    await client.panelReadsHeard()

    expect(panel.detailReadsSent()).toBe(3)
    expect(panel.shows()).toEqual(sevenOnSafari)
  })

  it("on its way is not what a panel opened on the issue waits on", async () => {
    // The panel of api's pull request #8 is closed while Forgejo holds its read. Service takes api,
    // a read of #7 is refused, api gets its name back, and another page reads #7 past the cache.
    const { client, board, holdNext, replaceApi, restoreApi, browse } = await setUp()
    await client.readBoard(board)
    const held = holdNext()
    const first = client.showPanel(eight, "pull")
    await held.reached
    first.close()
    replaceApi()
    ;(await client.openPanel(seven)).close()
    restoreApi()
    browse()
    await fetchCardDetail(client.queryClient, seven)
    expect(eightLink(client)).toBe(EIGHT_URL)

    const again = client.showPanel(eight, "pull")
    await again.landed()

    // The held read is still on its way.
    expect(again.readsSent()).toBe(1)
    expect(again.shows()).toEqual({ detail: expect.objectContaining({ key: "acme/api#8" }) })
    held.release()
    await client.panelReadsHeard()
  })
})

describe("a panel's failed refresh on which a comment lands", () => {
  it("keeps its warning and Retry beside the answer the comment joined", async () => {
    const { client, board, failNext } = await setUp()
    await client.readBoard(board)
    const panel = await client.openPanel(seven)
    failNext(commentsPath(7))
    panel.refresh()
    await panel.landed()
    expect(panel.shows()).toEqual({ ...sevenShown, refreshFailed: expect.any(String) })

    await client.comment(seven, "On it")

    expect(panel.detail().data?.comments).toEqual([onIt])
    expect(panel.shows()).toEqual({ ...sevenShown, refreshFailed: expect.any(String) })
    expect(panel.canRetry()).toBe(true)
    await panel.retry()
    expect(panel.shows()).toEqual(sevenShown)
  })
})

/** Whether the board and the plan of `board` show repository 11's #7 under the name api. */
const sevenOnViews = (client: OrgClient, board: string) => {
  const views = client.views()
  const lists = (cards: ReadonlyArray<{ key: string; repoId: number | null }> | undefined) =>
    (cards ?? []).some((card) => card.key === "acme/api#7" && card.repoId === API)
  return {
    board: lists(views.boards.get(board)?.cards),
    plan: lists(views.plans.get(board)?.items),
  }
}

describe("a card edit whose answer comes after the server refused its issue's name", () => {
  /**
   * Forgejo saves the member's label on api's #7 while api is repository 11's, and the answer is
   * slow to come. Service then takes api, and a panel's read of #7 is refused, which the session
   * keeps; the member closes the panel. The views take the refusal only once the edit's answer
   * came, since the server may have taken the edit after it, and the links at once. The edit's
   * answer then lands, naming 11's #7 under api, as the server read it before the refusal came.
   */
  const editLandsAfterRefusal = async () => {
    const setup = await setUp()
    const { client, board, replaceApi } = setup
    await client.readBoard(board)
    await client.readPlan(board)
    expect(sevenOnViews(client, board)).toEqual({ board: true, plan: true })
    const reached = deferred()
    const landing = deferred()
    const edited = client.label(seven, bug.id, true, () => {
      reached.resolve()
      return landing.promise
    })
    await reached.promise
    replaceApi()
    const panel = await client.openPanel(seven)
    expect(panel.shows()).toEqual({ refused: refusedWords(7) })
    panel.close()
    expect(sevenOnViews(client, board)).toEqual({ board: true, plan: true })
    expect(sevenLink(client)).toBeNull()
    landing.resolve()
    expect(await edited).toMatchObject({ card: { key: "acme/api#7", repoId: API } })
    return setup
  }

  it("shows the issue under the name on no board or plan, and links it nowhere", async () => {
    const { client, board } = await editLandsAfterRefusal()

    expect(sevenOnViews(client, board)).toEqual({ board: false, plan: false })
    expect(sevenLink(client)).toBeNull()
  })

  it("gives the name back to every view and link once a read sent after the refusal names the repository under it", async () => {
    const { client, board, restoreApi } = await editLandsAfterRefusal()
    restoreApi()

    await client.readBoard(board)

    expect(sevenOnViews(client, board)).toEqual({ board: true, plan: true })
    expect(sevenLink(client)).toBe(SEVEN_URL)
  })

  it("gives the name back to every view and link once a write sent after the refusal answers the issue under it", async () => {
    const { client, board, restoreApi } = await editLandsAfterRefusal()
    restoreApi()

    expect(await client.label(seven, bug.id, false)).toMatchObject({
      card: { key: "acme/api#7", repoId: API },
    })

    expect(sevenOnViews(client, board)).toEqual({ board: true, plan: true })
    expect(sevenLink(client)).toBe(SEVEN_URL)
  })
})

/**
 * Moves the clock TanStack Query dates answers and measures their freshness by (`Date.now`) ahead by
 * hand: it answers what lets `ms` more pass. The clock that dates reads (`readClock`) never goes
 * back.
 */
const wallClock = () => {
  const realNow = Date.now.bind(Date)
  let passed = 0
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + passed)
  return (ms: number) => {
    passed += ms
  }
}

describe("a panel's description on which the member's comment lands", () => {
  it("is read again when its panel opens again 30 seconds after its read, however late the comment landed", async () => {
    const { client } = await setUp()
    const pass = wallClock()
    const first = await client.openPanel(seven)
    expect(first.detailReadsSent()).toBe(1)
    pass(40_000)
    await client.comment(seven, "On it")
    first.close()

    const again = await client.openPanel(seven)

    expect(again.detailReadsSent()).toBe(1)
    expect(again.shows()).toEqual(sevenShown)
    expect(again.detail().data?.comments).toEqual([onIt])
  })

  it("stays fresh for 30 seconds from its read, not from the comment", async () => {
    const { client } = await setUp()
    const pass = wallClock()
    const first = await client.openPanel(seven)
    pass(10_000)
    await client.comment(seven, "On it")
    first.close()
    pass(10_000)

    const again = await client.openPanel(seven)

    expect(again.detailReadsSent()).toBe(0)
    expect(again.detail().data?.comments).toEqual([onIt])
    again.close()
    // 35 seconds after its read, 25 after the comment.
    pass(15_000)
    const late = await client.openPanel(seven)
    expect(late.detailReadsSent()).toBe(1)
  })
})

describe("a comment on its way while a refusal of its issue's name hides the comment box", () => {
  /**
   * The panel of repository 11's api#7 shows the issue, and the member sends a comment from its
   * box: Forgejo saves it, and its answer is slow to come. Service then takes api, and a panel's
   * read of 11's #8 under the name is refused, which hides #7's description, comments, and comment
   * box in its panel.
   */
  const hiddenOnItsWay = async () => {
    keepDrafts()
    const setup = await setUp()
    const { client, board, replaceApi } = setup
    await client.readBoard(board)
    const panel = await client.openPanel(seven)
    const box = panel.commentBox()
    box.type("On it")
    const reached = deferred()
    const landing = deferred()
    const commented = box.send(async () => {
      reached.resolve()
      await landing.promise
    })
    expect(commented).not.toBeNull()
    await reached.promise
    expect(box.sending()).toBe(true)
    replaceApi()
    const other = await client.openPanel(eight, "pull")
    expect(other.shows()).toEqual({ refused: refusedWords(8) })
    expect(panel.shows()).toEqual({ refused: null })
    box.close()
    return { ...setup, panel, commented, landing }
  }

  it("shows its draft as on its way in the box the issue's new name shows, which sends it no more before its answer comes", async () => {
    const { client, panel, commented, landing } = await hiddenOnItsWay()
    // A read gives #7 its repository's new name, legacy: the panel shows it, with its comment box.
    await panel.showAs(legacySeven)
    expect(panel.shows()).toEqual({ detail: expect.objectContaining({ key: "acme/legacy#7" }) })

    const again = panel.commentBox()

    expect(again.text()).toBe("On it")
    expect(again.sending()).toBe(true)
    expect(again.send()).toBeNull()
    landing.resolve()
    await commented
    expect(again.text()).toBe("")
    expect(again.sending()).toBe(false)
    expect(panel.commentDraft()).toBe("")
    expect(panel.detail().data?.comments).toEqual([onIt])
    // Forgejo has the comment once.
    panel.refresh()
    await client.panelReadsHeard()
    expect(panel.detail().data?.comments).toEqual([onIt])
  })

  it("leaves the box empty, and the comment shown once, once its answer came while the box was hidden", async () => {
    const { client, panel, commented, landing } = await hiddenOnItsWay()
    landing.resolve()
    await commented
    expect(panel.commentDraft()).toBe("")
    expect(panel.detail().data?.comments).toEqual([onIt])

    await panel.showAs(legacySeven)
    const again = panel.commentBox()

    expect(again.text()).toBe("")
    expect(again.sending()).toBe(false)
    expect(again.send()).toBeNull()
    expect(panel.detail().data?.comments).toEqual([onIt])
    await client.panelReadsHeard()
  })

  it("offers its draft again once the comment failed while the box was hidden", async () => {
    keepDrafts()
    const { client, board, holdNext, replaceApi, restoreApi } = await setUp()
    await client.readBoard(board)
    const panel = await client.openPanel(seven)
    const box = panel.commentBox()
    box.type("On it")
    // Forgejo holds the comment's read of the repository by the name api, right before its write.
    const held = holdNext()
    const commented = box.send()
    await held.reached
    expect(box.sending()).toBe(true)
    replaceApi()
    await client.openPanel(eight, "pull")
    expect(panel.shows()).toEqual({ refused: null })
    box.close()
    held.release()
    await expect(commented).rejects.toMatchObject({ status: 409 })
    // api has its name back, and the panel's Retry answers #7 under it.
    restoreApi()
    await panel.retry()
    expect(panel.shows()).toEqual(sevenShown)

    const again = panel.commentBox()

    expect(again.text()).toBe("On it")
    expect(again.sending()).toBe(false)
    expect(await again.send()).toMatchObject({ comment: onIt })
    expect(again.text()).toBe("")
    expect(panel.commentDraft()).toBe("")
    expect(panel.detail().data?.comments).toEqual([onIt])
  })
})

describe("a comment on its way when its panel closes and opens again", () => {
  it("shows its draft as on its way in the box of the panel opened again, which sends it no more", async () => {
    keepDrafts()
    const { client, board } = await setUp()
    await client.readBoard(board)
    const panel = await client.openPanel(seven)
    const box = panel.commentBox()
    box.type("On it")
    const reached = deferred()
    const landing = deferred()
    const commented = box.send(async () => {
      reached.resolve()
      await landing.promise
    })
    await reached.promise
    box.close()
    panel.close()

    const again = await client.openPanel(seven)
    const reopened = again.commentBox()

    expect(reopened.text()).toBe("On it")
    expect(reopened.sending()).toBe(true)
    expect(reopened.send()).toBeNull()
    landing.resolve()
    await commented
    expect(reopened.text()).toBe("")
    expect(reopened.sending()).toBe(false)
    expect(again.commentDraft()).toBe("")
    expect(again.detail().data?.comments).toEqual([onIt])
  })
})
