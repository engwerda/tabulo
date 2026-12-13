import { Schema } from "effect"
import { beforeEach, describe, expect, it } from "vitest"
import { sentWrite } from "../src/client/api.ts"
import { sessionNameOwners, storeBoardCard } from "../src/client/board/board-sync.ts"
import { boardQueryKey } from "../src/client/board/board-view.ts"
import { type ForgejoPage, forgejoPage, forgejoUrl } from "../src/client/issue/preview.ts"
import { cardItems, issueItem, paletteTaken } from "../src/client/palette/issues.ts"
import { repositoryLinks } from "../src/client/palette/repositories.ts"
import {
  type Board,
  CardUpdateResult,
  Dashboard,
  type DashboardItem,
  type OrgRepo,
  type SavedBoardResult,
} from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo } from "./fake-forgejo.ts"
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

/**
 * A member of acme, assigned api#2, whose board Every reads api, with api#1 and api#2, and service,
 * with a #2 of its own, and an organization globex that api may go to.
 */
const setUp = async () => {
  const api = { id: API, name: "api", owner: "acme", full_name: "acme/api" }
  const forgejo = createFakeForgejo({
    orgs: [
      acme([
        boardRepo("api", { id: API, issues: [boardIssue("api", 1), boardIssue("api", 2)] }),
        boardRepo("service", { id: SERVICE, issues: [boardIssue("service", 2, { id: 2002 })] }),
      ]),
      { ...acme([]), name: "globex", full_name: "Globex" },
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
  return { forgejo, client, every, work, assignOne }
}

/** What the palette lists, which tells it when another repository took a name (`takenAmong`). */
type Listed = {
  readonly repos?: ReadonlyArray<OrgRepo>
  readonly work?: ReadonlyArray<DashboardItem>
}

/**
 * The palette's Forgejo address of `page`, as the palette takes names: by what it lists, the board
 * on screen's cards among them, and by the session's claims of which repository has each name.
 */
const paletteLinks =
  (client: OrgClient, listed: Listed, board?: string) =>
  (page: ForgejoPage): string | null => {
    const cards = board === undefined ? [] : (client.views().boards.get(board)?.cards ?? [])
    const taken = paletteTaken(
      [
        ...(listed.repos ?? []).map((repo) => ({ repo: repo.fullName, repoId: repo.repoId })),
        ...cards.flatMap((card) =>
          card.repoId === null ? [] : [{ repo: `acme/${card.repo}`, repoId: card.repoId }],
        ),
        ...(listed.work ?? []),
      ],
      sessionNameOwners(client.queryClient),
    )
    return forgejoUrl(client.queryClient, page, taken)
  }

/** The palette's cards of `board`, as the board shows it: each by id, and whether it opens Forgejo. */
const paletteCards = (client: OrgClient, board: string, listed: Listed) => {
  const shown = client.views().boards.get(board)
  if (shown === undefined) return []
  return cardItems(
    shown,
    () => `/board/acme/${board}`,
    paletteLinks(client, listed, board),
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
    const taken = paletteTaken([], sessionNameOwners(client.queryClient))
    expect(taken("acme/api", API)).toBe(true)
    expect(taken("ACME/API", SERVICE)).toBe(false)
    expect(taken("globex/api", API)).toBe(false)
  })
})
