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
