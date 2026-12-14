import { Schema } from "effect"
import { beforeEach, describe, expect, it } from "vitest"
import { RequestFailed } from "../src/client/api.ts"
import {
  findPreview,
  listedRepoIds,
  notificationPage,
  notificationRef,
} from "../src/client/dashboard-preview.ts"
import { isReplaced, type PanelIssue, panelQuery } from "../src/client/issue/panel-issue.ts"
import { forgejoUrl, nameTaken, unlinkedIn } from "../src/client/issue/preview.ts"
import { CardDetail, Dashboard } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { signIn, tabulo } from "./harness.ts"
import { orgClient } from "./org-client.ts"
import { clearPlanTables } from "./plan-session.ts"

// What the dashboard links to Forgejo from a notification, and from the text of the issue a
// notification's preview shows, once a panel's read of one issue answered that another repository
// had its repository's name, and a read of another issue since says the name is the repository's
// again.

beforeEach(clearPlanTables)

const FORGEJO = "https://forgejo.example"

/** The Forgejo id of acme/web, whose #10 references its #9 and #11, and which is renamed frontend. */
const WEB = 12

/** The Forgejo id of acme/next, which has a #9 too, and takes the name web once web gives it up. */
const NEXT = 34

/** An unread notification about a page of acme/web, as Forgejo lists it. */
const notification = (id: number, type: "Issue" | "Pull", htmlUrl: string) => ({
  id,
  repository: { id: WEB, name: "web", owner: "acme", full_name: "acme/web" },
  subject: { title: `Notification ${id}`, type, html_url: htmlUrl },
  unread: true,
  pinned: false,
  updated_at: "2026-11-06T17:00:00Z",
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
            boardIssue("web", 9),
            boardIssue("web", 10, { body: "Waits for #9 and #11" }),
            boardIssue("web", 11),
          ],
        }),
        boardRepo("next", { id: NEXT, issues: [boardIssue("next", 9, { id: 3009 })] }),
      ]),
    ],
    notifications: [
      // A query and a fragment that hold another issue's path.
      notification(1, "Issue", `${FORGEJO}/acme/web/issues/10?next=/issues/9#/pulls/9`),
      notification(2, "Pull", `${FORGEJO}/acme/web/pulls/9/files`),
      notification(3, "Pull", `${FORGEJO}/acme/web/pulls/10/files`),
      notification(4, "Issue", `${FORGEJO}/acme/web/issues/9`),
    ],
  })
  const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
  const cookie = await signIn(call, forgejo)
  const { queryClient } = orgClient(call, cookie)
  /** A panel's read of `issue`'s description and comments, read into the cache. */
  const panelDetail = (issue: Pick<PanelIssue, "owner" | "repo" | "repoId" | "number">) =>
    queryClient.fetchQuery({
      ...panelQuery(queryClient, "issue-detail", issue, async () => {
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
      }),
      staleTime: 0,
    })
  const readDashboard = async () => {
    const response = await call("/api/dashboard", { headers: { cookie } })
    expect(response.status).toBe(200)
    return Schema.decodeUnknownSync(Dashboard)(await response.json())
  }
  /**
   * web is renamed frontend, next takes the name web, and a panel of web#9 reads the issue, which
   * the server answers another repository has the name. Then next gives the name back, frontend
   * takes it again, and a panel of web#10 reads the issue: the name is web's again, but web#9's own
   * read still answered otherwise.
   */
  const nameGivenBack = async () => {
    forgejo.renameRepo("acme", "web", "frontend")
    forgejo.renameRepo("acme", "next", "web")
    expect(
      isReplaced(await panelDetail({ owner: "acme", repo: "web", repoId: WEB, number: 9 })),
    ).toBe(true)
    forgejo.renameRepo("acme", "web", "next")
    forgejo.renameRepo("acme", "frontend", "web")
    const ten = await panelDetail({ owner: "acme", repo: "web", repoId: WEB, number: 10 })
    if (isReplaced(ten)) throw new Error("web#10's read answered Replaced")
    const dashboard = await readDashboard()
    if (dashboard.notifications._tag !== "Loaded") throw new Error("no notifications")
    /** The address a notification's row links, as the dashboard decides it. */
    const rowLink = (id: number) => {
      const listed = dashboard.notifications._tag === "Loaded" ? dashboard.notifications.items : []
      const about = listed.find((each) => each.id === id)
      if (about === undefined) throw new Error(`no notification ${id}`)
      const taken = nameTaken((repo) => listedRepoIds(dashboard, repo))
      return { about, url: forgejoUrl(queryClient, notificationPage(about), taken) }
    }
    return { dashboard, ten, rowLink }
  }
  return { queryClient, nameGivenBack }
}

describe("a notification about a page under an issue whose own read answered that another repository had its name", () => {
  it("links nothing to Forgejo once the name is the repository's again, as the issue's own page", async () => {
    const { nameGivenBack } = await setUp()
    const { rowLink } = await nameGivenBack()

    // web#9's own read answered otherwise, so neither its page nor its pull request's files link.
    const files = rowLink(2)
    expect(files.about.url).toBe(`${FORGEJO}/acme/web/pulls/9/files`)
    expect(notificationRef(files.about)).toBeNull()
    expect(files.url).toBeNull()
    expect(rowLink(4).url).toBeNull()
    // web#10's read answered the issue, so the files of its number link.
    expect(rowLink(3).url).toBe(`${FORGEJO}/acme/web/pulls/10/files`)
  })
})

describe("the preview of a notification whose address's query and fragment hold another issue's path", () => {
  it("decides its text's links by the Forgejo the address's path names", async () => {
    const { queryClient, nameGivenBack } = await setUp()
    const { dashboard, ten } = await nameGivenBack()

    const preview = findPreview(dashboard, "acme/web#10", WEB)
    if (preview === undefined) throw new Error("no preview of web#10")
    expect(preview.issue.url).toBe(`${FORGEJO}/acme/web/issues/10?next=/issues/9#/pulls/9`)
    expect(links(ten.bodyHtml)).toEqual([
      `${FORGEJO}/acme/web/issues/9`,
      `${FORGEJO}/acme/web/issues/11`,
    ])
    // #10's description links #11, as everywhere on the page, and shows its #9 as text.
    const unlinked = unlinkedIn((page) => forgejoUrl(queryClient, page), preview.issue, {
      repo: "acme/web",
      repoId: WEB,
    })
    expect(links(ten.bodyHtml).filter((href) => !unlinked(href))).toEqual([
      `${FORGEJO}/acme/web/issues/11`,
    ])
  })
})
