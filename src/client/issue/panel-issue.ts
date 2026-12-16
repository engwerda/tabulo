import {
  hashKey,
  isCancelledError,
  type Query,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query"
import type { CardComment, CardDetail, IssueIdentity } from "../../shared/api.ts"
import { forgejoAddress, issuePageBase } from "../../shared/forgejo-address.ts"
import type { NamedRepo } from "../answer-names.ts"
import { type AskedRepo, type HeardAsked, readClock, refusedAsk } from "../api.ts"

/** What the issue panel needs to know about the issue or pull request it shows. */
export type PanelIssue = {
  /**
   * Lowercased `owner/repo#number`, as `cardKey` writes it: the issue's name, which a rename or
   * transfer changes. The comment draft and the panel's mount go by `repoId` and `number` instead
   * (`commentDraftKey`, `panelMountKey`).
   */
  readonly key: string
  readonly owner: string
  /** The repository name without its owner. */
  readonly repo: string
  /** The repository's Forgejo id, which a comment names besides its name. */
  readonly repoId: number
  readonly number: number
  readonly kind: "issue" | "pull"
  readonly title: string
  readonly url: string
  readonly closed: boolean
}

/** The panel's issue from Forgejo's `owner/repo` full name, the repository's id, and the number. */
export const panelIssue = (
  fullName: string,
  repoId: number,
  number: number,
  rest: Pick<PanelIssue, "kind" | "title" | "url" | "closed">,
): PanelIssue => {
  const slash = fullName.indexOf("/")
  return {
    key: `${fullName}#${number}`.toLowerCase(),
    owner: fullName.slice(0, slash),
    repo: fullName.slice(slash + 1),
    repoId,
    number,
    ...rest,
  }
}

/**
 * The React key of an issue's panel and its comment box: its repository's id and number, which a
 * rename keeps, so a panel keeps a notice it shows, and its box the text typed, once a read gives
 * the issue its repository's new name, and another repository's issue under the name mounts afresh.
 * A comment on its way is the mutation cache's, whatever mounts (`commentsOnTheirWay`).
 */
export const panelMountKey = ({ repoId, number }: Pick<PanelIssue, "repoId" | "number">) =>
  `${repoId}#${number}`

/**
 * The key of a panel's read of `issue`: its repository's id and name, so the server refuses another
 * repository's issue under the name, and its number.
 */
export const issueQueryKey = (what: IssueRead, issue: QueriedIssue) =>
  [what, issue.repoId, issue.owner.toLowerCase(), issue.repo.toLowerCase(), issue.number] as const

/** A panel's reads of an issue: its detail, and the pull requests that reference it. */
type IssueRead = "issue-detail" | "issue-pulls"

/** What a panel's reads name of the issue (`issueQueryKey`). */
type QueriedIssue = Pick<PanelIssue, "owner" | "repo" | "repoId" | "number">

/**
 * The page of a repository by the name `fullName`, its `owner/name`, which another repository may
 * have taken, that `href`, a link in the issue's rendered text, opens: a page under that name on
 * the Forgejo the issue's address is on, whatever the case or percent-encoding, or null for a link
 * elsewhere. Forgejo's own address is what comes before the issue's path in the issue's own address
 * (`issuePageBase`). Its `number` is the issue's or pull request's whose page, or a page under it, it
 * opens (`forgejoAddress`), and null for another page of the repository. Every link counts as a
 * page of the repository with no number while the issue's address is not its own page by its name
 * and number, and so does a link to that Forgejo whose path does not decode.
 */
export const linkedRepoPage = (
  href: string,
  fullName: string,
  issue: Pick<PanelIssue, "owner" | "repo" | "number" | "kind" | "url">,
): { readonly number: number | null } | null => {
  const page = issue.kind === "pull" ? "pulls" : "issues"
  const base = issuePageBase(issue.url, issue.owner, issue.repo, page, issue.number)
  if (base === null) return { number: null }
  if (!URL.canParse(href, issue.url)) return null
  const linked = forgejoAddress(new URL(href, issue.url), base)
  if (linked === null) return null
  if (linked.repo !== null && linked.repo !== fullName.toLowerCase()) return null
  return { number: linked.issue?.number ?? null }
}

/** The server's refusal of an issue: its words, and when it came, on the clock that dates reads. */
type KeptRefusal = { readonly message: string; readonly at: number }

/**
 * What the session heard of the server's refusals that another repository has a name (`learnAsked`),
 * each of which stands until an answer to a request sent after it came says the repository has the
 * name (`learnHeld`). Replaced, never changed, so a page can tell it changed.
 */
export type KeptRefusals = {
  /**
   * The server's refusal of each issue a request named, by its repository's id and name and its
   * number (`refusedIssueKey`), with its words and when it came: a refusal of the name the issue's
   * request named, which a panel of the issue shows in the server's words.
   */
  readonly issues: ReadonlyMap<string, KeptRefusal>
  /**
   * Each repository, by its id and the name a request named it by (`takenNameKey`), whose name the
   * server answered another repository has, with when the last such refusal came: whatever the
   * issue's number, the server refuses the name once the repository by it is another one. Every
   * view, link, and panel goes by it (`nameRefused`).
   */
  readonly names: ReadonlyMap<string, number>
  /**
   * When the server last refused a request under each name and id (`takenNameKey`), kept for the
   * session, also once a read since took the refusal away (`names`): every answer of a read sent
   * before then is older than a refusal, whatever the cache did with it since (`readBehind`).
   */
  readonly refusedAt: ReadonlyMap<string, number>
}

/** By query client, what the session heard of the server's refusals of names. */
const refusals = new WeakMap<QueryClient, KeptRefusals>()

/** By query client, who hears of each change of its refusals (`subscribeRefusals`). */
const refusalListeners = new WeakMap<QueryClient, Set<() => void>>()

/**
 * Calls `listener` whenever what the session heard of the server's refusals of names changes
 * (`refusalsOf`), as the answer that changed it comes, whatever the cache does with that answer.
 * Answers what stops it.
 */
export const subscribeRefusals = (queryClient: QueryClient, listener: () => void) => {
  const listeners = refusalListeners.get(queryClient) ?? new Set()
  refusalListeners.set(queryClient, listeners)
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const NOTHING_REFUSED: KeptRefusals = { issues: new Map(), names: new Map(), refusedAt: new Map() }

/** A repository by its `owner/name`, whatever the case, and its id, as `KeptRefusals.names` keeps it. */
const takenNameKey = (fullName: string, repoId: number) => `${repoId}:${fullName.toLowerCase()}`

/** An issue by its repository's `owner/name` and id and its number (`KeptRefusals.issues`). */
const refusedIssueKey = (fullName: string, repoId: number, number: number) =>
  `${takenNameKey(fullName, repoId)}#${number}`

/**
 * Whether the server answered that another repository than `repoId` has the name `fullName`, an
 * `owner/name` in any case, by the names a session keeps (`KeptRefusals.names`), and no answer to a
 * request sent after that refusal came said since that the repository has it (`learnHeld`).
 */
export const nameRefused = (names: ReadonlyMap<string, number>, fullName: string, repoId: number) =>
  names.has(takenNameKey(fullName, repoId))

/** `map` with `key` set to `value`, or without it for undefined, as a new map. */
const withEntry = <V>(map: ReadonlyMap<string, V>, key: string, value: V | undefined) => {
  const next = new Map(map)
  if (value === undefined) next.delete(key)
  else next.set(key, value)
  return next
}

/** Keeps `next` as what the session heard of refusals, and tells `subscribeRefusals`' listeners. */
const keepRefusals = (queryClient: QueryClient, next: KeptRefusals) => {
  refusals.set(queryClient, next)
  for (const listener of refusalListeners.get(queryClient) ?? []) listener()
}

/**
 * Keeps for the session what `heard`, one request's, says of the name it named its repository by,
 * as the answer comes (`heardRead`, `heardWrite`), whatever the cache does with the answer: a read
 * the cache stopped, replaced, or let go included. The server's refusal that another repository has
 * the name keeps the name and id, and the issue the request named, with its words. Any other answer
 * says the server took the repository by that name, as every answer that names it under the name
 * does (`learnHeld`).
 */
export const learnAsked = (queryClient: QueryClient, { asked, refused, at }: HeardAsked) => {
  if (refused === null) {
    learnHeld(queryClient, [asked], at)
    return
  }
  const kept = refusalsOf(queryClient)
  const name = takenNameKey(asked.repo, asked.repoId)
  const issue =
    asked.number === null ? undefined : refusedIssueKey(asked.repo, asked.repoId, asked.number)
  keepRefusals(queryClient, {
    issues:
      issue === undefined ? kept.issues : withEntry(kept.issues, issue, { message: refused, at }),
    names: withEntry(kept.names, name, at),
    refusedAt: withEntry(kept.refusedAt, name, at),
  })
}

/**
 * The one rule of a refusal the session keeps (`KeptRefusals`): it stands until the server says
 * the repository has the name in the answer to a request sent after the refusal came, a read's or a
 * write's. `held` is what one answer said of it, each repository's `owner/name` and id, whose
 * request was sent `sentAt`, on the clock that dates reads: a request that named the repository by
 * the name and id, which the server checks (`learnAsked`), or what the answer names unambiguously
 * (`keepNameOwners`). It lets go of each refusal under them, of the name and of each issue, that
 * came before then. The server took the request at some moment between when it was sent and when
 * its answer came, so an answer to one sent before, however late it comes, says nothing newer than
 * the refusal. An answer the cache is given rather than heard, as a comment stored on a read
 * (`storeDetailComment`), is none. Each change tells `subscribeRefusals`' listeners.
 */
export const learnHeld = (queryClient: QueryClient, held: Iterable<NamedRepo>, sentAt: number) => {
  const kept = refusalsOf(queryClient)
  let { issues, names } = kept
  for (const { repo, repoId } of held) {
    const name = takenNameKey(repo, repoId)
    const came = names.get(name)
    if (came !== undefined && came < sentAt) names = withEntry(names, name, undefined)
    for (const [issue, refusal] of issues) {
      if (issue.startsWith(`${name}#`) && refusal.at < sentAt) {
        issues = withEntry(issues, issue, undefined)
      }
    }
  }
  if (issues === kept.issues && names === kept.names) return
  keepRefusals(queryClient, { ...kept, issues, names })
}

/** What the session heard of the server's refusals of names now, which a page subscribes to. */
export const refusalsOf = (queryClient: QueryClient) => refusals.get(queryClient) ?? NOTHING_REFUSED

/**
 * Whether the session keeps the server's refusal of a request under the name `fullName` as another
 * repository's than `repoId` (`nameRefused`), of any issue or of none: a Forgejo address by that
 * name, of any issue or page of the repository, opens the other one's.
 */
export const nameReplaced = (queryClient: QueryClient, fullName: string, repoId: number) =>
  nameRefused(refusalsOf(queryClient).names, fullName, repoId)

/** A read a panel shows: what its request asks the server (`AskedRepo`), and its query's key. */
export type ShownRead = { readonly asked: AskedRepo; readonly queryKey: QueryKey }

/** The first part of the key of a card panel's read of a repository's options (`optionsRead`). */
export const ISSUE_OPTIONS = "issue-options"

/** The repository a card panel reads the options of, by its organization, name, and id. */
type OptionsOf = { readonly org: string; readonly repo: string; readonly repoId: number }

/**
 * A card panel's read of the labels, milestones, and assignees the repository `named` offers, by
 * its name and id (`GET /api/board/issue-options`), which names no issue.
 */
export const optionsRead = ({ org, repo, repoId }: OptionsOf): ShownRead => ({
  asked: { repo: `${org}/${repo}`, repoId, number: null },
  // By the repository's id too: another repository may have taken the name since.
  queryKey: [ISSUE_OPTIONS, repoId, org.toLowerCase(), repo.toLowerCase()],
})

/**
 * The options of `optionsRead` of `named` with `read`, which the session hears as it comes
 * (`fetchIssueOptions`), as every panel read's (`panelReadQuery`): the server refuses it as 409
 * `repo_replaced` once another repository took the name. Its answer is fresh for five minutes.
 */
export const issueOptionsQuery = <A>(
  queryClient: QueryClient,
  named: OptionsOf,
  read: () => Promise<A>,
) => panelReadQuery(queryClient, optionsRead(named), read, 5 * 60_000)

/** What a request of `issue` asks the server: its repository's name and id, and its number. */
const askedOf = (issue: QueriedIssue): AskedRepo => ({
  repo: `${issue.owner}/${issue.repo}`,
  repoId: issue.repoId,
  number: issue.number,
})

/** A panel's `what` read of `issue` (`issueQueryKey`). */
export const issueRead = (what: IssueRead, issue: QueriedIssue): ShownRead => ({
  asked: askedOf(issue),
  queryKey: issueQueryKey(what, issue),
})

/**
 * A refusal a panel shows in place of a read's answers: the server's words when it refused a
 * request of the issue the read names, else none, as when it refused one of another issue, or of
 * none, under the name.
 */
export type PanelRefusal = { readonly message: string | null }

/**
 * The server's refusal, of those `refusals` keeps (`refusalsOf`), that another repository has the
 * name a request that asked `asked` named its repository by: of the issue it named, with its
 * words, else of any request under that name and id; null when none stands. An answer to a read
 * under them sent after the refusal came takes it away (`learnHeld`), so every answer of the read
 * the cache holds while one stands is older than it.
 */
const refusalOf = ({ issues, names }: KeptRefusals, asked: AskedRepo): PanelRefusal | null => {
  const own =
    asked.number === null
      ? undefined
      : issues.get(refusedIssueKey(asked.repo, asked.repoId, asked.number))
  if (own !== undefined) return { message: own.message }
  return names.has(takenNameKey(asked.repo, asked.repoId)) ? { message: null } : null
}

/**
 * The refusal a panel of `issue` shows (`refusalOf` of a request of the issue), which its reads are
 * stale under (`panelReadQuery`).
 */
export const panelRefusal = (refusals: KeptRefusals, issue: QueriedIssue) =>
  refusalOf(refusals, askedOf(issue))

/**
 * The failure a page shows of a read that failed with `error`: every failure as it is but the
 * server's refusal of the name the read named its repository by (`refusedAsk`), which shows only
 * while the session keeps it (`refusals`). Once a read since took it away, the read shows as one
 * on its way, and is read again (`readAfterRefusals`).
 */
const shownFailure = (refusals: KeptRefusals, error: Error | null) => {
  const asked = refusedAsk(error)
  return asked === undefined || refusalOf(refusals, asked) !== null ? error : null
}

/** A panel's issue as its reads name it (`issueQueryKey`), and whether it reads pull requests. */
type ReadPanel = QueriedIssue & Pick<PanelIssue, "kind">

/**
 * What a panel shows of one of its reads (`panelShown`): the refusal the session keeps of what the
 * read asks, in place of its answers; its failure, with Retry; that it is on its way; or its
 * answer, with the failure of the read since, if one failed. `retry` names the reads the notice's
 * Retry reads again (`panelRetry`).
 */
export type PanelShown<A> =
  | {
      readonly shows: "refused"
      readonly message: string | null
      readonly retry: ReadonlyArray<QueryKey>
    }
  | { readonly shows: "failed"; readonly message: string; readonly retry: ReadonlyArray<QueryKey> }
  | { readonly shows: "loading" }
  | {
      readonly shows: "answer"
      readonly answer: A
      /** The failure of the read since the answer, which came `loadedAt`. */
      readonly refreshFailed: {
        readonly message: string
        readonly loadedAt: number
        readonly retry: ReadonlyArray<QueryKey>
      } | null
    }

/**
 * What a panel shows of its read `read`, whose answer the cache keeps under its key now is
 * `answer`, comments stored on it since included (`storeDetailComment`): one decision for every
 * read a panel shows, its description and comments, its pull requests, and a card panel's options
 * alike. A refusal the session keeps of what the read asks (`refusalOf`) shows first, whatever
 * answer the cache keeps, with Retry of `refused`: the read, or every read the refusal stands in
 * place of. Else the failure of the newest read the cache took (`TakenRead`), which no comment
 * stored since takes away, shows with Retry of the read (`shownFailure`): beside the answer when
 * there is one, dated as the session kept it, and else in place of it, but while a read of it is
 * on its way, which shows as such. The read's own refusal that the session no longer keeps shows
 * nothing: the read shows as on its way, or its kept answer, while it is read again
 * (`readAfterRefusals`).
 */
export const panelShown = <A>(
  refusals: KeptRefusals,
  queryClient: QueryClient,
  read: ShownRead,
  answer: A | undefined,
  refused: ReadonlyArray<QueryKey> = [read.queryKey],
): PanelShown<A> => {
  const refusal = refusalOf(refusals, read.asked)
  if (refusal !== null) return { shows: "refused", message: refusal.message, retry: refused }
  const query = queryClient.getQueryCache().get(hashKey(read.queryKey))
  const taken = query === undefined ? undefined : readRecords.get(query)?.taken
  const failure = shownFailure(refusals, taken?.failure ?? null)
  const retry = [read.queryKey]
  if (answer === undefined) {
    const onItsWay = query !== undefined && query.state.fetchStatus !== "idle"
    return failure === null || onItsWay
      ? { shows: "loading" }
      : { shows: "failed", message: failure.message, retry }
  }
  const refreshFailed =
    failure === null ? null : { message: failure.message, loadedAt: taken?.loadedAt ?? 0, retry }
  return { shows: "answer", answer, refreshFailed }
}

/**
 * Every read a panel of `issue` makes, which the Retry of a refusal in place of its description
 * and comments reads (`panelShown`): its detail, and an issue's pull requests; a pull request's is
 * disabled, and no Retry reads it.
 */
export const panelReads = (issue: ReadPanel) => {
  const detail = issueQueryKey("issue-detail", issue)
  return issue.kind === "issue" ? [detail, issueQueryKey("issue-pulls", issue)] : [detail]
}

/**
 * Reads `queryKey` again when a page shows it, as the member's Retry does (`panelRetry`), and
 * answers once that read ends: with its answer, with its failure, or once anything stops it, a
 * read that replaces it included. A read of it on its way, which TanStack Query would join, stops
 * first, at once, so the read is one Retry sent. A stopped read's request goes on, and the session
 * hears its answer as it comes (`heardRead`).
 */
const readAgain = (queryClient: QueryClient, queryKey: QueryKey) => {
  const shown = { queryKey, exact: true, type: "active" } as const
  void queryClient.cancelQueries(shown)
  void queryClient.refetchQueries(shown)
  // The read just sent, as TanStack Query has it: a read that replaces it, which the promise of
  // `refetchQueries` would wait on, ends it.
  const read = queryClient.getQueryCache().find(shown)?.promise
  return read === undefined ? Promise.resolve() : read.then(noAnswer, noAnswer)
}

const noAnswer = () => {}

/**
 * The member's Retry of a page's reads. A press reads again each read its notice names
 * (`readAgain`). A notice's Retry is on its way, and cannot be pressed, while a read a press sent
 * of a key it names now has not ended, whatever other read is on its way: another key's that the
 * same press sent, or a press's read of a key the page no longer reads, as once a read gave the
 * issue its repository's new name and the page new keys. `changed` runs as a press starts and as
 * each read it sent ends, so the page renders again. A press answers once each read it sent ended.
 */
export const panelRetry = (queryClient: QueryClient, changed: () => void) => {
  // The read a press sent of each key that has not ended, by the key's hash: only that read's end
  // lets go of it, never an earlier read's of the key.
  const sent = new Map<string, object>()
  const onItsWay = (reads: ReadonlyArray<QueryKey>) =>
    reads.some((queryKey) => sent.has(hashKey(queryKey)))
  const readOne = async (queryKey: QueryKey) => {
    const hash = hashKey(queryKey)
    const read = {}
    sent.set(hash, read)
    await readAgain(queryClient, queryKey)
    if (sent.get(hash) !== read) return
    sent.delete(hash)
    changed()
  }
  return {
    onItsWay,
    press: async (reads: ReadonlyArray<QueryKey>) => {
      if (onItsWay(reads)) return
      const each = reads.map(readOne)
      changed()
      await Promise.all(each)
    },
  }
}

export type PanelRetry = ReturnType<typeof panelRetry>

/**
 * The newest read of a panel read whose answer or failure the cache took, as the session keeps it
 * (`readAfterRefusals`), which nothing but a read changes: an answer the cache is given rather than
 * read, as a comment stored on it (`storeDetailComment`), clears no failure and dates no answer,
 * though TanStack Query clears the query's error and dates its answer anew.
 */
type TakenRead = {
  /** When it was sent, on the clock that dates reads. */
  readonly sentAt: number
  /** When the cache took it, on the clock that dates reads. */
  readonly landedAt: number
  /** Its failure, or null when it answered. */
  readonly failure: Error | null
  /**
   * When the newest answer the cache took came, as TanStack Query dated it then, which its
   * freshness is measured from (`panelReadQuery`); none yet.
   */
  readonly loadedAt: number | undefined
}

/**
 * What the session keeps of a panel read (`panelReadQuery`): what its request asks the server, when
 * its newest request was sent, on the clock that dates reads, and the newest read the cache took.
 */
type ReadRecord = {
  readonly asked: AskedRepo
  readonly sentAt: number
  readonly taken: TakenRead | undefined
}

/** Each panel read's record, by its query (`Query`), whatever its answer's type. */
const readRecords = new WeakMap<object, ReadRecord>()

/**
 * When the server last refused a request under the name and id a request that asked `asked` named
 * its repository by (`KeptRefusals.refusedAt`), whether or not a read since took it away.
 */
const lastRefused = (refusals: KeptRefusals, asked: AskedRepo) =>
  refusals.refusedAt.get(takenNameKey(asked.repo, asked.repoId))

/**
 * Whether the newest read of a panel read that the cache took was sent before the server last
 * refused a request under its name (`lastRefused`): what the cache holds of it is older than that
 * refusal, whatever answer was stored on it since.
 */
const readBehind = (refusals: KeptRefusals, record: ReadRecord | undefined) => {
  const came = record === undefined ? undefined : lastRefused(refusals, record.asked)
  return came !== undefined && record?.taken !== undefined && record.taken.sentAt < came
}

/**
 * Whether a page that shows the panel read `query` reads it again now (`readAfterRefusals`): no read
 * of it is on its way, and the newest read the cache took is older than the last refusal under its
 * name (`readBehind`). While a refusal still covers it (`refusalOf`), only an answer that came after
 * that refusal says the name may be the repository's again; reading any other again would be
 * refused again, and so on while the name stays taken.
 */
const owesRead = (refusals: KeptRefusals, query: Query) => {
  const record = readRecords.get(query)
  const taken = record?.taken
  if (record === undefined || taken === undefined || query.state.fetchStatus !== "idle")
    return false
  if (!readBehind(refusals, record)) return false
  if (refusalOf(refusals, record.asked) === null) return true
  const came = lastRefused(refusals, record.asked)
  return taken.failure === null && came !== undefined && taken.landedAt > came
}

/**
 * The options of a panel's read `read` with `fetch`, which the session hears as it comes
 * (`heardRead`), and whose record the session keeps (`ReadRecord`): when it sent each request, on
 * the clock that dates reads. Its answer is stale `freshFor` after the newest answer a read the
 * cache took came (`TakenRead.loadedAt`), whatever answer the cache was given since, as a comment
 * stored on it, which TanStack Query dates anew; and at once while a refusal of what it asks stands
 * (`refusalOf`) or the newest read the cache took of it is older than the last refusal under its
 * name (`readBehind`): a panel that shows it then reads it again. A panel decides by that record
 * (`panelShown`), which changes as each read ends, so every change of the read renders it again.
 */
const panelReadQuery = <A>(
  queryClient: QueryClient,
  read: ShownRead,
  fetch: () => Promise<A>,
  freshFor: number,
) => ({
  queryKey: read.queryKey,
  queryFn: () => {
    const query = queryClient.getQueryCache().get(hashKey(read.queryKey))
    if (query !== undefined) {
      const taken = readRecords.get(query)?.taken
      readRecords.set(query, { asked: read.asked, sentAt: readClock(), taken })
    }
    return fetch()
  },
  staleTime: (query: { readonly state: { readonly dataUpdatedAt: number } }) => {
    const refusals = refusalsOf(queryClient)
    const record = readRecords.get(query)
    if (refusalOf(refusals, read.asked) !== null || readBehind(refusals, record)) return 0
    // TanStack Query measures from its own date of the answer, which a stored comment moves.
    const { dataUpdatedAt } = query.state
    return (record?.taken?.loadedAt ?? dataUpdatedAt) + freshFor - dataUpdatedAt
  },
  notifyOnChangeProps: "all" as const,
})

/**
 * The options of a panel's `what` read of `issue` (`issueQueryKey`) with `read`, which the session
 * hears as it comes (`fetchCardDetail`, `fetchCardPullRequests`), as every panel read's
 * (`panelReadQuery`). Its answer is fresh for 30 seconds.
 */
export const panelQuery = <A>(
  queryClient: QueryClient,
  what: IssueRead,
  issue: QueriedIssue,
  read: () => Promise<A>,
) => panelReadQuery(queryClient, issueRead(what, issue), read, 30_000)

/**
 * Keeps each panel read's record (`ReadRecord`) as the cache takes each of its reads, and reads
 * again, by that record alone, each panel read a page shows that is older than the last refusal
 * under its name (`owesRead`): whatever the cache holds of it, a comment stored on it since
 * included. It reads it again as the cache takes a read of it, and as the session lets go of a
 * refusal; one no page shows is stale (`panelReadQuery`), and read once one does. A read on its way
 * answers first, and is read again then: a refusal coming stops none. Stopping it would make the
 * stopped read's own refusal stop its replacement in turn, and so on while the name stays taken.
 * Its own refusal, while the name stays taken, is kept, and reads nothing more; nor does a read
 * sent after the refusal came, whatever it answered. A panel that opens on a read on its way, which
 * TanStack Query would join however stale, sent before the last refusal under its name, stops it
 * in the cache, so the panel sends its own; one sent after serves. A stopped read's request goes
 * on, and the session hears its answer as it comes (`heardRead`). It lives as long as `queryClient`.
 */
export const readAfterRefusals = (queryClient: QueryClient) => {
  const readOwed = (query: Query) => {
    if (!query.isActive() || !owesRead(refusalsOf(queryClient), query)) return
    void queryClient.refetchQueries({ queryKey: query.queryKey, exact: true, type: "active" })
  }
  const letGo = subscribeRefusals(queryClient, () =>
    // Not from within the answer that let it go, which the cache has yet to take in.
    queueMicrotask(() => {
      for (const query of queryClient.getQueryCache().getAll()) readOwed(query)
    }),
  )
  const taken = queryClient.getQueryCache().subscribe((event) => {
    const query = event.query
    const record = readRecords.get(query)
    if (record === undefined) return
    if (event.type === "observerAdded") {
      const { enabled } = event.observer.options
      const shows = (typeof enabled === "function" ? enabled(query) : enabled) !== false
      const came = lastRefused(refusalsOf(queryClient), record.asked)
      if (
        shows &&
        query.state.fetchStatus === "fetching" &&
        came !== undefined &&
        record.sentAt < came
      ) {
        void query.cancel({ revert: true })
      }
      return
    }
    if (event.type !== "updated") return
    const { action } = event
    let failure: Error | null
    if (action.type === "success" && action.manual !== true) failure = null
    else if (action.type === "error" && !isCancelledError(action.error)) failure = action.error
    else return
    const loadedAt = failure === null ? query.state.dataUpdatedAt : record.taken?.loadedAt
    readRecords.set(query, {
      ...record,
      taken: { sentAt: record.sentAt, landedAt: readClock(), failure, loadedAt },
    })
    // Once every other reader of the cache took the read in.
    queueMicrotask(() => readOwed(query))
  })
  return () => {
    letGo()
    taken()
  }
}

/**
 * Adds the comment the member made on `issue` to every cached detail of the issue, by its
 * repository's id and number, whatever name a panel read it under, once. It keeps the name Forgejo
 * rendered it under (`CardComment.repo`), which a panel decides its links by (`unlinkedIn`), not
 * the name the detail was read under. A read of one on its way
 * may have read the comments before the comment was saved, and would put them back as they were,
 * or bring none at all to a panel that had none yet: each such read stops, and goes again once the
 * comment shows.
 */
export const storeDetailComment = async (
  queryClient: QueryClient,
  issue: IssueIdentity,
  added: CardComment,
) => {
  const details = {
    queryKey: ["issue-detail", issue.repoId],
    predicate: (query: Query) => query.queryKey[4] === issue.number,
  }
  const onTheirWay = queryClient
    .getQueryCache()
    .findAll(details)
    .filter((query) => query.state.fetchStatus !== "idle")
  await queryClient.cancelQueries(details)
  queryClient.setQueriesData<CardDetail>(details, (current) =>
    current === undefined || current.comments.some((each) => each.id === added.id)
      ? current
      : {
          ...current,
          comments: [...current.comments, added],
          commentCount: current.commentCount + 1,
        },
  )
  for (const { queryKey } of onTheirWay) {
    void queryClient.refetchQueries({ queryKey, exact: true })
  }
}
