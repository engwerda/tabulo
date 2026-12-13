import { QueryClient } from "@tanstack/react-query"
import { describe, expect, it } from "vitest"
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
  it("open each repository the listing has that is not archived, by its name", () => {
    const links = repositoryLinks(listing, FORGEJO, linksAmong(ofListing))

    expect(links.map(({ repo, url }) => [repo.name, url])).toEqual([
      ["api", "https://forgejo.example/acme/api"],
      ["web", "https://forgejo.example/acme/web"],
    ])
  })

  it("offer none for a repository whose name a search result shows another repository took", () => {
    // api was renamed since the listing was read, and a new repository took its name.
    const taken = [...ofListing, { repo: "acme/api", repoId: 99 }]

    const links = repositoryLinks(listing, FORGEJO, linksAmong(taken))

    expect(links.map(({ repo }) => repo.name)).toEqual(["web"])
  })
})
