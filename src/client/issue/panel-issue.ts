import type { QueryClient } from "@tanstack/react-query"
import type { CardComment, CardDetail, IssueIdentity } from "../../shared/api.ts"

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
 * The key of a panel's read of `issue`: its repository's id and name, so the server refuses another
 * repository's issue under the name, and its number.
 */
export const issueQueryKey = (what: "issue-detail" | "issue-pulls", issue: PanelIssue) =>
  [what, issue.repoId, issue.owner.toLowerCase(), issue.repo.toLowerCase(), issue.number] as const

/**
 * Adds the comment the member made on `issue` to every cached detail of the issue, by its
 * repository's id and number, whatever name a panel read it under, once.
 */
export const storeDetailComment = (
  queryClient: QueryClient,
  issue: IssueIdentity,
  added: CardComment,
) =>
  queryClient.setQueriesData<CardDetail>(
    {
      queryKey: ["issue-detail", issue.repoId],
      predicate: (query) => query.queryKey[4] === issue.number,
    },
    (current) =>
      current === undefined || current.comments.some((each) => each.id === added.id)
        ? current
        : {
            ...current,
            comments: [...current.comments, added],
            commentCount: current.commentCount + 1,
          },
  )
