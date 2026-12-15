import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { addComment, fetchCardDetail, fetchIssueOptions } from "../src/client/api.ts"
import { subscribeNameClaims } from "../src/client/board/board-sync.ts"
import { isReplaced } from "../src/client/issue/panel-issue.ts"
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
        boardRepo("api", { id: API, issues: [boardIssue("api", 7)] }),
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

    // The cache never took the answer: it holds the detail with the comment, and the failure.
    expect(panel.detail().isError).toBe(true)
    expect(isReplaced(panel.detail().data)).toBe(false)
    expect(sevenLink(client)).toBeNull()
    expect(heard.told()).toBeGreaterThan(0)
    heard.stop()
  })

  it("gives the issue its link back once it answers the issue, sent after the refusal came", async () => {
    const { client, board, holdNext, replaceApi, restoreApi } = await setUp()
    await client.readBoard(board)
    replaceApi()
    const panel = await client.openPanel(seven)
    expect(isReplaced(panel.detail().data)).toBe(true)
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

    // The cache still has the refusal, but the read the server answered since says otherwise.
    expect(isReplaced(panel.detail().data)).toBe(true)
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

    expect(isReplaced(panel.detail().data)).toBe(false)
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
