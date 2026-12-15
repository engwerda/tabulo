import type { Query, QueryClient } from "@tanstack/react-query"
import type { CardComment, CardDetail, IssueIdentity } from "../../shared/api.ts"
import { forgejoAddress, issuePageBase } from "../../shared/forgejo-address.ts"
import { type HeardAsked, refusedAsTaken } from "../api.ts"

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
 * address, by that name, opens the other issue. It is the read's answer, not its failure, so the
 * panel shows it through a read on its way, a refusal, and a stored comment, until a read answers
 * the issue. The links go by what the session heard instead (`learnAsked`).
 */
export type Replaced = { readonly _tag: "Replaced"; readonly message: string }

export const isReplaced = (answer: unknown): answer is Replaced =>
  typeof answer === "object" && answer !== null && "_tag" in answer && answer._tag === "Replaced"

/**
 * A panel's read of the issue (`issueQueryKey`) with `read`, which the session hears as it comes
 * (`heardRead`), and which answers `Replaced` for the server's refusal that another repository has
 * the name (`refusedAsTaken`) only: a gateway may answer another status with any body.
 */
export const panelRead = async <A extends object>(
  read: () => Promise<A>,
): Promise<A | Replaced> => {
  try {
    return await read()
  } catch (error) {
    if (!refusedAsTaken(error)) throw error
    return { _tag: "Replaced", message: error.message }
  }
}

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
 * What the session heard of the server's refusals that another repository has a name (`learnAsked`).
 * Replaced, never changed, so a page can tell it changed.
 */
type KeptRefusals = {
  /**
   * The server's refusal of each issue a request named, by its repository's id and name and its
   * number (`refusedIssueKey`), as a panel's read answers it (`Replaced`), with when it came.
   */
  readonly issues: ReadonlyMap<string, KeptAnswer>
  /**
   * Each repository, by its id and the name a request named it by (`takenNameKey`), whose name the
   * server answered another repository has, with when the last such refusal came: whatever the
   * issue's number, the server refuses the name once the repository by it is another one.
   */
  readonly names: ReadonlyMap<string, number>
}

/** By query client, what the session heard of the server's refusals of names. */
const refusals = new WeakMap<QueryClient, KeptRefusals>()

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
 * none. Answers whether anything changed.
 */
export const learnAsked = (queryClient: QueryClient, { asked, refused, at }: HeardAsked) => {
  const kept = refusalsOf(queryClient)
  const name = takenNameKey(asked.repo, asked.repoId)
  const issue =
    asked.number === null ? undefined : refusedIssueKey(asked.repo, asked.repoId, asked.number)
  let { issues, names } = kept
  if (refused !== null) {
    names = withEntry(names, name, at)
    if (issue !== undefined) {
      const answer: Replaced = { _tag: "Replaced", message: refused }
      issues = withEntry(issues, issue, { answer, landedAt: at })
    }
  } else {
    const sentSince = (came: number | undefined) => came !== undefined && at > came
    if (sentSince(names.get(name))) names = withEntry(names, name, undefined)
    if (issue !== undefined && sentSince(issues.get(issue)?.landedAt)) {
      issues = withEntry(issues, issue, undefined)
    }
  }
  if (issues === kept.issues && names === kept.names) return false
  refusals.set(queryClient, { issues, names })
  return true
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

/** The server's refusal of `issue` the session keeps (`KeptRefusals.issues`), if any. */
const refusedAnswer = (queryClient: QueryClient, issue: QueriedIssue) =>
  refusalsOf(queryClient).issues.get(
    refusedIssueKey(`${issue.owner}/${issue.repo}`, issue.repoId, issue.number),
  )?.answer

/**
 * The options of a panel's `what` read of `issue` (`issueQueryKey`, `panelRead`). One the session
 * heard the server refuse as another repository's (`learnAsked`) starts from that refusal, stale,
 * so the panel says why it links nothing to Forgejo while it reads the issue again, nor once that
 * read fails.
 */
export const panelQuery = <A extends object>(
  queryClient: QueryClient,
  what: IssueRead,
  issue: QueriedIssue,
  read: () => Promise<A>,
) => ({
  queryKey: issueQueryKey(what, issue),
  queryFn: () => panelRead(read),
  staleTime: 30_000,
  initialData: (): A | Replaced | undefined => refusedAnswer(queryClient, issue),
  initialDataUpdatedAt: 0,
})

/**
 * Whether the server refused a request of `issue` as another repository has its name, and no read
 * of it under that name and id answered since, as the session heard them (`learnAsked`), whatever
 * the cache holds of its panel's reads.
 */
export const readAsReplaced = (queryClient: QueryClient, issue: QueriedIssue) =>
  refusedAnswer(queryClient, issue) !== undefined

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
