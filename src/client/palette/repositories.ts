import type { OrgRepo } from "../../shared/api.ts"
import { type ForgejoPage, forgejoPage } from "../issue/preview.ts"

/**
 * The repositories of an organization's listing that the palette offers to open in Forgejo, each
 * with its address: those not archived whose address `forgejoLink` gives by the repository's name
 * and id (`forgejoUrl`), so none opens another repository that took the name since the listing.
 */
export const repositoryLinks = (
  repos: ReadonlyArray<OrgRepo>,
  forgejoUrl: string,
  forgejoLink: (page: ForgejoPage) => string | null,
) =>
  repos.flatMap((repo) => {
    if (repo.archived) return []
    const { fullName, repoId } = repo
    const url = forgejoLink(
      forgejoPage(fullName, { repoId, number: null, url: `${forgejoUrl}/${fullName}` }),
    )
    return url === null ? [] : [{ repo, url }]
  })
