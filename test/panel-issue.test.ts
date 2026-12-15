import { QueryClient, QueryObserver } from "@tanstack/react-query"
import { Schema } from "effect"
import { describe, expect, it, vi } from "vitest"
import { askedIn, heardRead, heardWrite, RequestFailed } from "../src/client/api.ts"
import { keepNameOwners } from "../src/client/board/board-sync.ts"
import {
  issueQueryKey,
  linkedRepoPage,
  panelIssue,
  panelQuery,
  panelRefusal,
  readAsReplaced,
  refusalsOf,
  storeDetailComment,
} from "../src/client/issue/panel-issue.ts"
import { forgejoPage, forgejoUrl } from "../src/client/issue/preview.ts"
import { type CardComment, CardDetail, type OrgRepo, OrgRepos } from "../src/shared/api.ts"
import { askedOf, issueReplaced, panelReadOf, type ReadIssue } from "./panel-reads.ts"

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
  repo: "acme/web",
  repoId: 12,
})

describe("a comment the member made, in the cached details", () => {
  it("shows on every panel read of the issue, whatever name it was read under, once", async () => {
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

    await storeDetailComment(queryClient, before, comment(2))
    // The comment also came in a read of the issue since.
    await storeDetailComment(queryClient, after, comment(2))

    const ids = (each: typeof before) =>
      queryClient
        .getQueryData<CardDetail>(issueQueryKey("issue-detail", each))
        ?.comments.map(({ id }) => id)
    expect([ids(before), ids(after), ids(other), ids(sibling)]).toEqual([[1, 2], [1, 2], [1], [1]])
    expect(
      queryClient.getQueryData<CardDetail>(issueQueryKey("issue-detail", after))?.commentCount,
    ).toBe(2)
  })

  it.each([
    ["one it had read before", true],
    ["none yet", false],
  ])(
    "shows on a panel whose read, sent before the comment was saved, lands after it, with %s",
    async (_, loaded) => {
      const queryClient = new QueryClient()
      // The member commented on web#9; a panel of frontend#9, the same issue after a rename, read
      // it before the comment was saved, and that read lands after.
      const panel = issue("acme/frontend", 12, 9)
      const key = issueQueryKey("issue-detail", panel)
      if (loaded) queryClient.setQueryData(key, detail(panel.key, []))
      let land: (detail: CardDetail) => void = () => {}
      let reads = 0
      const queryFn = () => {
        reads += 1
        return reads === 1
          ? new Promise<CardDetail>((resolve) => {
              land = resolve
            })
          : Promise.resolve(detail(panel.key, [comment(1), comment(2)]))
      }
      // The open panel's read.
      new QueryObserver(queryClient, { queryKey: key, queryFn }).subscribe(() => {})
      await vi.waitFor(() => expect(reads).toBe(1))

      await storeDetailComment(queryClient, issue("acme/web", 12, 9), comment(2))
      land(detail(panel.key, [comment(1)]))

      await vi.waitFor(() =>
        expect(queryClient.getQueryData<CardDetail>(key)?.comments.map(({ id }) => id)).toEqual([
          1, 2,
        ]),
      )
      expect(reads).toBe(2)
    },
  )
})

describe("a panel's read that another repository's issue now has the name", () => {
  const web = issue("acme/web", 12, 9)
  const replaced = () => issueReplaced("acme/web#9 is now another issue")
  /** A session's cache, which hears each panel read's answer as it comes (`keepNameOwners`). */
  const session = () => {
    const queryClient = new QueryClient()
    keepNameOwners(queryClient)
    return queryClient
  }
  const read = (
    queryClient: QueryClient,
    what: "issue-detail" | "issue-pulls",
    answer: () => Promise<CardDetail>,
  ) => panelReadOf(queryClient, what, web, answer, { staleTime: 0 }).catch(() => undefined)

  /** What a panel of `shown` shows in place of the issue, as the session keeps it. */
  const shownOf = (queryClient: QueryClient, shown: ReadIssue = web) =>
    panelRefusal(refusalsOf(queryClient), shown)

  it.each(["issue-detail", "issue-pulls"] as const)(
    "is what a panel shows after the %s read, with the server's words, which the cache keeps none of",
    async (what) => {
      const queryClient = session()
      expect(shownOf(queryClient)).toBeNull()

      await read(queryClient, what, () => Promise.reject(replaced()))

      expect(shownOf(queryClient)).toEqual({ message: "acme/web#9 is now another issue" })
      expect(queryClient.getQueryData(issueQueryKey(what, web))).toBeUndefined()
      expect(readAsReplaced(queryClient, web)).toBe(true)
      expect(shownOf(queryClient, issue("acme/web", 13, 9))).toBeNull()
    },
  )

  it("is none of a read the session did not hear", async () => {
    const queryClient = session()

    await queryClient
      .fetchQuery({
        queryKey: issueQueryKey("issue-detail", web),
        queryFn: () => Promise.reject(replaced()),
        retry: false,
      })
      .catch(() => undefined)

    expect(shownOf(queryClient)).toBeNull()
  })

  it("is a refusal of another issue under the name too, without its words, until a read under the name answers", async () => {
    const queryClient = session()
    const tenth = issue("acme/web", 12, 10)

    await panelReadOf(queryClient, "issue-pulls", tenth, () =>
      Promise.reject(issueReplaced("acme/web#10 is now another issue")),
    ).catch(() => undefined)

    expect(shownOf(queryClient)).toEqual({ message: null })
    expect(shownOf(queryClient, tenth)).toEqual({ message: "acme/web#10 is now another issue" })
    expect(shownOf(queryClient, issue("acme/web", 13, 9))).toBeNull()

    await panelReadOf(queryClient, "issue-detail", tenth, () =>
      Promise.resolve(detail(tenth.key, [])),
    )

    expect(shownOf(queryClient)).toBeNull()
    expect(shownOf(queryClient, tenth)).toBeNull()
  })

  it("makes the answers the cache keeps of the issue stale while it stands, so a panel shown reads again", async () => {
    const queryClient = session()
    let reads = 0
    const answer = () => {
      reads += 1
      return heardRead(queryClient, CardDetail, async () => detail(web.key, []), askedOf(web))
    }
    /** Shows a panel's detail read of web#9 until it is idle, then closes it. */
    const show = async () => {
      const observer = new QueryObserver(queryClient, {
        ...panelQuery(queryClient, "issue-detail", web, answer),
        retry: false,
      })
      const stop = observer.subscribe(() => {})
      await vi.waitFor(() => expect(observer.getCurrentResult().fetchStatus).toBe("idle"))
      stop()
    }
    await show()
    await show()
    expect(reads).toBe(1)

    // The member's comment on web#9 is refused as another repository's.
    await heardWrite(
      queryClient,
      "acme",
      CardDetail,
      () => Promise.reject(replaced()),
      askedOf(web),
    ).catch(() => undefined)
    expect(shownOf(queryClient)).not.toBeNull()

    // A panel shown reads the issue again, which answers it, and then shows that answer.
    await show()
    expect(reads).toBe(2)
    expect(shownOf(queryClient)).toBeNull()
    await show()
    expect(reads).toBe(2)
  })

  it("stays through a stored comment and a read on its way, until a read answers the issue", async () => {
    const queryClient = session()
    await read(queryClient, "issue-detail", () => Promise.reject(replaced()))

    await storeDetailComment(queryClient, web, comment(2))
    expect(readAsReplaced(queryClient, web)).toBe(true)

    let answer: (detail: CardDetail) => void = () => {}
    const again = read(queryClient, "issue-detail", () => new Promise((done) => (answer = done)))
    expect(readAsReplaced(queryClient, web)).toBe(true)
    answer(detail(web.key, [comment(2)]))
    await again

    expect(readAsReplaced(queryClient, web)).toBe(false)
  })

  it.each([
    ["another refusal", new RequestFailed("Not found", 404, "not_found")],
    ["a gateway's answer that says so", new RequestFailed("Bad gateway", 502, "issue_replaced")],
  ])("is not %s, which leaves the issue's answer as it was", async (_, error) => {
    const queryClient = session()
    queryClient.setQueryData(issueQueryKey("issue-detail", web), detail(web.key, [comment(1)]))

    await read(queryClient, "issue-detail", () => Promise.reject(error))

    expect(readAsReplaced(queryClient, web)).toBe(false)
    expect(queryClient.getQueryData(issueQueryKey("issue-detail", web))).toEqual(
      detail(web.key, [comment(1)]),
    )
    expect(queryClient.getQueryState(issueQueryKey("issue-detail", web))?.status).toBe("error")
  })

  it("stays for the session once the cache lets it go, until a read answers the issue", async () => {
    const queryClient = session()
    const key = issueQueryKey("issue-detail", web)
    await read(queryClient, "issue-detail", () => Promise.reject(replaced()))
    // The member closes the panel, and the cache lets its read go.
    queryClient.removeQueries({ queryKey: key })
    expect(readAsReplaced(queryClient, web)).toBe(true)
    expect(readAsReplaced(queryClient, issue("acme/web", 13, 9))).toBe(false)

    // A panel opened on the issue again shows the refusal while its read is on its way and once
    // it fails.
    let fail: (error: Error) => void = () => {}
    const failing = read(queryClient, "issue-detail", () => new Promise((_, no) => (fail = no)))
    expect(shownOf(queryClient)).toEqual({ message: "acme/web#9 is now another issue" })
    fail(new RequestFailed("Bad gateway", 502, undefined))
    await failing
    expect(shownOf(queryClient)).toEqual({ message: "acme/web#9 is now another issue" })
    expect(readAsReplaced(queryClient, web)).toBe(true)

    await read(queryClient, "issue-detail", () => Promise.resolve(detail(web.key, [])))
    queryClient.removeQueries({ queryKey: key })
    expect(readAsReplaced(queryClient, web)).toBe(false)
  })
})

describe("an issue's Forgejo address", () => {
  const web = issue("acme/web", 12, 9)
  const commit = forgejoPage("acme/web", {
    repoId: 12,
    number: null,
    url: "https://forgejo.example/acme/web/commit/a1b2c3",
  })
  const sessionClient = () => {
    const queryClient = new QueryClient()
    keepNameOwners(queryClient)
    return queryClient
  }
  /** acme's repository listing naming `repos`, read into the cache as a page reads it. */
  const readListing = async (
    queryClient: QueryClient,
    repos: ReadonlyArray<{ readonly fullName: string; readonly repoId: number }>,
  ) => {
    const listing = repos.map(
      ({ fullName, repoId }): OrgRepo => ({
        name: fullName.slice(fullName.indexOf("/") + 1),
        fullName,
        repoId,
        private: true,
        archived: false,
      }),
    )
    queryClient.setQueryData(
      ["org-repos", "acme"],
      await heardRead(queryClient, OrgRepos, async () => listing),
    )
  }
  /** A panel's `what` read of `read` that the server refused as another repository's issue. */
  const refusedRead = (
    queryClient: QueryClient,
    what: "issue-detail" | "issue-pulls",
    read: ReadIssue,
  ) =>
    panelReadOf(queryClient, what, read, () =>
      Promise.reject(issueReplaced(`acme/${read.repo}#${read.number} is now another issue`)),
    ).catch(() => undefined)
  /** A panel's `what` read of `read` that answers the issue, sent now. */
  const answeredRead = (
    queryClient: QueryClient,
    what: "issue-detail" | "issue-pulls",
    read: ReadIssue & { readonly key: string },
  ) =>
    panelReadOf(queryClient, what, read, () => Promise.resolve(detail(read.key, [])), {
      staleTime: 0,
    })

  it("is the issue's while nothing says another repository took its name", async () => {
    const queryClient = sessionClient()
    expect(forgejoUrl(queryClient, web)).toBe("https://forgejo.example/acme/web/issues/9")

    await readListing(queryClient, [
      { fullName: "ACME/Web", repoId: 12 },
      { fullName: "acme/api", repoId: 13 },
    ])

    expect(forgejoUrl(queryClient, web)).toBe("https://forgejo.example/acme/web/issues/9")
    expect(forgejoUrl(queryClient, commit)).toBe("https://forgejo.example/acme/web/commit/a1b2c3")
  })

  it("is none once a panel's read answered that another repository's issue has the name", async () => {
    const queryClient = sessionClient()
    await refusedRead(queryClient, "issue-detail", web)

    expect(forgejoUrl(queryClient, web)).toBeNull()
    // The member closes the panel, and the cache lets its read go.
    queryClient.removeQueries({ queryKey: issueQueryKey("issue-detail", web) })
    expect(forgejoUrl(queryClient, web)).toBeNull()
    expect(forgejoUrl(queryClient, forgejoPage("ACME/Web", web))).toBeNull()
    // The answer says another repository has the name: every page of the repository by it, of
    // another issue or of none, opens that repository's.
    expect(forgejoUrl(queryClient, issue("acme/web", 12, 10))).toBeNull()
    expect(forgejoUrl(queryClient, commit)).toBeNull()
    expect(forgejoUrl(queryClient, forgejoPage("ACME/WEB", commit))).toBeNull()
    // The repository that took the name keeps its pages, and so does the first under its new name.
    expect(forgejoUrl(queryClient, issue("acme/web", 13, 9))).toBe(
      "https://forgejo.example/acme/web/issues/9",
    )
    expect(forgejoUrl(queryClient, issue("acme/frontend", 12, 9))).toBe(
      "https://forgejo.example/acme/frontend/issues/9",
    )
  })

  it("is the repository's again once a panel read under its name answers one of its issues", async () => {
    const queryClient = sessionClient()
    const tenth = issue("acme/web", 12, 10)
    queryClient.setQueryData(issueQueryKey("issue-detail", tenth), detail(tenth.key, []))
    await refusedRead(queryClient, "issue-pulls", web)

    // A comment stored on a detail the cache had before is no read of the name.
    await storeDetailComment(queryClient, tenth, comment(3))
    expect(forgejoUrl(queryClient, commit)).toBeNull()

    // The name moved back: a read of issue 10 under it answers the repository's issue.
    await answeredRead(queryClient, "issue-detail", tenth)

    expect(forgejoUrl(queryClient, commit)).toBe("https://forgejo.example/acme/web/commit/a1b2c3")
    expect(forgejoUrl(queryClient, tenth)).toBe("https://forgejo.example/acme/web/issues/10")
    // Issue 9's own refusal stands until a read of it answers the issue.
    expect(forgejoUrl(queryClient, web)).toBeNull()
  })

  it("stays the repository's through a comment stored on a read that answered another repository's issue", async () => {
    const queryClient = sessionClient()
    const tenth = issue("acme/web", 12, 10)
    await refusedRead(queryClient, "issue-detail", web)
    // The name moved back: a read of issue 10 under it answers the repository's issue.
    await answeredRead(queryClient, "issue-detail", tenth)
    expect(forgejoUrl(queryClient, commit)).toBe("https://forgejo.example/acme/web/commit/a1b2c3")

    // The member's comment on issue 9 is stored, while its own refusal stands.
    await storeDetailComment(queryClient, web, comment(4))

    expect(forgejoUrl(queryClient, commit)).toBe("https://forgejo.example/acme/web/commit/a1b2c3")
    expect(forgejoUrl(queryClient, tenth)).toBe("https://forgejo.example/acme/web/issues/10")
    expect(forgejoUrl(queryClient, web)).toBeNull()
  })

  it("stays none through an answer of the issue whose read was sent before the answer that another repository took the name", async () => {
    // Round 20: the detail read of api#1 waited for its Markdown while the pulls read answered
    // that the repository 20 took api; the detail's answer then cleared the name, and cached
    // api#2 of the repository 10 linked to 20's issue again.
    const queryClient = sessionClient()
    const first = issue("acme/api", 10, 1)
    const second = issue("acme/api", 10, 2)
    const tree = forgejoPage("acme/api", {
      repoId: 10,
      number: null,
      url: "https://forgejo.example/acme/api/src/branch/main",
    })
    queryClient.setQueryData(issueQueryKey("issue-detail", second), detail(second.key, []))
    let land: (answer: CardDetail) => void = () => {}
    const detailRead = panelReadOf(
      queryClient,
      "issue-detail",
      first,
      () => new Promise<CardDetail>((done) => (land = done)),
    )
    await refusedRead(queryClient, "issue-pulls", first)
    expect(forgejoUrl(queryClient, second)).toBeNull()

    land(detail(first.key, []))
    await detailRead

    expect(forgejoUrl(queryClient, second)).toBeNull()
    expect(forgejoUrl(queryClient, tree)).toBeNull()
    expect(forgejoUrl(queryClient, first)).toBeNull()
    // The member closes the panel, and the cache lets its reads go.
    queryClient.removeQueries({ queryKey: issueQueryKey("issue-pulls", first) })
    queryClient.removeQueries({ queryKey: issueQueryKey("issue-detail", first) })
    expect(forgejoUrl(queryClient, first)).toBeNull()
    expect(forgejoUrl(queryClient, second)).toBeNull()

    // A read sent since, of the same answer as the cache has, says the name is 10's again.
    await answeredRead(queryClient, "issue-detail", second)
    expect(forgejoUrl(queryClient, second)).toBe("https://forgejo.example/acme/api/issues/2")
    expect(forgejoUrl(queryClient, tree)).toBe("https://forgejo.example/acme/api/src/branch/main")
    // api#1's own refusal stands until a read of it answers the issue.
    expect(forgejoUrl(queryClient, first)).toBeNull()
  })

  it("is none once the server refused a write under the name as another repository's, until a read since answers", async () => {
    // Round 117: a new issue refused as `repo_replaced` left the card linking to the issue of the
    // repository that took its name, while no read of the board or the issue came.
    const queryClient = sessionClient()
    const named = askedIn({ org: "acme", repo: "web", repoId: 12 })
    const Saved = Schema.Struct({ saved: Schema.Boolean })
    const write = (answer: () => Promise<{ readonly saved: boolean }>) =>
      heardWrite(queryClient, "acme", Saved, answer, named)
    const refused = (status: number, code: string) => () =>
      Promise.reject(new RequestFailed("acme/web is now another repository", status, code))

    // A gateway may answer any status with any code: only the server's 409 says so.
    for (const code of ["repo_replaced", "issue_replaced"]) {
      await expect(write(refused(503, code))).rejects.toThrow()
    }
    await expect(write(refused(409, "off_board"))).rejects.toThrow()
    expect(forgejoUrl(queryClient, web)).toBe("https://forgejo.example/acme/web/issues/9")

    await expect(write(refused(409, "issue_replaced"))).rejects.toThrow()
    expect(forgejoUrl(queryClient, web)).toBeNull()
    expect(forgejoUrl(queryClient, commit)).toBeNull()
    expect(forgejoUrl(queryClient, issue("acme/frontend", 12, 9))).toBe(
      "https://forgejo.example/acme/frontend/issues/9",
    )

    // The name moved back: a panel read sent since answers the repository's issue under it.
    await answeredRead(queryClient, "issue-detail", web)
    expect(forgejoUrl(queryClient, web)).toBe("https://forgejo.example/acme/web/issues/9")
    expect(await write(() => Promise.resolve({ saved: true }))).toEqual({ saved: true })
  })

  it("is none once a read names another repository under the name, whatever the case", async () => {
    const queryClient = sessionClient()

    await readListing(queryClient, [
      { fullName: "acme/api", repoId: 14 },
      { fullName: "ACME/Web", repoId: 13 },
    ])

    expect(forgejoUrl(queryClient, web)).toBeNull()
    expect(forgejoUrl(queryClient, commit)).toBeNull()
    expect(forgejoUrl(queryClient, issue("acme/web", 13, 9))).toBe(
      "https://forgejo.example/acme/web/issues/9",
    )
    expect(forgejoUrl(queryClient, issue("acme/api", 14, 2))).toBe(
      "https://forgejo.example/acme/api/issues/2",
    )
  })
})

describe("linkedRepoPage", () => {
  const web = issue("acme/web", 12, 9)
  const page = (number: number | null) => ({ number })

  it.each([
    ["another issue of the repository", "https://forgejo.example/acme/web/issues/10", page(10)],
    ["its pull request, whatever the case", "https://forgejo.example/Acme/Web/pulls/3", page(3)],
    [
      "an issue's comment, by its anchor",
      "https://forgejo.example/acme/web/issues/10#issuecomment-55",
      page(10),
    ],
    ["an issue, with a query", "https://forgejo.example/acme/web/issues/10?tab=timeline", page(10)],
    ["an issue, with a slash after it", "https://forgejo.example/acme/web/issues/10/", page(10)],
    ["a pull request's files", "https://forgejo.example/acme/web/pulls/3/files", page(3)],
    ["a pull request's diff", "https://forgejo.example/acme/web/pulls/3.diff", page(3)],
    ["a pull request's patch", "https://forgejo.example/acme/web/pulls/3.patch", page(3)],
    [
      "a number with a plus, as Forgejo reads it",
      "https://forgejo.example/acme/web/issues/+10",
      page(10),
    ],
    ["a number with a zero first", "https://forgejo.example/acme/web/issues/010", page(10)],
    ["an escaped number", "https://forgejo.example/acme/web/issues/%31%30", page(10)],
    ["an issue, by a path", "/acme/web/issues/10", page(10)],
    ["the repository itself", "https://forgejo.example/acme/web", page(null)],
    ["its issue list", "https://forgejo.example/acme/web/issues?state=closed", page(null)],
    ["a new issue", "https://forgejo.example/acme/web/issues/new", page(null)],
    ["a milestone", "https://forgejo.example/acme/web/milestone/3", page(null)],
    ["a commit", "https://forgejo.example/acme/web/commit/a1b2c3", page(null)],
    ["a file, by a path", "/acme/web/src/branch/main/README.md", page(null)],
    ["a repository whose name starts with its name", "https://forgejo.example/acme/website", null],
    ["another repository's issue", "https://forgejo.example/acme/api/issues/1", null],
    ["another host", "https://example.com/acme/web/issues/9", null],
    ["it under an escaped name", "https://forgejo.example/acme/%77eb/issues/10", page(10)],
    ["another repository under an escaped name", "https://forgejo.example/acme/%61pi", null],
    [
      "a path on its host that does not decode",
      "https://forgejo.example/acme/%E0%A4%A",
      page(null),
    ],
  ])("finds the page of the repository a link to %s opens", (_, href, opened) => {
    expect(linkedRepoPage(href, "acme/web", web)).toEqual(opened)
  })

  it.each(["+9", "009"])(
    "reads the issue's own address ending in %s as Forgejo reads its number",
    (index) => {
      const spelled = { ...web, url: `https://forgejo.example/acme/web/issues/${index}` }

      expect(
        linkedRepoPage("https://forgejo.example/acme/web/issues/10", "acme/web", spelled),
      ).toEqual(page(10))
      expect(
        linkedRepoPage("https://example.com/acme/web/issues/10", "acme/web", spelled),
      ).toBeNull()
    },
  )

  it("finds the repository by the name the text was rendered under, whatever name the issue has", () => {
    const frontend = issue("acme/frontend", 12, 9)

    expect(
      linkedRepoPage("https://forgejo.example/acme/web/issues/10", "acme/web", frontend),
    ).toEqual(page(10))
    expect(linkedRepoPage("https://forgejo.example/Acme/WEB", "ACME/web", frontend)).toEqual(
      page(null),
    )
    expect(
      linkedRepoPage("https://forgejo.example/acme/frontend/issues/10", "acme/web", frontend),
    ).toBeNull()
    expect(
      linkedRepoPage("https://example.com/acme/web/issues/10", "acme/web", frontend),
    ).toBeNull()
  })

  it("finds the repository of a Forgejo under a path, and of a pull request", () => {
    const pull = panelIssue("acme/web", 12, 3, {
      kind: "pull",
      title: "Fix it",
      url: "https://example.com/forgejo/acme/web/pulls/3",
      closed: false,
    })

    expect(linkedRepoPage("https://example.com/forgejo/acme/web/wiki", "acme/web", pull)).toEqual(
      page(null),
    )
    expect(
      linkedRepoPage(
        "https://example.com/forgejo/acme/web/issues/4#issuecomment-1",
        "acme/web",
        pull,
      ),
    ).toEqual(page(4))
    expect(linkedRepoPage("https://example.com/forgejo/acme/webx", "acme/web", pull)).toBeNull()
    expect(linkedRepoPage("https://example.com/acme/web", "acme/web", pull)).toBeNull()
    expect(linkedRepoPage("https://example.com/acme/web/issues/4", "acme/web", pull)).toBeNull()
    expect(
      linkedRepoPage("https://example.com/forgejo/acme/site/pulls/1", "acme/site", pull),
    ).toEqual(page(1))
    expect(linkedRepoPage("https://example.com/acme/site/pulls/1", "acme/site", pull)).toBeNull()
  })

  it.each([
    ["a query", "https://forgejo.example/acme/web/issues/10?next=/issues/9"],
    ["a fragment", "https://forgejo.example/acme/web/issues/10#/issues/9"],
    [
      "a query and a fragment",
      "https://forgejo.example/acme/web/issues/10?to=/a/b/issues/2#/c/d/pulls/3",
    ],
  ])(
    "finds the Forgejo by the issue's address's path alone, with an issue's path in %s",
    (_, url) => {
      const ten = panelIssue("acme/web", 12, 10, {
        kind: "issue",
        title: "Fix it",
        url,
        closed: false,
      })

      expect(linkedRepoPage("https://forgejo.example/acme/web/issues/9", "acme/web", ten)).toEqual(
        page(9),
      )
      expect(
        linkedRepoPage("https://forgejo.example/acme/web/pulls/9/files", "acme/web", ten),
      ).toEqual(page(9))
      expect(
        linkedRepoPage("https://forgejo.example/acme/web/milestone/2", "acme/web", ten),
      ).toEqual(page(null))
      expect(
        linkedRepoPage("https://forgejo.example/acme/api/issues/9", "acme/web", ten),
      ).toBeNull()
    },
  )

  it("finds the path a Forgejo is served under by the issue's address's path alone", () => {
    const pull = panelIssue("acme/web", 12, 3, {
      kind: "pull",
      title: "Fix it",
      url: "https://example.com/forgejo/acme/web/pulls/3?from=/other/acme/web/pulls/1#/pulls/2",
      closed: false,
    })

    expect(
      linkedRepoPage("https://example.com/forgejo/acme/web/issues/9", "acme/web", pull),
    ).toEqual(page(9))
    expect(
      linkedRepoPage("https://example.com/forgejo/acme/web/pulls/9/files", "acme/web", pull),
    ).toEqual(page(9))
    expect(
      linkedRepoPage("https://example.com/other/acme/web/issues/9", "acme/web", pull),
    ).toBeNull()
  })

  it.each([
    ["names it only in its query", "https://forgejo.example/i/9?repo=/acme/web/issues/9"],
    ["names it before another page", "https://forgejo.example/acme/web/i/9"],
    ["is another issue's", "https://forgejo.example/acme/web/issues/8"],
    ["is its pull request's", "https://forgejo.example/acme/web/pulls/9"],
  ])(
    "counts every link as a page of the repository with no number while the issue's address %s",
    (_, url) => {
      const odd = panelIssue("acme/web", 12, 9, {
        kind: "issue",
        title: "Fix it",
        url,
        closed: false,
      })

      expect(linkedRepoPage("https://forgejo.example/acme/web/issues/10", "acme/web", odd)).toEqual(
        page(null),
      )
      expect(linkedRepoPage("https://example.com/acme/api/issues/9", "acme/web", odd)).toEqual(
        page(null),
      )
    },
  )

  it("finds the path a Forgejo is served under by what precedes the issue's own page, whatever it names", () => {
    // Forgejo is served under /acme/web/issues/42, which an address on a Forgejo at the root of
    // acme/web's #42 is.
    const nine = panelIssue("acme/web", 12, 9, {
      kind: "issue",
      title: "Fix it",
      url: "https://forgejo.example/acme/web/issues/42/acme/web/issues/9",
      closed: false,
    })

    expect(
      linkedRepoPage(
        "https://forgejo.example/acme/web/issues/42/acme/web/issues/8",
        "acme/web",
        nine,
      ),
    ).toEqual(page(8))
    expect(
      linkedRepoPage("https://forgejo.example/acme/web/issues/42", "acme/web", nine),
    ).toBeNull()
    expect(linkedRepoPage("https://forgejo.example/acme/web/issues/8", "acme/web", nine)).toBeNull()
  })
})
