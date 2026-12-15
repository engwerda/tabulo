import { beforeEach, describe, expect, it } from "vitest"
import { orgReads } from "../src/client/board/board-sync.ts"
import type { ShownCard } from "../src/client/board/board-view.ts"
import {
  type NameOwners,
  NO_NAME_CLAIMS,
  newestListings,
  overlappingReads,
  ownerIds,
  withNameClaims,
} from "../src/client/board/projection.ts"
import { planLists, sprintIssues } from "../src/client/plan/plan-view.ts"
import type { SavedBoardResult, Sprint } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { defaultBoardRepos, postJson, signIn, tabulo } from "./harness.ts"
import { deferred, orgClient } from "./org-client.ts"
import { clearPlanTables, stay } from "./plan-session.ts"

// What the pages show of an issue that one board's read lists under its repository's old name and
// a later read of another board lists under the new one, with no write of the member's between.

beforeEach(clearPlanTables)

/** The Forgejo ids of acme/api, whose issues #7 and #8 the boards list, and of acme/service. */
const API = 11
const SERVICE = 12

/** The Forgejo id of a repository the boards do not read. */
const DOCS = 13

/**
 * A member of acme whose default board reads api, with issue #7 in its sprint, whose board Both
 * reads api and service, with issue #8 in its sprint, and whose board Service reads service. The
 * client reads the default board and Both, each with its plan; then service takes another name and
 * api takes service's (`renameApi`), unless not `renamed`, and `readService` reads Service and its
 * plan.
 */
const setUp = async (renamed = true) => {
  const forgejo = createFakeForgejo({
    orgs: [
      acme([
        boardRepo("api", { id: API, issues: [boardIssue("api", 7), boardIssue("api", 8)] }),
        boardRepo("service", { id: SERVICE }),
      ]),
    ],
  })
  const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
  const cookie = await signIn(call, forgejo)
  const ok = async <A>(path: string, body: unknown) => {
    const response = await postJson(call, cookie, path, body)
    expect(response.status).toBe(200)
    return (await response.json()) as A
  }
  await defaultBoardRepos(call, "acme")(cookie, ["api"])
  const board = async (name: string, repos: ReadonlyArray<string>) =>
    (await ok<SavedBoardResult>("/api/boards", { org: "acme", name, repos })).board.id
  const both = await board("Both", ["api", "service"])
  const service = await board("Service", ["service"])
  /** A sprint of `board` that holds api's issue `number`. */
  const sprintOf = async (board: string, number: number) => {
    const { sprint } = await ok<{ sprint: Sprint }>("/api/sprints", {
      org: "acme",
      board,
      name: "Sprint 1",
      startsOn: "2026-12-01",
      endsOn: "2026-12-14",
    })
    await ok("/api/plan/place", {
      org: "acme",
      board,
      repo: "api",
      number,
      repoId: API,
      from: [stay(null, 0)],
      toSprint: sprint.id,
      place: { _tag: "End", end: "bottom" },
    })
    return sprint.id
  }
  const sprints = { own: await sprintOf("default", 7), both: await sprintOf(both, 8) }
  const client = orgClient(call, cookie)
  for (const id of ["default", both]) {
    await client.readBoard(id)
    await client.readPlan(id)
  }
  const renameApi = () => {
    forgejo.renameRepo("acme", "service", "legacy")
    forgejo.renameRepo("acme", "api", "service")
  }
  if (renamed) renameApi()
  const readService = async () => {
    await client.readBoard(service)
    await client.readPlan(service)
  }
  /** How many issues the plan of `board` shows in `sprint`, listed or not. */
  const counted = (board: string, sprint: number) =>
    sprintIssues(planLists(client.views().plans.get(board) ?? EMPTY), sprint)
  /** Service, as legacy, takes `name`, with an open issue #7 of its own that no plan has. */
  const legacyTakes = (name: string) => {
    forgejo.renameRepo("acme", "legacy", name)
    forgejo.repo("acme", name).issues.push(
      boardIssue(name, 7, {
        id: 2007,
        title: `Issue 7 in ${name}, which was service`,
        repository: { id: SERVICE, name, owner: "acme", full_name: `acme/${name}` },
      }),
    )
  }
  return {
    forgejo,
    call,
    cookie,
    client,
    both,
    service,
    sprints,
    renameApi,
    readService,
    counted,
    legacyTakes,
  }
}

const EMPTY = { items: [], sprints: [], unlisted: {} }

/** The keys of the cards of issue `number` among `cards`. */
const keysOf = (number: number, cards: ReadonlyArray<ShownCard> | undefined) =>
  cards?.filter((card) => card.number === number).map((card) => card.key)

const sevens = (cards: ReadonlyArray<ShownCard> | undefined) => keysOf(7, cards)

describe("an issue a later read of another board lists under its repository's new name", () => {
  it("shows once, under the new name, on a board and plan whose older read lists the old one", async () => {
    const { client, both, service, sprints, readService, counted } = await setUp()
    expect(sevens(client.views().boards.get(both)?.cards)).toEqual(["acme/api#7"])
    expect(counted(both, sprints.both)).toBe(1)

    await readService()

    const views = client.views()
    expect(sevens(views.boards.get(service)?.cards)).toEqual(["acme/service#7"])
    expect(sevens(views.boards.get(both)?.cards)).toEqual(["acme/service#7"])
    expect(sevens(views.plans.get(both)?.items)).toEqual(["acme/service#7"])
    // Both's sprint lists its issue under the new name, which it counts once.
    expect(keysOf(8, views.plans.get(both)?.items)).toEqual(["acme/service#8"])
    expect(counted(both, sprints.both)).toBe(1)
  })

  it("leaves a board and plan that read only the old name, and still counts it in its sprint", async () => {
    const { client, sprints, readService, counted } = await setUp()
    expect(sevens(client.views().plans.get("default")?.items)).toEqual(["acme/api#7"])
    expect(counted("default", sprints.own)).toBe(1)

    await readService()

    const views = client.views()
    expect(sevens(views.boards.get("default")?.cards)).toEqual([])
    expect(sevens(views.plans.get("default")?.items)).toEqual([])
    expect(counted("default", sprints.own)).toBe(1)
  })
})

describe("an issue whose newest read lists it under a name another repository took since", () => {
  it("shows under no name, not the one its repository had before", async () => {
    const { forgejo, client, service, sprints, readService, counted, legacyTakes } = await setUp()
    await readService()
    // api, renamed service, takes the name core, and the first service takes back its own name.
    forgejo.renameRepo("acme", "service", "core")
    legacyTakes("service")

    await client.readBoard(service)

    const views = client.views()
    // The default board's read, older than the Service plan's, lists api's issue as api#7.
    expect(sevens(views.boards.get("default")?.cards)).toEqual([])
    expect(sevens(views.plans.get("default")?.items)).toEqual([])
    const shown = views.boards.get(service)?.cards.filter((card) => card.number === 7)
    expect(shown?.map((card) => [card.key, card.repoId])).toEqual([["acme/service#7", SERVICE]])
    // The default board's sprint still holds api's issue, which its plan lists no more.
    expect(counted("default", sprints.own)).toBe(1)
  })

  it("still counts in its sprint an issue another repository's issue without a plan took the key of", async () => {
    const { client, sprints, counted, legacyTakes } = await setUp()
    expect(counted("default", sprints.own)).toBe(1)
    // The first service takes the name api gave up, with an issue #7 of its own.
    legacyTakes("api")

    await client.readBoard("default")

    const shown = client
      .views()
      .plans.get("default")
      ?.items.filter((item) => item.number === 7)
    expect(shown?.map((item) => [item.key, item.repoId, item.plan])).toEqual([
      ["acme/api#7", SERVICE, null],
    ])
    expect(counted("default", sprints.own)).toBe(1)
  })

  it("shows under no name once another repository took it, though that one took another since", async () => {
    const { forgejo, client, both, service, sprints, counted, legacyTakes } = await setUp(false)
    // api takes another name, and the first service takes the name api, with an issue #7 of its
    // own, which Both's read lists; then that one takes the name service back, which Service's
    // read lists.
    forgejo.renameRepo("acme", "api", "core")
    forgejo.renameRepo("acme", "service", "legacy")
    legacyTakes("api")
    await client.readBoard(both)
    forgejo.renameRepo("acme", "api", "service")
    await client.readBoard(service)

    const views = client.views()
    // The default board's read, older than Both's, lists api's issue as api#7, which Both's read
    // gives the other repository's issue.
    for (const view of [...views.boards.values(), ...views.plans.values()]) {
      const cards = "cards" in view ? view.cards : view.items
      expect(sevens(cards)).not.toContain("acme/api#7")
    }
    const shown = views.boards.get(service)?.cards.filter((card) => card.number === 7)
    expect(shown?.map((card) => [card.key, card.repoId])).toEqual([["acme/service#7", SERVICE]])
    // The default board's sprint still holds api's issue, which its plan lists no more.
    expect(counted("default", sprints.own)).toBe(1)
  })
})

describe("two reads of boards on either side of a rename of the issue's repository", () => {
  it.each([
    ["with another title", "Renamed with its repository"],
    ["with the same title", undefined],
  ])("overlap, though neither board reads the other's name, %s", async (_, title) => {
    const { forgejo, call, cookie, service, renameApi } = await setUp(false)
    const answered = { default: deferred(), service: deferred() }
    const release = deferred()
    let holding = true
    const client = orgClient(async (path, init) => {
      const held = holding && path === "/api/board?org=acme&board=default"
      if (held) holding = false
      const response = await call(path, init)
      if (held) answered.default.resolve()
      if (held) await release.promise
      if (path === `/api/board?org=acme&board=${service}`) answered.service.resolve()
      return response
    }, cookie)
    const defaultBoard = { kind: "board", board: "default" } as const
    const serviceBoard = { kind: "board", board: service } as const
    // The default board's read lists api#7, and its answer waits on its way back.
    const defaultOpened = client.open(defaultBoard)
    await answered.default.promise
    // Then api takes the name service, and the Service board's read lists api#7 under it.
    renameApi()
    if (title !== undefined) Object.assign(forgejo.issue("acme", "service", 7) ?? {}, { title })
    const serviceOpened = client.open(serviceBoard)
    await answered.service.promise
    release.resolve()
    await Promise.all([defaultOpened, serviceOpened])
    await client.land(serviceBoard)
    await client.land(defaultBoard)

    // Either may have reached the worker last: the page reads both again, one after the other.
    expect(client.reading()).toEqual([defaultBoard])
    await client.land(defaultBoard)
    expect(client.reading()).toEqual([serviceBoard])
    await client.landAll()
    expect(client.reading()).toEqual([])
    client.close(defaultBoard)
    client.close(serviceBoard)
  })
})

describe("two reads on either side of a rename, another repository taking the newer name since", () => {
  it("overlap, though the newest read of that name lists the other repository's issue", async () => {
    const { forgejo, call, cookie, service, renameApi, legacyTakes } = await setUp(false)
    const answered = deferred()
    const release = deferred()
    let holding = true
    const client = orgClient(async (path, init) => {
      const held = holding && path === "/api/board?org=acme&board=default"
      if (held) holding = false
      const response = await call(path, init)
      if (held) answered.resolve()
      if (held) await release.promise
      return response
    }, cookie)
    // The default board's read lists api#7, and its answer waits on its way back.
    const first = client.readBoard("default")
    await answered.promise
    // Then api takes the name service, and the Service board's read lists api#7 under it.
    renameApi()
    await client.readBoard(service)
    // Then api takes another name, and the first service takes its name back, with an issue #7 of
    // its own, which Service's plan, read after the Service board's answer came, lists.
    forgejo.renameRepo("acme", "service", "core")
    legacyTakes("service")
    await client.readPlan(service)
    release.resolve()
    await first

    // Either of the first two may have reached the worker last. Service's plan, read after the
    // Service board's answer came, lists another repository's issue under service#7, so the views
    // take the default board's listing of api#7, whose answer came after, and the Service board's
    // differs from it.
    expect(overlappingReads(orgReads(client.queryClient, "acme"))).toContainEqual({
      key: "acme/api#7",
      other: { kind: "board", board: service },
      newest: { kind: "board", board: "default" },
    })
  })
})

describe("newestListings", () => {
  const listing = (key: string, repoId: number, readAt: number) => ({
    data: { key, repo: key.slice("acme/".length, key.indexOf("#")), repoId, number: 7 },
    readAt,
  })
  type Listing = ReturnType<typeof listing>
  /** `listings` resolved by which repository each names under a name when its read was sent. */
  const resolved = (listings: ReadonlyArray<Listing>) =>
    newestListings(
      listings,
      listings.reduce<NameOwners>(
        (owners, { data, readAt }) => withNameClaims(owners, [data], readAt),
        NO_NAME_CLAIMS,
      ),
      new Map(),
    )
  // api's #7 under its first name, then under service, the name api took; then the first service's
  // #7, once it took its name back from api, renamed again.
  const first = listing("acme/api#7", API, 1)
  const renamed = listing("acme/service#7", API, 2)
  const replaced = listing("acme/service#7", SERVICE, 3)

  it.each([
    ["in the order they were sent", [first, renamed, replaced]],
    ["in another order", [replaced, first, renamed]],
  ])("keeps an issue under no key a newer listing of another took, %s", (_, listings) => {
    expect(resolved(listings).shown).toEqual(new Map([["acme/service#7", replaced]]))
  })

  it("keeps an issue under the key of its newest listing", () => {
    expect(resolved([renamed, first]).shown).toEqual(new Map([["acme/service#7", renamed]]))
  })

  it("keeps an issue under no older name once no listing has the newer one its repository took", () => {
    // The listing under service, which the newer listing of the other repository replaced, claimed
    // service for api once.
    const owners = [first, renamed, replaced].reduce<NameOwners>(
      (claimed, { data, readAt }) => withNameClaims(claimed, [data], readAt),
      NO_NAME_CLAIMS,
    )

    expect(newestListings([first, replaced], owners, new Map()).shown).toEqual(
      new Map([["acme/service#7", replaced]]),
    )
  })

  // api's #7 under its name; then the first service's #7 under api, the name it took once api
  // gave it up; then that one's #7 under service, its own name again.
  const taken = listing("acme/api#7", SERVICE, 2)
  const back = listing("acme/service#7", SERVICE, 3)

  it.each([
    ["in the order they were sent", [first, taken, back]],
    ["in another order", [back, taken, first]],
  ])(
    "keeps an issue under no key a newer listing of another took, though that one has another key since, %s",
    (_, listings) => {
      expect(resolved(listings).shown).toEqual(new Map([["acme/service#7", back]]))
    },
  )
})

describe("withNameClaims", () => {
  const owners = withNameClaims(
    NO_NAME_CLAIMS,
    [
      { repo: "api", repoId: API },
      { repo: "service", repoId: SERVICE },
    ],
    1,
  )
  const shown = (claims: NameOwners) =>
    newestListings(
      [
        { data: { key: "acme/api#7", repo: "api", repoId: API, number: 7 }, readAt: 1 },
        { data: { key: "acme/service#8", repo: "service", repoId: SERVICE, number: 8 }, readAt: 1 },
      ],
      claims,
      new Map(),
    ).shown.keys()

  it.each([
    [
      "two repositories under one name",
      [
        { repo: "api", repoId: SERVICE },
        { repo: "api", repoId: API },
      ],
    ],
    [
      "one repository under two names",
      [
        { repo: "service", repoId: API },
        { repo: "api", repoId: API },
      ],
    ],
  ])("claims nothing of what one answer names as %s", (_, named) => {
    const claimed = withNameClaims(owners, named, 2)

    expect(claimed.byName).toBe(owners.byName)
    expect(claimed.byRepo).toBe(owners.byRepo)
    expect([...shown(claimed)]).toEqual(["acme/api#7", "acme/service#8"])
  })

  describe("of a name one answer names under two repositories", () => {
    const contested = withNameClaims(
      owners,
      [
        { repo: "api", repoId: SERVICE },
        { repo: "api", repoId: API },
      ],
      2,
    )
    const linked = (claims: NameOwners) => ownerIds("ACME", claims, "acme/API")

    it("gives a link the name of none of them, while the views keep it", () => {
      expect(linked(contested)).toEqual([API, SERVICE])
      expect([...shown(contested)]).toEqual(["acme/api#7", "acme/service#8"])
    })

    it("keeps the name from links until a newer claim of it, not an older one", () => {
      const older = withNameClaims(contested, [{ repo: "api", repoId: API }], 1)
      const newer = withNameClaims(contested, [{ repo: "api", repoId: API }], 3)

      expect(linked(older)).toEqual([API, SERVICE])
      expect(linked(newer)).toEqual([API])
      expect(linked(withNameClaims(newer, [{ repo: "api", repoId: SERVICE }], 4))).toEqual([
        SERVICE,
      ])
    })

    it("contests no name a newer claim gave since", () => {
      const claimed = withNameClaims(owners, [{ repo: "api", repoId: SERVICE }], 3)

      expect(
        withNameClaims(
          claimed,
          [
            { repo: "api", repoId: SERVICE },
            { repo: "api", repoId: API },
          ],
          2,
        ),
      ).toBe(claimed)
      expect(linked(claimed)).toEqual([SERVICE])
    })
  })

  describe("of a repository one answer names under two names", () => {
    // service had its own name, then api's once api took another, as the answer read it.
    const contested = withNameClaims(
      owners,
      [
        { repo: "service", repoId: SERVICE },
        { repo: "api", repoId: SERVICE },
      ],
      2,
    )
    const linked = (claims: NameOwners, name: string) => ownerIds("acme", claims, `acme/${name}`)

    it("gives a link either name of that repository alone, while the views keep both", () => {
      expect(linked(contested, "api")).toEqual([SERVICE])
      expect(linked(contested, "service")).toEqual([SERVICE])
      expect(contested.byName).toBe(owners.byName)
      expect(contested.byRepo).toBe(owners.byRepo)
      expect([...shown(contested)]).toEqual(["acme/api#7", "acme/service#8"])
    })

    it("keeps each name so until a newer claim of it, not an older one", () => {
      const older = withNameClaims(contested, [{ repo: "api", repoId: API }], 1)
      const newer = withNameClaims(contested, [{ repo: "api", repoId: API }], 3)

      expect(linked(older, "api")).toEqual([SERVICE])
      expect(linked(newer, "api")).toEqual([API])
      expect(linked(newer, "service")).toEqual([SERVICE])
    })

    it("contests no name a newer claim gave since", () => {
      const claimed = withNameClaims(owners, [{ repo: "api", repoId: API }], 3)

      const late = withNameClaims(
        claimed,
        [
          { repo: "service", repoId: SERVICE },
          { repo: "api", repoId: SERVICE },
        ],
        2,
      )

      expect(linked(late, "api")).toEqual([API])
    })
  })

  it("takes every name from a repository an answer names in another organization, and gives none", () => {
    const left = withNameClaims(owners, [{ repo: null, repoId: API }], 2)

    expect([...shown(left)]).toEqual(["acme/service#8"])
    expect(left.byName).toBe(owners.byName)
    // An older claim of its name gives the name back to it no more; a newer one does.
    expect([...shown(withNameClaims(left, [{ repo: "api", repoId: API }], 1))]).toEqual([
      "acme/service#8",
    ])
    expect([...shown(withNameClaims(left, [{ repo: "api", repoId: API }], 3))]).toEqual([
      "acme/api#7",
      "acme/service#8",
    ])
  })

  it("claims nothing of a repository one answer names in the organization and outside it", () => {
    const claimed = withNameClaims(
      owners,
      [
        { repo: "api", repoId: API },
        { repo: null, repoId: API },
      ],
      2,
    )

    expect(claimed.byName).toBe(owners.byName)
    expect(claimed.byRepo).toBe(owners.byRepo)
    // It had the name api as the server read it, which no other repository's link goes by.
    expect(ownerIds("acme", claimed, "acme/api")).toEqual([API])
  })

  it("still claims what the same answer names of another repository alone", () => {
    const claimed = withNameClaims(
      owners,
      [
        { repo: "api", repoId: SERVICE },
        { repo: "api", repoId: API },
        { repo: "service", repoId: DOCS },
      ],
      2,
    )

    expect([...shown(claimed)]).toEqual(["acme/api#7"])
  })
})
