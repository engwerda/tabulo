import { Schema } from "effect"
import { beforeEach, describe, expect, it } from "vitest"
import { RequestFailed } from "../src/client/api.ts"
import { findPreview, notificationPage, notificationRef } from "../src/client/dashboard-preview.ts"
import type { PanelIssue } from "../src/client/issue/panel-issue.ts"
import { forgejoUrl, unlinkedIn } from "../src/client/issue/preview.ts"
import { CardDetail } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo } from "./fixtures.ts"
import { signIn, tabulo } from "./harness.ts"
import { orgClient } from "./org-client.ts"
import { panelReadOf } from "./panel-reads.ts"
import { clearPlanTables } from "./plan-session.ts"

// What the dashboard links to Forgejo from a notification, and from the text of the issue a
// notification's preview shows, once a panel's read of one issue answered that another repository
// had its repository's name, and once a read of another issue since says the name is the
// repository's again.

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
  const { queryClient, dashboard: dashboardRead } = orgClient(call, cookie)
  /** A panel's read of `issue`'s description and comments, read into the cache. */
  const panelDetail = (issue: Pick<PanelIssue, "owner" | "repo" | "repoId" | "number">) =>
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
  /** The dashboard, read into the cache as the page reads it. */
  const readDashboard = async () => {
    const dashboard = await dashboardRead.read()
    if (dashboard.notifications._tag !== "Loaded") throw new Error("no notifications")
    /** The address the row of the notification `id` links, as the dashboard decides it. */
    const rowLink = (id: number) => {
      const listed = dashboard.notifications._tag === "Loaded" ? dashboard.notifications.items : []
      const about = listed.find((each) => each.id === id)
      if (about === undefined) throw new Error(`no notification ${id}`)
      return { about, url: forgejoUrl(queryClient, notificationPage(about)) }
    }
    return { dashboard, rowLink }
  }
  /**
   * web is renamed frontend, next takes the name web, and a panel of web#9 reads the issue, which
   * the server answers another repository has the name.
   */
  const takeName = async () => {
    forgejo.renameRepo("acme", "web", "frontend")
    forgejo.renameRepo("acme", "next", "web")
    await expect(
      panelDetail({ owner: "acme", repo: "web", repoId: WEB, number: 9 }),
    ).rejects.toMatchObject({ status: 409, code: "issue_replaced" })
  }
  /**
   * next gives the name back, frontend takes it again, and a panel of web#10 reads the issue: the
   * name is web's again, for every issue of it, web#9 among them, whose read the server refused
   * only for the name.
   */
  const giveNameBack = async () => {
    forgejo.renameRepo("acme", "web", "next")
    forgejo.renameRepo("acme", "frontend", "web")
    await panelDetail({ owner: "acme", repo: "web", repoId: WEB, number: 10 })
  }
  return { queryClient, panelDetail, readDashboard, takeName, giveNameBack }
}

describe("a notification about a page under an issue whose own read answered that another repository had its name", () => {
  it("links nothing to Forgejo while the refusal stands, as every page of the repository by the name, and links again once the name is the repository's again", async () => {
    const { readDashboard, takeName, giveNameBack } = await setUp()
    const { rowLink } = await readDashboard()
    await takeName()

    const files = rowLink(2)
    expect(files.about.url).toBe(`${FORGEJO}/acme/web/pulls/9/files`)
    expect(notificationRef(files.about)).toBeNull()
    expect([1, 2, 3, 4].map((id) => rowLink(id).url)).toEqual([null, null, null, null])

    await giveNameBack()

    expect(rowLink(2).url).toBe(`${FORGEJO}/acme/web/pulls/9/files`)
    expect(rowLink(3).url).toBe(`${FORGEJO}/acme/web/pulls/10/files`)
    expect(rowLink(4).url).toBe(`${FORGEJO}/acme/web/issues/9`)
  })
})

describe("the preview of a notification whose address's query and fragment hold another issue's path", () => {
  it("decides its text's links by the Forgejo the address's path names", async () => {
    const { queryClient, panelDetail, readDashboard, takeName, giveNameBack } = await setUp()
    const { dashboard } = await readDashboard()
    const ten = await panelDetail({ owner: "acme", repo: "web", repoId: WEB, number: 10 })

    const preview = findPreview(dashboard, "acme/web#10", WEB)
    if (preview === undefined) throw new Error("no preview of web#10")
    expect(preview.issue.url).toBe(`${FORGEJO}/acme/web/issues/10?next=/issues/9#/pulls/9`)
    expect(links(ten.bodyHtml)).toEqual([
      `${FORGEJO}/acme/web/issues/9`,
      `${FORGEJO}/acme/web/issues/11`,
    ])
    const unlinked = unlinkedIn((page) => forgejoUrl(queryClient, page), preview.issue, {
      repo: "acme/web",
      repoId: WEB,
    })
    // Both links are into web by the name, on the Forgejo the address's path is on: they show as
    // text while another repository has the name, as everywhere on the page.
    await takeName()
    expect(links(ten.bodyHtml).filter((href) => !unlinked(href))).toEqual([])

    await giveNameBack()

    expect(links(ten.bodyHtml).filter((href) => !unlinked(href))).toEqual([
      `${FORGEJO}/acme/web/issues/9`,
      `${FORGEJO}/acme/web/issues/11`,
    ])
  })
})
