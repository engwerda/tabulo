import type { OrgRepo } from "../../shared/api.ts"
import { type ForgejoPage, forgejoPage } from "../issue/preview.ts"
import { onceListed } from "../issue/repo-ids.ts"

/**
 * The repositories of an organization's listing that the palette offers to open in Forgejo, each
 * with its address: those not archived that the listing names once (`onceListed`), whose address
 * `forgejoLink` gives by the repository's name and id (`forgejoUrl`), so none opens another
 * repository that took the name since the listing.
 * Each command's `id`, which Recent keeps, names the repository by its id, so a remembered command
 * opens that repository under its name now, never another that took its name.
 */
export const repositoryLinks = (
  repos: ReadonlyArray<OrgRepo>,
  forgejoUrl: string,
  forgejoLink: (page: ForgejoPage) => string | null,
) =>
  onceListed(repos).flatMap((repo) => {
    if (repo.archived) return []
    const { fullName, repoId } = repo
    const url = forgejoLink(
      forgejoPage(fullName, { repoId, number: null, url: `${forgejoUrl}/${fullName}` }),
    )
    return url === null ? [] : [{ id: `repo:forgejo:${repoId}`, repo, url }]
  })
