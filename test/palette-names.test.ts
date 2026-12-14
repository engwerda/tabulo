import { Schema } from "effect"
import { beforeEach, describe, expect, it } from "vitest"
import { sentRead, sentWrite } from "../src/client/api.ts"
import { orgViews, storeBoardCard } from "../src/client/board/board-sync.ts"
import { boardQueryKey } from "../src/client/board/board-view.ts"
import { ownerIds } from "../src/client/board/projection.ts"
import {
  claimedTaken,
  type ForgejoPage,
  forgejoPage,
  forgejoUrl,
  takenAmong,
} from "../src/client/issue/preview.ts"
import { cardItems, cardRepo, issueItem } from "../src/client/palette/issues.ts"
import { repositoryLinks } from "../src/client/palette/repositories.ts"
import {
  Board,
  CardUpdateResult,
  Dashboard,
  type DashboardItem,
  OrgRepo,
  type SavedBoardResult,
} from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo, type FakeRepo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { postJson, signIn, tabulo } from "./harness.ts"
import { type OrgClient, orgClient } from "./org-client.ts"
import { clearPlanTables } from "./plan-session.ts"

// Which issues the command palette lists, and which it opens in Forgejo, once a repository leaves a
// name, by a transfer an edit's answer tells, and another repository takes it.

beforeEach(clearPlanTables)

const FORGEJO = "https://forgejo.example"

/** The palette's opener of Forgejo addresses, which no test here runs. */
const OPENS_NOTHING = () => {
  throw new Error("nothing opens Forgejo here")
}

/** The Forgejo ids of acme/api, which goes to globex, and of acme/service, which takes its name. */
const API = 11
const SERVICE = 12

/** The Forgejo id of globex/api, which gives its name up before acme/api arrives under it. */
const GLOBEX_API = 21

/**
 * A member of acme, assigned api#2, whose board Every reads api, with api#1 and api#2, and service,
 * with a #2 of its own, and of an organization globex, with `globexRepos`, that api may go to.
 */
const setUp = async (globexRepos: Array<FakeRepo> = []) => {
  const api = { id: API, name: "api", owner: "acme", full_name: "acme/api" }
  const forgejo = createFakeForgejo({
    orgs: [
      acme([
        boardRepo("api", { id: API, issues: [boardIssue("api", 1), boardIssue("api", 2)] }),
        boardRepo("service", { id: SERVICE, issues: [boardIssue("service", 2, { id: 2002 })] }),
      ]),
      { ...acme(globexRepos), name: "globex", full_name: "Globex" },
    ],
    issues: { assigned: [boardIssue("api", 2, { repository: api })] },
  })
  const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
  const cookie = await signIn(call, forgejo)
  const created = await postJson(call, cookie, "/api/boards", {
    org: "acme",
    name: "Every",
    repos: ["api"],
  })
  expect(created.status).toBe(200)
  const every = ((await created.json()) as SavedBoardResult).board.id
  const client = orgClient(call, cookie)
  /** The member's work, as the dashboard read it, which the palette lists as Your work. */
  const work = async () => {
    const response = await call("/api/dashboard", { headers: { cookie } })
    expect(response.status).toBe(200)
    const { assigned } = Schema.decodeUnknownSync(Dashboard)(await response.json())
    return assigned._tag === "Loaded" ? assigned.items : []
  }
  /** Assigns the member to api#1, as the card panel does, and answers as its edit does. */
  const assignOne = () =>
    sentWrite(async () => {
      const response = await postJson(call, cookie, "/api/board/assignees", {
        org: "acme",
        repo: "api",
        repoId: API,
        number: 1,
        login: "ada",
        assigned: true,
      })
      expect(response.status).toBe(200)
      return Schema.decodeUnknownSync(CardUpdateResult)(await response.json())
    })
  /** A board of globex that reads `repos`. */
  const globexBoard = async (repos: ReadonlyArray<string>) => {
    const response = await postJson(call, cookie, "/api/boards", {
      org: "globex",
      name: "Ops",
      repos,
    })
    expect(response.status).toBe(200)
    return ((await response.json()) as SavedBoardResult).board.id
  }
  /** globex's board `board` as the page reads it, dated by when the read was sent (`sentRead`). */
  const fetchGlobexBoard = (board: string) =>
    sentRead(async () => {
      const query = new URLSearchParams({ org: "globex", board })
      const response = await call(`/api/board?${query}`, { headers: { cookie } })
      expect(response.status).toBe(200)
      return Schema.decodeUnknownSync(Board)(await response.json())
    })
  /** Lands `read` of globex's board `board` in the session acme's client keeps. */
  const landGlobexBoard = (board: string, read: Board) =>
    client.queryClient.setQueryData(boardQueryKey("globex", board), read)
  /** Reads globex's board `board` into that session, as the page does in globex. */
  const readGlobexBoard = async (board: string) =>
    landGlobexBoard(board, await fetchGlobexBoard(board))
  /** globex's repository listing, which the palette offers repositories by. */
  const readGlobexRepos = async () => {
    const response = await call("/api/orgs/globex/repos", { headers: { cookie } })
    expect(response.status).toBe(200)
    return Schema.decodeUnknownSync(Schema.Array(OrgRepo))(await response.json())
  }
  return {
    forgejo,
    client,
    every,
    work,
    assignOne,
    globexBoard,
    fetchGlobexBoard,
    landGlobexBoard,
    readGlobexBoard,
    readGlobexRepos,
  }
}

/** What the palette lists, which tells it when another repository took a name (`takenAmong`). */
type Listed = {
  readonly repos?: ReadonlyArray<OrgRepo>
  readonly work?: ReadonlyArray<DashboardItem>
}

/**
 * The palette's Forgejo address of `page`, as the palette takes names: by what it lists, the board
 * on screen's cards among them, besides the session's claims of which repository has each name,
 * which `forgejoUrl` reads itself.
 */
const paletteLinks =
  (client: OrgClient, listed: Listed, board?: string, org = "acme") =>
  (page: ForgejoPage): string | null => {
    const shown =
      board === undefined ? undefined : orgViews(client.queryClient, org).boards.get(board)
    const taken = takenAmong([
      ...(listed.repos ?? []).map((repo) => ({ repo: repo.fullName, repoId: repo.repoId })),
      ...(shown?.cards ?? []).flatMap((card) =>
        card.repoId === null ? [] : [{ repo: cardRepo(card), repoId: card.repoId }],
      ),
      ...(listed.work ?? []),
    ])
    return forgejoUrl(client.queryClient, page, taken)
  }

/**
 * The palette's cards of `org`'s board `board`, as the board shows it: each by id, and whether it
 * opens Forgejo.
 */
const paletteCards = (client: OrgClient, board: string, listed: Listed, org = "acme") => {
  const shown = orgViews(client.queryClient, org).boards.get(board)
  if (shown === undefined) return []
  return cardItems(
    shown,
    () => `/board/${org}/${board}`,
    paletteLinks(client, listed, board, org),
    OPENS_NOTHING,
  ).map((item) => [item.id, item.alternate !== undefined])
}

/** The palette's Your work, away from a board: each by id, and whether it opens Forgejo. */
const paletteWork = (client: OrgClient, listed: Listed) =>
  (listed.work ?? []).flatMap((item) => {
    const url = paletteLinks(client, listed)(forgejoPage(item.repo, item))
    const listedItem = issueItem(
      item,
      `work:${item.repoId}#${item.number}`,
      () => null,
      url,
      OPENS_NOTHING,
      {
        remember: true,
      },
    )
    return listedItem === null ? [] : [[listedItem.id, url]]
  })

/** The repositories the palette offers to open in Forgejo, by name. */
const paletteRepos = (client: OrgClient, listed: Listed) =>
  repositoryLinks(listed.repos ?? [], FORGEJO, paletteLinks(client, listed)).map(
    ({ repo }) => repo.name,
  )

describe("the palette, once an edit's answer names a repository under another organization", () => {
  it("lists none of its cards under the name it left, as the board shows none", async () => {
    const { forgejo, client, every, assignOne } = await setUp()
    await client.readBoard(every)
    expect(paletteCards(client, every, {}).sort()).toEqual([
      [`card:${API}#1`, true],
      [`card:${API}#2`, true],
    ])
    forgejo.transferRepo("acme", "api", "globex")

    storeBoardCard(client.queryClient, "acme", await assignOne())

    // The board's read still lists api#2 under the name api had, which no board shows.
    const read = client.queryClient.getQueryData<Board>(boardQueryKey("acme", every))
    expect(read?.cards.map((card) => card.key)).toEqual(["acme/api#2"])
    expect(client.views().boards.get(every)?.cards).toEqual([])
    expect(paletteCards(client, every, {})).toEqual([])
  })

  it("opens nothing in Forgejo by the name another repository took, whatever a stale or failed listing says", async () => {
    const { forgejo, client, every, work, assignOne } = await setUp()
    await client.readBoard(every)
    // The organization's listing and the member's work, read before api left.
    const stale: Listed = { repos: await client.readRepos(), work: await work() }
    expect(paletteWork(client, stale)).toEqual([[`work:${API}#2`, `${FORGEJO}/acme/api/issues/2`]])
    expect(paletteRepos(client, stale)).toEqual(["api", "service"])
    forgejo.transferRepo("acme", "api", "globex")
    storeBoardCard(client.queryClient, "acme", await assignOne())
    // service takes the name api, which a read of Every then reads.
    forgejo.renameRepo("acme", "service", "api")

    await client.readBoard(every)

    // api#2 by its name is service's #2 now: neither the work item of api's #2 nor api opens
    // Forgejo by the name, while the listing is stale, or failed and lists nothing.
    const failed: Listed = { work: stale.work ?? [] }
    for (const listed of [stale, failed]) expect(paletteWork(client, listed)).toEqual([])
    expect(paletteRepos(client, stale)).toEqual(["service"])
    // The palette on Every lists service's #2 under api, which opens in Forgejo by a fresh listing.
    const fresh: Listed = { repos: await client.readRepos() }
    expect(paletteCards(client, every, fresh)).toEqual([[`card:${SERVICE}#2`, true]])
    // A name of another organization takes nothing from acme's claims.
    const taken = claimedTaken(client.queryClient)
    expect(taken("acme/api", API)).toBe(true)
    expect(taken("ACME/API", SERVICE)).toBe(false)
    expect(taken("globex/api", API)).toBe(false)
  })
})

describe("the organization an edit's answer names a repository under", () => {
  it("takes the name for that repository, whatever an older read of it listed under the name", async () => {
    const globexApi = { id: GLOBEX_API, name: "api", owner: "globex", full_name: "globex/api" }
    const {
      forgejo,
      client,
      assignOne,
      globexBoard,
      fetchGlobexBoard,
      landGlobexBoard,
      readGlobexBoard,
      readGlobexRepos,
    } = await setUp([
      boardRepo("api", {
        id: GLOBEX_API,
        issues: [
          boardIssue("api", 1, {
            id: 5001,
            repository: globexApi,
            html_url: `${FORGEJO}/globex/api/issues/1`,
          }),
        ],
      }),
    ])
    const ops = await globexBoard(["api"])
    await readGlobexBoard(ops)
    // globex's listing, read while its api had the name, and a read of Ops sent then, which lands
    // only once the answer came.
    const stale: Listed = { repos: await readGlobexRepos() }
    const late = await fetchGlobexBoard(ops)
    expect(paletteCards(client, ops, stale, "globex")).toEqual([[`card:${GLOBEX_API}#1`, true]])
    // globex's api takes another name, and acme's api goes to globex under the name api.
    forgejo.renameRepo("globex", "api", "legacy")
    forgejo.transferRepo("acme", "api", "globex")
    const answer = await assignOne()
    expect(answer.card).toMatchObject({ key: "globex/api#1", repoId: API })

    storeBoardCard(client.queryClient, "acme", answer)

    // Ops's read still lists legacy's #1 under api, whose #1 is acme's api's now: Ops shows it no
    // longer, and the palette neither lists it nor opens Forgejo by the name.
    const read = client.queryClient.getQueryData<Board>(boardQueryKey("globex", ops))
    expect(read?.cards.map((card) => [card.key, card.repoId])).toEqual([
      ["globex/api#1", GLOBEX_API],
    ])
    const views = orgViews(client.queryClient, "globex")
    expect(views.boards.get(ops)?.cards).toEqual([])
    expect(paletteCards(client, ops, stale, "globex")).toEqual([])
    const legacyIssue = forgejoPage("globex/api", {
      repoId: GLOBEX_API,
      number: 1,
      url: `${FORGEJO}/globex/api/issues/1`,
    })
    for (const listed of [stale, {}]) {
      expect(paletteLinks(client, listed)(legacyIssue)).toBeNull()
    }
    // By the claims, the name is api's, which came from acme.
    expect(claimedTaken(client.queryClient)("globex/api", GLOBEX_API)).toBe(true)
    expect(claimedTaken(client.queryClient)("globex/api", API)).toBe(false)
    // The board takes the name as globex's claims have it (`ownerIds`), as a held Ops would, and
    // links the issue by it no longer.
    expect(ownerIds("globex", views.owners, "globex/api")).toEqual([API])
    expect(forgejoUrl(client.queryClient, legacyIssue)).toBeNull()
    // The read sent before the answer came, however late it lands, gives the name back to none.
    landGlobexBoard(ops, late)
    expect(orgViews(client.queryClient, "globex").boards.get(ops)?.cards).toEqual([])
    expect(paletteCards(client, ops, stale, "globex")).toEqual([])

    // A read of Ops sent since lists acme's api's issues under the name, which then open Forgejo.
    await readGlobexBoard(ops)

    expect(paletteCards(client, ops, {}, "globex").sort()).toEqual([
      [`card:${API}#1`, true],
      [`card:${API}#2`, true],
    ])
  })
})

describe("a palette item of the work or search groups", () => {
  // The last board shows acme/web, so the address of web#9's card is at hand whatever it is.
  const onBoard = () => "/board/acme/design?card=web%239&cardRepo=11"
  const item = (kind: DashboardItem["kind"]): DashboardItem => ({
    kind,
    repo: "acme/web",
    repoId: 11,
    number: 9,
    title: "Fix the login",
    url: `${FORGEJO}/acme/web/${kind === "issue" ? "issues" : "pulls"}/9`,
    state: "open",
    labels: [],
    author: "ada",
    updatedAt: "2026-11-01T00:00:00Z",
    comments: 0,
  })
  const listed = (kind: DashboardItem["kind"], url: string | null) =>
    issueItem(item(kind), `work:11#9`, onBoard, url, OPENS_NOTHING, { remember: true })

  it("opens an issue on the board, and a pull request, which no board shows, only in Forgejo", () => {
    expect(listed("issue", null)?.enterLabel).toBe("Open on the board")
    const pull = listed("pull", `${FORGEJO}/acme/web/pulls/9`)
    expect(pull?.enterLabel).toBeUndefined()
    expect(pull?.external).toBe(true)
    // Once another repository has the name, the pull request opens nothing, so it is not listed.
    expect(listed("pull", null)).toBeNull()
  })
})
