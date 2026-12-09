import { generateKeyBetween } from "fractional-indexing"

/** A card's place on the board: its column and its rank within the column. */
export type CardPlace = { readonly column: string; readonly rank: string }

/**
 * Board order within a column: by rank, then by key. Ranks are fractional-indexing keys, which
 * sort by code unit, so localeCompare would misorder them. Concurrent writers can store equal
 * ranks, and the key keeps their order the same for everyone.
 */
export const compareCardOrder = (
  a: { readonly rank: string; readonly key: string },
  b: { readonly rank: string; readonly key: string },
) => {
  if (a.rank !== b.rank) return a.rank < b.rank ? -1 : 1
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
}

/** Where a card is dropped: the cards shown directly above and below it, if any. */
export type CardDrop = {
  readonly movedKey: string
  readonly column: string
  readonly afterKey: string | null
  readonly beforeKey: string | null
}

/**
 * The rank that puts the moved card directly after `afterKey` in the column's order across the
 * whole organization, or at the top when `afterKey` is null. Cards the dropper cannot see keep
 * their places. Undefined when the neighbours do not match `places`: the dropper's board is
 * out of date.
 */
export const rankForDrop = (
  places: ReadonlyMap<string, CardPlace>,
  drop: CardDrop,
): string | undefined => {
  const neighbour = (key: string | null) => {
    if (key === null) return null
    const place = places.get(key)
    return place?.column === drop.column ? { key, rank: place.rank } : undefined
  }
  const after = neighbour(drop.afterKey)
  const before = neighbour(drop.beforeKey)
  if (after === undefined || before === undefined) return undefined
  if (after !== null && before !== null && compareCardOrder(before, after) <= 0) return undefined
  const lower = after?.rank ?? null
  let upper: string | null = null
  for (const [key, place] of places) {
    if (key === drop.movedKey || place.column !== drop.column) continue
    if (lower !== null && place.rank <= lower) continue
    if (upper === null || place.rank < upper) upper = place.rank
  }
  return generateKeyBetween(lower, upper)
}

const BASE_62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"

const base62 = (value: number) => {
  let digits = ""
  for (let rest = value; digits === "" || rest > 0; rest = Math.floor(rest / 62)) {
    digits = BASE_62[rest % 62] + digits
  }
  return digits
}

/**
 * The end of the rank of the issue a plan names: the base 62 digits of its repository id, then
 * of its number, then one digit for the length of each, the number's first. Read from its last
 * digit, a suffix gives its own length, so no issue's suffix ends another's and two ranks that
 * end in different issues' suffixes differ, whatever comes before. The last digit is a length,
 * never 0, so the suffix can end a fractional-indexing key.
 */
export const rankSuffix = (issue: { readonly repoId: number; readonly number: number }) => {
  const repo = base62(issue.repoId)
  const number = base62(issue.number)
  return repo + number + BASE_62[number.length] + BASE_62[repo.length]
}

/**
 * A rank strictly between `lower` and `upper`, either of which may be null for an open end, that
 * ends in `suffix`, any base 62 digits that do not end in 0. The server passes the issue's
 * `rankSuffix`, so that issues placed into one gap at once get different ranks. The client's
 * optimistic placement, which the server's answer replaces, may pass any such suffix, since it
 * knows no repository ids. Undefined when no rank fits: `lower` does not sort before `upper`, as
 * with two neighbours of equal rank.
 */
export const rankBetween = (lower: string | null, upper: string | null, suffix: string) => {
  if (lower !== null && upper !== null && lower >= upper) return undefined
  let below = lower
  for (;;) {
    const middle = generateKeyBetween(below, upper)
    // A middle that `upper` does not start with differs from it within its own length, so the
    // suffix keeps it below `upper`. The next middle is closer to `upper` and longer.
    if (upper === null || !upper.startsWith(middle)) return middle + suffix
    below = middle
  }
}
