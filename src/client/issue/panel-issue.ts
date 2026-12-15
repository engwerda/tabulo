import type { Query, QueryClient, QueryKey } from "@tanstack/react-query"
import type { CardComment, CardDetail, IssueIdentity } from "../../shared/api.ts"
import { forgejoAddress, issuePageBase } from "../../shared/forgejo-address.ts"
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
 * rename keeps, so a panel keeps a comment on its way and a notice it shows once a read gives the
 * issue its repository's new name, and another repository's issue under the name mounts afresh.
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
 * What the session heard of the server's refusals that another repository has a name (`learnAsked`).
 * Replaced, never changed, so a page can tell it changed.
 */
export type KeptRefusals = {
  /**
   * The server's refusal of each issue a request named, by its repository's id and name and its
   * number (`refusedIssueKey`), with its words and when it came.
   */
  readonly issues: ReadonlyMap<string, KeptRefusal>
  /**
   * Each repository, by its id and the name a request named it by (`takenNameKey`), whose name the
   * server answered another repository has, with when the last such refusal came: whatever the
   * issue's number, the server refuses the name once the repository by it is another one.
   */
  readonly names: ReadonlyMap<string, number>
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

const NOTHING_REFUSED: KeptRefusals = { issues: new Map(), names: new Map() }

/** A repository by its `owner/name`, whatever the case, and its id, as `KeptRefusals.names` keeps it. */
const takenNameKey = (fullName: string, repoId: number) => `${repoId}:${fullName.toLowerCase()}`

/** An issue by its repository's `owner/name` and id and its number (`KeptRefusals.issues`). */
const refusedIssueKey = (fullName: string, repoId: number, number: number) =>
  `${takenNameKey(fullName, repoId)}#${number}`

/**
 * When the server last answered that another repository than `repoId` has the name `fullName`, an
 * `owner/name` in any case, by the names a session keeps (`KeptRefusals.names`); undefined when it
 * did not, or a read under that name and id answered since.
 */
export const replacedAt = (names: ReadonlyMap<string, number>, fullName: string, repoId: number) =>
  names.get(takenNameKey(fullName, repoId))

/** `map` with `key` set to `value`, or without it for undefined, as a new map. */
const withEntry = <V>(map: ReadonlyMap<string, V>, key: string, value: V | undefined) => {
  const next = new Map(map)
  if (value === undefined) next.delete(key)
  else next.set(key, value)
  return next
}

/**
 * Keeps for the session what `heard`, one request's, says of the name it named its repository by,
 * as the answer comes (`heardRead`, `heardWrite`), whatever the cache does with the answer: a read
 * the cache stopped, replaced, or let go included. The server's refusal that another repository has
 * the name keeps the name and id, and the issue the request named, with its words; a read's answer
 * under that name and id clears the name, and the issue it read, only when the read was sent after
 * the refusal came: one sent before read the server as it was, however late it comes. An answer
 * the cache is given rather than read, as a comment stored on a read (`storeDetailComment`), is
 * none. Each change tells `subscribeRefusals`' listeners.
 */
export const learnAsked = (queryClient: QueryClient, { asked, refused, at }: HeardAsked) => {
  const kept = refusalsOf(queryClient)
  const name = takenNameKey(asked.repo, asked.repoId)
  const issue =
    asked.number === null ? undefined : refusedIssueKey(asked.repo, asked.repoId, asked.number)
  let { issues, names } = kept
  if (refused !== null) {
    names = withEntry(names, name, at)
    if (issue !== undefined) issues = withEntry(issues, issue, { message: refused, at })
  } else {
    const sentSince = (came: number | undefined) => came !== undefined && at > came
    if (sentSince(names.get(name))) names = withEntry(names, name, undefined)
    if (issue !== undefined && sentSince(issues.get(issue)?.at)) {
      issues = withEntry(issues, issue, undefined)
    }
  }
  if (issues === kept.issues && names === kept.names) return
  refusals.set(queryClient, { issues, names })
  for (const listener of refusalListeners.get(queryClient) ?? []) listener()
}

/** What the session heard of the server's refusals of names now, which a page subscribes to. */
export const refusalsOf = (queryClient: QueryClient) => refusals.get(queryClient) ?? NOTHING_REFUSED

/**
 * Whether the server refused a request under the name `fullName` as another repository's than
 * `repoId`, and no read under that name and id answered since (`learnAsked`): a Forgejo address by
 * that name, of any issue or page of the repository, opens the other one's.
 */
export const nameReplaced = (queryClient: QueryClient, fullName: string, repoId: number) =>
  refusalsOf(queryClient).names.has(takenNameKey(fullName, repoId))

/**
 * The options of a card panel's read of the labels, milestones, and assignees the repository
 * `named` names offers, with `read`, by its name and id (`GET /api/board/issue-options`), which the
 * session hears as it comes (`fetchIssueOptions`): the server refuses it as 409 `repo_replaced`
 * once another repository took the name.
 */
export const issueOptionsQuery = <A>(
  named: { readonly org: string; readonly repo: string; readonly repoId: number },
  read: () => Promise<A>,
) => ({
  // By the repository's id too: another repository may have taken the name since.
  queryKey: ["issue-options", named.repoId, named.org.toLowerCase(), named.repo.toLowerCase()],
  queryFn: read,
  staleTime: 5 * 60_000,
})

/** An issue by the name and id a request named its repository by, and its number. */
const issueKeyOf = (issue: QueriedIssue) =>
  refusedIssueKey(`${issue.owner}/${issue.repo}`, issue.repoId, issue.number)

/**
 * Whether the server refused a request of `issue` as another repository has its name, and no read
 * of it under that name and id answered since, as the session heard them (`learnAsked`).
 */
export const readAsReplaced = (queryClient: QueryClient, issue: QueriedIssue) =>
  refusalsOf(queryClient).issues.has(issueKeyOf(issue))

/**
 * A refusal a panel shows in place of the issue: the server's words when it refused a request of
 * the issue itself, else none, as when it refused one of another issue, or of none, under the name.
 */
export type PanelRefusal = { readonly message: string | null }

/**
 * The server's refusal, of those `refusals` keeps (`refusalsOf`), of a request of `issue`, or of
 * any request under its repository's name and id, as another repository has the name; null when
 * none stands. A read under that name and id that answered, sent after the refusal came, took it
 * away (`learnAsked`), so every answer of the issue the cache holds while one stands is older than
 * it: a panel shows the refusal in their place, and reads the issue again (`panelQuery`).
 */
export const panelRefusal = (refusals: KeptRefusals, issue: QueriedIssue): PanelRefusal | null => {
  const own = refusals.issues.get(issueKeyOf(issue))
  if (own !== undefined) return { message: own.message }
  const named = refusals.names.has(takenNameKey(`${issue.owner}/${issue.repo}`, issue.repoId))
  return named ? { message: null } : null
}

/**
 * Whether the session keeps the server's refusal of a request that asked `asked` (`learnAsked`):
 * of the name and id it named its repository by, or of the issue it named. A read under them that
 * answered, sent after the refusal came, took it away.
 */
const refusalStands = ({ issues, names }: KeptRefusals, asked: AskedRepo) =>
  names.has(takenNameKey(asked.repo, asked.repoId)) ||
  (asked.number !== null && issues.has(refusedIssueKey(asked.repo, asked.repoId, asked.number)))

/**
 * The failure a page shows of a read that failed with `error`: every failure as it is but the
 * server's refusal of the name the read named its repository by (`refusedAsk`), which shows only
 * while the session keeps it (`refusals`). Once a read since took it away, the read shows as one
 * on its way, and is read again (`readAfterRefusals`).
 */
export const shownFailure = (refusals: KeptRefusals, error: Error | null) => {
  const asked = refusedAsk(error)
  return asked === undefined || refusalStands(refusals, asked) ? error : null
}

/** A panel read as TanStack Query has it, which a panel decides by (`panelBody`, `readShown`). */
export type PanelRead<A> = {
  readonly data: A | undefined
  readonly error: Error | null
  readonly dataUpdatedAt: number
}

/** A panel's issue as its reads name it (`issueQueryKey`), and whether it reads pull requests. */
type ReadPanel = QueriedIssue & Pick<PanelIssue, "kind">

/**
 * What a panel of `issue` shows in place of the description and comments, and the reads its Retry
 * reads again (`panelRetry`), by the session's refusals and the detail read. While the session
 * keeps a refusal of the issue or its name (`panelRefusal`), every answer the cache holds is older
 * than it: the panel shows it, and Retry reads every read the panel makes, never a disabled one.
 * Else a read's refusal shows nothing (`shownFailure`): without an answer, the panel shows one on
 * its way, as it is read again; any other failure shows, with Retry of the detail.
 */
export type PanelBody<A> =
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

/** What a panel of `issue` shows of the description and comments (`PanelBody`). */
export const panelBody = <A>(
  refusals: KeptRefusals,
  issue: ReadPanel,
  detail: PanelRead<A>,
): PanelBody<A> => {
  const detailRead = [issueQueryKey("issue-detail", issue)]
  const refusal = panelRefusal(refusals, issue)
  if (refusal !== null) {
    const reads =
      issue.kind === "issue" ? [...detailRead, issueQueryKey("issue-pulls", issue)] : detailRead
    return { shows: "refused", message: refusal.message, retry: reads }
  }
  const failure = shownFailure(refusals, detail.error)
  if (detail.data === undefined) {
    return failure === null
      ? { shows: "loading" }
      : { shows: "failed", message: failure.message, retry: detailRead }
  }
  const refreshFailed =
    failure === null
      ? null
      : { message: failure.message, loadedAt: detail.dataUpdatedAt, retry: detailRead }
  return { shows: "answer", answer: detail.data, refreshFailed }
}

/**
 * What a panel shows of another read of its own, as a card panel's options and an issue's pull
 * requests while no refusal shows in their place (`panelBody`): its answer, its failure with
 * Retry of it, or that it is on its way, as when its refusal is no longer kept (`shownFailure`).
 */
export type ReadShown<A> =
  | { readonly shows: "answer"; readonly answer: A }
  | { readonly shows: "failed"; readonly message: string; readonly retry: ReadonlyArray<QueryKey> }
  | { readonly shows: "waiting" }

/** What a panel shows of its read `read` of `queryKey` (`ReadShown`). */
export const readShown = <A>(
  refusals: KeptRefusals,
  queryKey: QueryKey,
  read: PanelRead<A>,
): ReadShown<A> => {
  if (read.data !== undefined) return { shows: "answer", answer: read.data }
  const failure = shownFailure(refusals, read.error)
  return failure === null
    ? { shows: "waiting" }
    : { shows: "failed", message: failure.message, retry: [queryKey] }
}

/**
 * Reads again each read `reads` names that a page shows, as the member's Retry does
 * (`panelRetry`), and answers once each has its answer. A read of one on its way, which TanStack
 * Query would join, stops first, so Retry waits on no read it did not send. The stopped read's
 * request goes on, and the session hears its answer as it comes (`heardRead`).
 */
export const readAgain = async (queryClient: QueryClient, reads: ReadonlyArray<QueryKey>) => {
  await Promise.all(
    reads.map(async (queryKey) => {
      const shown = { queryKey, exact: true, type: "active" } as const
      await queryClient.cancelQueries(shown)
      await queryClient.refetchQueries(shown)
    }),
  )
}

/**
 * The member's Retry of a page's reads. Pressed, it reads them again (`readAgain`), and is on its
 * way until each read it sent has its answer, whatever other read is on its way meanwhile: only
 * then can it be pressed again. `changed` runs as it starts and as it ends, so the page renders
 * again. A press answers once its reads have their answers.
 */
export const panelRetry = (queryClient: QueryClient, changed: () => void) => {
  let onItsWay = false
  return {
    onItsWay: () => onItsWay,
    press: async (reads: ReadonlyArray<QueryKey>) => {
      if (onItsWay) return
      onItsWay = true
      changed()
      try {
        await readAgain(queryClient, reads)
      } finally {
        onItsWay = false
        changed()
      }
    },
  }
}

export type PanelRetry = ReturnType<typeof panelRetry>

/**
 * When the newest refusal that a panel of `issue` shows came (`panelRefusal`), on the clock that
 * dates reads; undefined when none stands.
 */
const refusalCame = (refusals: KeptRefusals, issue: QueriedIssue) => {
  const own = refusals.issues.get(issueKeyOf(issue))?.at
  const named = refusals.names.get(takenNameKey(`${issue.owner}/${issue.repo}`, issue.repoId))
  if (own === undefined || named === undefined) return own ?? named
  return Math.max(own, named)
}

/** The issue each panel read is of, and when its newest request was sent (`panelQuery`). */
const panelReads = new WeakMap<Query, { readonly issue: QueriedIssue; readonly sentAt: number }>()

/**
 * The options of a panel's `what` read of `issue` (`issueQueryKey`) with `read`, which the session
 * hears as it comes (`fetchCardDetail`, `fetchCardPullRequests`), and which keeps when it sent each
 * request, on the clock that dates reads, for `readAfterRefusals`. Its answer is stale after 30
 * seconds, and at once while the session keeps a refusal of the issue (`panelRefusal`), which came
 * after it: a panel that shows the read then reads the issue again.
 */
export const panelQuery = <A>(
  queryClient: QueryClient,
  what: IssueRead,
  issue: QueriedIssue,
  read: () => Promise<A>,
) => {
  const queryKey = issueQueryKey(what, issue)
  return {
    queryKey,
    queryFn: () => {
      const query = queryClient.getQueryCache().find({ queryKey, exact: true })
      if (query !== undefined) panelReads.set(query, { issue, sentAt: readClock() })
      return read()
    },
    staleTime: () => (panelRefusal(refusalsOf(queryClient), issue) === null ? 30_000 : 0),
  }
}

/**
 * Has a panel that shows the server's refusal of its issue or name (`panelRefusal`) wait on no
 * read sent before that refusal came, whose answer cannot take it away (`learnAsked`). A panel that
 * opens on such a read on its way, which TanStack Query would join however stale, stops it in the
 * cache, so the panel sends its own (`panelQuery`'s `staleTime`); one sent after the refusal came
 * serves. Such a read that answers the issue while a panel shows it is read again. A stopped read's
 * request goes on, and the session hears its answer as it comes (`heardRead`). A refusal coming
 * stops no read on its way: the read answers first, and is read again then. Stopping it would make
 * the stopped read's own refusal stop its replacement in turn, and so on while the name stays
 * taken. Once the session lets go of a refusal, each read a page shows whose last answer was that
 * refusal, which the page shows as on its way (`shownFailure`), is read again; one no page shows
 * is, as any failed read, once one does. Its own refusal, while the name stays taken, is kept
 * again, and reads nothing. It lives as long as `queryClient`.
 */
export const readAfterRefusals = (queryClient: QueryClient) => {
  const refusedSince = (query: Query) =>
    query.state.fetchStatus === "idle" &&
    query.state.error !== null &&
    shownFailure(refusalsOf(queryClient), query.state.error) === null
  const letGo = subscribeRefusals(queryClient, () =>
    // Not from within the answer that let it go, which the cache has yet to take in.
    queueMicrotask(
      () => void queryClient.refetchQueries({ type: "active", predicate: refusedSince }),
    ),
  )
  const answered = queryClient.getQueryCache().subscribe((event) => {
    const query = event.query
    const sentBeforeRefusal = () => {
      const read = panelReads.get(query)
      if (read === undefined) return false
      const came = refusalCame(refusalsOf(queryClient), read.issue)
      return came !== undefined && read.sentAt < came
    }
    if (event.type === "observerAdded") {
      const { enabled } = event.observer.options
      const shows = (typeof enabled === "function" ? enabled(query) : enabled) !== false
      if (shows && query.state.fetchStatus === "fetching" && sentBeforeRefusal()) {
        void query.cancel({ revert: true })
      }
    } else if (event.type === "updated" && event.action.type === "success") {
      // A stored comment is no answer of a read (`storeDetailComment`).
      if (event.action.manual === true) return
      // Once every other reader of the cache took the answer in.
      queueMicrotask(() => {
        if (!query.isActive() || !sentBeforeRefusal()) return
        void queryClient.refetchQueries({ queryKey: query.queryKey, exact: true, type: "active" })
      })
    }
  })
  return () => {
    letGo()
    answered()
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
