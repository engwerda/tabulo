import { hashKey, type Query, type QueryClient } from "@tanstack/react-query"
import type { CardComment, CardDetail, IssueIdentity } from "../../shared/api.ts"
import { RequestFailed } from "../api.ts"

/** What the issue panel needs to know about the issue or pull request it shows. */
export type PanelIssue = {
  /** Lowercased `owner/repo#number`, as `cardKey` writes it; keys the comment draft. */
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
 * only: a gateway may answer another status with any body.
 */
export const panelRead = async <A>(read: () => Promise<A>): Promise<A | Replaced> => {
  try {
    return await read()
  } catch (error) {
    if (!(error instanceof RequestFailed) || error.status !== 409) throw error
    if (error.code !== "issue_replaced") throw error
    return { _tag: "Replaced", message: error.message }
  }
}

/**
 * Whether `href`, a link in the issue's rendered text, opens a page of the issue's repository by
 * the name its address has, which another repository may have taken: a page of its Forgejo
 * address up to its number, whatever the case or percent-encoding. An address of another form,
 * and a link to Forgejo whose path does not decode, count as such a page.
 */
export const linksIntoRepo = (href: string, issue: Pick<PanelIssue, "kind" | "url">) => {
  const at = issue.url.lastIndexOf(issue.kind === "pull" ? "/pulls/" : "/issues/")
  if (at === -1) return true
  let target: URL
  try {
    target = new URL(href, issue.url)
  } catch {
    return false
  }
  const repo = new URL(issue.url.slice(0, at))
  if (target.origin !== repo.origin) return false
  try {
    const path = pathSegments(target)
    return pathSegments(repo).every((segment, index) => path[index] === segment)
  } catch {
    return true
  }
}

/** A URL's path, segment by segment, decoded and lowercased; throws on a malformed escape. */
const pathSegments = (url: URL) =>
  url.pathname
    .split("/")
    .filter((segment) => segment !== "")
    .map((segment) => decodeURIComponent(segment).toLowerCase())

/**
 * By query client, the `Replaced` answer of each panel read (`issueQueryKey`, by its hash) whose
 * last answer it was (`keepReplacedReads`). Replaced, never changed, so a page can tell it changed.
 */
const replacedReads = new WeakMap<QueryClient, ReadonlyMap<string, Replaced>>()

const NOTHING_REPLACED: ReadonlyMap<string, Replaced> = new Map()

/**
 * Keeps for the session each panel read's `Replaced` answer, also once the cache lets the read go,
 * until a read of it answers the issue; a refusal or a failure leaves it.
 */
export const keepReplacedReads = (queryClient: QueryClient) => {
  replacedReads.set(queryClient, NOTHING_REPLACED)
  return queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "success") return
    const [what] = event.query.queryKey
    if (what !== "issue-detail" && what !== "issue-pulls") return
    const kept = replacedReadsOf(queryClient)
    const { queryHash } = event.query
    const answer = event.query.state.data
    if (isReplaced(answer) ? kept.get(queryHash) === answer : !kept.has(queryHash)) return
    const next = new Map(kept)
    if (isReplaced(answer)) next.set(queryHash, answer)
    else next.delete(queryHash)
    replacedReads.set(queryClient, next)
  })
}

/** The panel reads' `Replaced` answers kept now (`keepReplacedReads`), which a page subscribes to. */
export const replacedReadsOf = (queryClient: QueryClient) =>
  replacedReads.get(queryClient) ?? NOTHING_REPLACED

const replacedAnswer = (queryClient: QueryClient, what: IssueRead, issue: QueriedIssue) =>
  replacedReadsOf(queryClient).get(hashKey(issueQueryKey(what, issue)))

/**
 * The options of a panel's `what` read of `issue` (`issueQueryKey`, `panelRead`). One the cache
 * let go after it answered `Replaced` starts from that answer, stale (`keepReplacedReads`), so the
 * panel links nothing to Forgejo while it reads the issue again, nor once that read fails.
 */
export const panelQuery = <A>(
  queryClient: QueryClient,
  what: IssueRead,
  issue: QueriedIssue,
  read: () => Promise<A>,
) => ({
  queryKey: issueQueryKey(what, issue),
  queryFn: () => panelRead(read),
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
 * repository's id and number, whatever name a panel read it under, once. A read of one on its way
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
