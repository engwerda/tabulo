import { Schema } from "effect"
import { beforeEach, describe, expect, it } from "vitest"
import { RequestFailed } from "../src/client/api.ts"
import { claimedOwnerIds } from "../src/client/board/board-sync.ts"
import {
  isReplaced,
  issueQueryKey,
  type PanelIssue,
  panelIssue,
  storeDetailComment,
} from "../src/client/issue/panel-issue.ts"
import { forgejoUrl, type RenderedUnder, unlinkedIn } from "../src/client/issue/preview.ts"
import { AddCommentResult, CardDetail } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { defaultBoardRepos, postJson, signIn, tabulo } from "./harness.ts"
import { orgClient } from "./org-client.ts"
import { panelReadOf } from "./panel-reads.ts"
import { clearPlanTables } from "./plan-session.ts"

// Which links of an issue's description and comments an issue panel keeps, by the name Forgejo
// rendered each under, once another repository has that name.

beforeEach(clearPlanTables)

const FORGEJO = "https://forgejo.example"

/**
 * The Forgejo id of acme/web, whose #9 references its #10, and #10 its #9 and #11, and which is
 * renamed frontend.
 */
const WEB = 12

/**
 * The Forgejo id of acme/next, which has a #9 and #10 too, and takes the name web once web gives it
 * up.
 */
const NEXT = 34

/** `fullName`'s issue `number`, of the repository web was, as a panel shows it under that name. */
const webIssue = (fullName: string, number: number) =>
  panelIssue(fullName, WEB, number, {
    kind: "issue",
    title: `Issue ${number}`,
    url: `${FORGEJO}/${fullName}/issues/${number}`,
    closed: false,
  })

/** The name a panel reads `issue` by, which its description was rendered under. */
const readUnder = (issue: PanelIssue): RenderedUnder => ({
  repo: `${issue.owner}/${issue.repo}`,
  repoId: issue.repoId,
})

/** The addresses `html` links to, in order. */
const links = (html: string) =>
  [...html.matchAll(/href="([^"]+)"/g)].flatMap(([, href]) => (href === undefined ? [] : [href]))

const setUp = async () => {
  const forgejo = createFakeForgejo({
    orgs: [
      acme([
        boardRepo("web", {
          id: WEB,
          issues: [
            boardIssue("web", 9, { body: "Blocked by #10" }),
            boardIssue("web", 10, { body: "Waits for #9 and #11" }),
            boardIssue("web", 11),
          ],
        }),
        boardRepo("next", {
          id: NEXT,
          issues: [boardIssue("next", 9, { id: 3009 }), boardIssue("next", 10, { id: 3010 })],
        }),
      ]),
    ],
  })
  const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
  const cookie = await signIn(call, forgejo)
  const client = orgClient(call, cookie)
  const { queryClient } = client
  /** The answer of a panel's read of `issue`'s description and comments, read into the cache. */
  const panelDetail = (issue: PanelIssue) =>
    panelReadOf(
      queryClient,
      "issue-detail",
      issue,
      async () => {
        const query = new URLSearchParams({
          org: issue.owner,
          repo: issue.repo,
          repoId: String(issue.repoId),
          number: String(issue.number),
        })
        const response = await call(`/api/board/issue?${query}`, { headers: { cookie } })
        const json = await response.json()
        if (response.status !== 200) {
          const { error, code } = json as { error: string; code?: string }
          throw new RequestFailed(error, response.status, code)
        }
        return Schema.decodeUnknownSync(CardDetail)(json)
      },
      { staleTime: 0 },
    )
  /** `issue`'s description and comments, read into the cache as its panel reads them. */
  const readDetail = async (issue: PanelIssue) => {
    const read = await panelDetail(issue)
    if (isReplaced(read)) throw new Error("the detail read answered Replaced")
    return read
  }
  /** Comments on `issue` from its panel, and answers as the comment box's write does. */
  const comment = async (issue: PanelIssue, body: string) => {
    const response = await postJson(call, cookie, "/api/board/comment", {
      org: issue.owner,
      repo: issue.repo,
      repoId: issue.repoId,
      number: issue.number,
      body,
    })
    expect(response.status).toBe(200)
    return Schema.decodeUnknownSync(AddCommentResult)(await response.json()).comment
  }
  /** The links of `html`, rendered under `rendered`, that the panel of `issue` keeps as links. */
  const kept = (issue: PanelIssue, html: string, rendered: RenderedUnder) => {
    const unlinked = unlinkedIn((page) => forgejoUrl(queryClient, page), issue, rendered)
    return links(html).filter((href) => !unlinked(href))
  }
  return { forgejo, call, cookie, client, queryClient, panelDetail, readDetail, comment, kept }
}

describe("a comment saved under the name its repository gave up, on a panel of the new name", () => {
  it("links nothing into that name once another repository has it, and links it again rendered anew", async () => {
    const { forgejo, call, cookie, client, queryClient, readDetail, comment, kept } = await setUp()
    // web is renamed frontend, and a panel of frontend#9 reads the issue.
    forgejo.renameRepo("acme", "web", "frontend")
    const frontend = webIssue("acme/frontend", 9)
    await readDetail(frontend)
    // The member comments from a panel that still shows the issue as web#9: Forgejo renders the
    // comment under that name, whose #10 is still web's, now frontend's.
    const saved = await comment(webIssue("acme/web", 9), "Fixed by #10")
    expect(saved).toMatchObject({ repo: "acme/web", repoId: WEB })
    expect(links(saved.bodyHtml)).toEqual([`${FORGEJO}/acme/web/issues/10`])
    expect(kept(frontend, saved.bodyHtml, saved)).toEqual([`${FORGEJO}/acme/web/issues/10`])

    // next takes the name web, and a board read says so.
    forgejo.renameRepo("acme", "next", "web")
    await defaultBoardRepos(call, "acme")(cookie, ["web"])
    await client.readBoard("default")
    expect(claimedOwnerIds(queryClient, "acme/web")).toEqual([NEXT])
    // The comment's answer comes, and goes on the frontend panel's detail.
    await storeDetailComment(queryClient, frontend, saved)

    const shown = queryClient.getQueryData<CardDetail>(issueQueryKey("issue-detail", frontend))
    if (shown === undefined) throw new Error("no detail of frontend#9")
    const [stored] = shown.comments
    expect(shown.comments.map(({ id }) => id)).toEqual([saved.id])
    if (stored === undefined) throw new Error("no comment on frontend#9")
    // The panel links its issue, and the description the panel read under frontend links web's
    // #10 by that name; the comment's #10 opens next's #10 now, so it shows as text.
    expect(forgejoUrl(queryClient, frontend)).toBe(`${FORGEJO}/acme/frontend/issues/9`)
    expect(kept(frontend, shown.bodyHtml, readUnder(frontend))).toEqual([
      `${FORGEJO}/acme/frontend/issues/10`,
    ])
    expect(kept(frontend, stored.bodyHtml, stored)).toEqual([])

    // A read since renders the comment under frontend, which links it.
    const again = await readDetail(frontend)
    expect(again.comments).toEqual([
      expect.objectContaining({ id: saved.id, repo: "acme/frontend", repoId: WEB }),
    ])
    const [reread] = again.comments
    if (reread === undefined) throw new Error("no comment on frontend#9")
    expect(kept(frontend, reread.bodyHtml, reread)).toEqual([`${FORGEJO}/acme/frontend/issues/10`])
  })
})

describe("a text's link to an issue whose own read answered that another repository has its name", () => {
  it("shows as text while that issue's read stands, though the name is the repository's again", async () => {
    const { forgejo, queryClient, panelDetail, readDetail, kept } = await setUp()
    // web is renamed frontend, next takes the name web, and a panel of web#9 reads the issue: the
    // server answers that another repository has the name.
    forgejo.renameRepo("acme", "web", "frontend")
    forgejo.renameRepo("acme", "next", "web")
    const nine = webIssue("acme/web", 9)
    const ten = webIssue("acme/web", 10)
    expect(isReplaced(await panelDetail(nine))).toBe(true)
    expect(forgejoUrl(queryClient, nine)).toBeNull()
    expect(forgejoUrl(queryClient, ten)).toBeNull()

    // next gives the name back, frontend takes it again, and a panel of web#10 reads the issue:
    // the name is the repository's again, but web#9's own read still answered otherwise.
    forgejo.renameRepo("acme", "web", "next")
    forgejo.renameRepo("acme", "frontend", "web")
    const read = await readDetail(ten)
    expect(forgejoUrl(queryClient, ten)).toBe(`${FORGEJO}/acme/web/issues/10`)
    expect(forgejoUrl(queryClient, nine)).toBeNull()
    expect(links(read.bodyHtml)).toEqual([
      `${FORGEJO}/acme/web/issues/9`,
      `${FORGEJO}/acme/web/issues/11`,
    ])
    // #10's description links #11, as everywhere on the page, and shows its #9 as text.
    expect(kept(ten, read.bodyHtml, readUnder(ten))).toEqual([`${FORGEJO}/acme/web/issues/11`])

    // A read of web#9 since answers the issue, and the link is live again.
    await readDetail(nine)
    expect(forgejoUrl(queryClient, nine)).toBe(`${FORGEJO}/acme/web/issues/9`)
    expect(kept(ten, read.bodyHtml, readUnder(ten))).toEqual([
      `${FORGEJO}/acme/web/issues/9`,
      `${FORGEJO}/acme/web/issues/11`,
    ])
  })
})
