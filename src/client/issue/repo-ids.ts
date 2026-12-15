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
