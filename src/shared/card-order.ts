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

/** Plans in the organization's one order, which `optimisticRank` searches. Built by `rankOrder`. */
export type RankOrder = { readonly ranked: ReadonlyArray<RankedKey> }

/** `ranked` in order, read once for any number of drops among them. */
export const rankOrder = (ranked: ReadonlyArray<RankedKey>): RankOrder => ({
  ranked: [...ranked].sort(compareRanks),
})

/** The index of the first plan in `ranked` whose rank `isPast` holds for; they hold from it on. */
const firstPast = (ranked: ReadonlyArray<RankedKey>, isPast: (rank: string) => boolean) => {
  let low = 0
  let high = ranked.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (isPast(ranked[middle]?.rank ?? "")) high = middle
    else low = middle + 1
  }
  return low
}

/**
 * The rank a drop shows until the server answers, worked out as `placementRank` in
 * src/worker/plan-store.ts ranks it among `others`, the plans the client has besides the dropped
 * issue's: directly after `after` and before the next rank at or above it, or with nothing above,
 * directly before `before` and after the next rank at or below it. With neither, between the next
 * ranks at or below and at or above `at`, the rank Undo names, then `current`, or a rank after
 * every other when the issue has none. Undefined when the server answers 409 instead: `before`
 * does not sort after `after`, or a neighbour or `at` shares its rank with another plan, which
 * leaves no rank between them.
 */
export const optimisticRank = (
  { ranked }: RankOrder,
  drop: {
    readonly after: RankedKey | null
    readonly before: RankedKey | null
    readonly at?: string | null
    readonly current: string | null
  },
): string | undefined => {
  const { after, before, at = null, current } = drop
  if (after !== null && before !== null && compareRanks(after, before) >= 0) return undefined
  if (after !== null) {
    // The plans at or above `after`'s rank start here, ties ordered by key, `after` among them.
    const from = firstPast(ranked, (rank) => rank >= after.rank)
    const next = ranked[from]?.key === after.key ? ranked[from + 1] : ranked[from]
    return rankBetween(after.rank, next?.rank ?? null, OPTIMISTIC_SUFFIX)
  }
  if (before !== null) {
    const to = firstPast(ranked, (rank) => rank > before.rank) - 1
    const previous = ranked[to]?.key === before.key ? ranked[to - 1] : ranked[to]
    return rankBetween(previous?.rank ?? null, before.rank, OPTIMISTIC_SUFFIX)
  }
  if (at !== null) {
    const below = ranked[firstPast(ranked, (rank) => rank > at) - 1]
    const above = ranked[firstPast(ranked, (rank) => rank >= at)]
    return rankBetween(below?.rank ?? null, above?.rank ?? null, OPTIMISTIC_SUFFIX)
  }
  return current ?? rankBetween(ranked.at(-1)?.rank ?? null, null, OPTIMISTIC_SUFFIX)
}
