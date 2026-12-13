import { QueryClient } from "@tanstack/react-query"
import { describe, expect, it } from "vitest"
import { issueQueryKey, panelIssue, storeDetailComment } from "../src/client/issue/panel-issue.ts"
import type { CardComment, CardDetail } from "../src/shared/api.ts"

const issue = (fullName: string, repoId: number, number: number) =>
  panelIssue(fullName, repoId, number, {
    kind: "issue",
    title: "Fix the login",
    url: `https://forgejo.example/${fullName}/issues/${number}`,
    closed: false,
  })

const detail = (key: string, comments: ReadonlyArray<CardComment>): CardDetail => ({
  key,
  bodyHtml: "",
  comments,
  commentCount: comments.length,
})

const comment = (id: number): CardComment => ({
  id,
  author: { login: "ada", avatarUrl: "https://forgejo.example/a" },
  createdAt: "2026-11-09T12:00:00Z",
  bodyHtml: `<p>Comment ${id}</p>`,
})

describe("a comment the member made, in the cached details", () => {
  it("shows on every panel read of the issue, whatever name it was read under, once", () => {
    const queryClient = new QueryClient()
    // The member commented on web#9; web was renamed frontend, and a panel read the issue so while
    // the comment was on its way. Another repository took web's name and has an issue 9 too.
    const before = issue("acme/web", 12, 9)
    const after = issue("acme/frontend", 12, 9)
    const other = issue("acme/web", 13, 9)
    const sibling = issue("acme/web", 12, 10)
    for (const each of [before, after, other, sibling]) {
      queryClient.setQueryData(issueQueryKey("issue-detail", each), detail(each.key, [comment(1)]))
    }

    storeDetailComment(queryClient, before, comment(2))
    // The comment also came in a read of the issue since.
    storeDetailComment(queryClient, after, comment(2))

    const ids = (each: typeof before) =>
      queryClient
        .getQueryData<CardDetail>(issueQueryKey("issue-detail", each))
        ?.comments.map(({ id }) => id)
    expect([ids(before), ids(after), ids(other), ids(sibling)]).toEqual([[1, 2], [1, 2], [1], [1]])
    expect(
      queryClient.getQueryData<CardDetail>(issueQueryKey("issue-detail", after))?.commentCount,
    ).toBe(2)
  })
})
