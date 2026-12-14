/** An issue a page lists, by its repository's name and Forgejo id. */
type ListedIssue = { readonly repo: string; readonly repoId: number }

const NO_IDS: ReadonlyArray<number> = []

/**
 * The ids of the repositories `listed` has issues of under each repository name, lowercased: each
 * id once, in the order the issues first name it.
 */
export const repoIdsByName = (
  listed: Iterable<ListedIssue>,
): ReadonlyMap<string, ReadonlyArray<number>> => {
  const ids = new Map<string, Set<number>>()
  for (const { repo, repoId } of listed) {
    const name = repo.toLowerCase()
    const known = ids.get(name)
    if (known === undefined) ids.set(name, new Set([repoId]))
    else known.add(repoId)
  }
  return new Map([...ids].map(([name, each]) => [name, [...each]]))
}

/**
 * The ids of the repositories a listing has issues of under a repository name, whatever its case,
 * as `repoIdsByName` of the issues `issuesOf` the listing names. The index is built once per
 * listing and kept while the listing lives, so a page that asks for each row it shows reads the
 * listing once, not once per row.
 */
export const indexedRepoIds = <L extends object>(
  issuesOf: (listing: L) => Iterable<ListedIssue>,
) => {
  const built = new WeakMap<L, ReadonlyMap<string, ReadonlyArray<number>>>()
  return (listing: L, repo: string): ReadonlyArray<number> => {
    let index = built.get(listing)
    if (index === undefined) {
      index = repoIdsByName(issuesOf(listing))
      built.set(listing, index)
    }
    return index.get(repo.toLowerCase()) ?? NO_IDS
  }
}

/**
 * The repositories `listing` names once: none it names under two names, or whose name it gives
 * another repository too, as a listing read across a rename may, since Forgejo pages it. Names
 * compare whatever the case. Pages offer only these to choose (`creatableRepos`,
 * `repositoryLinks`), and keep the whole listing to tell a name or id another one has.
 */
export const onceListed = <R extends { readonly name: string; readonly repoId: number }>(
  listing: ReadonlyArray<R>,
): ReadonlyArray<R> => {
  const namesOf = new Map<number, Set<string>>()
  const idsOf = new Map<string, Set<number>>()
  for (const { name, repoId } of listing) {
    namesOf.set(repoId, (namesOf.get(repoId) ?? new Set()).add(name.toLowerCase()))
    idsOf.set(name.toLowerCase(), (idsOf.get(name.toLowerCase()) ?? new Set()).add(repoId))
  }
  const listed = new Set<number>()
  return listing.filter(({ name, repoId }) => {
    const once =
      namesOf.get(repoId)?.size === 1 &&
      idsOf.get(name.toLowerCase())?.size === 1 &&
      !listed.has(repoId)
    listed.add(repoId)
    return once
  })
}
