import { generateKeyBetween } from "fractional-indexing"

/** An issue with a place in the organization's one order: its card key and its plan's rank. */
export type RankedKey = { readonly key: string; readonly rank: string }

/**
 * The order of planned issues: by rank, then by key. Ranks are fractional-indexing keys, which
 * sort by code unit, so localeCompare would misorder them. Concurrent writers can store equal
 * ranks, and the key keeps their order the same for everyone.
 */
export const compareRanks = (a: RankedKey, b: RankedKey) => {
  if (a.rank !== b.rank) return a.rank < b.rank ? -1 : 1
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
}

/** A card or plan item as the order sees it. */
type OrderedCard = {
  readonly key: string
  readonly createdAt: string
  readonly plan: { readonly rank: string } | null
}

/**
 * The order of a board column and of a plan's lists: planned cards by rank and key, then cards
 * without a plan, most recently created first.
 */
export const compareCardOrder = (a: OrderedCard, b: OrderedCard) => {
  if (a.plan !== null && b.plan !== null) {
    return compareRanks({ key: a.key, rank: a.plan.rank }, { key: b.key, rank: b.plan.rank })
  }
  if (a.plan !== null || b.plan !== null) return a.plan !== null ? -1 : 1
  return (
    Date.parse(b.createdAt) - Date.parse(a.createdAt) ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  )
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

/**
 * The end of an optimistic rank. The server ends a rank in the issue's own suffix, which needs
 * its repository's id; any base 62 digits that do not end in 0 serve until its answer comes.
 */
const OPTIMISTIC_SUFFIX = "V"

const lowest = (ranks: ReadonlyArray<string>) =>
  ranks.reduce<string | null>((low, rank) => (low === null || rank < low ? rank : low), null)

const highest = (ranks: ReadonlyArray<string>) =>
  ranks.reduce<string | null>((high, rank) => (high === null || rank > high ? rank : high), null)

/**
 * The rank a drop shows until the server answers, worked out as the server ranks it among
 * `others`, the plans the client has besides the dropped issue's: directly after `after` and
 * before the next rank at or above it, or with nothing above, directly before `before` and
 * after the next rank at or below it. With neither, `current`, or a rank after every other when
 * the issue has none. Undefined when the server answers 409 instead: `before` does not sort after
 * `after`, or a neighbour shares its rank with another plan, which leaves no rank between them.
 */
export const optimisticRank = (
  others: ReadonlyArray<RankedKey>,
  drop: {
    readonly after: RankedKey | null
    readonly before: RankedKey | null
    readonly current: string | null
  },
): string | undefined => {
  const { after, before, current } = drop
  if (after !== null && before !== null && compareRanks(after, before) >= 0) return undefined
  const ranksBeside = (shown: RankedKey) =>
    others.filter((other) => other.key !== shown.key).map((other) => other.rank)
  if (after !== null) {
    const upper = lowest(ranksBeside(after).filter((rank) => rank >= after.rank))
    return rankBetween(after.rank, upper, OPTIMISTIC_SUFFIX)
  }
  if (before !== null) {
    const lower = highest(ranksBeside(before).filter((rank) => rank <= before.rank))
    return rankBetween(lower, before.rank, OPTIMISTIC_SUFFIX)
  }
  return current ?? rankBetween(highest(others.map((other) => other.rank)), null, OPTIMISTIC_SUFFIX)
}
