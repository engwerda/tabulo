import {
  type Board,
  type BoardCard,
  type BoardColumn,
  type CardPlan,
  type InList,
  type IssueIdentity,
  laterPlan,
  listMoved,
  type MovePlace,
  planList,
  type SavedBoard,
  type Sprint,
  sameIssue,
  sameList,
  type UpdateBoardRequest,
} from "../../shared/api.ts"
import { optimisticRank, rankOrder } from "../../shared/card-order.ts"
import {
  type CachedPlan,
  compareSprints,
  listsCard,
  placedPlan,
  resolvePlace,
  type ShownPlan,
  withBoardCard,
  withBoardCards,
  withLeftCounted,
} from "../plan/plan-view.ts"
import { columnsInOrder } from "./board-settings.ts"
import {
  isAnswered,
  type MovePlacement,
  movedCard,
  moveNeighbours,
  type NewIssueCard,
  orgKey,
  plannedEnd,
  readsRepo,
  type ShownBoard,
  type ShownCard,
  showsCard,
  withActiveSprint,
  withCard,
  withCardPlan,
  withCards,
  withSprintEnded,
} from "./board-view.ts"
import { type Ended, namedLists, placedFrom } from "./placed-from.ts"
import {
  type CreateWrite,
  endedAs,
  type FieldWrite,
  isFieldWrite,
  type MoveWrite,
  type OrgQueue,
  type OrgWrite,
  type PlacedBy,
  type PlaceWrite,
  refusal,
  type SeenCard,
  type SprintEnd,
  type SprintWrite,
  withSavedKeys,
} from "./writes.ts"

/**
 * A board or plan as the server last answered it, when the page sent the read (`readAt`), and when
 * its answer came (`landedAt`, by default `readAt`), on one clock (`ReadTimes`).
 */
export type Read<A> = { readonly data: A; readonly readAt: number; readonly landedAt?: number }

/** Which read of a board an issue's newest facts come from: the board's own or its plan's. */
export type ReadRef = { readonly kind: "board" | "plan"; readonly board: string }

/**
 * Two reads on their way together that disagree, either of which may have reached the server last:
 * about the issue `key` (`goneIssues`), the newest read that lists it, by when it was sent, whose
 * facts the views show (`newest`), and another that leaves it out although it would show it as that
 * one has it, or lists it with other facts of Forgejo's, under another name among them, or lists
 * another repository's issue under `key` (`other`); or about which repository has the name `name`,
 * or which name the repository `repoId` has, as each read it (`readRepos`, `nameOverlaps`), the read
 * sent later, whose claim the views take (`newest`), and the other.
 */
export type Overlap = { readonly other: ReadRef; readonly newest: ReadRef } & (
  | { readonly key: string }
  | { readonly name: string }
  | { readonly repoId: number }
)

/**
 * What the client holds of an organization, by board id: its cached boards and plans, each listed
 * under the settings it holds, and the settings the server answered the member's saves with; the
 * newest plan the server answered of each issue this session, by its identity (`identityOf`),
 * also once no cached read lists it so (`keepNewestPlans`); and which repository has each name, by
 * the newest word of it the server answered this session, also once no cached read says so
 * (`keepNameOwners`).
 */
export type OrgReads = {
  readonly boards: ReadonlyMap<string, Read<Board>>
  readonly plans: ReadonlyMap<string, Read<CachedPlan>>
  readonly saved: ReadonlyMap<string, Read<SavedBoard>>
  readonly known: ReadonlyMap<string, CardPlan>
  readonly owners: NameOwners
}

/**
 * The organization's cached boards and plans as they show, by board id, which writes on their way
 * put each issue where they show it, by key, and which repository has each name
 * (`OrgReads.owners`).
 */
export type OrgViews = {
  readonly boards: ReadonlyMap<string, ShownBoard>
  readonly plans: ReadonlyMap<string, ShownPlan>
  readonly placedBy: ReadonlyMap<string, PlacedBy>
  readonly owners: NameOwners
}

/** The issue `key` as the boards and plans show it, which agree on it; undefined when none does. */
export const shownIssue = (views: OrgViews, key: string): ShownCard | undefined => {
  for (const plan of views.plans.values()) {
    const item = plan.items.find((each) => each.key === key)
    if (item !== undefined) return item
  }
  for (const board of views.boards.values()) {
    const card = board.cards.find((each) => each.key === key)
    if (card !== undefined) return card
  }
  return undefined
}

/** An issue of an organization by its identity (`sameIssue`), as a map's key. */
export const identityOf = ({ repoId, number }: IssueIdentity) => `${repoId}#${number}`

/**
 * A repository's name in the organization as a read or an answer said it, as its cards' `repo` has
 * it: `repo` null for none, as an answer that named the repository under another organization's
 * name, as after a transfer (`learnAnsweredNames`), said.
 */
export type RepoName = { readonly repo: string | null; readonly repoId: number }

/**
 * The server's word that the repository `repoId` had the name `name` in the organization,
 * lowercased, or none (`name` null) as it was another organization's (`RepoName`), and when it said
 * so (`at`), on the clock that dates reads (`ReadTimes`): when the read that said it was sent, or
 * when the answer to the write that said it came (`NameOwners`).
 */
export type RepoClaim = {
  readonly name: string | null
  readonly repoId: number
  readonly at: number
}

/** The server's word that the repository `repoId` had the name `name` (`RepoClaim`). */
export type NameClaim = RepoClaim & { readonly name: string }

/**
 * Which repository has each name of the organization, lowercased, and which name each repository
 * has, or that it has none: the newest claim of each name (`byName`) and of each repository
 * (`byRepo`) (`withNameClaims`). A repository has a name only while both say so (`hasName`): a
 * claim of a newer name of the repository, or that it has none, takes the older one from it,
 * whatever repository the server said nothing of since has the older one now. A claim that a
 * repository has no name gives no name to any repository.
 */
export type NameOwners = {
  readonly byName: ReadonlyMap<string, NameClaim>
  readonly byRepo: ReadonlyMap<number, RepoClaim>
}

/** No claim of any name. */
export const NO_NAME_CLAIMS: NameOwners = { byName: new Map(), byRepo: new Map() }

/**
 * The id of the repository that has the name `repo`, an `owner/name` of the organization `org`
 * in any case, by the newest claim of the name (`NameOwners.byName`); none for a name the server
 * said nothing of this session. With `nameTaken`, whether another repository took the name an issue
 * shows under, whose Forgejo address by that name would open that repository's page, as on a board
 * held still that shows a card a newer read or answer displaced.
 */
export const ownerIds = (org: string, owners: NameOwners, repo: string): ReadonlyArray<number> => {
  const owner = `${orgKey(org)}/`
  const name = repo.toLowerCase()
  const claim = name.startsWith(owner) ? owners.byName.get(name.slice(owner.length)) : undefined
  return claim === undefined ? [] : [claim.repoId]
}

/**
 * Whether the repository `repoId` has the name `repo` by the newest claims (`NameOwners`): no
 * claim since the one that gave it the name gave the name to another repository, nor the
 * repository another name or none. A name or repository the server said nothing of this session agrees;
 * a new issue on its way, of no repository id yet, has a name no repository has.
 */
export const hasName = (owners: NameOwners, repo: string, repoId: number | null) => {
  const name = repo.toLowerCase()
  const owner = owners.byName.get(name)
  const named = repoId === null ? undefined : owners.byRepo.get(repoId)
  return (
    (owner === undefined || owner.repoId === repoId) && (named === undefined || named.name === name)
  )
}

/** Whether `claim` replaces `known`, the claim kept of its name or of its repository. */
const replaces = (known: RepoClaim | undefined, claim: RepoClaim) =>
  known === undefined ||
  known.at < claim.at ||
  (known.at === claim.at && (known.repoId !== claim.repoId || known.name !== claim.name))

/**
 * Of `named`, the repositories' names and ids one answer or read said at once, those it says
 * something of: none that it names under a name it names another repository under too, nor of a
 * repository it names under two names, none among them (`RepoName`). The server read those at
 * different times, as a rename between its reads of two repositories or of one gave a name to
 * another repository, so the answer does not tell which of them is the newer.
 */
const unambiguousClaims = (named: Iterable<RepoName>): ReadonlyArray<RepoName> => {
  const claims = [...named]
  const ids = new Map<string, Set<number>>()
  const names = new Map<number, Set<string | null>>()
  for (const { repo, repoId } of claims) {
    const name = repo?.toLowerCase() ?? null
    if (name !== null) ids.set(name, (ids.get(name) ?? new Set()).add(repoId))
    names.set(repoId, (names.get(repoId) ?? new Set()).add(name))
  }
  return claims.filter(
    ({ repo, repoId }) =>
      (repo === null || ids.get(repo.toLowerCase())?.size === 1) && names.get(repoId)?.size === 1,
  )
}

/**
 * `owners` with each of `named`, a repository's name and id the server answered, said `at`, in
 * place of the claim of its name and of the claim of its repository that is older (`RepoClaim`);
 * of a repository it names in no name of the organization (`RepoName`), only of the repository's;
 * `owners` itself when none is. A claim keeps its name and repository until a newer one, whatever
 * reads the cache holds since: a read sent later says what the server had later, though a read
 * sent before another's answer came may still reach the server after it, so this is the page's best
 * guess, as it is of Forgejo's facts (`goneIssues`). Of `named`, it takes only what it says
 * unambiguously (`unambiguousClaims`): two repositories under one name, or one repository under two
 * names, claim nothing, and the claims kept stand until another answer or read says which.
 */
export const withNameClaims = (
  owners: NameOwners,
  named: Iterable<RepoName>,
  at: number,
): NameOwners => {
  let byName: Map<string, NameClaim> | undefined
  let byRepo: Map<number, RepoClaim> | undefined
  for (const { repo, repoId } of unambiguousClaims(named)) {
    const name = repo?.toLowerCase() ?? null
    const claim = { name, repoId, at }
    if (name !== null && replaces((byName ?? owners.byName).get(name), claim)) {
      byName ??= new Map(owners.byName)
      byName.set(name, { name, repoId, at })
    }
    if (replaces((byRepo ?? owners.byRepo).get(repoId), claim)) {
      byRepo ??= new Map(owners.byRepo)
      byRepo.set(repoId, claim)
    }
  }
  return byName === undefined && byRepo === undefined
    ? owners
    : { byName: byName ?? owners.byName, byRepo: byRepo ?? owners.byRepo }
}

/**
 * Every listing of an issue that the cached reads have, resolved once: each issue as the newest
 * read that lists it has it, and when, by its identity and by its key (`newestListings`), and which
 * read it is; a tie keeps the read met first. A read sent later may still reach the server first,
 * so that order decides only Forgejo's facts of the issue, the name it is under among them, and
 * which reads leave it out (`goneIssues`). An issue shows under one key at most (`shown`), and only
 * while its repository has the name the key names (`OrgReads.owners`), never the name a read from
 * before a rename or transfer of its repository lists it under (`renamedIn`). Its plan is its
 * newest by its identity (`newestPlans`), whatever order the reads reached the server in. Plans are
 * compared by the issue's identity, never by its key, which names another issue once a repository
 * takes the name of one renamed away.
 */
export const resolveListings = (reads: OrgReads, plans = newestPlans(reads)) => {
  const listings: Array<NewestCard> = []
  const take = (cards: ReadonlyArray<BoardCard>, from: ReadRef, read: Read<unknown>) => {
    const { readAt, landedAt = readAt } = read
    for (const card of cards) listings.push({ data: card, readAt, landedAt, from })
  }
  for (const [board, read] of reads.boards) take(read.data.cards, { kind: "board", board }, read)
  for (const [board, read] of reads.plans) take(read.data.items, { kind: "plan", board }, read)
  const { byIssue, byKey, shown } = newestListings(listings, reads.owners)
  // Each issue's newest listing with its newest plan; a listing that shows is its issue's newest.
  for (const [id, seen] of byIssue) {
    const plan = plans.get(id) ?? null
    if (plan !== seen.data.plan) byIssue.set(id, { ...seen, data: { ...seen.data, plan } })
  }
  for (const [key, seen] of shown) shown.set(key, byIssue.get(identityOf(seen.data)) ?? seen)
  return { byIssue, byKey, shown }
}

/** Each issue as `resolveListings` shows it, by the one key it shows under. */
export const newestCards = (reads: OrgReads, plans = newestPlans(reads)) =>
  resolveListings(reads, plans).shown

/**
 * Each issue's plan of the highest revision that any read that lists it has (`laterPlan`), or a
 * cached plan keeps of it as taken off (`CachedPlan.takenOff`), or the server answered this session
 * (`OrgReads.known`) when that is later still, by its identity (`identityOf`), whatever order the
 * reads reached the server in, also of an issue no read lists under a key any more
 * (`newestListings`).
 */
export const newestPlans = (reads: OrgReads): ReadonlyMap<string, CardPlan | null> => {
  const plans = new Map<string, CardPlan | null>()
  const take = (cards: ReadonlyArray<BoardCard>) => {
    for (const card of cards) {
      const planned = plans.get(identityOf(card))
      if (planned === undefined || laterPlan(card.plan, planned)) {
        plans.set(identityOf(card), card.plan)
      }
    }
  }
  for (const { data } of reads.boards.values()) take(data.cards)
  for (const { data } of reads.plans.values()) {
    take(data.items)
    take(data.takenOff ?? [])
  }
  for (const [id, known] of reads.known) {
    if (laterPlan(known, plans.get(id) ?? null)) plans.set(id, known)
  }
  return plans
}

/**
 * `listings` resolved: each issue's newest listing by its identity, whatever key it has
 * (`byIssue`); each key's newest listing, whichever issue it lists (`byKey`); and, by key, each
 * issue's newest listing under a name its repository has (`hasName`), which are the issues the
 * views show (`shown`). An issue whose newest listing is under a name another repository has, or
 * under a name its repository had before a newer one, shows under no key: the server said since
 * that the name is the other repository's, whatever issues it listed of it, since a repository took
 * the name of another renamed away, or that its repository has another name, also once no read
 * the cache holds lists it under that one, and no read lists the issue under the name its
 * repository has now. A tie keeps the listing met first.
 */
export const newestListings = <
  L extends {
    readonly data: IssueIdentity & { readonly key: string; readonly repo: string }
    readonly readAt: number
  },
>(
  listings: ReadonlyArray<L>,
  owners: NameOwners,
) => {
  const byIssue = new Map<string, L>()
  const byKey = new Map<string, L>()
  const newer = (map: Map<string, L>, id: string, listing: L) => {
    const known = map.get(id)
    if (known === undefined || listing.readAt > known.readAt) map.set(id, listing)
  }
  for (const listing of listings) {
    newer(byIssue, identityOf(listing.data), listing)
    newer(byKey, listing.data.key, listing)
  }
  const shown = new Map<string, L>()
  for (const listing of byIssue.values()) {
    const { repo, repoId, key } = listing.data
    if (hasName(owners, repo, repoId)) shown.set(key, listing)
  }
  return { byIssue, byKey, shown }
}

/** The listings of `reads` resolved (`resolveListings`). */
type Listings = ReturnType<typeof resolveListings>

/**
 * An issue as the newest read that lists it has it, when that read landed, and which read it is.
 */
type NewestCard = SeenCard & { readonly landedAt: number; readonly from: ReadRef }

/**
 * The key each issue shows under (`Listings.shown`), by its identity, for a card a read lists:
 * another key than the card's once a newer read lists the issue under its repository's new name;
 * undefined once it is under none, as when a newer read read the name the newest read that lists
 * it has as another repository's (`newestListings`).
 */
const renamedIn = (shown: ReadonlyMap<string, SeenCard>) => {
  const keys = new Map([...shown.values()].map(({ data }) => [identityOf(data), data.key]))
  return (card: BoardCard) => keys.get(identityOf(card))
}

/**
 * The issues the moves and placements on their way were dropped beside (`beside`) as the member
 * saw them, where that is newer than every read that lists their key now (`Listings.byKey`), as
 * once a read under settings without their repository replaced the newest one that did: each as
 * the newest read had it when the member made the drop, with the server's answers to the writes the
 * drop rests on that were saved since, which that read lost too. A newer read of the key, whichever
 * issue it lists there, says what the key names since. The server reads a neighbour itself,
 * wherever its repository is, so the drop still finds its place beside them. They show on no board
 * or plan. The map is one for every write on its way, by issue, so a stale copy one write kept can
 * misplace the picture of another write beside the same issue for one event.
 */
const keptNeighbours = ({ pending, answers }: OrgQueue, { byKey }: Listings) => {
  const kept = new Map<string, KeptCard>()
  for (const by of pending) {
    if (by._tag !== "Move" && by._tag !== "Place") continue
    for (const seen of by.beside) {
      const { key } = seen.data
      const known = kept.get(key) ?? byKey.get(key)
      if (known === undefined || known.readAt < seen.readAt) kept.set(key, { ...seen, by })
    }
    for (const rest of by.rests) {
      const answer = answers.get(rest)
      if (answer === undefined) continue
      const key = "card" in answer ? answer.card.key : answer.key
      const known = kept.get(key)
      if (known === undefined && byKey.has(key)) continue
      if ("card" in answer) {
        kept.set(key, { data: answer.card, readAt: known?.readAt ?? 0, by: known?.by ?? by })
      } else if (known !== undefined) {
        kept.set(key, { ...known, data: { ...known.data, plan: answer.plan } })
      }
    }
  }
  return kept
}

/** An issue a move or placement kept (`keptNeighbours`), and the write that kept it (`by`). */
type KeptCard = SeenCard & { readonly by: MoveWrite | PlaceWrite }

/**
 * Whether the member lost read access to the repository of the issue `kept` since its write kept
 * it: a read of the board the write was made on, or of its plan, newer than the issue's, under the
 * settings version the page showed then (`seenOn`), no longer names the repository, which those
 * settings named. A save that took the repository off the board changes the version, and the server
 * still reads the issue then. This decides only whether the drop shows while it waits: the server
 * may still take a drop beside an issue of a repository a board whose settings were never saved no
 * longer names, as an archived one, and no write names a list by whether its drop showed.
 */
const accessLost = (reads: OrgReads, { data, readAt, by }: KeptCard) => {
  const seen = by.seenOn
  const repo = data.repo.toLowerCase()
  const names = (repos: ReadonlyArray<string>) => repos.some((each) => each.toLowerCase() === repo)
  if (seen === undefined || !names(seen.repos)) return false
  return [reads.boards.get(by.board), reads.plans.get(by.board)].some(
    (read) =>
      read !== undefined &&
      read.readAt > readAt &&
      read.data.board.version === seen.version &&
      !names(read.data.board.repos),
  )
}

/** Whether `a` and `b` are reads of one view. */
const sameRead = (a: ReadRef, b: ReadRef) => a.kind === b.kind && a.board === b.board

const sameLabels = (a: BoardCard["labels"], b: BoardCard["labels"]) =>
  a.length === b.length &&
  a.every((label, index) => label.name === b[index]?.name && label.color === b[index]?.color)

const sameAssignees = (a: BoardCard["assignees"], b: BoardCard["assignees"]) =>
  a.length === b.length && a.every((person, index) => person.login === b[index]?.login)

/**
 * Whether two reads' cards of an issue say the same of what Forgejo decides: which issue has the
 * name, its state, title, labels, assignees, milestone, and comments, and when it was updated and
 * closed; and its column when both are reads of one board, its own and its plan's (`columns`),
 * since a board lays out its columns by its own settings.
 */
const sameFacts = (a: BoardCard, b: BoardCard, columns: boolean) =>
  sameIssue(a, b) &&
  a.state === b.state &&
  a.title === b.title &&
  a.milestone === b.milestone &&
  a.comments === b.comments &&
  a.updatedAt === b.updatedAt &&
  a.closedAt === b.closedAt &&
  sameLabels(a.labels, b.labels) &&
  sameAssignees(a.assignees, b.assignees) &&
  (!columns || a.column === b.column)

/**
 * Of `newest`, each an issue's newest listing (`Listings.byIssue`) or one a write kept
 * (`keptNeighbours`), those that a read leaves out although it would show them as that listing has
 * them, and that was sent after that listing's answer came, so the server answered it later:
 * someone moved or closed them since, and no read has shown where they went (`gone`). Two reads
 * that were on their way together, neither sent after the other's answer came, may have reached the
 * server in either order, so when one leaves out an issue the other lists, or both list it and say
 * otherwise of what Forgejo decides (`sameFacts`), the issue shows as the newest read that lists it
 * has it, and the two overlap (`overlaps`) until the views of both are read again
 * (`settleOverlappingReads`). A read lists an issue by its identity, whatever name it lists it
 * under, so two reads on either side of a rename of its repository disagree about its name, though
 * neither reads the other's; and one that lists another repository's issue under the key disagrees
 * about which issue has the name. Each issue is compared by its own newest listing, also one that
 * shows under no key since a newer read gave its name to another repository's issue, so the reads
 * on either side of its rename still overlap.
 */
const goneIssues = <L extends SeenCard & { readonly landedAt?: number; readonly from?: ReadRef }>(
  reads: OrgReads,
  listings: Iterable<L>,
) => {
  const newest = [...listings]
  const gone = new Set<L>()
  const overlaps: Array<Overlap> = []
  // Each disagreement once, as the first issue compared finds it: two issues under one key in two
  // reads both find that pair.
  const found = new Set<string>()
  const overlap = (key: string, other: ReadRef, from: ReadRef) => {
    const pair = [other, from].map((ref) => `${ref.kind}:${ref.board}`).sort()
    if (found.has(`${key} ${pair.join(" ")}`)) return
    found.add(`${key} ${pair.join(" ")}`)
    overlaps.push({ key, other, newest: from })
  }
  const compare = <A>(
    other: ReadRef,
    { data, readAt, landedAt = readAt }: Read<A>,
    cards: ReadonlyArray<BoardCard>,
    shows: (data: A, card: BoardCard) => boolean,
  ) => {
    const listed = new Map(cards.map((card) => [card.key, card]))
    const byIssue = new Map(cards.map((card) => [identityOf(card), card]))
    for (const card of newest) {
      const { key } = card.data
      const atKey = listed.get(key)
      const own = byIssue.get(identityOf(card.data))
      if (readAt > (card.landedAt ?? card.readAt)) {
        // Sent after the listing's answer came, as a newer read of the view a write kept it from
        // is: the server answered it later, so it leaves the issue out unless it lists it.
        if (own === undefined && shows(data, card.data)) gone.add(card)
        continue
      }
      // The listing's own read, one sent after this one's answer came, or a copy a write kept.
      const { from } = card
      if (from === undefined || sameRead(from, other) || card.readAt > landedAt) continue
      // Under another name, or another issue under its key, it differs whatever else it says.
      const differs =
        own === undefined
          ? atKey !== undefined || shows(data, card.data)
          : own !== atKey || !sameFacts(own, card.data, from.board === other.board)
      if (differs) overlap(key, other, from)
    }
  }
  for (const [board, read] of reads.boards) {
    compare({ kind: "board", board }, read, read.data.cards, showsCard)
  }
  for (const [board, read] of reads.plans) {
    compare({ kind: "plan", board }, read, read.data.items, listsCard)
  }
  return { gone, overlaps }
}

/**
 * Of the reads of `reads` that were on their way together, neither sent after the other's answer
 * came, the pairs that read one name as two repositories, or one repository under two names
 * (`readRepos`), whatever issues either lists or columns either shows: which read reached the server
 * last decides which repository has the name, and so which issues show under it, but the views take
 * the claim of the one sent later (`withNameClaims`) until reads of both views that overlap neither
 * land. Each disagreement of a pair once, the read sent later as the newest; of two sent at once,
 * the one met last.
 */
const nameOverlaps = (reads: OrgReads): ReadonlyArray<Overlap> => {
  const all: Array<{
    readonly ref: ReadRef
    readonly read: Read<{ readRepos: Board["readRepos"] }>
  }> = [
    ...[...reads.boards].map(([board, read]) => ({ ref: { kind: "board", board } as const, read })),
    ...[...reads.plans].map(([board, read]) => ({ ref: { kind: "plan", board } as const, read })),
  ]
  const overlaps: Array<Overlap> = []
  for (const [index, one] of all.entries()) {
    for (const two of all.slice(index + 1)) {
      const [older, newer] = two.read.readAt < one.read.readAt ? [two, one] : [one, two]
      const { readAt: sentAt, landedAt = sentAt, data } = older.read
      if (newer.read.readAt > landedAt) continue
      const ids = new Map(data.readRepos.map(({ repo, repoId }) => [repo.toLowerCase(), repoId]))
      const names = new Map(data.readRepos.map(({ repo, repoId }) => [repoId, repo.toLowerCase()]))
      const pair = { other: older.ref, newest: newer.ref }
      for (const { repo, repoId } of newer.read.data.readRepos) {
        const name = repo.toLowerCase()
        const id = ids.get(name)
        const named = names.get(repoId)
        if (id !== undefined && id !== repoId) overlaps.push({ name, ...pair })
        if (named !== undefined && named !== name) overlaps.push({ repoId, ...pair })
      }
    }
  }
  return overlaps
}

/**
 * The reads of `reads` that were on their way together and disagree about an issue, one leaving it
 * out or saying otherwise of it than the newest read that lists it (`Overlap`), by each issue's
 * newest listing (`Listings.byIssue`): the views show it as that read has it until reads of both
 * views that overlap neither land. The issues the views show come first, so an overlap that two
 * issues under one key both find names the read the views show the key from as the newest. Then
 * those that read a name or a repository otherwise (`nameOverlaps`), whatever issues they list.
 */
export const overlappingReads = (reads: OrgReads): ReadonlyArray<Overlap> => {
  const { shown, byIssue } = resolveListings(reads)
  return [
    ...goneIssues(reads, new Set([...shown.values(), ...byIssue.values()])).overlaps,
    ...nameOverlaps(reads),
  ]
}

/** A board's settings as a read of the board or its plan, or a save of them, has them. */
type Settings = {
  readonly saved: SavedBoard
  /** Every column in the board's order, hidden ones included. */
  readonly allColumns: ReadonlyArray<BoardColumn>
  /** The repositories of these settings that the read could not read. */
  readonly failedRepos: Board["failedRepos"]
  /** When the server answered with them. */
  readonly readAt: number
}

/**
 * `saved` in place of `known`: the columns `known` lays out in the order `saved` stores, and the
 * failed repositories of `known` that `saved` still names.
 */
const savedAs = (known: Settings, saved: SavedBoard, readAt: number): Settings => {
  const repos = new Set(saved.repos.map((name) => name.toLowerCase()))
  return {
    saved,
    allColumns: columnsInOrder(known.allColumns, saved.columns),
    failedRepos: known.failedRepos.filter((failure) => repos.has(failure.repo.toLowerCase())),
    readAt,
  }
}

/**
 * Each board's newest settings, by board id: those with the highest version that a read of the
 * board or its plan, or the answer to a save of them, has, and of those the latest answer, since
 * the repositories an answer names are those the member could read then. A tie keeps the board's
 * read. Saved settings lay out the columns of the newest read (`savedAs`).
 */
const newestSettings = (reads: OrgReads) => {
  const newest = new Map<string, Settings>()
  const take = (id: string, settings: Settings) => {
    const known = newest.get(id)
    const { version } = settings.saved
    if (
      known === undefined ||
      version > known.saved.version ||
      (version === known.saved.version && settings.readAt > known.readAt)
    ) {
      newest.set(id, settings)
    }
  }
  for (const [id, { data, readAt }] of reads.boards) {
    take(id, {
      saved: data.board,
      allColumns: data.allColumns,
      failedRepos: data.failedRepos,
      readAt,
    })
  }
  for (const [id, { data, readAt }] of reads.plans) {
    take(id, { saved: data.board, allColumns: data.columns, failedRepos: data.failedRepos, readAt })
  }
  for (const [id, { data: saved, readAt }] of reads.saved) {
    const read = newest.get(id)
    if (read !== undefined) take(id, savedAs(read, saved, readAt))
  }
  return newest
}

/** `board` with `settings` in place of its own when they are others, which decide what it shows. */
const boardWith = <B extends ShownBoard>(board: B, settings: Settings | undefined): B => {
  if (settings === undefined || settings.saved === board.board) return board
  const hidden = new Set(settings.saved.hidden)
  return {
    ...board,
    board: settings.saved,
    allColumns: settings.allColumns,
    columns: settings.allColumns.filter((column) => !hidden.has(column.key)),
    failedRepos: settings.failedRepos,
  }
}

/** `plan` with `settings` in place of its own when they are others, which decide what it lists. */
const planWith = <P extends ShownPlan>(plan: P, settings: Settings | undefined): P =>
  settings === undefined || settings.saved === plan.board
    ? plan
    : {
        ...plan,
        board: settings.saved,
        columns: settings.allColumns,
        failedRepos: settings.failedRepos,
      }

/**
 * Each cached board with its newest settings in place of those it was listed under, which decide
 * where it shows an issue (`newestSettings`, `withCards`). A confirmed write also goes on a board's
 * read where they show it (`storeBoardCard`), as every view shows the board.
 */
export const newestBoardSettings = (reads: OrgReads) => {
  const settings = newestSettings(reads)
  return <B extends ShownBoard>(board: B): B => boardWith(board, settings.get(board.board.id))
}

/** `cards` with only those `shown` has a card under; `cards` itself when it has every one. */
const onlyShown = (cards: ReadonlyArray<BoardCard>, shown: ReadonlyMap<string, BoardCard>) =>
  cards.every((card) => shown.has(card.key)) ? cards : cards.filter((card) => shown.has(card.key))

/**
 * The rank the server gives `key` once a write names `place` for it, worked out as
 * `placementRank` does among every plan the client knows, `plans`. Undefined when the server
 * answers 409 instead, as when a neighbour or the named rank shares its rank with another plan.
 */
const projectedRank = (
  plans: ReadonlyMap<string, CardPlan | null>,
  key: string,
  place: MovePlacement,
) => {
  const others = rankOrder(
    [...plans].flatMap(([other, plan]) =>
      plan === null || other === key ? [] : [{ key: other, rank: plan.rank }],
    ),
  )
  return optimisticRank(others, { ...place, current: plans.get(key)?.rank ?? null })
}

type Projecting = {
  readonly plans: Map<string, CardPlan | null>
  /** Every issue that shows, as the writes so far leave it. */
  readonly cards: Map<string, ShownCard>
  /**
   * The issues the writes were dropped beside as the writes kept them (`keptNeighbours`), as the
   * writes so far leave them, which show nowhere.
   */
  readonly kept: Map<string, BoardCard>
  /** Each board's settings, as the saves so far leave them. */
  readonly settings: Map<string, Settings>
  readonly boards: Map<string, ShownBoard>
  readonly lists: Map<string, ShownPlan>
  /** The writes so far that put each issue where it shows. */
  readonly placedBy: Map<string, PlacedBy>
  /** The placements on their way so far that show, each saved in the list it shows its issue in. */
  readonly showing: Map<PlaceWrite, Ended>
  /**
   * The deletions and closes of sprints on their way so far that show, each with the issues it
   * moves as the server will answer them, by identity (`identityOf`): those the projection has in
   * the sprint so far.
   */
  readonly ending: Map<SprintEnd, ReadonlyMap<string, InList>>
  /** Each issue the reads and the writes' kept neighbours have, by key, as the newest read has it. */
  readonly identities: ReadonlyMap<string, BoardCard>
  /**
   * How the member's write `earlier` ends for `issue` as the projection has it so far: as it did
   * once it ended, and for one still on its way, saved as it shows, or unknown when it does not
   * show: a read may have it saved already, or the server refuses it.
   */
  readonly endsAs: (earlier: PlaceWrite | SprintEnd, issue: IssueIdentity) => Ended
  /** The lists each placement so far names (`placedFrom`). */
  readonly named: Map<PlaceWrite, ReadonlyArray<InList>>
}

/**
 * An issue a write's `target` names as a neighbour: as the write kept it (`keptNeighbours`), which
 * is newer than any read that lists it, or else as it shows, as the writes so far leave it. None
 * when it is of another repository than the one the drop showed it with, which took the key since:
 * the server refuses a drop beside that issue (`readShownIssue`).
 */
const neighbourOf = (
  { cards, kept }: Projecting,
  target: MovePlace,
  key: string,
): ShownCard | undefined => {
  const card = kept.get(key) ?? cards.get(key)
  if (card === undefined || !isAnswered(card) || target._tag !== "Between") return card
  const seen =
    key === target.afterKey
      ? target.afterRepoId
      : key === target.beforeKey
        ? target.beforeRepoId
        : undefined
  return seen === undefined || seen === card.repoId ? card : undefined
}

/** The neighbour `key` with its rank, as the projection has it so far; undefined without one. */
const neighbourRanked = (projecting: Projecting, target: MovePlace, key: string | null) => {
  if (key === null) return null
  const plan = neighbourOf(projecting, target, key)?.plan
  return plan == null ? undefined : { key, rank: plan.rank }
}

/** What an estimate names: no neighbour and no rank. */
const NOWHERE: MovePlacement = { after: null, before: null, at: null }

/**
 * Whether the server gives `key` a rank by a write that names `place`, as `placementRank` does:
 * beside a neighbour, at the rank it names, or after every plan for an issue without one. Without
 * either, as at an end of a list where no other issue is planned, the issue keeps the rank it has,
 * which the write that gave it that rank decided.
 */
const givesRank = (
  plans: ReadonlyMap<string, CardPlan | null>,
  key: string,
  place: MovePlacement,
) => place.after !== null || place.before !== null || place.at !== null || plans.get(key) == null

/** The plan of `key` with its rank, as the projection has it so far; undefined without one. */
const rankedIn = (plans: ReadonlyMap<string, CardPlan | null>, key: string | null) => {
  if (key === null) return null
  const plan = plans.get(key)
  return plan == null ? undefined : { key, rank: plan.rank }
}

/**
 * Puts `card` on every board and plan as the server's answer to `write`, a move or new issue, will
 * (`withCard`, `withBoardCard`): in its column, at its rank, which `write` gave it when `ranks`,
 * and an earlier write or a read otherwise.
 */
const placeCard = (
  { plans, cards, kept, boards, lists, placedBy }: Projecting,
  card: ShownCard,
  write: OrgWrite,
  ranks: boolean,
) => {
  const before = placedBy.get(card.key)
  const rank = ranks ? write : before?.rank
  plans.set(card.key, card.plan)
  cards.set(card.key, card)
  kept.delete(card.key)
  placedBy.set(card.key, {
    ...before,
    column: write,
    ...(rank === undefined ? {} : { rank }),
  })
  for (const [id, board] of boards) boards.set(id, withCard(board, card))
  for (const [id, plan] of lists) lists.set(id, withBoardCard(plan, card))
}

/**
 * Whether `board` shows `column`. The server refuses a move or new issue to a column that the board
 * it names hides (409 column_hidden), so one that its board's settings no longer take shows nowhere
 * until the server answers, as one in a repository the board no longer reads does.
 */
const showsColumn = (board: ShownBoard, column: string) =>
  board.columns.some((each) => each.key === column)

/**
 * A move, with its neighbours as the pages show them so far, ranked among every plan, and its
 * card placed on every board and plan: its column and plan from the move, the rest as the newest
 * read of it has it. The server checks only that the board reads the card's repository and shows
 * the column it goes to, and that each neighbour is in that column, so a move from a column the
 * board hides since it was made goes too, and so does one beside an issue of a repository the
 * board no longer reads, which the move keeps when no read lists it (`neighbourOf`). An Undo or
 * Retry goes from the column its notice names, so one from another column than the card is in so
 * far shows nowhere: the server refuses it, as when someone closed the card since. `made` is the
 * move as the member made it, which put the card there.
 */
const projectMove = (projecting: Projecting, write: MoveWrite, made: OrgWrite) => {
  const { plans, boards, cards } = projecting
  const madeOn = boards.get(write.board)
  const card = cards.get(write.cardMove.key)
  if (madeOn === undefined || card === undefined || !readsRepo(madeOn, card.repo)) return
  // An issue of another repository that took the name since: the server refuses the move.
  if (isAnswered(card) && card.repoId !== write.repoId) return
  if (!showsColumn(madeOn, write.cardMove.toColumn)) return
  if (write.origin !== "board" && write.fromColumn !== card.column) return
  const { target } = write.cardMove
  const place = moveNeighbours(madeOn.cards, write.cardMove, (key) =>
    neighbourOf(projecting, target, key),
  )
  const rank = place === undefined ? undefined : projectedRank(plans, card.key, place)
  if (place === undefined || rank === undefined) return
  const fields = { ...card, plan: plans.get(card.key) ?? null }
  const moved = movedCard(fields, write.cardMove.toColumn, rank, write.madeAt)
  placeCard(projecting, moved, made, givesRank(plans, card.key, place))
}

/**
 * A new issue, first in its column on the board it was made on as that board shows it so far,
 * ranked among every plan, in the sprint it was made in while the board shows that sprint active
 * so far or its plan lists it planned, as when the member's start of it was refused, since the
 * server puts it in a sprint that is not closed, and placed on every board and plan under the key
 * it shows with until the server answers.
 */
const projectCreate = (projecting: Projecting, write: CreateWrite) => {
  const madeOn = projecting.boards.get(write.board)
  const { column, repo, title } = write
  const name = repo.toLowerCase()
  if (
    madeOn === undefined ||
    !madeOn.board.repos.some((each) => each.toLowerCase() === name) ||
    !showsColumn(madeOn, column)
  ) {
    return
  }
  // The server puts it in the sprint the board showed while that sprint is not closed, and in the
  // backlog once it was closed or deleted. The board showed it active when the member made it, so
  // once the board no longer does, a read shows it ended, unless the member's start of it was
  // refused, which leaves it planned in its plan.
  const open =
    madeOn.sprint?.id === write.sprint ||
    projecting.lists.get(write.board)?.sprints.find((each) => each.id === write.sprint)?.state ===
      "planned"
  const sprint = write.sprint !== null && open ? write.sprint : null
  const before = rankedIn(projecting.plans, plannedEnd(madeOn.cards, column, "top"))
  const rank =
    before === undefined
      ? undefined
      : projectedRank(projecting.plans, write.key, { after: null, before, at: null })
  if (rank === undefined) return
  const card: NewIssueCard = {
    key: write.key,
    repo,
    repoId: null,
    number: 0,
    title,
    url: "",
    state: "open",
    labels: [],
    assignees: [],
    milestone: null,
    author: { login: "", avatarUrl: "" },
    comments: 0,
    createdAt: write.madeAt,
    updatedAt: write.madeAt,
    closedAt: null,
    column,
    plan: {
      rank,
      sprint,
      points: null,
      epic: null,
      listChanges: sprint === null ? 0 : 1,
      revision: 1,
    },
    readOnlyReason: null,
  }
  placeCard(projecting, card, write, true)
}

/**
 * Puts the plan of `card` on every plan and board as the server's answer will (`placedPlan`,
 * `withCardPlan`), which `by.rank`, when given, ranked, and an earlier write or a read otherwise.
 */
const placePlan = (
  { plans, cards, kept, boards, lists, placedBy }: Projecting,
  card: ShownCard,
  plan: CardPlan | null,
  by: Pick<PlacedBy, "rank">,
) => {
  placedBy.set(card.key, { ...placedBy.get(card.key), ...by })
  plans.set(card.key, plan)
  cards.set(card.key, { ...card, plan })
  const keptCard = kept.get(card.key)
  if (keptCard !== undefined) kept.set(card.key, { ...keptCard, plan })
  for (const [id, list] of lists) lists.set(id, placedPlan(list, { key: card.key, plan }))
  for (const [id, board] of boards) boards.set(id, withCardPlan(board, card.key, plan))
}

/**
 * A placement, with an end of its list as the plan it was made on shows it so far and the
 * neighbours it names as the pages show them, ranked among every plan, and its plan placed on every
 * plan and board as the server's answer will be (`placePlan`). The server checks only that each
 * neighbour is in the list the issue goes to, whatever board reads its repository, so a drop beside
 * an issue of a repository the board no longer reads goes too, beside the issue as the placement
 * kept it when no read lists it (`neighbourOf`); one beside an issue shown in another list, or that
 * a newer read leaves out, shows nowhere, as the server refuses it. `made` is the placement as the
 * member made it, which ranked the issue there. It names the lists the member's writes before it
 * may leave the issue in (`placedFrom`), each as it ends so far (`endsAs`), as many as its request
 * names (`namedLists`), so one from another list than the issue is in so far on the plan it was
 * made on shows nowhere: the server refuses it, as it refuses one of an issue that is closed so
 * far, which a Retry may still name.
 */
const projectPlacement = (projecting: Projecting, write: PlaceWrite, made: PlaceWrite) => {
  const { plans, cards, lists } = projecting
  const madeOn = lists.get(write.board)
  const place =
    madeOn === undefined
      ? undefined
      : resolvePlace(madeOn, write.placement, (key) =>
          neighbourOf(projecting, write.placement.target, key),
        )
  // The issue the member placed, which the key may no longer name, as once another repository took
  // the name of its own: the server refuses that placement (`issue_replaced`).
  const item = madeOn?.items.find(
    (each) => each.key === write.placement.key && sameIssue(each, write.shown),
  )
  if (place === undefined || item === undefined || item.state === "closed") return
  const from = planList(item.plan)
  const named = namedLists(placedFrom(made, projecting.endsAs, projecting.named))
  if (!named.some((list) => sameList(list, from))) return
  const after = neighbourRanked(projecting, write.placement.target, place.afterKey)
  const before = neighbourRanked(projecting, write.placement.target, place.beforeKey)
  if (after === undefined || before === undefined) return
  const beside = { after, before, at: null }
  const rank = projectedRank(plans, item.key, beside)
  if (rank === undefined) return
  const to = listMoved(from, write.placement.toSprint)
  const plan = {
    rank,
    ...to,
    points: item.plan?.points ?? null,
    epic: item.plan?.epic ?? null,
    revision: (item.plan?.revision ?? 0) + 1,
  }
  projecting.showing.set(made, { _tag: "saved", list: to })
  placePlan(
    projecting,
    cards.get(item.key) ?? item,
    plan,
    givesRank(plans, item.key, beside) ? { rank: made } : {},
  )
}

/**
 * An estimate or an epic choice, on every plan and board as the server's answer will be: the
 * issue's plan as the writes before it leave it, with the estimate's points or the chosen epic, or
 * for an issue without a plan, a plan in the backlog ranked after every plan the client knows, as
 * the server ranks it after every plan of the organization. Clearing the field of an issue without
 * a plan changes nothing, and an issue that shows nowhere shows nowhere still.
 */
const projectField = (projecting: Projecting, write: FieldWrite) => {
  const { plans, cards } = projecting
  const card = cards.get(write.key)
  if (card === undefined || !sameIssue(card, write)) return
  const plan = plans.get(card.key) ?? null
  if (plan === null && (write._tag === "Points" ? write.points : write.epic) === null) return
  const rank = projectedRank(plans, card.key, NOWHERE)
  if (rank === undefined) return
  const fields = {
    rank,
    ...planList(plan),
    points: write._tag === "Points" ? write.points : (plan?.points ?? null),
    epic: write._tag === "Epic" ? write.epic : (plan?.epic ?? null),
    revision: (plan?.revision ?? 0) + 1,
  }
  placePlan(projecting, card, fields, givesRank(plans, card.key, NOWHERE) ? { rank: write } : {})
}

/**
 * A save of a board's settings, where the member made it among the writes: from then on the board
 * and its plan show by the settings it sends, as its answer will have them, and every issue as the
 * writes before it leave it goes where they place it. A save that names another version than the
 * board's settings so far changes nothing, since the server refuses it.
 */
const projectSave = (projecting: Projecting, request: UpdateBoardRequest) => {
  const { settings, cards, boards, lists } = projecting
  const known = settings.get(request.board)
  if (known === undefined || known.saved.version !== request.version) return
  const saved = {
    ...known.saved,
    name: request.name,
    repos: request.repos,
    unreadableRepos: request.dropUnreadable ? 0 : known.saved.unreadableRepos,
    columns: request.columns,
    hidden: request.hidden,
    version: request.version + 1,
  }
  const next = savedAs(known, saved, known.readAt)
  settings.set(request.board, next)
  const board = boards.get(request.board)
  if (board !== undefined) boards.set(request.board, withCards(boardWith(board, next), cards))
  const plan = lists.get(request.board)
  if (plan !== undefined) lists.set(request.board, withBoardCards(planWith(plan, next), cards))
}

/** `plan` with `sprints` in place of its own, in the order the server answers them. */
const withSprints = (plan: ShownPlan, sprints: ReadonlyArray<Sprint>): ShownPlan => ({
  ...plan,
  sprints: [...sprints].sort(compareSprints),
})

/**
 * A write of a sprint, where the member made it among the writes, on the plan of its board as the
 * server's answer will be: a new sprint, planned at version 1 under its id below 0; a rename or
 * redate; a start, unless the plan shows another active sprint; a delete, which returns the
 * sprint's issues to the backlog on every plan and board, at their ranks, so a plan lists its
 * closed ones no more; or a close of the active sprint, which takes it off the plan and moves its
 * open issues to its rollover, a planned sprint the plan shows, or the backlog, and its closed ones
 * to the backlog, each at its rank. An issue is closed as the writes so far leave its card, so a
 * move into or out of Done before the close counts, and otherwise as the newest read has it, as the
 * server reads Forgejo after the writes before the close; its answer shows where each went. The
 * board shows a start, a change of its active sprint, and its end as its next read will
 * (`withActiveSprint`, `withSprintEnded`). A change that names another version than the sprint's so
 * far, or a sprint that is not there, changes nothing, as the server refuses it.
 */
const projectSprint = (projecting: Projecting, write: SprintWrite) => {
  const { lists, cards, plans } = projecting
  const plan = lists.get(write.board)
  if (plan === undefined) return
  if (write._tag === "SprintCreate") {
    const sprint: Sprint = {
      id: write.sprint,
      board: write.board,
      ...write.fields,
      state: "planned",
      version: 1,
      done: null,
    }
    lists.set(write.board, {
      ...withSprints(plan, [...plan.sprints, sprint]),
      unlisted: { ...plan.unlisted, [sprint.id]: 0 },
    })
    return
  }
  const known = plan.sprints.find(
    (sprint) =>
      sprint.id === write.sprint && sprint.version === write.version && sprint.state !== "closed",
  )
  if (known === undefined) return
  const others = plan.sprints.filter((sprint) => sprint !== known)
  const board = projecting.boards.get(write.board)
  if (write._tag === "SprintUpdate") {
    const changed = { ...known, ...write.fields, version: known.version + 1 }
    lists.set(write.board, withSprints(plan, [...others, changed]))
    if (board !== undefined) projecting.boards.set(write.board, withActiveSprint(board, changed))
    return
  }
  if (write._tag === "SprintStart") {
    if (known.state !== "planned" || others.some((sprint) => sprint.state === "active")) return
    const started = { ...known, state: "active" as const, version: known.version + 1 }
    lists.set(write.board, withSprints(plan, [...others, started]))
    if (board !== undefined) projecting.boards.set(write.board, withActiveSprint(board, started))
    return
  }
  let rollover: number | null = null
  if (write._tag === "SprintClose") {
    if (known.state !== "active") return
    const into = others.find((sprint) => sprint.id === write.rollover && sprint.state === "planned")
    if (write.rollover !== null && into === undefined) return
    rollover = write.rollover
  }
  const { [known.id]: closedUnlisted, ...kept } = plan.unlisted
  // The sprint's issues the plan leaves out may roll over too, so the rollover's count is unknown.
  const unlisted = Object.fromEntries(
    Object.entries(kept).filter(
      ([id]) => rollover === null || closedUnlisted === 0 || Number(id) !== rollover,
    ),
  )
  lists.set(write.board, { ...withSprints(plan, others), unlisted })
  const moves = new Map<string, InList>()
  projecting.ending.set(write, moves)
  /**
   * Where the write moves an issue of the sprint: a deletion, and a close without a rollover, to
   * the backlog. A close finishes, to the backlog, only an issue closed under a name the board
   * reads (`readsRepo`), as the server finishes only the closed issues of the repositories it reads
   * under the board's names, and rolls every other over, closed or not. An issue a write kept is as
   * it kept it (`kept`), never as another repository's issue that an older read lists under its key.
   * Any other is as the writes so far leave the card the pages show under its key, so a move into or
   * out of Done before the close counts, else as the newest read has it.
   */
  const movedTo = (issue: ShownCard | undefined) => {
    const finished = issue?.state === "closed" && readsRepo(plan, issue.repo)
    return rollover !== null && !finished ? rollover : null
  }
  for (const [key, card] of projecting.kept) {
    if (card.plan?.sprint === known.id) {
      const to = movedTo(card)
      projecting.kept.set(key, { ...card, plan: { ...card.plan, ...listMoved(card.plan, to) } })
    }
  }
  for (const [key, itemPlan] of plans) {
    if (itemPlan?.sprint !== known.id) continue
    const card = cards.get(key)
    const issue = projecting.identities.get(key)
    const moved = { ...itemPlan, ...listMoved(itemPlan, movedTo(card ?? issue)) }
    if (issue !== undefined) moves.set(identityOf(issue), planList(moved))
    plans.set(key, moved)
    if (card === undefined) continue
    const returned = { ...card, plan: moved }
    cards.set(key, returned)
    for (const [id, list] of lists) lists.set(id, withBoardCard(list, returned))
    for (const [id, board] of projecting.boards) {
      projecting.boards.set(id, withCardPlan(board, key, moved))
    }
  }
  const ended = projecting.boards.get(write.board)
  if (ended !== undefined) projecting.boards.set(write.board, withSprintEnded(ended, known.id))
}

/**
 * `view`, a plan as it shows, with each sprint's `unlisted` as the server will count it, which
 * counts every issue of the sprint that is no item. Where the board's newest settings, as a save on
 * its way or newer settings have them, read other repositories than its own `read`, or the page
 * names an issue the read may have counted without naming it (`countedUnnamed`): the page cannot
 * tell which of those issues it names now, and a sprint the read counted any issue of leaves
 * `unlisted` until a read counts them again, while one it counted none of still has none. Each issue
 * the read lists that the view lists under no name counts in its sprint (`withLeftCounted`), as its
 * own plan has it (`planOf`), when the board no longer reads its repository, or when it is under
 * another key than the read's or none (`renamed`): a newer read lists it under its repository's new
 * name, or another repository's issue under the key. So does each issue an answer took off the
 * read (`CachedPlan.takenOff`), which the read's counts do not count, once, and none the view lists
 * again, as once its repository took its old name back.
 */
const withUnlistedOff = (
  view: ShownPlan,
  read: CachedPlan,
  planOf: (card: BoardCard) => CardPlan | null | undefined,
  renamed: (card: BoardCard) => string | undefined,
): ShownPlan => {
  const settled = view.board === read.board
  const enters =
    (!settled &&
      view.board.repos.some((repo) => readsRepo(view, repo) && !readsRepo(read, repo))) ||
    countedUnnamed(view, read)
  const counted = enters
    ? {
        ...view,
        unlisted: Object.fromEntries(
          Object.entries(view.unlisted).filter(([, count]) => count === 0),
        ),
      }
    : view
  const left = read.items.filter(
    (item) => renamed(item) !== item.key || (!settled && !readsRepo(view, item.repo)),
  )
  return withLeftCounted(counted, [...left, ...(read.takenOff ?? [])], planOf)
}

/**
 * Whether the page names an issue with a plan of a repository whose issues `read` did not list
 * (`Plan.readRepos`): one `view` lists, as once that repository took a name the read reads, one the
 * read lists, which an answer stored on it put there, or one an answer took off it since
 * (`CachedPlan.takenOff`). The read counted every sprint issue of such a repository without naming
 * it, in the sprint it was in then, which the page cannot tell, so it cannot tell whether that
 * count holds the issue, whatever happened since. An issue without a plan never had one, so the read
 * counted it in no sprint.
 */
const countedUnnamed = (view: ShownPlan, read: CachedPlan) => {
  const listed = new Set(read.readRepos.map(({ repoId }) => repoId))
  return [...view.items, ...read.items, ...(read.takenOff ?? [])].some(
    (item) => isAnswered(item) && item.plan !== null && !listed.has(item.repoId),
  )
}

/**
 * Every cached board and plan of the organization as it shows: `reads` with `queue`'s writes on
 * their way, in the order the member made them. What a write sends never comes from here
 * (`sentMove`, `sentCreate`, `sentPlacement`, `sentEstimate`) but where the page showed the issue,
 * which a move made on the board names (`seenFrom`) and a placement only when the client cannot
 * tell where the issue is (`placedFrom`): a projection that is wrong shows a wrong picture until
 * the next read, or the write earns a refusal, and nothing is saved from it.
 *
 * One projection serves every board and plan, so they agree on the issues they share. A board and
 * its plan show by the board's newest settings that a read of either, or the answer to a save,
 * has: its repositories, its columns, and those it hides. A save of them on its way shows from
 * where the member made it among the writes (`projectSave`). Each issue shows on every board and
 * plan as the newest read that lists it has it, by the rules that place an answer (`withCards`,
 * `withBoardCards`): its fields, its plan, its column, and whether a board or plan shows it at
 * all. An issue that a newer read leaves out, though that read would show it as the newest read
 * that lists it has it, shows nowhere until a read lists it: someone moved or closed it since, and
 * no read has shown where it went, so no drop names it as a neighbour.
 *
 * Then each write in turn names its neighbours on the board or plan it was made on, as the writes
 * before it leave it, an end of a list as the planned card there, and is ranked once among every
 * plan the client knows, as the server ranks it among every plan of the organization: directly
 * after or before a neighbour there is directly after or before it in any set of cards that holds
 * it, so the plans the client cannot see never change the order it shows. Its card or plan then
 * goes on every board and plan as the server's answer will, and off those that do not show it. A
 * new issue shows under a key of its own, first in its column, until the server answers with its
 * number, and a write dropped beside it names the number once the server has answered. An estimate
 * names no neighbour: it sets the points of the issue's plan, and gives an issue without one a plan
 * in the backlog after every plan the client knows (`projectField`). A placement puts its issue in
 * the list it goes to, a sprint's or the backlog, and shows nowhere once the issue is in none of
 * the lists it names (`placedFrom`), with each write of the member's still on its way taken as
 * saved where it shows, and as one that may have been saved where it does not (`endsAs`), since a
 * read may already have it saved. A write of a sprint shows from where the member made it among the
 * writes (`projectSprint`): a new sprint under an id of its own, a change at the version it names,
 * a deletion that puts the sprint's issues back in the backlog at their ranks, and a close that
 * moves its open issues to its rollover and its closed ones to the backlog. A projected rank
 * is only ever compared with ranks of the same projection, and never leaves it: no request, Undo,
 * cache, or held board carries one. A write whose board or plan is not cached, that will not be
 * sent (`refusal`), or that the server will refuse, leaves its issue where it is until the server
 * answers. Without writes, and with reads that agree, each board and plan is the one read. The
 * views also say which write put each issue where they show it (`placedBy`): a drop the member
 * makes beside the issue rests on it.
 */
export const project = (reads: OrgReads, queue: OrgQueue): OrgViews => {
  const newestPlanned = newestPlans(reads)
  const listings = resolveListings(reads, newestPlanned)
  const newest = listings.shown
  const keptRead = keptNeighbours(queue, listings)
  const { gone } = goneIssues(reads, listings.byIssue.values())
  const keptGone = goneIssues(reads, keptRead.values()).gone
  const shown = new Map(
    [...newest].flatMap(([key, seen]) => (gone.has(seen) ? [] : [[key, seen.data] as const])),
  )
  const settings = newestSettings(reads)
  const boards = new Map<string, ShownBoard>()
  for (const [id, { data }] of reads.boards) {
    const cards = onlyShown(data.cards, shown)
    const board = boardWith(cards === data.cards ? data : { ...data, cards }, settings.get(id))
    boards.set(id, withCards(board, shown))
  }
  const lists = new Map<string, ShownPlan>()
  for (const [id, { data }] of reads.plans) {
    const items = onlyShown(data.items, shown)
    const plan = planWith(items === data.items ? data : { ...data, items }, settings.get(id))
    lists.set(id, withBoardCards(plan, shown))
  }
  const plans = new Map(
    [...newest, ...[...keptRead].filter(([key]) => !newest.has(key))].map(
      ([key, { data }]) => [key, data.plan] as const,
    ),
  )
  const kept = new Map(
    [...keptRead].flatMap(([key, card]) =>
      keptGone.has(card) || accessLost(reads, card) ? [] : [[key, card.data] as const],
    ),
  )
  const onTheirWay = new Set<OrgWrite | SprintWrite>([
    ...queue.pending,
    ...queue.changing.flatMap((change) => (change._tag === "Sprint" ? [change.write] : [])),
  ])
  const showing = new Map<PlaceWrite, Ended>()
  const ending = new Map<SprintEnd, ReadonlyMap<string, InList>>()
  const ended = endedAs(queue)
  const projecting: Projecting = {
    plans,
    cards: new Map(shown),
    kept,
    settings,
    boards,
    lists,
    placedBy: new Map(),
    showing,
    ending,
    identities: new Map([...keptRead, ...newest].map(([key, { data }]) => [key, data] as const)),
    endsAs: (earlier, issue) => {
      if (!onTheirWay.has(earlier)) return ended(earlier, issue)
      if (earlier._tag === "Place") return showing.get(earlier) ?? { _tag: "unknown" }
      const list = ending.get(earlier)?.get(identityOf(issue))
      return list === undefined ? { _tag: "unknown" } : { _tag: "saved", list }
    },
    named: new Map(),
  }
  let changed = 0
  /** Shows the changes of boards the member made before the first `count` writes, in turn. */
  const changeBefore = (count: number) => {
    for (const change of queue.changing.slice(changed)) {
      if (change.after > count) return
      changed += 1
      if (change._tag === "Settings") projectSave(projecting, change.request)
      else projectSprint(projecting, change.write)
    }
  }
  // A write refused at its turn has failed by the turns of the writes after it, so a write that
  // rests on it is refused too, and shows nowhere either.
  const failed = new Map(queue.failed)
  for (const [index, made] of queue.pending.entries()) {
    changeBefore(index)
    const refused = refusal(made, { ...queue, failed })
    if (refused !== undefined) {
      failed.set(made, refused)
      continue
    }
    const write = withSavedKeys(made, queue.created)
    // A drop rests on the write as the member made it, not on the copy that names saved keys.
    if (write._tag === "Move") projectMove(projecting, write, made)
    else if (write._tag === "Create") projectCreate(projecting, write)
    else if (isFieldWrite(write)) projectField(projecting, write)
    else if (made._tag === "Place") projectPlacement(projecting, write, made)
  }
  changeBefore(queue.pending.length)
  const renamed = renamedIn(newest)
  const ends = [...ending.keys()]
  // An issue under a key has its plan as the writes on their way leave it; one under none, its
  // newest, which only the deletions and closes of sprints on their way change, since they move
  // every issue of their sprint: a deletion to the backlog, and a close to its rollover, closed or
  // not, since the issue is under none of the names the board reads, and the server finishes only
  // the closed issues of the repositories it reads under them (`movedTo` in `projectSprint`).
  const planOf = (card: BoardCard) => {
    const key = renamed(card)
    if (key !== undefined) return plans.get(key)
    let plan = newestPlanned.get(identityOf(card))
    for (const end of ends) {
      if (plan == null || plan.sprint !== end.sprint) continue
      plan = { ...plan, ...listMoved(plan, end._tag === "SprintClose" ? end.rollover : null) }
    }
    return plan
  }
  for (const [id, view] of projecting.lists) {
    const read = reads.plans.get(id)
    if (read !== undefined) {
      projecting.lists.set(id, withUnlistedOff(view, read.data, planOf, renamed))
    }
  }
  return {
    boards: projecting.boards,
    plans: projecting.lists,
    placedBy: projecting.placedBy,
    owners: reads.owners,
  }
}
