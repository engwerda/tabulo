import { hashKey, type Query, type QueryClient, replaceEqualDeep } from "@tanstack/react-query"
import type { CardComment, CardDetail, IssueIdentity } from "../../shared/api.ts"
import { forgejoAddress, issuePageBase } from "../../shared/forgejo-address.ts"
import { keepReadTimes, RequestFailed, readClock, readTimesOf, sentRead } from "../api.ts"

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
 * A panel read's answer that another repository's issue now has the issue's name (409
 * `issue_replaced`), as once its repository was renamed and another took the name: its Forgejo
 * address, by that name, opens the other issue. It is the read's answer, not its failure, so it
 * stays through a read on its way, a refusal, and a stored comment, until a read answers the issue.
 */
export type Replaced = { readonly _tag: "Replaced"; readonly message: string }

export const isReplaced = (answer: unknown): answer is Replaced =>
  typeof answer === "object" && answer !== null && "_tag" in answer && answer._tag === "Replaced"

/**
 * A panel's read of the issue (`issueQueryKey`), which answers `Replaced` for 409 `issue_replaced`
 * only: a gateway may answer another status with any body. Its answer keeps when the read was sent
 * (`sentRead`), which tells whether it read the issue after a `Replaced` answer came
 * (`keepReplacedReads`).
 */
export const panelRead = <A extends object>(read: () => Promise<A>): Promise<A | Replaced> =>
  sentRead(async (): Promise<A | Replaced> => {
    try {
      return await read()
    } catch (error) {
      if (!(error instanceof RequestFailed) || error.status !== 409) throw error
      if (error.code !== "issue_replaced") throw error
      return { _tag: "Replaced", message: error.message }
    }
  })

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

/** A `Replaced` answer the session keeps, and when it came, on the clock that dates reads. */
type KeptAnswer = { readonly answer: Replaced; readonly landedAt: number }

/**
 * What the session keeps of the panel reads' `Replaced` answers (`keepReplacedReads`). Replaced,
 * never changed, so a page can tell it changed.
 */
type KeptReplaced = {
  /** The `Replaced` answer of each panel read (`issueQueryKey`, by its hash) whose last answer it was. */
  readonly reads: ReadonlyMap<string, KeptAnswer>
  /**
   * Each repository, by its id and the name a panel read named it by (`takenNameKey`), whose name
   * that read answered that another repository took, with when the last such answer came:
   * whatever the issue's number, the server answers `Replaced` once the repository read by that
   * name is another one. A write the server refused so keeps it alike (`sentAbout`).
   */
  readonly names: ReadonlyMap<string, number>
}

/** By query client, what the session keeps of the panel reads' `Replaced` answers. */
const replacedReads = new WeakMap<QueryClient, KeptReplaced>()

const NOTHING_REPLACED: KeptReplaced = { reads: new Map(), names: new Map() }

/** A repository by its `owner/name`, whatever the case, and its id, as `KeptReplaced.names` keeps it. */
const takenNameKey = (fullName: string, repoId: number) => `${repoId}:${fullName.toLowerCase()}`

/**
 * When the server last answered that another repository than `repoId` has the name `fullName`, an
 * `owner/name` in any case, by the names a session keeps (`KeptReplaced.names`); undefined when it
 * did not, or a read under that name and id answered an issue since.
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
 * Keeps for the session each panel read's `Replaced` answer, also once the cache lets the read go,
 * until a read of it answers the issue; a refusal or a failure leaves it. Keeps too the name and
 * id of the repository each such read named, until a panel read of any issue under that name and
 * id answers it, which says the name is the repository's again. Only an answer whose read was sent
 * after the `Replaced` answer came clears either (`panelRead`): one sent before read the server as
 * it was before, however late it comes. An answer the cache is given rather than read (`manual`),
 * as a comment stored on a read (`storeDetailComment`), which writes back a `Replaced` answer
 * unchanged, is no read: it neither keeps nor clears either.
 */
export const keepReplacedReads = (queryClient: QueryClient) => {
  replacedReads.set(queryClient, NOTHING_REPLACED)
  return queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "success") return
    if (event.action.manual === true) return
    const [what, repoId, owner, repo] = event.query.queryKey
    if (what !== "issue-detail" && what !== "issue-pulls") return
    const kept = replacedReadsOf(queryClient)
    const { queryHash } = event.query
    const answer = event.query.state.data
    const landedAt = readClock()
    const replaced = isReplaced(answer)
    const sentAt =
      !replaced && typeof answer === "object" && answer !== null
        ? readTimesOf(answer)?.sentAt
        : undefined
    const sentSince = (came: number | undefined) =>
      came !== undefined && sentAt !== undefined && sentAt > came
    let { reads, names } = kept
    if (replaced) reads = withEntry(reads, queryHash, { answer, landedAt })
    else if (sentSince(reads.get(queryHash)?.landedAt)) {
      reads = withEntry(reads, queryHash, undefined)
    }
    if (typeof repoId === "number" && typeof owner === "string" && typeof repo === "string") {
      const name = takenNameKey(`${owner}/${repo}`, repoId)
      if (replaced) names = withEntry(names, name, landedAt)
      else if (sentSince(names.get(name))) names = withEntry(names, name, undefined)
    }
    if (reads !== kept.reads || names !== kept.names)
      replacedReads.set(queryClient, { reads, names })
  })
}

/** What the session keeps of the panel reads' `Replaced` answers now, which a page subscribes to. */
export const replacedReadsOf = (queryClient: QueryClient) =>
  replacedReads.get(queryClient) ?? NOTHING_REPLACED

/**
 * Whether a panel's read under the name `fullName` answered that another repository than `repoId`
 * took it, and no read under that name and id answered an issue since (`keepReplacedReads`): a
 * Forgejo address by that name, of any issue or page of the repository, opens the other one's.
 */
export const nameReplaced = (queryClient: QueryClient, fullName: string, repoId: number) =>
  replacedReadsOf(queryClient).names.has(takenNameKey(fullName, repoId))

/** What a write's request names an issue's repository by: its organization, name, and id. */
type NamedRepo = { readonly org: string; readonly repo: string; readonly repoId: number }

/**
 * Sends a request with `send`, a write of an issue or a read the server checks the id of the
 * repository `named` names for, and when the server refuses it as another repository has that
 * name now (409 `issue_replaced` or `repo_replaced`),
 * keeps the name and id as a panel read's `Replaced` answer does (`keepReplacedReads`), dated as
 * the refusal came, so a Forgejo address by that name links nothing until a panel read under that
 * name and id, sent after, answers an issue (`nameReplaced`). Another status keeps nothing,
 * whatever its code: a gateway may answer any body.
 */
export const sentAbout = async <A>(
  queryClient: QueryClient,
  named: NamedRepo,
  send: () => Promise<A>,
): Promise<A> => {
  try {
    return await send()
  } catch (error) {
    const replaced =
      error instanceof RequestFailed &&
      error.status === 409 &&
      (error.code === "issue_replaced" || error.code === "repo_replaced")
    if (replaced) {
      const kept = replacedReadsOf(queryClient)
      const name = takenNameKey(`${named.org}/${named.repo}`, named.repoId)
      replacedReads.set(queryClient, { ...kept, names: withEntry(kept.names, name, readClock()) })
    }
    throw error
  }
}

/**
 * The options of a card panel's read of the labels, milestones, and assignees the repository
 * `named` names offers, with `read`, by its name and id (`GET /api/board/issue-options`): the
 * server refuses it as 409 `repo_replaced` once another repository took the name, which the
 * Forgejo links keep as a write's refusal (`sentAbout`).
 */
export const issueOptionsQuery = <A>(
  queryClient: QueryClient,
  named: NamedRepo,
  read: () => Promise<A>,
) => ({
  // By the repository's id too: another repository may have taken the name since.
  queryKey: ["issue-options", named.repoId, named.org.toLowerCase(), named.repo.toLowerCase()],
  queryFn: () => sentAbout(queryClient, named, read),
  staleTime: 5 * 60_000,
})

const replacedAnswer = (queryClient: QueryClient, what: IssueRead, issue: QueriedIssue) =>
  replacedReadsOf(queryClient).reads.get(hashKey(issueQueryKey(what, issue)))?.answer

/**
 * TanStack Query's structural sharing, which dates what it keeps by the read of `next`
 * (`readTimesOf`): `previous` itself, when the answers are equal, is now the newer read's, so an
 * unchanged answer read after a `Replaced` one still says the name is the repository's again.
 */
const sharedAsRead = (previous: unknown, next: unknown) => {
  const shared = replaceEqualDeep(previous, next)
  if (typeof next === "object" && next !== null && typeof shared === "object" && shared !== null) {
    keepReadTimes(next, shared)
  }
  return shared
}

/**
 * The options of a panel's `what` read of `issue` (`issueQueryKey`, `panelRead`). One the cache
 * let go after it answered `Replaced` starts from that answer, stale (`keepReplacedReads`), so the
 * panel links nothing to Forgejo while it reads the issue again, nor once that read fails.
 */
export const panelQuery = <A extends object>(
  queryClient: QueryClient,
  what: IssueRead,
  issue: QueriedIssue,
  read: () => Promise<A>,
) => ({
  queryKey: issueQueryKey(what, issue),
  queryFn: () => panelRead(read),
  structuralSharing: sharedAsRead,
  staleTime: 30_000,
  initialData: (): A | Replaced | undefined => replacedAnswer(queryClient, what, issue),
  initialDataUpdatedAt: 0,
})

/**
 * Whether a panel's read of `issue`, of its detail or its pull requests, answered `Replaced`, as
 * the cache has it or, once it let the read go, as the session keeps it (`keepReplacedReads`).
 */
export const readAsReplaced = (queryClient: QueryClient, issue: QueriedIssue) =>
  (["issue-detail", "issue-pulls"] as const).some(
    (what) =>
      isReplaced(queryClient.getQueryData(issueQueryKey(what, issue))) ||
      replacedAnswer(queryClient, what, issue) !== undefined,
  )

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
  queryClient.setQueriesData<CardDetail | Replaced>(details, (current) =>
    current === undefined ||
    isReplaced(current) ||
    current.comments.some((each) => each.id === added.id)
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
