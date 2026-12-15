import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { addComment, fetchCardDetail, fetchIssueOptions } from "../src/client/api.ts"
import { subscribeNameClaims } from "../src/client/board/board-sync.ts"
import { forgejoPage, forgejoUrl } from "../src/client/issue/preview.ts"
import type { SavedBoardResult } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { APP_URL, postJson, signIn, tabulo } from "./harness.ts"
import { deferred, type OrgClient, orgClient, type PanelRef } from "./org-client.ts"
import { clearPlanTables } from "./plan-session.ts"

// The server's word that another repository took the name a panel read the issue by reaches every
// Forgejo link as its answer comes, and so does a read since that answers the issue under it,
// whatever the query cache does with either: a read it stopped included.

beforeEach(clearPlanTables)
afterEach(() => {
  vi.unstubAllGlobals()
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

/**
 * A member of acme, whose board Api reads api, with #7, while service has a #7 of its own. Once
 * `holdNext` is called, Forgejo holds its next read of the repository by the name api until the
 * test lets it go, as a slow network holds a read on its way.
 */
const setUp = async () => {
  let armed: { readonly reached: () => void; readonly released: Promise<void> } | null = null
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
      const hold = armed
      if (hold === null || method !== "GET" || path !== "/api/v1/repos/acme/api") return undefined
      armed = null
      hold.reached()
      await hold.released
      return undefined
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
  /** Holds Forgejo's next read of the repository by the name api: `reached` once it came. */
  const holdNext = () => {
    const reached = deferred()
    const released = deferred()
    armed = { reached: reached.resolve, released: released.promise }
    return { reached: reached.promise, release: released.resolve }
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
  /** Lets the page's own requests (`src/client/api.ts`) reach Tabulo as the member, as a browser does. */
  const browse = () =>
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) =>
      call(path, { ...init, headers: { ...init?.headers, cookie, origin: APP_URL } }),
    )
  return { client, board, holdNext, replaceApi, restoreApi, browse }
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
    replaceApi()
    const panel = await client.openPanel(seven)
    expect(panel.shows()).toEqual({ refused: refusedWords(7) })
    expect(sevenLink(client)).toBeNull()
    // api has its name back; the panel reads the issue again, which a stored comment stops.
    restoreApi()
    const held = holdNext()
    panel.refresh()
    await held.reached
    await client.comment(seven, "On it", client.goOffline)
    const heard = toldOf(client)

    held.release()
    await client.panelReadsHeard()

    // The cache took neither answer, but the read the server answered since says the name is the
    // issue's: the panel shows its read, which failed offline.
    expect(panel.shows()).toEqual({ detail: undefined })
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
