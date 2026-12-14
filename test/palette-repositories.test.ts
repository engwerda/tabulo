import { QueryClient } from "@tanstack/react-query"
import { describe, expect, it } from "vitest"
import { RequestFailed } from "../src/client/api.ts"
import { keepReplacedReads, panelIssue, panelQuery } from "../src/client/issue/panel-issue.ts"
import { type ForgejoPage, forgejoUrl, takenAmong } from "../src/client/issue/preview.ts"
import { repositoryLinks } from "../src/client/palette/repositories.ts"
import type { OrgRepo } from "../src/shared/api.ts"

const FORGEJO = "https://forgejo.example"

const repo = (name: string, repoId: number, archived = false): OrgRepo => ({
  name,
  fullName: `acme/${name}`,
  repoId,
  private: true,
  archived,
})

const listing = [repo("api", 11), repo("web", 12), repo("old", 13, true)]

/** The palette's `forgejoLink` when it lists `listed`, by each repository's name and id. */
const linksAmong =
  (listed: ReadonlyArray<{ readonly repo: string; readonly repoId: number }>) =>
  (page: ForgejoPage) =>
    forgejoUrl(new QueryClient(), page, takenAmong(listed))

const ofListing = listing.map(({ fullName, repoId }) => ({ repo: fullName, repoId }))

describe("the palette's repository commands", () => {
  it("open no repository a listing read across its rename names under two names", () => {
    // Round 110: api was renamed service between the listing's pages, and both commands opened
    // the repository 11, Recent and the keyboard under the name api, which another may have now.
    const acrossRename = [repo("api", 11), repo("service", 11), repo("web", 12)]
    const listed = acrossRename.map(({ fullName, repoId }) => ({ repo: fullName, repoId }))

    const links = repositoryLinks(acrossRename, FORGEJO, linksAmong(listed))

    expect(links.map(({ id, repo }) => [id, repo.name])).toEqual([["repo:forgejo:12", "web"]])
  })

  it("open each repository the listing has that is not archived, by its name", () => {
    const links = repositoryLinks(listing, FORGEJO, linksAmong(ofListing))

    expect(links.map(({ repo, url }) => [repo.name, url])).toEqual([
      ["api", "https://forgejo.example/acme/api"],
      ["web", "https://forgejo.example/acme/web"],
    ])
  })

  it("are remembered by the repository's id, so Recent opens it under its new name and never the one that took its old name", () => {
    const before = repositoryLinks(listing, FORGEJO, linksAmong(ofListing))
    // web was renamed frontend, and the repository 14 took its name.
    const now = [repo("api", 11), repo("frontend", 12), repo("web", 14)]
    const after = repositoryLinks(
      now,
      FORGEJO,
      linksAmong(now.map(({ fullName, repoId }) => ({ repo: fullName, repoId }))),
    )

    const remembered = before.find(({ repo }) => repo.name === "web")?.id
    expect(after.find(({ id }) => id === remembered)?.url).toBe(
      "https://forgejo.example/acme/frontend",
    )
    expect(new Set(after.map(({ id }) => id)).size).toBe(after.length)
  })

  it("offer none for a repository whose name a search result shows another repository took", () => {
    // api was renamed since the listing was read, and a new repository took its name.
    const taken = [...ofListing, { repo: "acme/api", repoId: 99 }]

    const links = repositoryLinks(listing, FORGEJO, linksAmong(taken))

    expect(links.map(({ repo }) => repo.name)).toEqual(["web"])
  })

  it("offer none for a repository once a panel's read of one of its issues answered that another took its name", async () => {
    const queryClient = new QueryClient()
    keepReplacedReads(queryClient)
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

    const links = repositoryLinks(listing, FORGEJO, (page) =>
      forgejoUrl(queryClient, page, takenAmong(ofListing)),
    )

    expect(links.map(({ repo }) => repo.name)).toEqual(["api"])
  })
})
