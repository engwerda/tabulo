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
import { optimisticRank, type RankedKey, rankOrder } from "../../shared/card-order.ts"
import { inBoardWindow, listedSince } from "../../shared/closed-window.ts"
import { RequestFailed } from "../api.ts"
import { replacedAt } from "../issue/panel-issue.ts"
import {
  type CachedPlan,
  compareSprints,
  knownFull,
  listsCard,
  listsInWindow,
  placedPlan,
  planLists,
  type RolledUnnamed,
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
  namesRepo,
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
  movedBy,
  type OrgQueue,
  type OrgWrite,
  type PlacedBy,
  type PlaceWrite,
  refusal,
  type SavedAnswer,
  type SeenCard,
  type SprintEnd,
  type SprintWrite,
  sentFrom,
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
 * An issue as a read or answer had it (`OrgReads.seen`): a read's names the view it read
 * (`from`), and an answer's none.
 */
export type Sighting = SeenCard & { readonly from?: ReadRef }

/**
 * When a listing of an issue was read: when its read was sent and its answer came, or when the
 * answer to a write came.
 */
export type ListedAt = { readonly readAt: number; readonly landedAt: number }

/** Whether a listing read at `a` says no more than one read at `b`: sent and answered no later. */
export const noNewerThan = (a: ListedAt, b: ListedAt) =>
  a.readAt <= b.readAt && a.landedAt <= b.landedAt

/**
 * A listing of an issue that a read sent after its answer came left out where it would show it:
 * when that listing's read was sent (`readAt`), when the read that left it out was (`leftAt`), and
 * the sprints the issue's newest plan must have it in for that read to show it, or null when it
 * would show it in any list (`ifIn`, `leftOutWith`), since a read lists a closed issue by its
 * sprint (`OrgReads.dead`).
 */
export type LeftOut = {
  readonly readAt: number
  readonly leftAt: number
  readonly ifIn: ReadonlyArray<number> | null
}

/** Whether the read that left out a listing, as `death` has it, would show its issue with `plan`. */
export const leftOutWith = (death: LeftOut, plan: CardPlan | null) =>
  death.ifIn === null || (plan?.sprint != null && death.ifIn.includes(plan.sprint))

/**
 * Whether `listing` says no more of where its issue is once `death` was read: sent no later than
 * the listing that read left out, and answered before that read was sent, so that read is newer.
 */
export const refutedBy = (listing: ListedAt, death: LeftOut) =>
  listing.readAt <= death.readAt && listing.landedAt < death.leftAt

/**
 * Whether a repository is archived, as a read or answer that had an issue of it had it, with when
 * that read was sent or that answer came (`OrgReads.archived`).
 */
export type ArchivedAsSeen = { readonly archived: boolean; readonly readAt: number }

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
 * A plan the server answered of an issue, or none (null), and when it last said so: the latest a
 * read that listed it so was sent, or an answer that named it so came, on the clock that dates reads
 * (`at`). Besides, when the first source that had it came, a read's own answer or a write's (`came`),
 * and when the last read that had it, by its own answer, was sent (`sent`): the issue had that
 * revision at every moment of the server's between them, since every write of a plan raises it.
 */
export type PlanSeen = {
  readonly plan: CardPlan | null
  readonly at: number
  readonly came?: number
  readonly sent?: number
}

/**
 * What a board or plan read's own answer found of sprints at one moment of the server's, between
 * when it was sent and when it came (`sentAt`, `landedAt`, on the clock that dates reads): the
 * sprints open then, as its plans named them or as a board's active one (`open`); each board whose
 * active sprint it found, none null (`active`): a board read's own, a plan read's own board's by its
 * `sprints`, and each other board's sprint a plan read's items are in that it found active
 * (`Plan.otherSprints`); and each sprint it found planned, with its board (`planned`): a plan read's
 * own board's by its `sprints`, which it read at another moment than its items, and each other
 * board's of `Plan.otherSprints`; the version it found of each sprint it read whole (`versions`), a
 * board read's active sprint, a plan read's own `sprints`, and its `otherSprints`, which every change
 * of the sprint raises; the revision it found of each issue it lists, by identity, 0 for one without
 * a plan (`revisions`), which every write of a plan raises, none of a plan read's own `sprints`; and
 * the board whose every open sprint it found (`openOf`), a plan read's own by its `sprints` and a
 * History read's, so each other sprint of that board was not made yet or had ended; and the
 * sprints it found ended, with their board (`ended`), a History read's closed ones.
 */
export type SprintsSeen = {
  readonly sentAt: number
  readonly landedAt: number
  readonly open: ReadonlyArray<number>
  readonly active: ReadonlyArray<{ readonly board: string; readonly sprint: number | null }>
  readonly planned: ReadonlyArray<{ readonly board: string; readonly sprint: number }>
  readonly versions: ReadonlyArray<{ readonly sprint: number; readonly version: number }>
  readonly revisions: ReadonlyMap<string, number>
  readonly openOf?: string
  /** The sprints it found closed, as History lists them. */
  readonly ended?: ReadonlyArray<{ readonly board: string; readonly sprint: number }>
  /** The board every closed sprint of which it found (`ended`), as History lists fewer than 12. */
  readonly closedOf?: string
  /**
   * The board of each sprint it found that no other fact of it names the board of, as a plan read's
   * item in a sprint its `otherSprints` leaves out, which is the plan's own board's.
   */
  readonly boards?: ReadonlyArray<{ readonly board: string; readonly sprint: number }>
  /**
   * What the same read found of sprints at an earlier moment of the server's, as a plan read's own
   * board's open sprints, which `loadPlan` reads before its items' plans.
   */
  readonly earlier?: SprintsSeen
}

/**
 * A board or plan read's own answer, which the server read in one batch, at one moment, on its way
 * with a close of the member's: what it found of sprints and each issue's revision (`SprintsSeen`).
 */
export type ReadBatch = SprintsSeen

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
  /**
   * Every plan the server answered of each issue this session, by identity, one of each revision,
   * and none for one it answered without a plan, each with when it last said so (`keepNewestPlans`).
   */
  readonly history: ReadonlyMap<string, ReadonlyArray<PlanSeen>>
  /**
   * Each board and plan read's own answer this session that was on its way with a close of the
   * member's, in the order they came (`keepNewestPlans`), by which the views tell which side of the
   * close the server read it on (`closeOrder`).
   */
  readonly batches: ReadonlyArray<ReadBatch>
  /**
   * What the board and plan reads' own answers this session found of sprints (`keepNewestPlans`):
   * of each set of facts, the read whose answer came first and the one sent last, of the newest
   * sets, by which the views order the reads on their way with a close (`closeOrder`).
   */
  readonly sprintsSeen: ReadonlyArray<SprintsSeen>
  /**
   * Each issue's listings this session that may still be its newest, by identity (`keepLastSeen`):
   * each read's or answer's that no other was both sent and answered after, and that no read left
   * out since, also once a newer read of its view replaced it.
   */
  readonly seen: ReadonlyMap<string, ReadonlyArray<Sighting>>
  /**
   * Each listing of an issue that a read sent after its answer came left out where it would show
   * it with some plan, by the issue's identity (`keepLastSeen`): while the issue's newest plan is
   * one with which that read would show it (`leftOutWith`), every listing of the issue sent no
   * later and answered before that read was sent says no more of where it is now (`refutedBy`),
   * also once that read was replaced.
   */
  readonly dead: ReadonlyMap<string, ReadonlyArray<LeftOut>>
  /**
   * Whether each repository is archived, by its id, as the newest read or answer this session that
   * had any issue of it had it (`keepLastSeen`), which no read that leaves that issue out takes away.
   */
  readonly archived: ReadonlyMap<number, ArchivedAsSeen>
  readonly owners: NameOwners
  /**
   * The names the server answered are another repository's than the one a write or panel read
   * named, with when, as the session heard them (`learnAsked`, `replacedAt`).
   */
  readonly replaced: ReadonlyMap<string, number>
  /**
   * The lowest id of a sprint the page knows was made this session, of any organization: one the
   * member's saved add made (`keepMadeFrom`), or one that a read this session found not made yet by
   * every order the page knows of the reads (`madeAmong` of each organization's `sprintsSeen`).
   * Every sprint of it or a higher id was made since list changes are counted, since sprints' ids
   * grow table-wide as they are made (`AUTOINCREMENT`).
   */
  readonly madeFrom?: number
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
 * it: `repo` null for none, as a write's answer that named the repository under another
 * organization's name, as after a transfer, said (`learnHeard`).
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
 * The server's word, said `at`, that one answer or read named the name `name` of the organization,
 * lowercased, under the repositories `repoIds`, and under two of them or more, or one of them under
 * another name too, or none: it read the name, or a repository's names, before and after a change,
 * and does not tell which of them has the name now, only that each of `repoIds` had it at some
 * moment of the answer (`saidAtOnce`).
 */
export type NameContest = {
  readonly name: string
  readonly repoIds: ReadonlyArray<number>
  readonly at: number
}

/**
 * Which repository has each name of the organization, lowercased, and which name each repository
 * has, or that it has none: the newest claim of each name (`byName`) and of each repository
 * (`byRepo`) (`withNameClaims`). A repository has a name only while both say so (`hasName`): a
 * claim of a newer name of the repository, or that it has none, takes the older one from it,
 * whatever repository the server said nothing of since has the older one now. A claim that a
 * repository has no name gives no name to any repository. A name the newest word of it names
 * ambiguously (`NameContest`) is contested (`contested`) until a newer claim of it: only the
 * repositories that word named under it may have it for a Forgejo link (`ownerIds`), while the
 * views keep showing issues by the claims (`hasName`).
 */
export type NameOwners = {
  readonly byName: ReadonlyMap<string, NameClaim>
  readonly byRepo: ReadonlyMap<number, RepoClaim>
  readonly contested: ReadonlyMap<string, NameContest>
}

/** No claim of any name. */
export const NO_NAME_CLAIMS: NameOwners = {
  byName: new Map(),
  byRepo: new Map(),
  contested: new Map(),
}

/**
 * The ids of the repositories that may have the name `repo`, an `owner/name` of the organization
 * `org` in any case, by the newest word of the name: the one its newest claim gives it to
 * (`NameOwners.byName`), or every one a newer answer that named it ambiguously named under it
 * (`NameOwners.contested`); none for a name the server said nothing of this session. A Forgejo
 * address of a repository by a name any other of them may have would open that one's page
 * (`claimedTaken`), as on a board held still that shows a card a newer read or answer displaced.
 */
export const ownerIds = (org: string, owners: NameOwners, repo: string): ReadonlyArray<number> => {
  const owner = `${orgKey(org)}/`
  const name = repo.toLowerCase()
  if (!name.startsWith(owner)) return []
  const bare = name.slice(owner.length)
  const contest = owners.contested.get(bare)
  if (contest !== undefined) return contest.repoIds
  const claim = owners.byName.get(bare)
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

/**
 * Whether the server refused a write or read under the name `fullName`, an `owner/name` of the
 * organization, as another repository's than `repoId` (`OrgReads.replaced`), and no claim since
 * (`NameOwners.byName`) gave the name to that repository again.
 */
export const refusedName = (
  owners: NameOwners,
  replaced: ReadonlyMap<string, number>,
  fullName: string,
  repoId: number,
) => {
  const refused = replacedAt(replaced, fullName, repoId)
  if (refused === undefined) return false
  const owner = owners.byName.get(fullName.slice(fullName.indexOf("/") + 1).toLowerCase())
  return owner === undefined || owner.repoId !== repoId || owner.at <= refused
}

/**
 * Whether the repository `repoId` has the name `fullName`, an `owner/name` of the organization, by
 * the newest word the page has: the claims (`hasName`) and no refusal since (`refusedName`).
 */
export const holdsName = (
  owners: NameOwners,
  replaced: ReadonlyMap<string, number>,
  fullName: string,
  repoId: number,
) =>
  hasName(owners, fullName.slice(fullName.indexOf("/") + 1), repoId) &&
  !refusedName(owners, replaced, fullName, repoId)

/** The `owner/name` of the repository an issue's key `owner/name#number` names. */
const fullNameOf = (key: string) => key.slice(0, key.lastIndexOf("#"))

/** Whether `claim` replaces `known`, the claim kept of its name or of its repository. */
const replaces = (known: RepoClaim | undefined, claim: RepoClaim) =>
  known === undefined ||
  known.at < claim.at ||
  (known.at === claim.at && (known.repoId !== claim.repoId || known.name !== claim.name))

/**
 * What `named`, the repositories' names and ids one answer or read said at once, says of each name
 * and repository: the claims it makes (`claims`), each of a name it names one repository under
 * and of a repository it names under that name alone, and the names it contests as of `at`
 * (`contests`, `NameContest`), each name it names otherwise, under two repositories or more or of a
 * repository it names under another name too, or none (`RepoName`), with the repositories it names
 * under it. The server read those at different times, as a rename between its reads of two
 * repositories or of one gave a name to another repository, so the answer does not tell which of
 * them is the newer; each repository it names under a name had the name at some moment of it,
 * which every older claim of the name by another repository no longer outweighs.
 */
const saidAtOnce = (named: Iterable<RepoName>, at: number) => {
  const said = [...named]
  const ids = new Map<string, Set<number>>()
  const names = new Map<number, Set<string | null>>()
  for (const { repo, repoId } of said) {
    const name = repo?.toLowerCase() ?? null
    if (name !== null) ids.set(name, (ids.get(name) ?? new Set()).add(repoId))
    names.set(repoId, (names.get(repoId) ?? new Set()).add(name))
  }
  const plain = ({ repo, repoId }: RepoName) =>
    (repo === null || ids.get(repo.toLowerCase())?.size === 1) && names.get(repoId)?.size === 1
  const contested = new Set(
    said.flatMap((each) => (each.repo === null || plain(each) ? [] : [each.repo.toLowerCase()])),
  )
  return {
    claims: said.filter(plain),
    contests: [...contested].map(
      (name): NameContest => ({
        name,
        repoIds: [...(ids.get(name) ?? [])].sort((a, b) => a - b),
        at,
      }),
    ),
  }
}

/** Whether `contest` replaces `known`, the contest kept of its name. */
const contests = (known: NameContest | undefined, contest: NameContest) =>
  known === undefined ||
  known.at < contest.at ||
  (known.at === contest.at && known.repoIds.join() !== contest.repoIds.join())

/**
 * `owners` with each of `named`, a repository's name and id the server answered, said `at`, in
 * place of the claim of its name and of the claim of its repository that is older (`RepoClaim`);
 * of a repository it names in no name of the organization (`RepoName`), only of the repository's;
 * `owners` itself when none is. A claim keeps its name and repository until a newer one, whatever
 * reads the cache holds since: a read sent later says what the server had later, though a read
 * sent before another's answer came may still reach the server after it, so this is the page's best
 * guess, as it is of Forgejo's facts (`goneIssues`). Of `named`, it takes only what it says
 * unambiguously (`saidAtOnce`): two repositories under one name, or one repository under two
 * names, claim nothing, and the claims kept stand until another answer or read says which. Each
 * name it names so is contested as of `at` (`NameContest`), unless a claim or contest of the name
 * is newer, until a claim of it newer than that (`NameOwners.contested`), which the views do not
 * read: only Forgejo links do (`ownerIds`).
 */
export const withNameClaims = (
  owners: NameOwners,
  named: Iterable<RepoName>,
  at: number,
): NameOwners => {
  const said = saidAtOnce(named, at)
  let byName: Map<string, NameClaim> | undefined
  let byRepo: Map<number, RepoClaim> | undefined
  let contested: Map<string, NameContest> | undefined
  for (const { repo, repoId } of said.claims) {
    const name = repo?.toLowerCase() ?? null
    const claim = { name, repoId, at }
    if (name !== null && replaces((byName ?? owners.byName).get(name), claim)) {
      byName ??= new Map(owners.byName)
      byName.set(name, { name, repoId, at })
      const contest = (contested ?? owners.contested).get(name)
      if (contest !== undefined && contest.at < at) {
        contested ??= new Map(owners.contested)
        contested.delete(name)
      }
    }
    if (replaces((byRepo ?? owners.byRepo).get(repoId), claim)) {
      byRepo ??= new Map(owners.byRepo)
      byRepo.set(repoId, claim)
    }
  }
  for (const contest of said.contests) {
    const claim = (byName ?? owners.byName).get(contest.name)
    if (claim !== undefined && claim.at > at) continue
    if (!contests((contested ?? owners.contested).get(contest.name), contest)) continue
    contested ??= new Map(owners.contested)
    contested.set(contest.name, contest)
  }
  return byName === undefined && byRepo === undefined && contested === undefined
    ? owners
    : {
        byName: byName ?? owners.byName,
        byRepo: byRepo ?? owners.byRepo,
        contested: contested ?? owners.contested,
      }
}

/**
 * Every listing of an issue that the cached reads have, and that a read the cache replaced since
 * had as the session keeps it (`OrgReads.seen`), resolved once: each issue as the newest
 * read that lists it has it, and when, by its identity and by its key (`newestListings`), and which
 * read it is; a tie keeps the read met first. A read sent later may still reach the server first,
 * so that order decides only Forgejo's facts of the issue, the name it is under among them, and
 * which reads leave it out (`goneIssues`). An issue shows under one key at most (`shown`), and only
 * while its repository has the name the key names (`OrgReads.owners`) and no refusal since says
 * another repository has it (`refusedName`), never the name a read from
 * before a rename or transfer of its repository lists it under (`renamedIn`). Its plan is its
 * newest by its identity (`newestPlans`), whatever order the reads reached the server in, but as
 * the newest read that lists it has it (`sighted`), which a drop's kept copy is weighed by
 * (`keptNeighbours`). Plans are compared by the issue's identity, never by its key, which names
 * another issue once a repository takes the name of one renamed away.
 */
export const resolveListings = (reads: OrgReads, plans = newestPlans(reads)) => {
  const listings: Array<NewestCard> = []
  const take = (cards: ReadonlyArray<BoardCard>, from: ReadRef, read: Read<unknown>) => {
    const { readAt, landedAt = readAt } = read
    for (const card of cards) listings.push({ data: card, readAt, landedAt, from })
  }
  for (const [board, read] of reads.boards) take(read.data.cards, { kind: "board", board }, read)
  for (const [board, read] of reads.plans) take(read.data.items, { kind: "plan", board }, read)
  // A read the cache replaced since, as once its repository's listing failed, still lists the
  // issue as it did, and an answer to a write as it came (`OrgReads.seen`); a cached read of the
  // same time is met first.
  for (const sightings of reads.seen.values()) {
    for (const { data, readAt, landedAt = readAt, from } of sightings) {
      listings.push(
        from === undefined ? { data, readAt, landedAt } : { data, readAt, landedAt, from },
      )
    }
  }
  const { byIssue, byKey, shown } = newestListings(
    listings,
    reads.owners,
    reads.replaced,
    deadIn(reads, plans),
  )
  const sighted: ReadonlyMap<string, NewestCard> = new Map(byIssue)
  // Each issue's newest listing with its newest plan; a listing that shows is its issue's newest.
  for (const [id, seen] of byIssue) {
    const plan = plans.get(id) ?? null
    if (plan !== seen.data.plan) byIssue.set(id, { ...seen, data: { ...seen.data, plan } })
  }
  for (const [key, seen] of shown) shown.set(key, byIssue.get(identityOf(seen.data)) ?? seen)
  return { byIssue, byKey, shown, sighted }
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
 * `listings` resolved: each issue's newest listing by its identity, whatever key it has, one that
 * says no more of where it is (`leftOut`) only when every listing of it is so (`byIssue`); each
 * key's newest listing, whichever issue it lists (`byKey`); and, by key, each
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
  replaced: ReadonlyMap<string, number>,
  leftOut: (listing: L) => boolean = () => false,
) => {
  const byIssue = new Map<string, L>()
  const byKey = new Map<string, L>()
  for (const listing of listings) {
    const id = identityOf(listing.data)
    const issue = byIssue.get(id)
    const later =
      issue === undefined ||
      (leftOut(issue) === leftOut(listing) ? listing.readAt > issue.readAt : leftOut(issue))
    if (later) byIssue.set(id, listing)
    const atKey = byKey.get(listing.data.key)
    if (atKey === undefined || listing.readAt > atKey.readAt) byKey.set(listing.data.key, listing)
  }
  const shown = new Map<string, L>()
  for (const listing of byIssue.values()) {
    const { repo, repoId, key } = listing.data
    const refused = repoId !== null && refusedName(owners, replaced, fullNameOf(key), repoId)
    if (hasName(owners, repo, repoId) && !refused) shown.set(key, listing)
  }
  return { byIssue, byKey, shown }
}

/** The listings of `reads` resolved (`resolveListings`). */
type Listings = ReturnType<typeof resolveListings>

/**
 * Whether each repository is archived, by its id, as the newest read that lists any issue of it
 * has it (`readOnlyReason`): a read gives every issue it lists of a repository that repository's
 * state, so a newer read of another issue of it says more than an older one of the issue itself.
 * A read or answer this session still says it once no read lists that issue (`OrgReads.archived`).
 */
const archivedRepos = (listings: Iterable<SeenCard>, seen: ReadonlyMap<number, ArchivedAsSeen>) => {
  const newest = new Map(seen)
  for (const { data, readAt } of listings) {
    const known = newest.get(data.repoId)
    if (known === undefined || readAt > known.readAt) {
      newest.set(data.repoId, { archived: data.readOnlyReason !== null, readAt })
    }
  }
  return newest
}

/**
 * `card` with its repository archived or open as the newest read or answer of any of its issues
 * has it (`archivedRepos`), which the server goes by.
 */
const withRepoState = (
  card: BoardCard,
  archived: ReadonlyMap<number, ArchivedAsSeen>,
): BoardCard => {
  const now = archived.get(card.repoId)?.archived
  if (now === undefined || now === (card.readOnlyReason !== null)) return card
  return { ...card, readOnlyReason: now ? "archived" : null }
}

/**
 * An issue as the newest read that lists it has it, when that read landed, and which read it is.
 */
type NewestCard = SeenCard & { readonly landedAt: number; readonly from?: ReadRef }

/**
 * Whether a read that left the issue out where it would show it with its newest plan, `plans`',
 * sent after the answer of a listing of it sent no earlier than `listing` came, was sent after
 * `listing`'s answer came too, so `listing` says no more of where it is now (`OrgReads.dead`,
 * `leftOutWith`, `refutedBy`).
 */
const deadIn = (reads: OrgReads, plans: ReadonlyMap<string, CardPlan | null>) => {
  const at = deadAt(reads, plans)
  return (listing: SeenCard) => at(listing) !== undefined
}

/** When the last read that `deadIn` says left out `listing` was sent, or undefined if none. */
const deadAt =
  (reads: OrgReads, plans: ReadonlyMap<string, CardPlan | null>) =>
  ({ data, readAt, landedAt = readAt }: SeenCard) => {
    const id = identityOf(data)
    const plan = plans.get(id) ?? null
    return latest(
      (reads.dead.get(id) ?? []).flatMap((death) =>
        leftOutWith(death, plan) && refutedBy({ readAt, landedAt }, death) ? [death.leftAt] : [],
      ),
    )
  }

/** The latest of `times`, or undefined if none. */
const latest = (times: ReadonlyArray<number>) =>
  times.length === 0 ? undefined : Math.max(...times)

/**
 * The key each issue shows under (`Listings.shown`), by its identity, for a card a read lists:
 * another key than the card's once a newer read lists the issue under its repository's new name;
 * undefined once it is under none, as when a newer read read the name the newest read that lists
 * it has as another repository's (`newestListings`).
 */
const renamedIn = (shown: ReadonlyMap<string, SeenCard>) => {
  const keys = new Map([...shown.values()].map(({ data }) => [identityOf(data), data.key]))
  return (card: IssueIdentity) => keys.get(identityOf(card))
}

/**
 * The issues each move and placement on its way was dropped beside (`beside`) as the member saw
 * them, where that is newer than every read that lists them now, as once a read under settings
 * without their repository replaced the newest one that did: each as the newest read had it when
 * the member made the drop, with the server's answers to the writes the drop rests on that were
 * saved since, which that read lost too, and to every other saved write of the issue whose plan is
 * later than the copy's (`answeredLater`), a saved deletion or close of a sprint among them
 * (`movedBy`). The server reads a neighbour itself, wherever its
 * repository is, so the drop still finds its place beside them. They show on no board or plan, and
 * each write's copies place that write alone: a copy from a read older than another write's own
 * knowledge of the issue never moves that write. A copy stays under the key the drop names, and an
 * answer, which names the issue as it is now, updates it by the issue's identity. A read is newer
 * by the issue's identity too (`Listings.sighted`): one that lists it under the name its repository
 * took since, or under the name a newer read of the key lists another repository's issue under
 * (`Listings.byKey`), or under a name the newest claims show it under no key by (`Listings.shown`),
 * gives the copy as it has it,
 * which an answer to a write the drop rests on changes only when its plan is later than that read's,
 * whatever plan the session learnt since, which the copy takes only then (`plans`),
 * and never its name (`sightedAs`), and one that lists only another repository's issue under the
 * name does not. A read a newer read of its view replaced still gives the copy when it is newer
 * than every read that lists the issue now, as the session keeps it (`OrgReads.seen`), as once
 * its repository's listing failed. A neighbour the drop kept no copy of, as when no read listed it
 * when the drop was made, is found so too, by the repository id and number the drop names for it
 * (`namedBeside`). A copy a read left out since, by the issue's newest plan
 * (`goneAt`, `keptGone`), is older than a listing none left out, whenever each was sent, unless
 * that listing was sent no later than the copy and answered before that read was sent, which
 * that read says no more of too (`newerCopy`, `refuted`); so the drop finds the issue as a read on
 * its way with that one lists it. A drop beside a new issue
 * on its way finds the saved issue so too, under the key the server answered.
 */
const keptNeighbours = (
  { pending, answers, endings }: OrgQueue,
  { byKey, shown, sighted }: Listings,
  plans: ReadonlyMap<string, CardPlan | null>,
  goneAt: (copy: SeenCard) => number | undefined,
) => {
  const keptBy = new Map<OrgWrite, Map<string, KeptCard>>()
  /** The newest sighting of the issue `id`, a read or answer the session keeps among them. */
  const sightingOf = (id: string): SeenCard | undefined => sighted.get(id)
  /**
   * Whether `card` says no more of where its issue is, beside `other`: a read left it out since
   * (`goneAt`), or left out `other`, sent no earlier, after `card`'s answer came (`refutedBy`).
   */
  const refuted = (card: SeenCard, other: SeenCard) => {
    if (goneAt(card) !== undefined) return true
    const leftAt = goneAt(other)
    const { readAt, landedAt = readAt } = card
    return leftAt !== undefined && readAt <= other.readAt && landedAt < leftAt
  }
  /** Whether `copy` is newer than `than`: one that says no more of the issue is older (`refuted`). */
  const newerCopy = (copy: SeenCard, than: SeenCard) => {
    const gone = refuted(copy, than)
    return gone === refuted(than, copy) ? than.readAt < copy.readAt : !gone
  }
  /** Whether the newest claims put a listing under no key (`Listings.shown`). */
  const hidden = ({ data }: SeenCard) => {
    const showsAs = shown.get(data.key)
    return showsAs === undefined || !sameIssue(showsAs.data, data)
  }
  /**
   * Whether the views do not show `sighting` under `key`, the key a drop names it by: a newer read
   * lists the issue under the name its repository took since, or a read newer still lists another
   * repository's issue under its name, or the newest claims put the listing under no key, as once
   * an answer said the repository took a name no read lists it under yet. The drop then finds the
   * issue as the newest read has it, which is gone once a read sent after it came leaves it out.
   */
  const unshownAt = (key: string, sighting: SeenCard) => {
    const listed = byKey.get(key)
    return (
      sighting.data.key !== key ||
      hidden(sighting) ||
      (listed !== undefined && !sameIssue(listed.data, sighting.data))
    )
  }
  for (const by of pending) {
    if (by._tag !== "Move" && by._tag !== "Place") continue
    const kept = new Map<string, KeptCard>()
    for (const { key, ...seen } of by.beside) {
      const sighting = sightingOf(identityOf(seen.data))
      const known = kept.get(key) ?? sighting
      if (known === undefined || newerCopy(seen, known)) kept.set(key, { ...seen, by })
      else if (sighting !== undefined && !kept.has(key) && unshownAt(key, sighting)) {
        kept.set(key, { ...sighting, by, sighted: true })
      }
    }
    // A neighbour the drop kept no copy of, as when no read listed it then, is the issue of the
    // repository id and the key's number it names, as the newest read has it, under the key.
    for (const { key, repoId } of namedBeside(by)) {
      if (kept.has(key) || by.beside.some((seen) => seen.key === key)) continue
      const number = Number(key.slice(key.lastIndexOf("#") + 1))
      const sighting = sightingOf(identityOf({ repoId, number }))
      if (sighting !== undefined && unshownAt(key, sighting)) {
        kept.set(key, { ...sighting, by, sighted: true })
      }
    }
    const answered = (known: KeptCard, answer: SavedAnswer): BoardCard =>
      "card" in answer
        ? known.sighted === true
          ? sightedAs(answer.card, known.data)
          : answer.card
        : { ...known.data, plan: answer.plan }
    for (const rest of by.rests) {
      const answer = answers.get(rest)
      const issue = answer === undefined ? undefined : answeredIssue(rest, answer)
      if (answer === undefined || issue === undefined) continue
      const copies = [...kept].filter(([, known]) => sameIssue(known.data, issue))
      const plan = "card" in answer ? answer.card.plan : answer.plan
      for (const [at, known] of copies) {
        // A copy a read since the drop gives stays as that read has it unless the answer's plan is
        // later; the drop's own copy takes the answer unless its plan is later.
        const takes =
          known.sighted === true
            ? laterPlan(plan, known.data.plan)
            : !laterPlan(known.data.plan, plan)
        if (takes) kept.set(at, { ...known, data: answered(known, answer) })
      }
      const key = "card" in answer ? answer.card.key : answer.key
      const listed = byKey.get(key)
      const sighting = "card" in answer ? sightingOf(identityOf(answer.card)) : undefined
      if (
        copies.length === 0 &&
        "card" in answer &&
        !kept.has(key) &&
        (listed === undefined ||
          !sameIssue(listed.data, answer.card) ||
          (sighting !== undefined && (sighting.data.key !== key || hidden(sighting))))
      ) {
        kept.set(
          key,
          sighting === undefined
            ? { data: answer.card, readAt: 0, by }
            : {
                ...sighting,
                by,
                sighted: true,
                ...(laterPlan(answer.card.plan, sighting.data.plan)
                  ? { data: sightedAs(answer.card, sighting.data) }
                  : {}),
              },
        )
      }
    }
    for (const [write, answer] of answers) {
      for (const [at, known] of kept) {
        if (answeredLater(write, answer, known.data)) {
          kept.set(at, { ...known, data: answered(known, answer) })
        }
      }
    }
    for (const ended of endings.values()) {
      if (ended instanceof Error) continue
      for (const moved of movedBy(ended)) {
        for (const [at, known] of kept) {
          if (!sameIssue(moved, known.data) || !laterPlan(moved.plan, known.data.plan)) continue
          kept.set(at, { ...known, data: { ...known.data, plan: moved.plan } })
        }
      }
    }
    // A read since the drop gives its copy as that read has it, plan and all, for the answers to
    // decide by; only then does each copy take the newest plan any read or answer has, which the
    // server finds the issue at, whatever plan the drop saw it with.
    for (const [at, known] of kept) {
      const plan = plans.get(identityOf(known.data)) ?? null
      if (laterPlan(plan, known.data.plan)) {
        kept.set(at, { ...known, data: { ...known.data, plan } })
      }
    }
    if (kept.size > 0) keptBy.set(by, kept)
  }
  return keptBy
}

/** The neighbours a move or placement names by key and repository id (`Between`). */
const namedBeside = (write: MoveWrite | PlaceWrite) => {
  const target = write._tag === "Move" ? write.cardMove.target : write.placement.target
  if (target._tag !== "Between") return []
  return [
    { key: target.afterKey, repoId: target.afterRepoId },
    { key: target.beforeKey, repoId: target.beforeRepoId },
  ].flatMap(({ key, repoId }) => (key === null || repoId === undefined ? [] : [{ key, repoId }]))
}

/**
 * `card`, an answer's facts of an issue, under the name `sighting`, a read since the drop, lists it
 * under: a read may list the issue after a rename the answer predates, and a read since lists it or
 * another repository's issue under that name (`keptGone`).
 */
const sightedAs = (card: BoardCard, sighting: BoardCard): BoardCard => ({
  ...card,
  key: sighting.key,
  repo: sighting.repo,
  url: sighting.url,
})

/** Of every write's copies (`keptNeighbours`), the newest of each issue; the first of a tie. */
const newestKept = (keptBy: ReadonlyMap<OrgWrite, ReadonlyMap<string, KeptCard>>) => {
  const newest = new Map<string, KeptCard>()
  for (const kept of keptBy.values()) {
    for (const [key, card] of kept) {
      const known = newest.get(key)
      if (known === undefined || known.readAt < card.readAt) newest.set(key, card)
    }
  }
  return newest
}

/**
 * Whether `answer`, the server's answer to the saved `write`, is of the issue `card` and later than
 * it, by its plan's revision: a copy a write kept from a read that predates the member's own saved
 * write of the issue would put it where it was before that write, and so misplace every write
 * dropped beside it.
 */
const answeredLater = (write: OrgWrite, answer: SavedAnswer, card: BoardCard) => {
  const issue = answeredIssue(write, answer)
  const plan = "card" in answer ? answer.card.plan : answer.plan
  return issue !== undefined && sameIssue(issue, card) && laterPlan(plan, card.plan)
}

/** The issue `answer`, the server's answer to the saved `write`, is of. */
const answeredIssue = (write: OrgWrite, answer: SavedAnswer): IssueIdentity | undefined =>
  "card" in answer
    ? answer.card
    : write._tag === "Place"
      ? write.shown
      : isFieldWrite(write)
        ? write
        : undefined

/** An issue a move or placement kept (`keptNeighbours`), and the write that kept it (`by`). */
type KeptCard = SeenCard & {
  readonly by: MoveWrite | PlaceWrite
  /**
   * Whether a read since the drop gives the copy, whose Forgejo facts an answer of the same plan
   * revision to a write the drop rests on does not replace.
   */
  readonly sighted?: true
}

/**
 * Whether the member lost read access to the repository of the issue `kept` since its write kept
 * it under `key`: a read of the board the write was made on, or of its plan, sent after the issue's
 * read came, under the settings version the page showed then (`seenOn`), no longer names the
 * repository, which those settings named, by the name they named, the one `key` names, or the one
 * it took since, nor read it (`readRepos`). A save that took the repository off the board changes the version, and the server
 * still reads the issue then. This decides only whether the drop shows while it waits: the server
 * may still take a drop beside an issue of a repository a board whose settings were never saved no
 * longer names, as an archived one, and no write names a list by whether its drop showed.
 */
const accessLost = (
  reads: OrgReads,
  { data, readAt, landedAt = readAt, by }: KeptCard,
  key: string,
) => {
  const seen = by.seenOn
  const names = (repos: ReadonlyArray<string>, repo: string | null | undefined) =>
    repo != null && repos.some((each) => each.toLowerCase() === repo.toLowerCase())
  // The drop names the issue by `key`, which may be the name its repository had before a rename.
  const named = key.slice(key.indexOf("/") + 1, key.lastIndexOf("#"))
  if (seen === undefined || (!names(seen.repos, data.repo) && !names(seen.repos, named))) {
    return false
  }
  // A repository the organization renamed since is still the board's under its new name, as the
  // read that lists its issues or the newest claim says, whose old name Forgejo redirects.
  const renamed = data.repoId === null ? undefined : reads.owners.byRepo.get(data.repoId)?.name
  return [reads.boards.get(by.board), reads.plans.get(by.board)].some(
    (read) =>
      read !== undefined &&
      read.readAt > landedAt &&
      read.data.board.version === seen.version &&
      ![data.repo, renamed, named].some((repo) => names(read.data.board.repos, repo)) &&
      !read.data.readRepos.some((each) => each.repoId === data.repoId),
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
// A read a newer read of its view replaced that left the issue out so still says it is gone
// (`OrgReads.dead`).
const goneIssues = (
  reads: OrgReads,
  listings: Iterable<NewestCard>,
  plans: ReadonlyMap<string, CardPlan | null>,
) => {
  const newest = [...listings]
  const gone = new Set<NewestCard>()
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
  // A read that left the issue out where it would show it, sent after the answers of the listing
  // and of one sent no earlier came, stays said once a newer read of its view replaced it
  // (`OrgReads.dead`).
  const dead = deadIn(reads, plans)
  for (const card of newest) {
    if (dead(card)) gone.add(card)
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
      if (readAt > card.landedAt) {
        // Sent after the listing's answer came: the server answered it later, so it leaves the
        // issue out unless it lists it.
        if (own === undefined && shows(data, card.data)) gone.add(card)
        continue
      }
      // An answer to a write, the listing's own read, or one sent after this one's answer came.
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
 * When the last read was sent, or undefined if none, that was sent after the answer of the read
 * that a copy of an issue came from came, or after the answer that gave it, and leaves out its
 * issue although it would show it as the copy has it, with the issue's newest plan (`plans`), or
 * lists another repository's issue under its name, as once its repository was renamed and another
 * took the name: someone moved or closed it since, and no read has shown where it went
 * (`goneIssues`), also once a newer read of its view replaced it (`OrgReads.dead`). One on its
 * way with that read may have reached the server first. A read lists the issue by its identity,
 * under whatever name the copy has it. Each read is indexed once.
 */
const keptGone = (reads: OrgReads, plans: ReadonlyMap<string, CardPlan | null>) => {
  const omits = <A>(
    read: Read<A>,
    cards: ReadonlyArray<BoardCard>,
    shows: (data: A, card: BoardCard) => boolean,
  ) => {
    const issues = new Set(cards.map(identityOf))
    const keys = new Set(cards.map((card) => card.key))
    return ({ data, readAt, landedAt = readAt }: SeenCard) =>
      read.readAt > landedAt &&
      !issues.has(identityOf(data)) &&
      (shows(read.data, withNewestPlan(data)) || keys.has(data.key))
        ? [read.readAt]
        : []
  }
  /** `data` with the issue's newest plan, when that is later than its own (`plans`). */
  const withNewestPlan = (data: BoardCard) => {
    const plan = plans.get(identityOf(data)) ?? null
    return laterPlan(plan, data.plan) ? { ...data, plan } : data
  }
  const each = [
    ...[...reads.boards.values()].map((read) => omits(read, read.data.cards, showsCard)),
    ...[...reads.plans.values()].map((read) => omits(read, read.data.items, listsCard)),
  ]
  // A read that left it out so stays said, though a newer read of its view replaced it.
  const dead = deadAt(reads, plans)
  return (copy: SeenCard) => {
    const at = dead(copy)
    return latest([...(at === undefined ? [] : [at]), ...each.flatMap((omitted) => omitted(copy))])
  }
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
  const plans = newestPlans(reads)
  const { shown, byIssue } = resolveListings(reads, plans)
  return [
    ...goneIssues(reads, new Set([...shown.values(), ...byIssue.values()]), plans).overlaps,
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
 * The rank the server gives `moving` once a write names `place` for it, worked out as
 * `placementRank` does among every plan the client knows: the plans so far, each drop's own
 * copies (`kept`), which a write may have planned apart from them, every issue no read shows
 * (`hiddenIssues`), as the page knows it, and the newest plan of every other issue the page knows
 * one of (`planned`), as of an issue a read left out since: the server ranks among every plan of
 * the organization, whatever shows. Each issue counts once at each rank, under the name `place`
 * gives it, though a drop kept it under the name it had before its repository was renamed.
 * Undefined when the server answers 409 instead, as when a neighbour or the named rank shares its
 * rank with another plan.
 */
const projectedRank = (
  {
    plans,
    kept,
    cards,
    identities,
    hiddenIssues,
    planned,
  }: Pick<Projecting, "plans" | "kept" | "cards" | "identities" | "hiddenIssues" | "planned">,
  moving: { readonly key: string } & Partial<IssueIdentity>,
  place: MovePlacement,
  current: string | null = plans.get(moving.key)?.rank ?? null,
) => {
  const named = new Set([place.after?.key, place.before?.key])
  const { repoId, number } = moving
  // By identity where both have one, since a drop may keep another repository's issue under the
  // name; by name otherwise.
  const isMoving = (key: string, issue: IssueIdentity | undefined) =>
    issue !== undefined && repoId != null && number !== undefined && issue.repoId !== null
      ? sameIssue(issue, { repoId, number })
      : key === moving.key
  const known = new Map<string, RankedKey>()
  const counted = new Set<string>()
  const add = (key: string, issue: IssueIdentity | undefined, plan: CardPlan | null) => {
    if (issue !== undefined) counted.add(identityOf(issue))
    if (plan === null || isMoving(key, issue)) return
    const id = JSON.stringify([issue === undefined ? key : identityOf(issue), plan.rank])
    const had = known.get(id)
    if (had === undefined || (named.has(key) && !named.has(had.key))) {
      known.set(id, { key, rank: plan.rank })
    }
  }
  const hidden = hiddenIssues()
  const hiddenAt = new Map(hidden.map((issue) => [issue.key, issue] as const))
  for (const [key, plan] of plans) {
    add(key, cards.get(key) ?? identities.get(key) ?? hiddenAt.get(key), plan)
  }
  for (const each of kept.values()) for (const [key, copy] of each) add(key, copy, copy.plan)
  for (const issue of hidden) add(issue.key, issue, issue.plan)
  const movingId = repoId != null && number !== undefined ? identityOf({ repoId, number }) : null
  for (const [id, plan] of planned) {
    if (plan !== null && !counted.has(id) && id !== movingId) {
      known.set(JSON.stringify([id, plan.rank]), { key: id, rank: plan.rank })
    }
  }
  return optimisticRank(rankOrder([...known.values()]), { ...place, current })
}

type Projecting = {
  readonly plans: Map<string, CardPlan | null>
  /** Every issue that shows, as the writes so far leave it. */
  readonly cards: Map<string, ShownCard>
  /**
   * The issues each write was dropped beside as it kept them (`keptNeighbours`), as the writes so
   * far leave them, which show nowhere.
   */
  readonly kept: ReadonlyMap<OrgWrite, Map<string, BoardCard>>
  /**
   * The issues each write was dropped beside that it shows beside nowhere: the member lost access to
   * their repository since the drop saw them, or a newer read left out the issue as the write kept it
   * (`keptGone`).
   */
  readonly lost: ReadonlyMap<OrgWrite, ReadonlySet<string>>
  /** Each board's settings, as the saves so far leave them. */
  readonly settings: Map<string, Settings>
  readonly boards: Map<string, ShownBoard>
  readonly lists: Map<string, ShownPlan>
  /**
   * The plan `view` of board `id` with its sprints' counts as the server counts them so far
   * (`withUnlistedOff`, `withUnnamedMoved`), by the issues' plans as the writes so far leave them;
   * with `saved`, each new issue the server puts in the backlog (`backlogged`) in the backlog, as
   * the server will have saved the writes so far, though it shows in its sprint until it answers.
   */
  readonly counted: (id: string, view: ShownPlan, saved?: boolean) => ShownPlan
  /** The new issues on their way so far that the server puts in the backlog, as their sprint is full. */
  readonly backlogged: Set<string>
  /**
   * `card` with its plan as the server will have saved the writes so far: a new issue it puts in
   * the backlog (`backlogged`) there, as a new plan out of a sprint, though it shows in its sprint
   * until the server answers.
   */
  readonly asSaved: <C extends { readonly key: string; readonly plan: CardPlan | null }>(
    card: C,
  ) => C
  /**
   * Whether the server takes the repository of `card` as archived, and so refuses every write of
   * its issues and every new issue in it (403): as the newest read that lists any issue of it has
   * it (`archivedRepos`), else as `card` says.
   */
  readonly archived: (
    card: Pick<ShownCard, "readOnlyReason"> & { readonly repoId: number | null },
  ) => boolean
  /** The writes so far that put each issue where it shows. */
  readonly placedBy: Map<string, PlacedBy>
  /**
   * The placements on their way so far that the server takes, each saved in the list it puts its
   * issue in, whether or not a read shows the issue.
   */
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
   * Each issue no read shows that a write so far put somewhere or gave a plan, by identity
   * (`identityOf`), where the server will have it, by which the counts take it (`planOf`).
   */
  readonly unseen: Map<string, BoardCard>
  /**
   * The issue `issue` names when no read shows it, as the page knows it: as a write so far put it
   * (`unseen`), else as the newest of the drops' copies of it (`kept`) and the newest read or answer
   * this session that had it (`OrgReads.seen`) has it, unless a read since left it out where it
   * would show it (`keptGone`), else as `otherwise`, the placement that names it, showed it to the
   * member, with its plan as the writes so far leave it (`planOf`). The server finds it where it
   * is, so a write of it is checked by it, and each end of its column or list counts it
   * (`unshownCards`, `unshownItems`), though it shows nowhere.
   */
  readonly hidden: (issue: IssueIdentity, otherwise?: BoardCard) => BoardCard | undefined
  /**
   * Every issue no read shows that the page knows (`hidden`), under whatever name: the server ranks
   * every write among their plans too (`projectedRank`).
   */
  readonly hiddenIssues: () => ReadonlyArray<BoardCard>
  /**
   * Each issue's newest plan the page knows, by identity (`newestPlans`), also of one that shows
   * nowhere and that no drop kept: no statement deletes a plan, so the server ranks every write among
   * them too (`projectedRank`).
   */
  readonly planned: ReadonlyMap<string, CardPlan | null>
  /**
   * The issues the server finds on `board` as it shows that it does not show: those no read shows
   * (`hidden`), and those other reads show of a repository whose read on the board failed; of a
   * repository its settings name, under a name it has, planned, in a column it shows, within its
   * window, and under no key the board shows. The server finds an end of a column among them too.
   */
  readonly unshownCards: (board: ShownBoard) => ReadonlyArray<ShownCard>
  /** The issues the server lists on `plan` as it shows that it does not show, alike. */
  readonly unshownItems: (plan: ShownPlan) => ReadonlyArray<ShownCard>
  /**
   * How the member's write `earlier` ends for `issue` as the projection has it so far: as it did
   * once it ended, and for one still on its way, saved as it shows, or unknown when it does not
   * show: a read may have it saved already, or the server refuses it.
   */
  readonly endsAs: (earlier: PlaceWrite | SprintEnd, issue: IssueIdentity) => Ended
  /** The lists each placement so far names (`placedFrom`). */
  readonly named: Map<PlaceWrite, ReadonlyArray<InList>>
  /** Which repository has each name of the organization, and which name each repository has. */
  readonly owners: NameOwners
  /** The names the server answered are another repository's (`OrgReads.replaced`). */
  readonly replaced: ReadonlyMap<string, number>
}

/**
 * An issue `by` names as a neighbour, by its `target`: as `by` kept it (`keptNeighbours`), which
 * is newer than any read that lists it, or else as it shows, as the writes so far leave it; none
 * once `by` lost it (`lost`), whatever older read lists it, nor another repository's issue than the
 * one the drop showed under `key`, which `by` may have kept under it.
 */
const neighbourOf = (
  { cards, kept, lost }: Projecting,
  by: OrgWrite,
  target: MovePlace,
  key: string,
): ShownCard | undefined => {
  if (lost.get(by)?.has(key) === true) return undefined
  const card = kept.get(by)?.get(key) ?? cards.get(key)
  if (card === undefined || !isAnswered(card)) return card
  const seen = seenAt(target, key)
  return seen === undefined || seen === card.repoId ? card : undefined
}

/** The repository id `target` names for its neighbour `key`, when it names one. */
const seenAt = (target: MovePlace, key: string) =>
  target._tag !== "Between"
    ? undefined
    : key === target.afterKey
      ? target.afterRepoId
      : key === target.beforeKey
        ? target.beforeRepoId
        : undefined

/**
 * Whether the server, which reads each issue a drop (`write`) names beside it by its key, reads
 * there another repository's issue than the one the drop showed, or one of a repository another
 * organization holds now (`readShownIssue`), by the newest word the page has: another repository's
 * issue under the key so far, the newest claims (`owners`) of the key's name or of the issue's
 * repository, or a refusal that said another repository has the name (`replaced`) that no claim
 * since gives back. The server refuses the drop (409 `neighbour_moved`), and every write that rests
 * on it is not sent (`refusal`).
 */
const replacedBeside = ({ cards, owners, replaced }: Projecting, write: OrgWrite) => {
  const target =
    write._tag === "Move"
      ? write.cardMove.target
      : write._tag === "Place"
        ? write.placement.target
        : undefined
  if (target?._tag !== "Between") return false
  return [target.afterKey, target.beforeKey].some((key) => {
    const seen = key === null ? undefined : seenAt(target, key)
    if (key === null || seen === undefined) return false
    const listed = cards.get(key)
    const owner = owners.byName.get(key.slice(key.indexOf("/") + 1, key.lastIndexOf("#")))
    return (
      (listed !== undefined && isAnswered(listed) && listed.repoId !== seen) ||
      (owner !== undefined && owner.repoId !== seen) ||
      owners.byRepo.get(seen)?.name === null ||
      refusedName(owners, replaced, fullNameOf(key), seen)
    )
  })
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
 * Whether the server refuses a write the projection shows nowhere, by what the page knows: then the
 * page sends no write that rests on it (`refusal`), so none of those shows either.
 */
type Refused = boolean

/**
 * Puts `card` on every board and plan as the server's answer to `write`, a move or new issue, will
 * (`withCard`, `withBoardCard`): in its column, at its rank, which `write` gave it when `ranks`,
 * and an earlier write or a read otherwise. A move keeps the issue in its list, so each drop's copy
 * of it takes its column, state, and rank, and keeps its own sprint.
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
  moveCopies(kept, card)
  placedBy.set(card.key, {
    ...before,
    column: write,
    ...(rank === undefined ? {} : { rank }),
  })
  for (const [id, board] of boards) boards.set(id, withCard(board, card))
  for (const [id, plan] of lists) lists.set(id, withBoardCard(plan, card))
}

/**
 * Every write's copies of `card`'s issue (`Projecting.kept`), in `card`'s column, state, and rank,
 * each in its own list, but not another repository's issue a copy has under its key.
 */
const moveCopies = (
  kept: Projecting["kept"],
  card: Pick<ShownCard, "column" | "state" | "closedAt" | "plan"> & IssueIdentity,
) => {
  for (const each of kept.values()) {
    for (const [at, copy] of each) {
      if (!sameIssue(copy, card)) continue
      each.set(at, {
        ...copy,
        column: card.column,
        state: card.state,
        closedAt: card.closedAt,
        plan: card.plan === null ? copy.plan : { ...card.plan, ...planList(copy.plan) },
      })
    }
  }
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
 * read of it has it. The server checks only that the board's settings name the card's repository
 * and show the column it goes to, that the repository is not archived as the newest read of the
 * card says, that the card is in the column the move goes from (`sentFrom`), and that each
 * neighbour is in the column it goes to, so a move from a column the board hides
 * since it was made goes too, and so does one beside an issue of a repository the board no longer
 * reads, which the move keeps when no read lists it (`neighbourOf`), and one of a repository whose
 * read on the page failed, which shows on every other board that reads it (`withCard`). A move
 * from another column than the card is in so far shows nowhere: the server refuses it, as when
 * someone moved or closed the card since. `made` is the move as the member made it, which put the
 * card there. Answers whether the server refuses it (`Refused`), so that no write that rests on it
 * shows either; one on a board no read shows says nothing. A card no read shows, as when its
 * repository's listing failed, shows nowhere, but the server finds it where it is, so the move is
 * checked by the issue as the page knows it (`Projecting.hidden`), and by the neighbours and the
 * column the page shows, and puts the issue where it goes for the writes after it
 * (`Projecting.unseen`), in the drops' copies of it, and in the counts, so a drop beside it or
 * at an end of its column rests on it.
 */
const projectMove = (projecting: Projecting, write: MoveWrite, made: OrgWrite): Refused => {
  const { plans, boards, cards } = projecting
  const madeOn = boards.get(write.board)
  const { key, toColumn, target } = write.cardMove
  const card = cards.get(key)
  if (madeOn === undefined) return false
  if (!namesRepo(madeOn.board, write.repo)) return true
  if (!showsColumn(madeOn, toColumn)) return true
  // The server moves no issue of an archived repository (403), also one no read shows.
  const readOnlyReason = card?.readOnlyReason ?? null
  if (projecting.archived({ repoId: write.repoId, readOnlyReason })) return true
  // An issue of another repository that took the name since: the server refuses the move.
  if (card !== undefined && isAnswered(card) && card.repoId !== write.repoId) return true
  const unseen = card === undefined ? projecting.hidden(write) : undefined
  const moving = card ?? unseen
  if (moving !== undefined && sentFrom(write) !== moving.column) return true
  // The server finds an end of the column among every issue it lists there, one the board does not
  // show too.
  const hidden = projecting.unshownCards(madeOn)
  const place = moveNeighbours(
    hidden.length === 0 ? madeOn.cards : [...madeOn.cards, ...hidden],
    write.cardMove,
    (neighbour) =>
      neighbourOf(projecting, made, target, neighbour) ??
      (target._tag === "End" ? hidden.find((each) => each.key === neighbour) : undefined),
  )
  const rank =
    place === undefined
      ? undefined
      : projectedRank(
          projecting,
          moving ?? { key, repoId: write.repoId, number: write.number },
          place,
          // One no read shows keeps the rank the page knows, which the plans by key may not have.
          unseen === undefined ? undefined : (unseen.plan?.rank ?? null),
        )
  if (place === undefined || rank === undefined) return true
  if (card === undefined) {
    if (unseen === undefined) return false
    const { column, plan, state, closedAt } = movedCard(unseen, toColumn, rank, write.madeAt)
    const moved = { ...unseen, column, plan, state, closedAt }
    plans.set(key, plan)
    projecting.unseen.set(identityOf(unseen), moved)
    moveCopies(projecting.kept, moved)
    return false
  }
  const fields = { ...card, plan: plans.get(card.key) ?? null }
  const moved = movedCard(fields, write.cardMove.toColumn, rank, write.madeAt)
  placeCard(projecting, moved, made, givesRank(plans, card.key, place))
  return false
}

/**
 * A new issue, first in its column on the board it was made on as that board shows it so far,
 * ranked among every plan, or without a plan when no rank fits above the column's first planned
 * issue, as the server creates it then (`orderSaved: false`); in the sprint it was made in while
 * the board shows that sprint active so far or its plan lists it planned, as when the member's
 * start of it was refused, since the server puts it in a sprint that is not closed; and placed on
 * every board and plan under the key it shows with until the server answers. Answers whether the
 * server refuses it (`Refused`): in a repository the board's settings do not name or a column they
 * hide (409), or in a repository archived as the newest read says (403); one on a board no read
 * shows says nothing.
 */
const projectCreate = (projecting: Projecting, write: CreateWrite): Refused => {
  const madeOn = projecting.boards.get(write.board)
  const { column, repo, title } = write
  if (madeOn === undefined) return false
  if (!namesRepo(madeOn.board, repo) || !showsColumn(madeOn, column)) return true
  if (projecting.archived({ repoId: write.repoId, readOnlyReason: null })) return true
  // The server puts it in the sprint the board showed while that sprint is not closed, and in the
  // backlog once it was closed or deleted. The board showed it active when the member made it, so
  // once the board no longer does, a read shows it ended, unless the member's start of it was
  // refused, which leaves it planned in its plan.
  const open =
    madeOn.sprint?.id === write.sprint ||
    projecting.lists.get(write.board)?.sprints.find((each) => each.id === write.sprint)?.state ===
      "planned"
  const sprint = write.sprint !== null && open ? write.sprint : null
  // A sprint the page knows is full so far gives it a backlog plan (`planSaved`), though it shows
  // in the sprint until the server answers.
  const list = projecting.lists.get(write.board)
  const saved = list && planLists(projecting.counted(write.board, list, true))
  if (sprint !== null && saved !== undefined && knownFull(saved, sprint)) {
    projecting.backlogged.add(write.key)
  }
  // The server finds the top of the column among every issue it lists there, one the board does not
  // show too.
  const hidden = projecting.unshownCards(madeOn)
  const top = plannedEnd([...madeOn.cards, ...hidden], column, "top")
  const hiddenTop = hidden.find((each) => each.key === top)
  const before =
    hiddenTop?.plan == null
      ? rankedIn(projecting.plans, top)
      : { key: hiddenTop.key, rank: hiddenTop.plan.rank }
  const rank =
    before === undefined
      ? undefined
      : projectedRank(projecting, { key: write.key }, { after: null, before, at: null })
  // With no rank above the column's first planned issue, the server still creates the issue, with
  // no plan (`orderSaved: false`).
  const plan: CardPlan | null =
    rank === undefined
      ? null
      : {
          rank,
          sprint,
          points: null,
          epic: null,
          listChanges: sprint === null ? 0 : 1,
          revision: 1,
        }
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
    plan,
    readOnlyReason: null,
  }
  placeCard(projecting, card, write, true)
  return false
}

/**
 * Puts the plan of `card` on every plan and board as the server's answer will (`placedPlan`,
 * `withCardPlan`), which `by.rank`, when given, ranked, and an earlier write or a read otherwise.
 */
const placePlan = (
  { plans, cards, boards, lists, placedBy }: Projecting,
  card: ShownCard,
  plan: CardPlan | null,
  by: Pick<PlacedBy, "rank">,
) => {
  placedBy.set(card.key, { ...placedBy.get(card.key), ...by })
  plans.set(card.key, plan)
  cards.set(card.key, { ...card, plan })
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
 * far, which a Retry may still name, one of an archived repository, one of a repository the plan's
 * settings no longer name, and one from another list into a sprint the page counts full by its
 * counts so far (`knownFull`, `Projecting.counted`). A plan whose read of
 * the issue's repository failed lists none of its issues, so the issue as the other reads show it
 * stands in there. Answers whether the server refuses it (`Refused`); one on a plan no read shows
 * says nothing. An issue no read shows shows nowhere, but the server finds it where it is, so the
 * placement is checked by the issue as the page knows it (`Projecting.hidden`), else as the member
 * placed it, as for a move (`projectMove`), and an end of its list counts every issue the server
 * lists there, one the plan does not show too (`Projecting.unshownItems`).
 */
const projectPlacement = (projecting: Projecting, write: PlaceWrite, made: PlaceWrite): Refused => {
  const { plans, cards, lists } = projecting
  const madeOn = lists.get(write.board)
  if (madeOn === undefined) return false
  const { key, toSprint, target } = write.placement
  // The server refuses an issue of a repository the plan's settings no longer name (409 off_board).
  if (!namesRepo(madeOn.board, write.shown.repo)) return true
  // The issue the member placed, which the key may no longer name, as once another repository took
  // the name of its own, which the claims say (`namedBy`). A plan whose read of its repository
  // failed lists none of its issues, which the server still places, so the issue as the other reads
  // show it stands in, though that plan still shows none of them.
  const shown = cards.get(key)
  const item =
    madeOn.items.find((each) => each.key === key && sameIssue(each, write.shown)) ??
    (shown !== undefined && sameIssue(shown, write.shown) && !readsRepo(madeOn, write.shown.repo)
      ? shown
      : undefined)
  // The server places no issue of an archived repository (403), also one no read shows.
  const readOnlyReason = item?.readOnlyReason ?? null
  if (projecting.archived({ repoId: write.shown.repoId, readOnlyReason })) return true
  // An issue no read shows, as the page knows it, else as the member placed it.
  if (item === undefined && shown !== undefined) return false
  const unseen = item === undefined ? projecting.hidden(write.shown, write.shown) : undefined
  const issue = item ?? unseen ?? write.shown
  // The server finds the neighbours and ends of the lists as it saved the writes so far, so a new
  // issue it puts in the backlog is there, though it shows in its sprint (`asSaved`), and among
  // every issue it lists, one the plan does not show too.
  const saved = projecting.counted(write.board, madeOn, true)
  const hidden = projecting.unshownItems(saved).map(projecting.asSaved)
  const beside = (neighbour: string) => {
    const card =
      neighbourOf(projecting, made, target, neighbour) ??
      (target._tag === "End" ? hidden.find((each) => each.key === neighbour) : undefined)
    return card === undefined ? undefined : projecting.asSaved(card)
  }
  const place = resolvePlace(
    hidden.length === 0 ? saved : { ...saved, items: [...saved.items, ...hidden] },
    write.placement,
    beside,
    issue,
  )
  // The server places no closed issue (409 issue_closed).
  if (place === undefined || issue.state === "closed") return true
  const named = namedLists(placedFrom(made, projecting.endsAs, projecting.named))
  // The request must name the list the issue is in so far.
  const from = planList(issue.plan)
  if (!named.some((list) => sameList(list, from))) return true
  // A sprint the page knows is full so far takes no issue from another list (400 sprint_full), by
  // its counts as the server counts them so far.
  const counted = planLists(saved)
  if (toSprint !== null && from.sprint !== toSprint && knownFull(counted, toSprint)) return true
  const ranked = (neighbour: string | null) => {
    if (neighbour === null) return null
    const plan = beside(neighbour)?.plan
    return plan == null ? undefined : { key: neighbour, rank: plan.rank }
  }
  const after = ranked(place.afterKey)
  const before = ranked(place.beforeKey)
  if (after === undefined || before === undefined) return true
  const between = { after, before, at: null }
  // One no read shows keeps the rank the page knows, which the plans by key may not have.
  const current = item === undefined ? (issue.plan?.rank ?? null) : undefined
  const rank = projectedRank(projecting, issue, between, current)
  if (rank === undefined) return true
  const to = listMoved(from, write.placement.toSprint)
  const plan = {
    rank,
    ...to,
    points: issue.plan?.points ?? null,
    epic: issue.plan?.epic ?? null,
    revision: (issue.plan?.revision ?? 0) + 1,
  }
  projecting.showing.set(made, { _tag: "saved", list: to })
  if (item === undefined) {
    plans.set(key, plan)
    projecting.unseen.set(identityOf(issue), { ...(unseen ?? write.shown), plan })
  } else {
    placePlan(
      projecting,
      cards.get(item.key) ?? item,
      plan,
      givesRank(plans, item.key, between) ? { rank: made } : {},
    )
  }
  // The issue moves in every write's copies too, but not another repository's issue a copy has
  // under its key; an estimate or epic choice moves it nowhere, so it leaves each copy's list and
  // rank as that copy has them.
  for (const each of projecting.kept.values()) {
    for (const [at, keptCard] of each) {
      if (sameIssue(keptCard, issue)) each.set(at, { ...keptCard, plan })
    }
  }
  return false
}

/**
 * An estimate or an epic choice, on every plan and board as the server's answer will be: the
 * issue's plan as the writes before it leave it, with the estimate's points or the chosen epic, or
 * for an issue without a plan, a plan in the backlog ranked after every plan the client knows, as
 * the server ranks it after every plan of the organization. Clearing the field of an issue without
 * a plan changes nothing, and an issue that shows nowhere shows nowhere still, but one no read
 * shows takes the field where the page knows it to be (`Projecting.hidden`), for the writes after
 * it (`Projecting.unseen`), so one that gives it its first plan puts it at the bottom of the
 * backlog for them. Answers whether the server refuses it (`Refused`), as for an issue the newest
 * read shows archived.
 */
const projectField = (projecting: Projecting, write: FieldWrite): Refused => {
  const { plans, cards, identities } = projecting
  // The issue as it shows, or as only the drops beside it kept it. Another repository's issue under
  // its key keeps its plan, though the drops' copies of the issue take theirs.
  const known = cards.get(write.key) ?? identities.get(write.key)
  const shows = known !== undefined && sameIssue(known, write)
  // The server plans no issue of an archived repository (403), also one no read shows.
  const readOnlyReason = shows ? known.readOnlyReason : null
  if (projecting.archived({ repoId: write.repoId, readOnlyReason })) return true
  // An issue no read shows, as the page knows it, with its plan as the writes so far leave it.
  const listed = cards.get(write.key)
  const unseen =
    listed !== undefined && sameIssue(listed, write) ? undefined : projecting.hidden(write)
  const plan = unseen !== undefined ? unseen.plan : shows ? (plans.get(write.key) ?? null) : null
  const value = write._tag === "Points" ? write.points : write.epic
  if (plan === null && value === null) return false
  const withField = (on: CardPlan | null, at: string): CardPlan => ({
    rank: at,
    ...planList(on),
    points: write._tag === "Points" ? write.points : (on?.points ?? null),
    epic: write._tag === "Epic" ? write.epic : (on?.epic ?? null),
    revision: (on?.revision ?? 0) + 1,
  })
  // A copy without a plan gets the issue's first one, whatever another copy says: in the backlog,
  // after every plan the client knows.
  const firstRank = projectedRank(projecting, write, NOWHERE, null)
  const first = value === null || firstRank === undefined ? undefined : withField(null, firstRank)
  const rank =
    plan === null
      ? firstRank
      : projectedRank(projecting, write, NOWHERE, unseen === undefined ? undefined : plan.rank)
  if ((shows || unseen !== undefined) && rank !== undefined) {
    const fields = withField(plan, rank)
    const card = cards.get(write.key)
    if (card !== undefined && unseen === undefined) {
      placePlan(
        projecting,
        card,
        fields,
        givesRank(plans, write.key, NOWHERE) ? { rank: write } : {},
      )
    } else {
      // It shows nowhere still; later writes rank among its plan, and find it where it is. Another
      // repository's issue under its key keeps its plan.
      if (card === undefined) plans.set(write.key, fields)
      if (unseen !== undefined) {
        projecting.unseen.set(identityOf(unseen), { ...unseen, plan: fields })
      }
    }
  }
  if (first === undefined) return false
  // A copy with a plan stays in its list at its rank.
  for (const each of projecting.kept.values()) {
    for (const [at, keptCard] of each) {
      if (keptCard.plan === null && sameIssue(keptCard, write)) {
        each.set(at, { ...keptCard, plan: first })
      }
    }
  }
  return false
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

/** `plan` with `sprints` as the sprints it counts only at least (`ShownPlan.undercounted`). */
const undercountedAs = (plan: ShownPlan, sprints: ReadonlyArray<number>): ShownPlan => {
  const { undercounted: _, ...counted } = plan
  return sprints.length === 0 ? counted : { ...counted, undercounted: sprints }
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
  const { [known.id]: closedUnlisted, ...unlisted } = plan.unlisted
  // The sprint's issues the plan leaves out may roll over too, so the rollover holds at least the
  // issues it held.
  const kept = (plan.undercounted ?? []).filter((id) => id !== known.id)
  const unsure =
    rollover !== null &&
    Object.hasOwn(unlisted, rollover) &&
    (closedUnlisted !== 0 || plan.undercounted?.includes(known.id) === true)
      ? rollover
      : null
  const undercounted = unsure === null || kept.includes(unsure) ? kept : [...kept, unsure]
  lists.set(write.board, undercountedAs({ ...withSprints(plan, others), unlisted }, undercounted))
  const moves = new Map<string, InList>()
  projecting.ending.set(write, moves)
  /**
   * Where the write moves an issue of the sprint: a deletion, and a close without a rollover, to
   * the backlog. A close finishes, to the backlog, only an issue closed under a name the board
   * names (`namesRepo`), as the server finishes only the closed issues of the repositories it reads
   * under the board's names, and rolls every other over, closed or not. It reads each of them
   * again, so one whose read the plan failed is finished too, or the server changes nothing.
   */
  const movedTo = (issue: Pick<ShownCard, "state" | "repo"> | undefined) => {
    const finished = issue?.state === "closed" && namesRepo(plan.board, issue.repo)
    return rollover !== null && !finished ? rollover : null
  }
  // A write's own copy is newer than any read and than the card the pages show, since a move of the
  // issue updates it (`placeCard`), so it moves by its own state and name alone, never as another
  // repository's issue that an older read lists under its key.
  for (const kept of projecting.kept.values()) {
    for (const [key, card] of kept) {
      if (card.plan?.sprint === known.id) {
        kept.set(key, { ...card, plan: { ...card.plan, ...listMoved(card.plan, movedTo(card)) } })
      }
    }
  }
  // The plans move as the writes so far leave the card the pages show, so a move into or out of
  // Done before the close counts, else as the newest read has it, else as a write kept it.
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
 * tell which of those issues it names now, so a sprint the read counted any issue of counts only
 * those the page knows in it, at least (`ShownPlan.undercounted`, `withUnnamedMoved`), until a read
 * counts them again, while one it counted none of still has none. Each issue
 * the read lists that the view lists under no name counts in its sprint (`withLeftCounted`), as its
 * own plan has it (`planOf`), whyever the view leaves it out: the board no longer reads its
 * repository, it is under another key than the read's or none, as once a newer read lists it under
 * its repository's new name or another repository's issue under the key, or a newer read left it
 * out where it would show it (`goneIssues`), which moves no issue out of its sprint. So does each
 * issue an answer took off the read (`CachedPlan.takenOff`), which the read's counts do not count,
 * once, and none the view lists again, as once its repository took its old name back.
 */
const withUnlistedOff = (
  view: ShownPlan,
  read: CachedPlan,
  planOf: (card: BoardCard) => CardPlan | null | undefined,
): ShownPlan => {
  const settled = view.board === read.board
  const enters =
    (!settled &&
      view.board.repos.some((repo) => readsRepo(view, repo) && !readsRepo(read, repo))) ||
    countedUnnamed(view, read)
  const unsure = Object.keys(view.unlisted)
    .filter((id) => (read.unlisted[id] ?? 0) !== 0)
    .map(Number)
  const counted = enters
    ? undercountedAs(
        {
          ...view,
          unlisted: { ...view.unlisted, ...Object.fromEntries(unsure.map((id) => [id, 0])) },
        },
        [...new Set([...(view.undercounted ?? []), ...unsure])],
      )
    : view
  return withLeftCounted(counted, [...read.items, ...(read.takenOff ?? [])], planOf)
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
 * Whether a stretch of an issue's history from `from` to `to` (none, null) may hold the moves of
 * closes into `into` from `closed`, their closed sprints in the order the closes came, besides other
 * changes of list (`from`: its plan, null when it had none, undefined when the page knew nothing of
 * it before). Each statement that changes an issue's list adds one list change and one revision,
 * and every other that writes its plan adds a revision; no statement deletes a plan, and a new one
 * starts at revision 1, so a plan a close moved has at least revision 2 then. Between two lists
 * the issue changes lists at least once, and from a list back to it none or at least twice, so it
 * reaches the first closed sprint from `from`, the next closed sprint from `into`, and `to` from
 * `into`. A close keeps the rank, points, and epic, so each that `to` has otherwise than `from`
 * takes a revision more (`rewrites`).
 */
const holdsCloses = (
  from: CardPlan | null | undefined,
  to: CardPlan | null,
  closed: ReadonlyArray<number>,
  into: number,
  counted = false,
): boolean => {
  const moves = closed.length
  if (moves === 0) return true
  if (to === null) return false
  const last = to.sprint === into ? 0 : 1
  if (from === undefined) {
    // From an issue the page knew nothing of: its plan was in the first closed sprint as that close
    // moved it, the close's change of list its `first`, after one that brought it there when that
    // sprint was made since list changes are counted (`counted`); a plan stored before they were
    // started at none, in whatever sprint it was.
    for (let first = counted ? 2 : 1; first <= to.listChanges; first += 1) {
      const after = to.listChanges - first - (moves - 1)
      const fits = after >= moves - 1 + last && (moves > 1 || last === 1 || after !== 1)
      if (fits && to.revision >= Math.max(2, first) + to.listChanges - first) return true
    }
    return false
  }
  const start = from ?? NO_PLAN
  const free = to.listChanges - start.listChanges - moves
  const first = start.sprint === closed[0] ? 0 : 1
  if (free < first + moves - 1 + last) return false
  if (moves === 1 && first === 0 && last === 0 && free === 1) return false
  return (
    to.revision >=
    start.revision + to.listChanges - start.listChanges + rewrites(start, to, free > 0)
  )
}

/** An issue without a plan, as a path's start: the write that makes its plan gives it a rank. */
const NO_PLAN = {
  sprint: null,
  listChanges: 0,
  revision: 0,
  rank: null,
  points: null,
  epic: null,
} as const

/**
 * How many writes besides changes of list a path from `from` to `seen` takes at least, `placed`
 * when it changes lists besides the closes, which a placement may do: of a plan, a placement alone
 * changes the rank, an estimate the points, and a choice, clearing, deletion, or rename of an epic
 * the epic, and a close or deletion of a sprint keeps all three.
 */
const rewrites = (
  from: Pick<CardPlan, "points" | "epic"> & { readonly rank: string | null },
  seen: CardPlan,
  placed: boolean,
) =>
  Number(!placed && from.rank !== null && from.rank !== seen.rank) +
  Number(from.points !== seen.points) +
  Number(from.epic?.id !== seen.epic?.id || from.epic?.title !== seen.epic?.title)

/**
 * The reads the server read before a close, and those it read after (`sidesIn`), and of those, the
 * ones it read after whichever way the others came (`proven`, by `CloseOrder.bounds`).
 */
type CloseSides = {
  readonly before: ReadonlyArray<ReadBatch>
  readonly after: ReadonlyArray<ReadBatch>
  readonly proven: ReadonlyArray<ReadBatch>
}

/** The fewest and the most of a plan's closes the server may have made before it read a batch. */
type Slots = readonly [number, number]

/**
 * A plan's closes in the order they came (`closes`), and where the page can tell the reads on their
 * way with them came among them: of each batch, the fewest and the most of the closes the server
 * made before it read it (`bounds`), and whether it read one batch before another (`earlier`).
 */
type CloseOrder = {
  readonly closes: ReadonlyArray<RolledUnnamed>
  readonly bounds: ReadonlyMap<ReadBatch, Slots>
  readonly earlier: (one: ReadBatch, other: ReadBatch) => boolean
  /**
   * The lowest id of a sprint that one of the moments, each of this session, had not made yet
   * (`UNMADE` alone), so it was made this session (`OrgReads.madeFrom`).
   */
  readonly madeFrom: number | undefined
}

/**
 * Where a sprint is in its life at one moment of the server's, which only goes forward: not made
 * yet, planned, active, closed, or deleted (`UNMADE`, `PLANNED`, `ACTIVE`, `CLOSED`, `DELETED`). A
 * sprint is made planned. A close is the last moment its sprint was active (`CLOSING`): after every
 * other moment it was, and before every moment it was closed. A closed sprint is deleted only with
 * its board, and a deleted one is never closed. Sprint ids grow as sprints are made and are never
 * used again (sprints' `AUTOINCREMENT`), so a sprint was made after every sprint of a lower id; and a
 * sprint stays on its board.
 */
const UNMADE = -1
const PLANNED = 0
const ACTIVE = 1
const CLOSING = 1.5
const CLOSED = 2
const DELETED = 3

/** A sprint of a board whose one active sprint was another, or that had none. */
const NOT_ACTIVE = [UNMADE, PLANNED, CLOSED, DELETED]

/** A sprint of a board whose every open sprint was another (`SprintsSeen.openOf`). */
const NOT_OPEN = [UNMADE, CLOSED, DELETED]

/** A sprint of a board whose every closed sprint was another (`SprintsSeen.closedOf`). */
const NOT_CLOSED = [UNMADE, PLANNED, ACTIVE, DELETED]

/** A sprint a plan named, which no plan names once it ended. */
const OPEN = [PLANNED, ACTIVE]

/** A sprint made before one of a higher id that was made. */
const MADE = [PLANNED, ACTIVE, CLOSED, DELETED]

/**
 * One moment of the server's, between when the page sent it and when its answer came (`sent`,
 * `came`, on the clock that dates reads), with the phases each sprint the page knows of there may
 * have been in, by sprint id (`phases`), the version it found of each sprint it read whole
 * (`versions`, `SprintsSeen.versions`), and the revision it found of each issue
 * (`SprintsSeen.revisions`).
 */
type Moment = {
  readonly sent: number
  readonly came: number
  readonly phases: Map<number, ReadonlyArray<number>>
  readonly versions: ReadonlyMap<number, number>
  readonly revisions: ReadonlyMap<string, number>
}

/**
 * How the page can order `closes` and `batches` (`CloseOrder`). Each close and each batch is one
 * moment of the server's, between when it was sent and when its answer came, and one came before
 * another along every chain of these:
 * - the page had one's answer before it sent the other (`RolledUnnamed.sent` and `at`,
 *   `ReadBatch.sentAt` and `landedAt`), which orders the closes, since the member's writes reach
 *   the server one at a time;
 * - one found a sprint at a lower version than the other (`Moment.versions`), which every change of
 *   the sprint raises;
 * - one is a read's earlier moment of the other (`SprintsSeen.earlier`), as a plan read's own
 *   board's open sprints come before its items' plans;
 * - one found a sprint at an earlier phase of its life than the other (`Moment.phases`): a batch,
 *   or any read this session (`OrgReads.sprintsSeen`), found it open as a plan's sprint
 *   (`SprintsSeen.open`), planned (`SprintsSeen.planned`), or active (`SprintsSeen.active`), every
 *   other sprint of a board it found the active sprint of, or none, not active, and every other
 *   sprint of a board it found every open sprint of (`SprintsSeen.openOf`) not made yet or ended,
 *   which once another moment before found it made had ended; a close found its sprint closing,
 *   and every other sprint of its board not active; the read the page took a close's version from,
 *   answered before the close was sent, found its sprint active, since a start raises the version;
 *   and a moment that found a sprint made found every sprint of a lower id made (`madeBelow`). A
 *   moment between two that found a sprint active found it active,
 *   and a sprint not active at a moment after one that found it active, or at the close, had
 *   ended, and before one, had not started; so each order the page learns narrows the phases, and
 *   those order more, until neither changes;
 * - a batch has an issue the close moved at a revision before the one the close gave it, or at it or
 *   later (`RolledUnnamed.moved`);
 * - a batch has an issue at a revision before the one the page knew when the close was sent
 *   (`RolledUnnamed.knew`);
 * - two moments, a batch or any read this session (`SprintsSeen.revisions`), have an issue at two
 *   revisions, since every write of a plan raises it.
 *
 * No batch comes after a read sent once a close's answer came: the page stops the reads on their
 * way before it reads again then (`readBoardsAgain`), and when it stores the answer.
 */
const closeOrder = (
  made: ReadonlyArray<RolledUnnamed>,
  batches: ReadonlyArray<ReadBatch>,
  seen: ReadonlyArray<SprintsSeen>,
): CloseOrder => {
  const closes = [...made].sort((a, b) => a.sent - b.sent)
  const earlier = [...batches, ...seen].flatMap((each) =>
    each.earlier === undefined ? [] : [each.earlier],
  )
  const boardOf = new Map<number, string>()
  for (const { board, closed } of closes) boardOf.set(closed, board)
  for (const { active, planned, ended = [], boards = [] } of [...batches, ...seen, ...earlier]) {
    for (const { board, sprint } of [...active, ...planned, ...ended, ...boards]) {
      if (sprint !== null) boardOf.set(sprint, board)
    }
  }
  const narrow = (moment: Moment, sprint: number, to: ReadonlyArray<number>) => {
    const was = moment.phases.get(sprint)
    const now = was === undefined ? to : was.filter((phase) => to.includes(phase))
    // Facts that disagree tell nothing of the sprint.
    if (now.length > 0) moment.phases.set(sprint, now)
  }
  /** A moment that found the active sprint of each board of `active`, or none. */
  const momentOf = (
    sent: number,
    came: number,
    active: ReadBatch["active"],
    versions: SprintsSeen["versions"] = [],
    revisions: SprintsSeen["revisions"] = new Map(),
  ): Moment => {
    const moment = {
      sent,
      came,
      phases: new Map<number, ReadonlyArray<number>>(),
      versions: new Map(versions.map(({ sprint, version }) => [sprint, version])),
      revisions,
    }
    for (const { board, sprint } of active) {
      for (const [each, its] of boardOf) {
        if (its === board && each !== sprint) narrow(moment, each, NOT_ACTIVE)
      }
      if (sprint !== null) narrow(moment, sprint, [ACTIVE])
    }
    return moment
  }
  /** A moment that found what `found` found of sprints. */
  const momentFound = (found: SprintsSeen) => {
    const { sentAt, landedAt, active, planned, open, openOf, closedOf, versions, revisions } = found
    const ended = (found.ended ?? []).map(({ sprint }) => sprint)
    const moment = momentOf(sentAt, landedAt, active, versions, revisions)
    for (const { sprint } of planned) narrow(moment, sprint, [PLANNED])
    for (const sprint of ended) narrow(moment, sprint, [CLOSED])
    for (const sprint of open) narrow(moment, sprint, OPEN)
    for (const [each, its] of boardOf) {
      if (its === openOf && !open.includes(each)) narrow(moment, each, NOT_OPEN)
      if (its === closedOf && !ended.includes(each)) narrow(moment, each, NOT_CLOSED)
    }
    return moment
  }
  // The moments: the closes, then the batches, at `first` on, then every read's sprints, each once,
  // and the read each close took its version from.
  const first = closes.length
  const moments = [
    ...closes.map(({ sent, at, board, closed }) => {
      const moment = momentOf(sent, at, [{ board, sprint: closed }])
      moment.phases.set(closed, [CLOSING])
      return moment
    }),
    ...batches.map(momentFound),
  ]
  const found = new Map<SprintsSeen, number>()
  for (const each of [...seen, ...earlier]) {
    if (!found.has(each)) found.set(each, moments.push(momentFound(each)) - 1)
  }
  for (const { sent, board, closed } of closes) {
    moments.push(momentOf(Number.NEGATIVE_INFINITY, sent, [{ board, sprint: closed }]))
  }
  const later = moments.map(() => new Set<number>())
  const precedes = (one: number, other: number) => later[one]?.add(other)
  // A read's earlier moment came before its later one.
  const afterEarlier = (each: SprintsSeen, at: number | undefined) => {
    const before = each.earlier === undefined ? undefined : found.get(each.earlier)
    if (before !== undefined && at !== undefined) precedes(before, at)
  }
  for (const [index, batch] of batches.entries()) afterEarlier(batch, first + index)
  for (const each of seen) afterEarlier(each, found.get(each))
  moments.forEach(({ came }, one) => {
    moments.forEach(({ sent }, other) => {
      if (came < sent) precedes(one, other)
    })
  })
  closes.forEach((close, at) => {
    batches.forEach((batch, index) => {
      const read = first + index
      for (const [id, revision] of batch.revisions) {
        const moved = close.moved[id]
        if (moved !== undefined) {
          if (revision < moved) precedes(read, at)
          else precedes(at, read)
        }
        const knew = close.knew[id]
        if (knew !== undefined && revision < (knew?.revision ?? 0)) precedes(read, at)
      }
    })
  })
  // Every write of a plan raises its revision, and every change of a sprint its version.
  const lower = <K>(one: ReadonlyMap<K, number>, other: ReadonlyMap<K, number>) =>
    [...one].some(([key, value]) => {
      const theirs = other.get(key)
      return theirs !== undefined && value < theirs
    })
  moments.forEach((one, a) => {
    moments.forEach((other, b) => {
      if (lower(one.revisions, other.revisions) || lower(one.versions, other.versions)) {
        precedes(a, b)
      }
    })
  })
  /** Every moment a chain from `from` reaches. */
  const reached = (from: number) => {
    const found = new Set<number>()
    const queue = [from]
    for (let node = queue.pop(); node !== undefined; node = queue.pop()) {
      for (const each of later[node] ?? []) {
        if (found.has(each)) continue
        found.add(each)
        queue.push(each)
      }
    }
    return found
  }
  /** Whether `one` found a sprint at an earlier phase than `other` could have. */
  const earlierPhase = (one: Moment, other: Moment) =>
    [...one.phases].some(([sprint, phases]) => {
      const theirs = other.phases.get(sprint)
      return theirs !== undefined && Math.max(...phases) < Math.min(...theirs)
    })
  /** Narrows each moment's phases by those of the moments before and after it; whether any did. */
  const narrowed = (after: ReadonlyArray<ReadonlySet<number>>) => {
    let changed = false
    moments.forEach((moment, at) => {
      for (const [sprint, phases] of moment.phases) {
        let fewest = Number.NEGATIVE_INFINITY
        let most = Number.POSITIVE_INFINITY
        moments.forEach((other, index) => {
          const theirs = other.phases.get(sprint)
          if (theirs === undefined || index === at) return
          if (after[index]?.has(at)) fewest = Math.max(fewest, Math.min(...theirs))
          if (after[at]?.has(index)) most = Math.min(most, Math.max(...theirs))
        })
        const now = phases.filter((phase) => fewest <= phase && phase <= most)
        if (now.length > 0 && now.length < phases.length) {
          moment.phases.set(sprint, now)
          changed = true
        }
      }
    })
    return changed
  }
  const sprints = new Set(moments.flatMap(({ phases }) => [...phases.keys()]))
  /**
   * Narrows each moment's phases of each sprint of a lower id than one it had made, which had been
   * made too (`MADE`); whether any did.
   */
  const madeBelow = () => {
    let changed = false
    for (const moment of moments) {
      let made = Number.NEGATIVE_INFINITY
      for (const [sprint, phases] of moment.phases) {
        if (!phases.includes(UNMADE)) made = Math.max(made, sprint)
      }
      for (const sprint of sprints) {
        const phases = moment.phases.get(sprint)
        if (sprint >= made || (phases !== undefined && !phases.includes(UNMADE))) continue
        const now = (phases ?? MADE).filter((phase) => phase !== UNMADE)
        // Facts that disagree tell nothing of the sprint.
        if (now.length === 0) continue
        moment.phases.set(sprint, now)
        changed = true
      }
    }
    return changed
  }
  let after = moments.map((_, node) => reached(node))
  for (let changed = true; changed; ) {
    changed = false
    moments.forEach((one, a) => {
      moments.forEach((other, b) => {
        if (a === b || after[a]?.has(b) === true || !earlierPhase(one, other)) return
        precedes(a, b)
        changed = true
      })
    })
    if (changed) after = moments.map((_, node) => reached(node))
    if (narrowed(after)) changed = true
    if (madeBelow()) changed = true
  }
  const nodes = new Map(batches.map((batch, index) => [batch, first + index]))
  const bounds = new Map(
    batches.map((batch, index) => {
      const read = first + index
      let fewest = 0
      let most = closes.length
      closes.forEach((_, at) => {
        if (after[at]?.has(read)) fewest = Math.max(fewest, at + 1)
        if (after[read]?.has(at)) most = Math.min(most, at)
      })
      return [batch, [fewest, most] as const]
    }),
  )
  const unmade = moments.flatMap(({ phases }) =>
    [...phases].flatMap(([sprint, its]) => (its.length === 1 && its[0] === UNMADE ? [sprint] : [])),
  )
  return {
    closes,
    bounds,
    earlier: (one, other) => after[nodes.get(one) ?? -1]?.has(nodes.get(other) ?? -1) === true,
    madeFrom: unmade.length === 0 ? undefined : Math.min(...unmade),
  }
}

const madeAmongSeen = new WeakMap<ReadonlyArray<SprintsSeen>, number | undefined>()

/**
 * The lowest id of a sprint that one of the moments `seen` found, each of this session, had not
 * made yet, by every order the page knows of them (`closeOrder`): it was made this session.
 */
export const madeAmong = (seen: ReadonlyArray<SprintsSeen>): number | undefined => {
  if (madeAmongSeen.has(seen)) return madeAmongSeen.get(seen)
  const from = seen.length === 0 ? undefined : closeOrder([], [], seen).madeFrom
  madeAmongSeen.set(seen, from)
  return from
}

/**
 * Each plan's closes' order (`closeOrder`) by its records, with the batches and sprint facts it was
 * found from, which the views take again until one of them is replaced: none is ever changed.
 */
const closeOrders = new WeakMap<
  ReadonlyArray<RolledUnnamed>,
  {
    readonly batches: ReadonlyArray<ReadBatch>
    readonly seen: ReadonlyArray<SprintsSeen>
    readonly order: CloseOrder
  }
>()

const closeOrderOf = (
  made: ReadonlyArray<RolledUnnamed>,
  batches: ReadonlyArray<ReadBatch>,
  seen: ReadonlyArray<SprintsSeen>,
) => {
  const kept = closeOrders.get(made)
  if (kept?.batches === batches && kept.seen === seen) return kept.order
  const order = closeOrder(made, batches, seen)
  closeOrders.set(made, { batches, seen, order })
  return order
}

/** How many ways of the reads among the closes, whole or in part, `mostHeld` weighs at most. */
const MAX_WORLDS = 1024

/**
 * The most `held` gives of any way `shown`, batches of `order`, may have come among its closes
 * together, each batch at its own count of closes before it, beside the bounds of every other batch
 * (`CloseOrder.bounds`): two issues a batch the page cannot place shows may each have been rolled
 * over only on its own side of a close. It places the batches one at a time. A way that leaves some
 * on neither side of any close gives at least what every way it leads to gives, since a batch on a
 * side only rules more out, so `held` of it bounds them, and a way whose bound is no more than the
 * most found yet is not followed. Past `MAX_WORLDS` ways weighed, a way not followed gives its
 * bound; when no way fits, the bounds alone give theirs.
 */
const mostHeld = (
  order: CloseOrder,
  shown: ReadonlyArray<ReadBatch>,
  held: (world: ReadonlyMap<ReadBatch, Slots>) => number,
): number => {
  const slotsOf = (batch: ReadBatch): Slots => order.bounds.get(batch) ?? [0, order.closes.length]
  const unplaced = shown.filter((batch) => slotsOf(batch)[0] < slotsOf(batch)[1])
  const bounded = held(order.bounds)
  if (unplaced.length === 0) return bounded
  const placed = new Map<ReadBatch, number>()
  const worldNow = (): ReadonlyMap<ReadBatch, Slots> =>
    new Map([
      ...order.bounds,
      ...[...placed].map(([each, slot]) => [each, [slot, slot] as const] as const),
    ])
  let weighed = 0
  let most = Number.NEGATIVE_INFINITY
  const follow = (next: number, bound: number) => {
    if (bound <= most) return
    const batch = unplaced[next]
    if (batch === undefined || weighed >= MAX_WORLDS) {
      most = bound
      return
    }
    const [fewest, last] = slotsOf(batch)
    const ways: Array<readonly [number, number]> = []
    for (let slot = fewest; slot <= last; slot += 1) {
      const fits = [...placed].every(
        ([other, at]) =>
          (!order.earlier(other, batch) || at <= slot) &&
          (!order.earlier(batch, other) || slot <= at),
      )
      if (!fits) continue
      placed.set(batch, slot)
      weighed += 1
      ways.push([slot, held(worldNow())])
      placed.delete(batch)
    }
    for (const [slot, each] of ways.sort((a, b) => b[1] - a[1])) {
      placed.set(batch, slot)
      follow(next + 1, each)
      placed.delete(batch)
    }
  }
  follow(0, bounded)
  return Number.isFinite(most) ? most : bounded
}

/** Of each close of `order`, the batches the server read before it and after it in `world`. */
const sidesIn = (order: CloseOrder, world: ReadonlyMap<ReadBatch, Slots>) => {
  const known = new Map<RolledUnnamed, CloseSides>()
  return (close: RolledUnnamed): CloseSides => {
    const kept = known.get(close)
    if (kept !== undefined) return kept
    const at = order.closes.indexOf(close)
    const before: Array<ReadBatch> = []
    const after: Array<ReadBatch> = []
    for (const [batch, [fewest, most]] of world) {
      if (most <= at) before.push(batch)
      else if (fewest > at) after.push(batch)
    }
    const proven = after.filter((batch) => (order.bounds.get(batch)?.[0] ?? 0) > at)
    const sides = { before, after, proven }
    known.set(close, sides)
    return sides
  }
}

/**
 * The sets of `closes`, all into one sprint in the order they came, that may each have rolled the
 * issue over without naming it on one path of its history (`history`, the plans the session learned
 * of it), as their indexes, none a part of another: the most it may have been one of. Its plans are
 * states the server had, in the order of their revisions. A close came after the plan the page
 * knew when it was sent (`RolledUnnamed.knew`), every plan in its closed sprint, and the plan of
 * each read the server read before it (`sides`, `closeOrder`), and before every plan a read sent, or
 * an answer that came, after its answer came (`PlanSeen.at`, `RolledUnnamed.at`), and the plan of
 * each read the server read after it; one of them must be a plan learned after its answer came or of
 * a read the server read after it whichever way the other reads came (`CloseSides.proven`). A plan
 * learned between may be from either side. Each stretch between two plans in a row holds the moves of the closes that came
 * in it (`holdsCloses`). A record that names the issue rules it out (`noneOf`).
 */
const rolledBy = (
  closes: ReadonlyArray<RolledUnnamed>,
  id: string,
  history: ReadonlyArray<PlanSeen>,
  sides: (close: RolledUnnamed) => CloseSides,
  madeFrom: number | undefined,
): ReadonlyArray<ReadonlyArray<number>> => {
  const revisionOf = (plan: CardPlan | null) => plan?.revision ?? 0
  /** The revisions the issue had in `batches`. */
  const revisionsIn = (batches: ReadonlyArray<ReadBatch>) =>
    batches.flatMap(({ revisions }) => {
      const revision = revisions.get(id)
      return revision === undefined ? [] : [revision]
    })
  const plans = [...history]
  for (const close of closes) {
    const knew = close.knew[id]
    if (knew !== undefined && !plans.some((each) => revisionOf(each.plan) === revisionOf(knew))) {
      plans.push({ plan: knew, at: Number.NEGATIVE_INFINITY })
    }
  }
  plans.sort((a, b) => revisionOf(a.plan) - revisionOf(b.plan))
  /**
   * The stretches each close may have come in: stretch `n` ends at the `n`th plan, from 0. A closed
   * sprint takes no issue, and a close leaves none in it, so the close came after every plan in it
   * too.
   */
  const between = closes.map((close) => {
    if (close.noneOf.includes(id)) return undefined
    const knew = close.knew[id]
    const side = sides(close)
    const readBefore = Math.max(-1, ...revisionsIn(side.before))
    const readAfter = Math.min(Number.POSITIVE_INFINITY, ...revisionsIn(side.after))
    const after = plans.reduce(
      (last, each, index) =>
        each.plan?.sprint === close.closed ||
        (knew !== undefined && revisionOf(each.plan) <= revisionOf(knew)) ||
        revisionOf(each.plan) <= readBefore
          ? index + 1
          : last,
      0,
    )
    // A plan learned after the close's answer came, or of a read the page knows the server read
    // after the close, must show where the issue went.
    if (!plans.some((each) => each.at > close.at) && revisionsIn(side.proven).length === 0) {
      return undefined
    }
    const before = plans.findIndex(
      (each) => each.at > close.at || revisionOf(each.plan) >= readAfter,
    )
    return before < after ? undefined : ([after, before] as const)
  })
  const holds = (stretch: number, at: ReadonlyArray<number>) =>
    holdsCloses(
      stretch === 0 ? undefined : (plans[stretch - 1]?.plan ?? null),
      plans[stretch]?.plan ?? null,
      at.map((each) => closes[each]?.closed ?? Number.NaN),
      closes[at[0] ?? 0]?.sprint ?? Number.NaN,
      madeFrom !== undefined && (closes[at[0] ?? 0]?.closed ?? Number.NaN) >= madeFrom,
    )
  /** Whether the closes `set`, in order, fit the stretches together. */
  const together = (set: ReadonlyArray<number>) => {
    const place = (next: number, stretch: number, there: ReadonlyArray<number>): boolean => {
      const close = set[next]
      if (close === undefined) return holds(stretch, there)
      const [after, before] = between[close] ?? [1, 0]
      if (stretch >= after && stretch <= before && place(next + 1, stretch, [...there, close])) {
        return true
      }
      if (there.length > 0 && !holds(stretch, there)) return false
      for (let later = Math.max(stretch + 1, after); later <= before; later += 1) {
        if (place(next + 1, later, [close])) return true
      }
      return false
    }
    return place(0, -1, [])
  }
  const sets: Array<ReadonlyArray<number>> = []
  const grow = (set: ReadonlyArray<number>, from: number) => {
    let grew = false
    for (let close = from; close < closes.length; close += 1) {
      const larger = [...set, close]
      if (between[close] !== undefined && together(larger)) {
        grew = true
        grow(larger, close + 1)
      }
    }
    if (!grew && set.length > 0) sets.push(set)
  }
  grow([], 0)
  return sets.filter(
    (set, at) =>
      !sets.some(
        (other, index) =>
          index !== at && other.length > set.length && set.every((each) => other.includes(each)),
      ),
  )
}

/** Each set of `sets` without one of its closes, in every way: none of a set of one close. */
const lessOne = (
  sets: ReadonlyArray<ReadonlyArray<number>>,
): ReadonlyArray<ReadonlyArray<number>> =>
  sets.flatMap((set) =>
    set.length < 2 ? [] : set.map((_, at) => set.filter((_, other) => other !== at)),
  )

/**
 * How many of the issues (`mayBe`: each with the sets of closes it may have been one of the issues
 * of together, `rolledBy`) can be one of a close's, at most `counts` of each close's: the most the
 * closes' counts can hold of them, an issue once for each close of the set it takes. Each issue
 * takes one of its sets; one that is more than a close holds counts as many fewer there, as it may
 * have been one of none of them, which every set allows.
 */
const assigned = (
  counts: ReadonlyArray<number>,
  mayBe: ReadonlyMap<string, ReadonlyArray<ReadonlyArray<number>>>,
): number => {
  const held = counts.map(() => 0)
  const open: Array<ReadonlyArray<ReadonlyArray<number>>> = []
  for (const sets of mayBe.values()) {
    const [only] = sets
    if (sets.length !== 1 || only === undefined) open.push(sets)
    else for (const close of only) held[close] = (held[close] ?? 0) + 1
  }
  const most = new Map<string, number>()
  const best = (next: number, loads: ReadonlyArray<number>): number => {
    const capped = loads.map((load, close) => Math.min(load, counts[close] ?? 0))
    const sets = open[next]
    if (sets === undefined) return capped.reduce((sum, load) => sum + load, 0)
    const key = `${next}:${capped.join(",")}`
    const known = most.get(key)
    if (known !== undefined) return known
    let found = 0
    for (const set of sets) {
      const taken = [...capped]
      for (const close of set) taken[close] = (taken[close] ?? 0) + 1
      found = Math.max(found, best(next + 1, taken))
    }
    most.set(key, found)
    return found
  }
  return best(0, held)
}

/**
 * `view`, a plan as it shows, with each issue the page knows (`issues`, kept by an answer,
 * `CachedPlan.unnamed`, or known only by its plan, of a repository the read did not list,
 * `plannedIssues`) that neither its read nor the view names counted in the sprint its plan
 * has it in now (`planOf`, of a new issue on its way `planned`) rather than the one the read
 * counted it in. The read counted an issue of a repository whose issues it did not list
 * (`Plan.readRepos`), or one it would not list as the page knows it, as one closed before its
 * window, in the sprint of the revision the issue had when the read read it, which the page knows
 * when a source that came before the read was sent and a read sent after its answer came had it
 * (`times`, `PlanSeen.came`, `PlanSeen.sent`), else in the one an answer stored since found it in
 * (`CachedPlan.unnamed`), else in the one its newest plan before the writes on their way has
 * (`before`); and every other in none, as a new
 * issue on its way, or one that came since of a repository it listed, which the view no longer
 * lists, as once a settings save took its repository off. Each sprint's count is at least the
 * number of the distinct issues the view does not list that the page has in it now: those, those
 * the read lists (`withLeftCounted`), and those the page knows only by their newest plan
 * (`plannedIssues`), as once every listing of one was left out, since the read may have counted
 * one in none that came since, as another member's placement a newer read shows. The server counts every issue of a
 * sprint that is no item, and a count the page cannot tell, which `view` leaves out, stays out.
 *
 * A close saved since the read rolled issues into a sprint without naming them, which the read's
 * count of it holds (`CachedPlan.rolledUnnamed`). An issue may be one of them, or of several closes'
 * on one path of its history (`rolledBy`, by the plans the page learned of it, `OrgReads.history`,
 * the reads on their way with each close, `OrgReads.batches`, and what reads found of sprints,
 * `OrgReads.sprintsSeen`),
 * wherever it is now: the view counts it in that sprint besides as often as it is there, one by
 * one (an item, or one the read lists that the view does not) or in the read's count of it with
 * the moves since, so each close of a set it may have been one of counted it once too many, but
 * one of the set when the view counts it there besides once fewer than it is there, as one the
 * page knows only by its plan, or one the read counted there by the page's belief though it
 * counted none there. Each close's issues are at most its count, so the sprint counts as many
 * fewer as the closes' counts can hold of them (`assigned`), and only at least
 * (`ShownPlan.undercounted`).
 */
const withUnnamedMoved = (
  view: ShownPlan,
  read: CachedPlan,
  issues: Iterable<ShownCard>,
  planOf: (issue: IssueIdentity) => CardPlan | null | undefined,
  planned: (key: string) => CardPlan | null | undefined,
  before: (issue: IssueIdentity) => CardPlan | null | undefined,
  history: (id: string) => ReadonlyArray<PlanSeen> | undefined,
  batches: ReadonlyArray<ReadBatch>,
  sprintsSeen: ReadonlyArray<SprintsSeen>,
  madeFrom: number | undefined,
  times: { readonly readAt: number; readonly landedAt: number },
  plannedIssues: Iterable<IssueIdentity> = [],
): ShownPlan => {
  const listed = new Set(read.readRepos.map(({ repoId }) => repoId))
  const named = new Set(
    [...view.items, ...read.items, ...(read.takenOff ?? [])]
      .filter(isAnswered)
      .map((each) => identityOf(each)),
  )
  const viewKeys = new Set(view.items.map((each) => each.key))
  const kept = new Map((read.unnamed ?? []).map((each) => [identityOf(each), each]))
  let unlisted: Record<string, number> | undefined
  const move = (was: number | null | undefined, now: number | null | undefined) => {
    if (was === now) return
    unlisted ??= { ...view.unlisted }
    if (was != null && Object.hasOwn(unlisted, was)) {
      unlisted[was] = Math.max(0, (unlisted[was] ?? 0) - 1)
    }
    if (now != null && Object.hasOwn(unlisted, now)) unlisted[now] = (unlisted[now] ?? 0) + 1
  }
  /** The issues neither names that the page knows in each sprint now, by identity or key. */
  const inSprint = new Map<number, Set<string>>()
  const holds = (sprint: number | null | undefined, id: string) => {
    if (sprint != null) inSprint.set(sprint, (inSprint.get(sprint) ?? new Set()).add(id))
  }
  /** Each issue the read does not name that the page knows: where the read counted it, and now. */
  const countedIn: Array<
    readonly [IssueIdentity, number | null | undefined, number | null | undefined]
  > = []
  /** Whether the read counted `issue`, which it does not name, without naming it. */
  const unnamed = (issue: IssueIdentity & { readonly repoId: number }, known?: ShownCard) =>
    !listed.has(issue.repoId) || (known !== undefined && !listedSince(known, read.closedSince))
  const counted = (issue: IssueIdentity & { readonly repoId: number }, known?: ShownCard) => {
    const id = identityOf(issue)
    if (named.has(id)) return
    const asRead = history(id)?.find(
      (each) =>
        each.came !== undefined &&
        each.sent !== undefined &&
        each.came <= times.readAt &&
        each.sent >= times.landedAt,
    )
    const was = !unnamed(issue, known)
      ? null
      : asRead !== undefined
        ? (asRead.plan?.sprint ?? null)
        : kept.has(id)
          ? kept.get(id)?.sprint
          : before(issue)?.sprint
    const now = planOf(issue)?.sprint
    move(was, now)
    countedIn.push([issue, was, now])
    holds(now, id)
  }
  const seen = new Set<string>()
  for (const issue of issues) {
    if (isAnswered(issue)) {
      seen.add(identityOf(issue))
      counted(issue, issue)
    } else if (!viewKeys.has(issue.key)) {
      const now = planned(issue.key)?.sprint
      move(null, now)
      holds(now, issue.key)
    }
  }
  for (const [id, issue] of kept) if (!seen.has(id)) counted(issue)
  // One the page knows only by its plan, of a repository the read did not list, it counted as any
  // such issue.
  const known = [...plannedIssues]
  for (const issue of known) {
    const { repoId, number } = issue
    const id = identityOf(issue)
    if (repoId !== null && !seen.has(id) && !kept.has(id) && !listed.has(repoId)) {
      counted({ repoId, number })
    }
  }
  // An issue the read lists that the view does not, which `withLeftCounted` counted already, and
  // one the page knows only by its newest plan, as once every listing of it was left out, which
  // never moves a count when the read listed its repository, since the page cannot tell whether
  // the read counted it, are in their sprint too, since no statement deletes a plan.
  const inView = new Set(view.items.filter(isAnswered).map((each) => identityOf(each)))
  for (const issue of [...read.items, ...(read.takenOff ?? []), ...known]) {
    const id = identityOf(issue)
    if (!inView.has(id)) holds(planOf(issue)?.sprint, id)
  }
  const unsure: Array<number> = []
  const rolledInto = new Map<number, Array<RolledUnnamed>>()
  for (const close of read.rolledUnnamed ?? []) {
    rolledInto.set(close.sprint, [...(rolledInto.get(close.sprint) ?? []), close])
  }
  const order =
    read.rolledUnnamed === undefined || rolledInto.size === 0
      ? undefined
      : closeOrderOf(read.rolledUnnamed, batches, sprintsSeen)
  for (const [sprint, closes] of rolledInto) {
    if (order === undefined || !Object.hasOwn(unlisted ?? view.unlisted, sprint)) continue
    // Every issue the page knows may be one of the closes', wherever it is now (`rolledBy`). The
    // view counts each in the sprint besides the closes as often as it is there now: one by one,
    // or in the read's count of it with the moves since, by where the read counted it. One it
    // counts there once fewer than that, as one the page knows only by its plan, or one the read
    // counted there by the page's belief though the read's own count of the sprint, without the
    // closes' (`storeSprintEnded`), holds none, is one of a close's rightly, so each set of closes
    // it may have been one of counts it one fewer (`lessOne`).
    const readCounted =
      (read.unlisted[sprint] ?? 0) > closes.reduce((sum, close) => sum + close.count, 0)
    const besides = new Set(
      [
        ...view.items.filter(isAnswered),
        ...read.items,
        ...(read.takenOff ?? []),
        ...countedIn.map(([issue]) => issue),
      ].map(identityOf),
    )
    const oneShort = new Set(
      countedIn.flatMap(([issue, was]) =>
        was === sprint && !readCounted ? [identityOf(issue)] : [],
      ),
    )
    for (const issue of known) {
      const id = identityOf(issue)
      if (!besides.has(id) && planOf(issue)?.sprint === sprint) oneShort.add(id)
    }
    const mayBeOne = new Set([...besides, ...known.map(identityOf)])
    // The closes' counts hold as many of them as they can in one way the reads came among the
    // closes, whichever (`mostHeld`): the most of any way.
    const counts = closes.map((close) => close.count)
    const shown = batches.filter((batch) =>
      [...batch.revisions.keys()].some((id) => mayBeOne.has(id)),
    )
    const mayBeIn = (world: ReadonlyMap<ReadBatch, Slots>, ids: Iterable<string>) => {
      const sides = sidesIn(order, world)
      const mayBe = new Map<string, ReadonlyArray<ReadonlyArray<number>>>()
      for (const id of ids) {
        const all = rolledBy(closes, id, history(id) ?? [], sides, madeFrom)
        const of = oneShort.has(id) ? lessOne(all) : all
        if (of.length > 0) mayBe.set(id, of)
      }
      return mayBe
    }
    // Only an issue a batch the page cannot place shows may be one in one way and not another.
    const placing = new Set(
      shown
        .filter((batch) => {
          const [fewest, most] = order.bounds.get(batch) ?? [0, order.closes.length]
          return fewest < most
        })
        .flatMap((batch) => [...batch.revisions.keys()]),
    )
    // In the bounds, each batch the page cannot place is on neither side of a close, so an issue
    // that may be one of none there is one of none in every way, and a batch that shows no other
    // takes its place among the rest whichever way they came.
    const bounded = mayBeIn(order.bounds, mayBeOne)
    const settled = new Map([...bounded].filter(([id]) => !placing.has(id)))
    const varying = new Set([...bounded.keys()].filter((id) => placing.has(id)))
    const varies = shown.filter((batch) =>
      [...batch.revisions.keys()].some((id) => varying.has(id)),
    )
    const off = mostHeld(order, varies, (world) =>
      assigned(counts, new Map([...settled, ...mayBeIn(world, varying)])),
    )
    if (off === 0) continue
    unlisted ??= { ...view.unlisted }
    unlisted[sprint] = Math.max(0, (unlisted[sprint] ?? 0) - off)
    unsure.push(sprint)
  }
  // A sprint holds at least each of them, also one the read counted in none though its newest plan
  // has it there now, as one another member put there after the read, which a newer read shows.
  for (const [sprint, ids] of inSprint) {
    const counts = unlisted ?? view.unlisted
    if (!Object.hasOwn(counts, sprint) || (counts[sprint] ?? 0) >= ids.size) continue
    unlisted ??= { ...view.unlisted }
    unlisted[sprint] = ids.size
  }
  if (unlisted === undefined) return view
  return unsure.length === 0
    ? { ...view, unlisted }
    : undercountedAs({ ...view, unlisted }, [...new Set([...(view.undercounted ?? []), ...unsure])])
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
/**
 * The repository a write's request names its issue by, as `owner/name`, and its id; none for a
 * placement of a new issue the server has not answered yet.
 */
const namedBy = (write: OrgWrite) => {
  if (write._tag !== "Place") return { name: `${write.org}/${write.repo}`, repoId: write.repoId }
  const { shown } = write
  return isAnswered(shown)
    ? { name: `${write.org}/${shown.repo}`, repoId: shown.repoId }
    : undefined
}

export const project = (reads: OrgReads, queue: OrgQueue): OrgViews => {
  const newestPlanned = newestPlans(reads)
  const listings = resolveListings(reads, newestPlanned)
  const newest = listings.shown
  const goneAt = keptGone(reads, newestPlanned)
  const leftOut = (copy: SeenCard) => goneAt(copy) !== undefined
  const keptBy = keptNeighbours(queue, listings, newestPlanned, goneAt)
  const keptRead = newestKept(keptBy)
  const { gone } = goneIssues(reads, listings.byIssue.values(), newestPlanned)
  const archivedNow = archivedRepos(listings.byIssue.values(), reads.archived)
  const shown = new Map(
    [...newest].flatMap(([key, seen]) =>
      gone.has(seen) ? [] : [[key, withRepoState(seen.data, archivedNow)] as const],
    ),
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
  // A drop's copy of an issue that shows under another key, as under the name its repository took
  // since, is no plan of its own: the writes move it with the issue (`moveCopies`).
  const newestIssues = new Set([...newest.values()].map(({ data }) => identityOf(data)))
  const plans = new Map(
    [
      ...newest,
      ...[...keptRead].filter(
        ([key, { data }]) => !newest.has(key) && !newestIssues.has(identityOf(data)),
      ),
    ].map(([key, { data }]) => [key, data.plan] as const),
  )
  const kept = new Map<OrgWrite, Map<string, BoardCard>>()
  // Each drop's neighbours whose repository the member can no longer read since the drop saw them,
  // or whose copy a newer read left out, whatever read supplies them now.
  const lost = new Map<OrgWrite, Set<string>>()
  for (const by of queue.pending) {
    if (by._tag !== "Move" && by._tag !== "Place") continue
    const own = new Map<string, BoardCard>()
    // A new issue on its way that the drop was made beside, which no read showed it, counts as the
    // server saved it.
    const created = by.rests.flatMap((rest) => {
      const answer = rest._tag === "Create" ? queue.answers.get(rest) : undefined
      return answer !== undefined && "card" in answer
        ? [{ key: answer.card.key, data: answer.card, readAt: 0 }]
        : []
    })
    const gone = new Set(
      [...by.beside, ...created].flatMap(({ key, ...seen }) =>
        accessLost(reads, { ...seen, by }, key) ? [key] : [],
      ),
    )
    // A neighbour it kept no copy of, as the newest read of it by its identity has it.
    for (const { key, repoId } of namedBeside(by)) {
      if (by.beside.some((seen) => seen.key === key) || keptBy.get(by)?.has(key) === true) continue
      const number = Number(key.slice(key.lastIndexOf("#") + 1))
      const sighting = listings.sighted.get(identityOf({ repoId, number }))
      if (sighting !== undefined && accessLost(reads, { ...sighting, by }, key)) gone.add(key)
    }
    for (const [key, card] of keptBy.get(by) ?? []) {
      if (leftOut(card) || accessLost(reads, card, key)) gone.add(key)
      else own.set(key, card.data)
    }
    kept.set(by, own)
    if (gone.size > 0) lost.set(by, gone)
  }
  const onTheirWay = new Set<OrgWrite | SprintWrite>([
    ...queue.pending,
    ...queue.changing.flatMap((change) => (change._tag === "Sprint" ? [change.write] : [])),
  ])
  const showing = new Map<PlaceWrite, Ended>()
  const ending = new Map<SprintEnd, ReadonlyMap<string, InList>>()
  const ended = endedAs(queue)
  const renamed = renamedIn(newest)
  // An issue under a key has its plan as the writes so far leave it; one under none, its newest,
  // which only the deletions and closes of sprints on their way so far change, since they move
  // every issue of their sprint: a deletion to the backlog, and a close to its rollover, closed or
  // not, since the issue is under none of the names the board reads, and the server finishes only
  // the closed issues of the repositories it reads under them (`movedTo` in `projectSprint`).
  const unseen: Projecting["unseen"] = new Map()
  const planOf = (card: IssueIdentity) => {
    const key = renamed(card)
    if (key !== undefined) return plans.get(key)
    const written = unseen.get(identityOf(card))
    let plan = written === undefined ? newestPlanned.get(identityOf(card)) : written.plan
    for (const end of ending.keys()) {
      if (plan == null || plan.sprint !== end.sprint) continue
      plan = { ...plan, ...listMoved(plan, end._tag === "SprintClose" ? end.rollover : null) }
    }
    return plan
  }
  const cards = new Map<string, ShownCard>(shown)
  // Every issue the page knows a plan of, by identity, also one no read or answer shows any more.
  const plannedIssues = [...newestPlanned.keys()].map((id) => {
    const at = id.lastIndexOf("#")
    return { repoId: Number(id.slice(0, at)), number: Number(id.slice(at + 1)) }
  })
  const backlogged = new Set<string>()
  const asSaved = <C extends { readonly key: string; readonly plan: CardPlan | null }>(card: C) =>
    card.plan !== null && backlogged.has(card.key)
      ? { ...card, plan: { ...card.plan, sprint: null, listChanges: 0 } }
      : card
  const counted = (id: string, view: ShownPlan, saved = false) => {
    const cached = reads.plans.get(id)
    if (cached === undefined) return view
    const read = cached.data
    const items = saved ? view.items.map(asSaved) : view.items
    const asWritten = items.some((item, at) => item !== view.items[at]) ? { ...view, items } : view
    const off = withUnlistedOff(asWritten, read, planOf)
    const before = (issue: IssueIdentity) => newestPlanned.get(identityOf(issue))
    const planned = (key: string) => {
      const plan = plans.get(key)
      return saved && plan != null ? asSaved({ key, plan }).plan : plan
    }
    const known = [...lastKnown].flatMap(([id, { data }]) => (unseen.has(id) ? [] : [data]))
    const issues = [...cards.values(), ...unseen.values(), ...known]
    return withUnnamedMoved(
      off,
      read,
      issues,
      planOf,
      planned,
      before,
      (id) => reads.history.get(id),
      reads.batches,
      reads.sprintsSeen,
      reads.madeFrom,
      { readAt: cached.readAt, landedAt: cached.landedAt ?? cached.readAt },
      plannedIssues,
    )
  }
  // Each issue no read shows that the drops kept or a read or answer this session had, by identity,
  // as the newest of them has it, unless a read since left it out where it would show it.
  const shownIssues = new Set([...cards.values()].filter(isAnswered).map(identityOf))
  const copies = new Map<string, SeenCard>()
  const newer = (copy: SeenCard) => {
    const id = identityOf(copy.data)
    const known = copies.get(id)
    if (known === undefined || known.readAt < copy.readAt) copies.set(id, copy)
  }
  for (const [by, each] of keptBy) {
    for (const [key, copy] of each) {
      if (!shownIssues.has(identityOf(copy.data)) && lost.get(by)?.has(key) !== true) newer(copy)
    }
  }
  const lastKnown = new Map<string, SeenCard>()
  for (const [id, sightings] of reads.seen) {
    if (shownIssues.has(id)) continue
    for (const seen of sightings) {
      const known = lastKnown.get(id)
      if (!leftOut(seen) && (known === undefined || known.readAt < seen.readAt)) {
        lastKnown.set(id, seen)
      }
    }
  }
  for (const seen of lastKnown.values()) newer(seen)
  const hidden = (issue: IssueIdentity, otherwise?: BoardCard) => {
    const id = identityOf(issue)
    if (shownIssues.has(id)) return undefined
    const known = unseen.get(id) ?? copies.get(id)?.data ?? otherwise
    if (known === undefined) return undefined
    const plan = planOf(known)
    return plan === undefined ? known : { ...known, plan }
  }
  /** Every issue no read shows that the page knows, as `hidden` has it. */
  const hiddenIssues = () =>
    [...new Set([...unseen.keys(), ...copies.keys()])].flatMap((id) => {
      const known = copies.get(id)?.data ?? unseen.get(id)
      const issue = known === undefined ? undefined : hidden(known)
      return issue === undefined ? [] : [issue]
    })
  /** Every planned issue no read shows that the page knows, under a name its repository has. */
  const allHidden = () =>
    hiddenIssues().filter(
      (issue) =>
        issue.plan !== null &&
        holdsName(reads.owners, reads.replaced, fullNameOf(issue.key), issue.repoId),
    )
  /**
   * The issues the server lists on `view` that it does not show (`listed`): those no read shows,
   * and those other reads show of a repository whose read on the view failed, which `lists` takes.
   */
  const unshownOn = (
    view: Pick<ShownBoard, "board" | "failedRepos">,
    listed: ReadonlyArray<ShownCard>,
    lists: (issue: ShownCard) => boolean,
  ) => {
    const keys = new Set(listed.map((each) => each.key))
    return [
      ...allHidden(),
      ...[...cards.values()].filter((card) => card.plan !== null && !readsRepo(view, card.repo)),
    ].filter((issue) => namesRepo(view.board, issue.repo) && !keys.has(issue.key) && lists(issue))
  }
  const projecting: Projecting = {
    plans,
    cards,
    kept,
    lost,
    settings,
    boards,
    lists,
    counted,
    backlogged,
    asSaved,
    archived: ({ repoId, readOnlyReason }) =>
      (repoId === null ? undefined : archivedNow.get(repoId)?.archived) ?? readOnlyReason !== null,
    placedBy: new Map(),
    showing,
    ending,
    identities: new Map([...keptRead, ...newest].map(([key, { data }]) => [key, data] as const)),
    unseen,
    hidden,
    hiddenIssues,
    planned: newestPlanned,
    unshownCards: (board) =>
      unshownOn(
        board,
        board.cards,
        (issue) => showsColumn(board, issue.column) && inBoardWindow(issue, board),
      ),
    unshownItems: (plan) => unshownOn(plan, plan.items, (issue) => listsInWindow(plan, issue)),
    endsAs: (earlier, issue) => {
      if (!onTheirWay.has(earlier)) return ended(earlier, issue)
      if (earlier._tag === "Place") return showing.get(earlier) ?? { _tag: "unknown" }
      const list = ending.get(earlier)?.get(identityOf(issue))
      return list === undefined ? { _tag: "unknown" } : { _tag: "saved", list }
    },
    named: new Map(),
    owners: reads.owners,
    replaced: reads.replaced,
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
    // The server refuses a write under a name its repository no longer has, and every write that
    // rests on it, as the newest word the page has of the name says.
    const named = namedBy(write)
    if (named !== undefined && !holdsName(reads.owners, reads.replaced, named.name, named.repoId)) {
      failed.set(made, new RequestFailed(`${named.name} is another repository's`, 409, undefined))
      continue
    }
    if (replacedBeside(projecting, write)) {
      failed.set(made, new RequestFailed("A neighbour is another repository's", 409, undefined))
      continue
    }
    // A drop rests on the write as the member made it, not on the copy that names saved keys.
    let refuses: Refused = false
    if (write._tag === "Move") refuses = projectMove(projecting, write, made)
    else if (write._tag === "Create") refuses = projectCreate(projecting, write)
    else if (isFieldWrite(write)) refuses = projectField(projecting, write)
    else if (made._tag === "Place") refuses = projectPlacement(projecting, write, made)
    if (refuses) failed.set(made, new RequestFailed("The server refuses it", 409, undefined))
  }
  changeBefore(queue.pending.length)
  for (const [id, view] of projecting.lists) projecting.lists.set(id, counted(id, view))
  return {
    boards: projecting.boards,
    plans: projecting.lists,
    placedBy: projecting.placedBy,
    owners: reads.owners,
  }
}
