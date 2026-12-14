import { env } from "cloudflare:workers"
import { beforeEach, describe, expect, it } from "vitest"
import { createFakeClock } from "./fake-clock.ts"
import {
  createFakeForgejo,
  type FakeForgejoFixtures,
  type FakeIssue,
  type FakeOrg,
  type FakeTimelineEvent,
  FORGEJO_URL,
} from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo, grace, outsider, testRepoId } from "./fixtures.ts"
import { signIn, tabulo } from "./harness.ts"

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions"),
    env.DB.prepare("DELETE FROM oauth_states"),
  ])
})

type PullState = "open" | "draft" | "merged" | "closed"
type Action = NonNullable<Extract<FakeTimelineEvent, { from: unknown }>["action"]>

const pull = (
  repo: string,
  number: number,
  state: PullState,
  owner = "acme",
  base = FORGEJO_URL,
): FakeIssue => {
  const html_url = `${base}/${owner}/${repo}/pulls/${number}`
  const ended = state === "merged" || state === "closed"
  return boardIssue(repo, number, {
    title: `Pull ${number} in ${repo}`,
    html_url,
    state: ended ? "closed" : "open",
    closed_at: ended ? "2026-11-05T10:00:00Z" : null,
    pull_request: {
      merged: state === "merged",
      merged_at: state === "merged" ? "2026-11-05T10:00:00Z" : null,
      draft: state === "draft",
      html_url,
    },
    repository: { id: testRepoId(repo), name: repo, owner, full_name: `${owner}/${repo}` },
  })
}

/** The event Forgejo records when `from`'s title or description references the issue. */
const reference = (from: FakeIssue, action?: Action): FakeTimelineEvent => ({
  type: from.pull_request === null ? "issue_ref" : "pull_ref",
  from: { owner: from.repository.owner, repo: from.repository.name, number: from.number },
  ...(action === undefined ? {} : { action }),
})

const LABELLED: FakeTimelineEvent = { type: "label" }

/** acme/api#1, whose timeline holds `timeline`, beside the issues and pull requests it names. */
const cardOrgs = (
  timeline: ReadonlyArray<FakeTimelineEvent>,
  api: Array<FakeIssue>,
  more: { web?: Array<FakeIssue>; hidden?: Array<FakeIssue>; sdk?: Array<FakeIssue> } = {},
): Array<FakeOrg> => [
  acme([
    boardRepo("api", {
      id: testRepoId("api"),
      issues: [boardIssue("api", 1, { timeline }), ...api],
    }),
    boardRepo("web", { id: testRepoId("web"), issues: more.web ?? [] }),
    boardRepo("hidden", {
      id: testRepoId("hidden"),
      issues: more.hidden ?? [],
      hiddenFrom: ["ada", "linus"],
    }),
  ]),
  {
    name: "partners",
    full_name: "Partners",
    avatar_url: "https://forgejo.example/avatars/partners",
    members: ["grace"],
    labels: [],
    repos: [boardRepo("sdk", { id: testRepoId("sdk"), private: false, issues: more.sdk ?? [] })],
  },
]

const PULLS = `/api/board/issue-pulls?org=acme&repo=api&repoId=${testRepoId("api")}&number=1`

const session = async (overrides: Partial<FakeForgejoFixtures>) => {
  const forgejo = createFakeForgejo({ otherUsers: [grace, outsider], ...overrides })
  const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
  const cookie = await signIn(call, forgejo)
  return { forgejo, call, cookie }
}

const pullsOf = async (orgs: Array<FakeOrg>, overrides: Partial<FakeForgejoFixtures> = {}) => {
  const { forgejo, call, cookie } = await session({ orgs, ...overrides })
  const response = await call(PULLS, { headers: { cookie } })
  expect(response.status, "the pull requests request succeeds").toBe(200)
  const body = (await response.json()) as {
    key: string
    pullRequests: Array<{ key: string; state: PullState; reference: string; url: string }>
    complete: boolean
  }
  return { body, forgejo }
}

const summary = (body: Awaited<ReturnType<typeof pullsOf>>["body"]) =>
  body.pullRequests.map(({ key, state, reference }) => `${key} ${state} ${reference}`)

describe("GET /api/board/issue-pulls", () => {
  it("answers each pull request with its state, open first, then draft, merged, and closed, to anyone who can read the issue", async () => {
    const closed = pull("api", 23, "closed")
    const merged = pull("api", 22, "merged")
    const sdk = pull("sdk", 3, "open", "partners")
    const web = pull("web", 5, "open")
    const draft = pull("api", 21, "draft")
    const openLater = pull("api", 20, "open")
    const openEarlier = pull("api", 9, "open")
    const orgs = cardOrgs(
      [
        reference(closed),
        reference(merged, "closes"),
        reference(sdk),
        reference(web, "closes"),
        reference(draft),
        reference(openLater, "closes"),
        reference(openEarlier),
      ],
      [closed, merged, draft, openLater, openEarlier],
      { web: [web], sdk: [sdk] },
    )
    const { forgejo, call, cookie } = await session({ orgs })
    const outsiderCookie = await signIn(call, forgejo, "linus")

    const member = await call(PULLS, { headers: { cookie } })
    const nonMember = await call(PULLS.replace("acme", "ACME"), {
      headers: { cookie: outsiderCookie },
    })

    const entry = (owner: string, repo: string, number: number, state: PullState) => ({
      key: `${owner}/${repo}#${number}`,
      repo: `${owner}/${repo}`,
      repoId: testRepoId(repo),
      number,
      title: `Pull ${number} in ${repo}`,
      url: `https://forgejo.example/${owner}/${repo}/pulls/${number}`,
      state,
    })
    const expected = {
      key: "acme/api#1",
      pullRequests: [
        { ...entry("acme", "api", 9, "open"), reference: "mentions" },
        { ...entry("acme", "api", 20, "open"), reference: "closes" },
        { ...entry("acme", "web", 5, "open"), reference: "closes" },
        { ...entry("partners", "sdk", 3, "open"), reference: "mentions" },
        { ...entry("acme", "api", 21, "draft"), reference: "mentions" },
        { ...entry("acme", "api", 22, "merged"), reference: "closes" },
        { ...entry("acme", "api", 23, "closed"), reference: "mentions" },
      ],
      complete: true,
    }
    expect([member.status, nonMember.status], "members and others may ask").toEqual([200, 200])
    expect(await member.json()).toEqual(expected)
    expect(await nonMember.json(), "a non-member sees the same pull requests").toEqual(expected)
  })

  it("marks a pull request that uses a closing keyword in any of its references", async () => {
    const mentions = pull("api", 20, "open")
    const reopens = pull("api", 21, "open")
    const closesLater = pull("api", 22, "open")
    const closesFirst = pull("api", 23, "open")
    const { body } = await pullsOf(
      cardOrgs(
        [
          reference(mentions),
          reference(reopens, "reopens"),
          reference(closesLater),
          reference(closesLater, "closes"),
          reference(closesFirst, "closes"),
          reference(closesFirst),
        ],
        [mentions, reopens, closesLater, closesFirst],
      ),
    )

    expect(summary(body)).toEqual([
      "acme/api#20 open mentions",
      "acme/api#21 open mentions",
      "acme/api#22 open closes",
      "acme/api#23 open closes",
    ])
  })

  it("leaves out references that a later edit removed", async () => {
    const removed = pull("api", 20, "open")
    const closesAgain = pull("api", 21, "open")
    const nowMentions = pull("api", 22, "open")
    const { body } = await pullsOf(
      cardOrgs(
        [
          reference(removed, "neutered"),
          reference(closesAgain, "neutered"),
          reference(closesAgain, "closes"),
          reference(nowMentions, "neutered"),
          reference(nowMentions),
        ],
        [removed, closesAgain, nowMentions],
      ),
    )

    expect(summary(body), "a removed closing keyword does not count").toEqual([
      "acme/api#21 open closes",
      "acme/api#22 open mentions",
    ])
  })

  it("leaves out issues, comments, and pull requests the user cannot read", async () => {
    const listed = pull("api", 20, "open")
    const issue = boardIssue("api", 30)
    const commentedOn = pull("api", 28, "open")
    const unreadable = pull("hidden", 9, "open")
    const { body } = await pullsOf(
      cardOrgs(
        [
          reference(issue, "closes"),
          { type: "pull_ref", from: { owner: "acme", repo: "api", number: 30 } },
          { type: "comment_ref", from: { owner: "acme", repo: "api", number: 28 } },
          reference(unreadable, "closes"),
          reference(listed),
        ],
        [listed, issue, commentedOn],
        { hidden: [unreadable] },
      ),
    )

    expect(summary(body)).toEqual(["acme/api#20 open mentions"])
  })

  it("answers an empty list when the issue's timeline has no events", async () => {
    const { body, forgejo } = await pullsOf(cardOrgs([], []))

    expect(body).toEqual({ key: "acme/api#1", pullRequests: [], complete: true })
    expect(
      forgejo.requests.filter(({ path }) => path === "/api/v1/repos/acme/api/issues/1/timeline"),
      "the first page is Forgejo's null, which ends the timeline",
    ).toHaveLength(1)
  })

  it("stops at 20 timeline pages and says Forgejo may list more", async () => {
    const early = pull("api", 20, "open")
    const late = pull("api", 21, "open")
    const { body, forgejo } = await pullsOf(
      cardOrgs(
        [reference(early), ...Array.from({ length: 48 }, () => LABELLED), reference(late)],
        [early, late],
      ),
      { maxPageSize: 2 },
    )

    expect(
      forgejo.requests.filter(({ path }) => path === "/api/v1/repos/acme/api/issues/1/timeline"),
    ).toHaveLength(20)
    expect(summary(body), "the pages read still count").toEqual(["acme/api#20 open mentions"])
    expect(body.complete).toBe(false)
  })

  it("reads past a timeline page that Forgejo shortened by dropping an unreadable reference", async () => {
    const unreadable = pull("hidden", 42, "open")
    const late = pull("api", 2, "open")
    const { body, forgejo } = await pullsOf(
      cardOrgs(
        [LABELLED, LABELLED, LABELLED, reference(unreadable), reference(late, "closes")],
        [late],
        { hidden: [unreadable] },
      ),
      { maxPageSize: 2 },
    )

    expect(summary(body)).toEqual(["acme/api#2 open closes"])
    expect(body.complete).toBe(true)
    expect(
      forgejo.requests.filter(({ path }) => path === "/api/v1/repos/acme/api/issues/1/timeline"),
      "pages 1 to 3, where page 2 is short, and the empty page 4",
    ).toHaveLength(4)
  })

  for (const hidden of [false, true]) {
    it(`lists apart two pull requests of one name and number from two repositories${hidden ? ", without one whose repository the member can no longer read" : ""}`, async () => {
      // web is renamed site, and next takes its name, between the timeline's first and second page;
      // both pages reference web#9. site may then be hidden from the member.
      const first = pull("web", 9, "merged")
      const taken = pull("next", 9, "open")
      const orgs = cardOrgs(
        [
          reference(first, "closes"),
          ...Array.from({ length: 49 }, () => LABELLED),
          reference(first),
        ],
        [],
        { web: [first] },
      )
      orgs[0]?.repos.push(boardRepo("next", { id: testRepoId("next"), issues: [taken] }))
      let pages = 0
      const { forgejo, call, cookie } = await session({
        orgs,
        intercept: (method, path) => {
          if (method === "GET" && path === "/api/v1/repos/acme/api/issues/1/timeline") {
            pages += 1
            if (pages === 2) {
              forgejo.renameRepo("acme", "web", "site")
              forgejo.renameRepo("acme", "next", "web")
              if (hidden) forgejo.repo("acme", "site").hiddenFrom = ["ada"]
            }
          }
          return undefined
        },
      })

      const response = await call(PULLS, { headers: { cookie } })

      expect(response.status).toBe(200)
      const body = (await response.json()) as {
        complete: boolean
        pullRequests: Array<{
          key: string
          repoId: number
          url: string
          state: PullState
          reference: string
        }>
      }
      // Each under its repository's name now, which leads to that repository's own pull request.
      expect(
        body.pullRequests.map(({ key, repoId, url, state, reference }) => [
          key,
          repoId,
          url,
          state,
          reference,
        ]),
      ).toEqual([
        [
          "acme/web#9",
          testRepoId("next"),
          "https://forgejo.example/acme/web/pulls/9",
          "open",
          "mentions",
        ],
        ...(hidden
          ? []
          : [
              [
                "acme/site#9",
                testRepoId("web"),
                "https://forgejo.example/acme/site/pulls/9",
                "merged",
                "closes",
              ],
            ]),
      ])
      expect(body.complete).toBe(!hidden)
    })
  }

  for (const base of [FORGEJO_URL, `${FORGEJO_URL}/acme/web`]) {
    it(`names each pull request as its repository is named now, though a closing reference named it first under another name${base === FORGEJO_URL ? "" : ", where Forgejo is served under a path that holds the name"}`, async () => {
      // Page one references web#9 and closes next#9. web is renamed site, and next takes its name,
      // before page two, which references web#9 again: next's now.
      const first = pull("web", 9, "merged", "acme", base)
      const taken = pull("next", 9, "open", "acme", base)
      const orgs = cardOrgs(
        [
          reference(first),
          reference(taken, "closes"),
          ...Array.from({ length: 48 }, () => LABELLED),
          reference(first),
        ],
        [],
        { web: [first] },
      )
      orgs[0]?.repos.push(boardRepo("next", { id: testRepoId("next"), issues: [taken] }))
      let pages = 0
      const { forgejo, call, cookie } = await session({
        orgs,
        intercept: (method, path) => {
          if (method === "GET" && path === "/api/v1/repos/acme/api/issues/1/timeline") {
            pages += 1
            if (pages === 2) {
              forgejo.renameRepo("acme", "web", "site")
              forgejo.renameRepo("acme", "next", "web")
            }
          }
          return undefined
        },
      })

      const response = await call(PULLS, { headers: { cookie } })

      expect(response.status).toBe(200)
      const body = (await response.json()) as {
        complete: boolean
        pullRequests: Array<{ key: string; repoId: number; url: string; reference: string }>
      }
      expect(
        body.pullRequests.map(({ key, repoId, url, reference }) => [key, repoId, url, reference]),
      ).toEqual([
        ["acme/web#9", testRepoId("next"), `${base}/acme/web/pulls/9`, "closes"],
        ["acme/site#9", testRepoId("web"), `${base}/acme/site/pulls/9`, "mentions"],
      ])
      expect(body.complete).toBe(true)
    })
  }

  /**
   * The pull requests of acme/api#1 whose timeline references `first` on its first page and holds
   * `last` on its second, with `renames` made between the two pages.
   */
  const pullsAcrossRenames = async (
    first: ReadonlyArray<FakeIssue>,
    last: FakeTimelineEvent,
    repos: ReadonlyArray<readonly [string, ReadonlyArray<FakeIssue>]>,
    renames: ReadonlyArray<readonly [string, string]>,
  ) => {
    const orgs = cardOrgs(
      [
        ...first.map((each) => reference(each)),
        ...Array.from({ length: 50 - first.length }, () => LABELLED),
        last,
      ],
      [],
    )
    for (const [name, issues] of repos) {
      const repo = orgs[0]?.repos.find((each) => each.name === name)
      if (repo !== undefined) repo.issues.push(...issues)
      else orgs[0]?.repos.push(boardRepo(name, { id: testRepoId(name), issues: [...issues] }))
    }
    let pages = 0
    const { forgejo, call, cookie } = await session({
      orgs,
      intercept: (method, path) => {
        if (method === "GET" && path === "/api/v1/repos/acme/api/issues/1/timeline") {
          pages += 1
          if (pages === 2) for (const [from, to] of renames) forgejo.renameRepo("acme", from, to)
        }
        return undefined
      },
    })
    const response = await call(PULLS, { headers: { cookie } })
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      complete: boolean
      pullRequests: Array<{ key: string; repoId: number; url: string }>
    }
    return { body, forgejo }
  }

  it("reads by id a repository whose name another took meanwhile, once a read by id names that one so", async () => {
    // Page one references web#9 and site#9. site is renamed legacy, web takes site's name, and next
    // takes web's, before page two references web#9: next's now.
    const web = pull("web", 9, "merged")
    const site = pull("site", 9, "closed")
    const next = pull("next", 9, "open")
    const { body, forgejo } = await pullsAcrossRenames(
      [web, site],
      reference(web),
      [
        ["web", [web]],
        ["site", [site]],
        ["next", [next]],
      ],
      [
        ["site", "legacy"],
        ["web", "site"],
        ["next", "web"],
      ],
    )

    expect(body.pullRequests.map(({ key, repoId, url }) => [key, repoId, url])).toEqual([
      ["acme/web#9", testRepoId("next"), `${FORGEJO_URL}/acme/web/pulls/9`],
      ["acme/site#9", testRepoId("web"), `${FORGEJO_URL}/acme/site/pulls/9`],
      ["acme/legacy#9", testRepoId("site"), `${FORGEJO_URL}/acme/legacy/pulls/9`],
    ])
    expect(body.complete).toBe(true)
    expect(
      forgejo.requests.filter(({ path }) => path.startsWith("/api/v1/repositories/")),
    ).toHaveLength(3)
  })

  it("leaves out a pull request whose link has another shape, though its repository kept its name", async () => {
    // web is renamed site, and next takes its name, between the pages; next's pull request links
    // elsewhere than to its pull request page.
    const web = pull("web", 9, "merged")
    const next = { ...pull("next", 9, "open"), html_url: `${FORGEJO_URL}/acme/next/issues/9` }
    const { body } = await pullsAcrossRenames(
      [web],
      reference(web),
      [
        ["web", [web]],
        ["next", [next]],
      ],
      [
        ["web", "site"],
        ["next", "web"],
      ],
    )

    expect(body.pullRequests.map(({ key, repoId }) => [key, repoId])).toEqual([
      ["acme/site#9", testRepoId("web")],
    ])
    expect(body.complete).toBe(false)
  })

  it("names a repository's pull requests as it is named now, though the timeline referenced them under two names", async () => {
    // Page one references web#9. web is renamed site, and next takes its name, before page two
    // references site#10: web's.
    const web = pull("web", 9, "merged")
    const tenth = pull("web", 10, "open")
    const { body } = await pullsAcrossRenames(
      [web],
      { type: "pull_ref", from: { owner: "acme", repo: "site", number: 10 } },
      [
        ["web", [web, tenth]],
        ["next", [pull("next", 9, "open")]],
      ],
      [
        ["web", "site"],
        ["next", "web"],
      ],
    )

    expect(body.pullRequests.map(({ key, repoId, url }) => [key, repoId, url])).toEqual([
      ["acme/site#10", testRepoId("web"), `${FORGEJO_URL}/acme/site/pulls/10`],
      ["acme/site#9", testRepoId("web"), `${FORGEJO_URL}/acme/site/pulls/9`],
    ])
    expect(body.complete).toBe(true)
  })

  it("names a repository whose name another took meanwhile, though the pull request of the one it took the name of links elsewhere", async () => {
    // Page one references web#9, which links elsewhere than to its pull request page, and site#9.
    // site is renamed legacy, web takes site's name, and next takes web's, before page two
    // references web#9: next's now.
    const web = { ...pull("web", 9, "merged"), html_url: `${FORGEJO_URL}/acme/web/issues/9` }
    const site = pull("site", 9, "closed")
    const next = pull("next", 9, "open")
    const { body } = await pullsAcrossRenames(
      [web, site],
      reference(web),
      [
        ["web", [web]],
        ["site", [site]],
        ["next", [next]],
      ],
      [
        ["site", "legacy"],
        ["web", "site"],
        ["next", "web"],
      ],
    )

    expect(body.pullRequests.map(({ key, repoId }) => [key, repoId])).toEqual([
      ["acme/web#9", testRepoId("next")],
      ["acme/legacy#9", testRepoId("site")],
    ])
    expect(body.complete).toBe(false)
  })

  for (const link of [
    `${FORGEJO_URL}/acme/web/pulls/10`,
    `${FORGEJO_URL}/acme/api/pulls/3?next=/acme/web/pulls/9`,
    `${FORGEJO_URL}/acme/web/pulls/9?`,
    `${FORGEJO_URL}/acme/web/pulls/9#`,
    "custom:prefix/acme/web/pulls/9",
    "javascript:/acme/web/pulls/9",
  ]) {
    it(`leaves out a pull request whose link leads to another, as ${link}, and reads only the repositories besides the issue's own`, async () => {
      const elsewhere = { ...pull("web", 9, "open"), html_url: link }
      const own = pull("api", 2, "open")
      const { body, forgejo } = await pullsOf(
        cardOrgs([reference(elsewhere), reference(own)], [own], { web: [elsewhere] }),
      )

      expect(summary(body)).toEqual(["acme/api#2 open mentions"])
      expect(body.complete).toBe(false)
      expect(
        forgejo.requests.filter(({ path }) => path.startsWith("/api/v1/repositories/")),
      ).toEqual([expect.objectContaining({ path: `/api/v1/repositories/${testRepoId("web")}` })])
    })
  }

  for (const index of ["+9", "009"]) {
    it(`keeps a pull request whose link writes its number as ${index}, as Forgejo reads it, and links it by its number`, async () => {
      const spelled = {
        ...pull("web", 9, "open"),
        html_url: `${FORGEJO_URL}/acme/web/pulls/${index}`,
      }
      const own = pull("api", 2, "open")
      const { body } = await pullsOf(
        cardOrgs([reference(spelled), reference(own)], [own], { web: [spelled] }),
      )

      expect(summary(body)).toEqual(["acme/api#2 open mentions", "acme/web#9 open mentions"])
      expect(body.pullRequests.find(({ key }) => key === "acme/web#9")?.url).toBe(
        `${FORGEJO_URL}/acme/web/pulls/9`,
      )
      expect(body.complete).toBe(true)
    })
  }

  it("leaves out the pull requests of two repositories read under one name, though one links elsewhere", async () => {
    // Between Tabulo's read of api and its read of web, api is renamed old and web takes its name;
    // web's pull request links elsewhere than to its pull request page.
    const own = pull("api", 9, "open")
    const elsewhere = { ...pull("web", 9, "open"), html_url: `${FORGEJO_URL}/acme/web/issues/9` }
    let renamed = false
    const { forgejo, call, cookie } = await session({
      orgs: cardOrgs([reference(own), reference(elsewhere)], [own], { web: [elsewhere] }),
      intercept: (method, path) => {
        if (!renamed && method === "GET" && path.startsWith("/api/v1/repositories/")) {
          renamed = true
          forgejo.renameRepo("acme", "api", "old")
          forgejo.renameRepo("acme", "web", "api")
        }
        return undefined
      },
    })

    const response = await call(PULLS, { headers: { cookie } })

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ pullRequests: [], complete: false })
  })

  it("reads the pull requests again with a new token when Forgejo rejects the old one while reading a repository by id", async () => {
    const web = pull("web", 9, "open")
    let rejected = false
    const { forgejo, call, cookie } = await session({
      orgs: cardOrgs([reference(web)], [], { web: [web] }),
      intercept: (method, path) => {
        if (rejected || method !== "GET" || !path.startsWith("/api/v1/repositories/")) {
          return undefined
        }
        rejected = true
        return new Response(JSON.stringify({ message: "token expired" }), { status: 401 })
      },
    })

    const response = await call(PULLS, { headers: { cookie } })

    expect(response.status).toBe(200)
    const body = (await response.json()) as Awaited<ReturnType<typeof pullsOf>>["body"]
    expect(summary(body)).toEqual(["acme/web#9 open mentions"])
    expect(body.complete).toBe(true)
    expect(
      forgejo.requests.filter(({ path }) => path === "/login/oauth/access_token"),
      "the sign-in's grant and one refresh",
    ).toHaveLength(2)
  })

  it("reads repositories by id only as far as the 20 reads the timeline leaves, and says Forgejo may list more", async () => {
    // web is renamed site, and next takes its name, after the first of 19 timeline pages.
    const first = pull("web", 9, "merged")
    const taken = pull("next", 9, "open")
    const orgs = cardOrgs(
      [reference(first, "closes"), ...Array.from({ length: 34 }, () => LABELLED), reference(first)],
      [],
      { web: [first] },
    )
    orgs[0]?.repos.push(boardRepo("next", { id: testRepoId("next"), issues: [taken] }))
    let pages = 0
    const { forgejo, call, cookie } = await session({
      orgs,
      maxPageSize: 2,
      intercept: (method, path) => {
        if (method === "GET" && path === "/api/v1/repos/acme/api/issues/1/timeline") {
          pages += 1
          if (pages === 2) {
            forgejo.renameRepo("acme", "web", "site")
            forgejo.renameRepo("acme", "next", "web")
          }
        }
        return undefined
      },
    })

    const response = await call(PULLS, { headers: { cookie } })

    expect(response.status).toBe(200)
    const body = (await response.json()) as { complete: boolean; pullRequests: Array<unknown> }
    expect(pages, "18 full pages and the empty one").toBe(19)
    expect(
      forgejo.requests.filter(({ path }) => path.startsWith("/api/v1/repositories/")),
    ).toHaveLength(1)
    expect(body.pullRequests).toHaveLength(1)
    expect(body.complete).toBe(false)
  })

  it("refuses to answer the pull requests of a repository that took the name of the one the member saw", async () => {
    // Before the request, or while the server reads the timeline, api is renamed away and web,
    // whose #1 is another issue, takes its name.
    for (const swapAt of ["before", "timeline"] as const) {
      let swap: (() => void) | undefined
      const { forgejo, call, cookie } = await session({
        orgs: cardOrgs([], [], { web: [boardIssue("web", 1)] }),
        intercept: (method, path) => {
          if (method === "GET" && path === "/api/v1/repos/acme/api/issues/1/timeline") swap?.()
          return undefined
        },
      })
      swap = () => {
        forgejo.renameRepo("acme", "api", "legacy")
        forgejo.renameRepo("acme", "web", "api")
        swap = undefined
      }
      if (swapAt === "before") swap()

      const response = await call(PULLS, { headers: { cookie } })

      expect(swap, swapAt).toBeUndefined()
      expect(response.status, swapAt).toBe(409)
      expect(await response.json()).toMatchObject({ code: "issue_replaced" })
    }
  })

  it("refuses another repository's pull requests though the name comes back before the repository read", async () => {
    // A stale panel asks for api's #1 while web has api's name, and web gives it back after the
    // server read the timeline, before it reads the repository.
    let timelineRead = false
    let giveBack: (() => void) | undefined
    const { forgejo, call, cookie } = await session({
      orgs: cardOrgs([], [], { web: [boardIssue("web", 1)] }),
      intercept: (method, path) => {
        if (method !== "GET") return undefined
        if (path === "/api/v1/repos/acme/api/issues/1/timeline") timelineRead = true
        else if (timelineRead && path === "/api/v1/repos/acme/api") giveBack?.()
        return undefined
      },
    })
    forgejo.renameRepo("acme", "api", "legacy")
    forgejo.renameRepo("acme", "web", "api")
    giveBack = () => {
      forgejo.renameRepo("acme", "api", "web")
      forgejo.renameRepo("acme", "legacy", "api")
      giveBack = undefined
    }

    const response = await call(PULLS, { headers: { cookie } })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "issue_replaced" })
  })

  it("answers 409, not 404, when the repository that took the name has no such issue", async () => {
    const { forgejo, call, cookie } = await session({ orgs: cardOrgs([], []) })
    forgejo.renameRepo("acme", "api", "legacy")
    forgejo.renameRepo("acme", "web", "api")

    const response = await call(PULLS, { headers: { cookie } })

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "issue_replaced" })
  })

  it.each([
    ["no number", 400, `/api/board/issue-pulls?org=acme&repo=api&repoId=${testRepoId("api")}`],
    ["no repository id", 400, "/api/board/issue-pulls?org=acme&repo=api&number=1"],
    ["repository id zero", 400, "/api/board/issue-pulls?org=acme&repo=api&repoId=0&number=1"],
    [
      "number zero",
      400,
      `/api/board/issue-pulls?org=acme&repo=api&repoId=${testRepoId("api")}&number=0`,
    ],
    ["a path in the repository", 400, `/api/board/issue-pulls?org=acme&repo=..&repoId=1&number=1`],
    [
      "an issue Forgejo does not have",
      404,
      `/api/board/issue-pulls?org=acme&repo=api&repoId=${testRepoId("api")}&number=99`,
    ],
    [
      "an issue of a repository the user cannot read",
      404,
      `/api/board/issue-pulls?org=acme&repo=hidden&repoId=${testRepoId("hidden")}&number=1`,
    ],
  ])("answers %s with HTTP %i", async (_, status, path) => {
    const { call, cookie } = await session({
      orgs: cardOrgs([], [], { hidden: [boardIssue("hidden", 1)] }),
    })

    const response = await call(path, { headers: { cookie } })

    expect(response.status).toBe(status)
  })
})
