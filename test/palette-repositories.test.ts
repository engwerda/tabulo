import { QueryClient } from "@tanstack/react-query"
import { describe, expect, it } from "vitest"
import { heardRead, RequestFailed } from "../src/client/api.ts"
import { keepNameOwners } from "../src/client/board/board-sync.ts"
import { keepReplacedReads, panelIssue, panelQuery } from "../src/client/issue/panel-issue.ts"
import { type ForgejoPage, forgejoUrl } from "../src/client/issue/preview.ts"
import { repositoryLinks } from "../src/client/palette/repositories.ts"
import { type DashboardItem, type OrgRepo, OrgRepos, SearchResults } from "../src/shared/api.ts"

const FORGEJO = "https://forgejo.example"

const repo = (name: string, repoId: number, archived = false): OrgRepo => ({
  name,
  fullName: `acme/${name}`,
  repoId,
  private: true,
  archived,
})

const listing = [repo("api", 11), repo("web", 12), repo("old", 13, true)]

/** A session's cache, which every read names repositories into (`keepNameOwners`). */
const session = () => {
  const queryClient = new QueryClient()
  keepReplacedReads(queryClient)
  keepNameOwners(queryClient)
  return queryClient
}

/** Reads `repos` as acme's repository listing into `queryClient`, as the palette does. */
const readListing = async (queryClient: QueryClient, repos: ReadonlyArray<OrgRepo>) =>
  queryClient.setQueryData(
    ["org-repos", "acme"],
    await heardRead(queryClient, OrgRepos, async () => repos),
  )

/** The palette's `forgejoLink` in `queryClient`'s session. */
const linksIn = (queryClient: QueryClient) => (page: ForgejoPage) => forgejoUrl(queryClient, page)

/** The palette's `forgejoLink` once it read `repos` as the listing. */
const linksAmong = async (repos: ReadonlyArray<OrgRepo>) => {
  const queryClient = session()
  await readListing(queryClient, repos)
  return linksIn(queryClient)
}

describe("the palette's repository commands", () => {
  it("open no repository a listing read across its rename names under two names", async () => {
    // Round 110: api was renamed service between the listing's pages, and both commands opened
    // the repository 11, Recent and the keyboard under the name api, which another may have now.
    const acrossRename = [repo("api", 11), repo("service", 11), repo("web", 12)]

    const links = repositoryLinks(acrossRename, FORGEJO, await linksAmong(acrossRename))

    expect(links.map(({ id, repo }) => [id, repo.name])).toEqual([["repo:forgejo:12", "web"]])
  })

  it("open each repository the listing has that is not archived, by its name", async () => {
    const links = repositoryLinks(listing, FORGEJO, await linksAmong(listing))

    expect(links.map(({ repo, url }) => [repo.name, url])).toEqual([
      ["api", "https://forgejo.example/acme/api"],
      ["web", "https://forgejo.example/acme/web"],
    ])
  })

  it("are remembered by the repository's id, so Recent opens it under its new name and never the one that took its old name", async () => {
    const queryClient = session()
    await readListing(queryClient, listing)
    const before = repositoryLinks(listing, FORGEJO, linksIn(queryClient))
    // web was renamed frontend, and the repository 14 took its name.
    const now = [repo("api", 11), repo("frontend", 12), repo("web", 14)]
    await readListing(queryClient, now)
    const after = repositoryLinks(now, FORGEJO, linksIn(queryClient))

    const remembered = before.find(({ repo }) => repo.name === "web")?.id
    expect(after.find(({ id }) => id === remembered)?.url).toBe(
      "https://forgejo.example/acme/frontend",
    )
    expect(new Set(after.map(({ id }) => id)).size).toBe(after.length)
  })

  it("offer none for a repository whose name a search result shows another repository took", async () => {
    const queryClient = session()
    await readListing(queryClient, listing)
    // api was renamed since the listing was read, and a new repository took its name.
    const taker: DashboardItem = {
      kind: "issue",
      repo: "acme/api",
      repoId: 99,
      number: 1,
      title: "Fix the login",
      url: `${FORGEJO}/acme/api/issues/1`,
      state: "open",
      labels: [],
      author: "ada",
      updatedAt: "2026-11-01T00:00:00Z",
      comments: 0,
    }
    queryClient.setQueryData(
      ["search", "login"],
      await heardRead(queryClient, SearchResults, async () => ({ items: [taker] })),
    )

    const links = repositoryLinks(listing, FORGEJO, linksIn(queryClient))

    expect(links.map(({ repo }) => repo.name)).toEqual(["web"])
  })

  it("offer none for a repository once a panel's read of one of its issues answered that another took its name", async () => {
    const queryClient = session()
    await readListing(queryClient, listing)
    const web = panelIssue("acme/web", 12, 9, {
      kind: "issue",
      title: "Fix the login",
      url: `${FORGEJO}/acme/web/issues/9`,
      closed: false,
    })
    // web was renamed since the listing was read, and a new repository took its name, which the
    // palette lists nothing of.
    await queryClient
      .fetchQuery({
        ...panelQuery(queryClient, "issue-detail", web, () =>
          Promise.reject(
            new RequestFailed("acme/web#9 is now another issue", 409, "issue_replaced"),
          ),
        ),
        retry: false,
      })
      .catch(() => undefined)

    const links = repositoryLinks(listing, FORGEJO, linksIn(queryClient))

    expect(links.map(({ repo }) => repo.name)).toEqual(["api"])
  })
})
