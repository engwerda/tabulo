// A panel's reads of an issue as the page makes them, heard as each answer comes (`heardRead`), so
// the session takes the server's word of the name the read named the issue's repository by.

import type { QueryClient } from "@tanstack/react-query"
import { askedIn, heardRead, RequestFailed } from "../src/client/api.ts"
import { panelQuery } from "../src/client/issue/panel-issue.ts"
import { CardDetail } from "../src/shared/api.ts"

/** An issue as a panel reads it: by its repository's name and Forgejo id, and its number. */
export type ReadIssue = {
  readonly owner: string
  readonly repo: string
  readonly repoId: number
  readonly number: number
}

/** The repository and issue a request of `issue` names, as the page's request names them. */
export const askedOf = (issue: ReadIssue) =>
  askedIn({ org: issue.owner, repo: issue.repo, repoId: issue.repoId, number: issue.number })

/** The server's refusal of a request of an issue as another repository has the name it named. */
export const issueReplaced = (message: string) => new RequestFailed(message, 409, "issue_replaced")

/**
 * A panel's `what` read of `issue` (`panelQuery`), whose request `answer` answers, heard as the
 * page hears it, through the query cache of `queryClient`.
 */
export const panelReadOf = (
  queryClient: QueryClient,
  what: "issue-detail" | "issue-pulls",
  issue: ReadIssue,
  answer: () => Promise<CardDetail>,
  options: { readonly staleTime?: number } = {},
) =>
  queryClient.fetchQuery({
    ...panelQuery(queryClient, what, issue, () =>
      heardRead(queryClient, CardDetail, answer, askedOf(issue)),
    ),
    retry: false,
    ...options,
  })
