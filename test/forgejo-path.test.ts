import { Schema } from "effect"
import { beforeEach, describe, expect, it } from "vitest"
import {
  findPreview,
  notificationPage,
  notificationRef,
  notificationState,
  withNotificationNow,
} from "../src/client/dashboard-preview.ts"
import { linkedRepoPage } from "../src/client/issue/panel-issue.ts"
import { forgejoUrl } from "../src/client/issue/preview.ts"
import { CardDetail, Dashboard } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo, FORGEJO_URL } from "./fake-forgejo.ts"
import { acme, assignedIssue, boardIssue, boardRepo } from "./fixtures.ts"
import { signIn, tabulo } from "./harness.ts"
import { orgClient } from "./org-client.ts"
import { clearPlanTables } from "./plan-session.ts"

// The dashboard and an issue's text on a Forgejo served under /acme/web/issues/42: every address
// of acme/web's pages starts with what #42's own address is on a Forgejo served at the root.

beforeEach(clearPlanTables)

const WEB_PATH = "/acme/web/issues/42"

/** Forgejo's own address. */
const FORGEJO = `${FORGEJO_URL}${WEB_PATH}`

/** The Forgejo id of acme/web. */
const WEB = 12

const repository = { id: WEB, name: "web", owner: "acme", full_name: "acme/web" }

/** acme/web's issue `number` as Forgejo's search lists it. */
const searchIssue = (number: number) => ({
  ...assignedIssue,
  id: 1000 + number,
  number,
  title: `Issue ${number}`,
  html_url: `${FORGEJO}/acme/web/issues/${number}`,
  repository,
})

/** The links of `html`, in order. */
const links = (html: string) =>
  [...html.matchAll(/href="([^"]+)"/g)].flatMap(([, href]) => (href === undefined ? [] : [href]))

const setUp = async () => {
  const forgejo = createFakeForgejo({
    webPath: WEB_PATH,
    orgs: [
      acme([
        boardRepo("web", {
          id: WEB,
          issues: [
            boardIssue("web", 8),
            boardIssue("web", 9, { body: "Waits for #8" }),
            boardIssue("web", 42),
          ],
        }),
      ]),
    ],
    issues: {
      assigned: [searchIssue(42)],
      // #9 has a row of its own, so its preview does not depend on the notification's.
      mentioned: [searchIssue(9)],
    },
    notifications: [
      {
        id: 1,
        repository,
        subject: { title: "Issue 9", type: "Issue", html_url: `${FORGEJO}/acme/web/issues/9` },
        unread: true,
        pinned: false,
        updated_at: "2026-11-06T17:00:00Z",
      },
    ],
  })
  expect(forgejo.url).toBe(FORGEJO)
  const call = tabulo(forgejo.fetch, {
    clock: createFakeClock().clock,
    vars: { FORGEJO_URL: forgejo.url },
  })
  const cookie = await signIn(call, forgejo)
  const { queryClient } = orgClient(call, cookie)
  const response = await call("/api/dashboard", { headers: { cookie } })
  expect(response.status).toBe(200)
  const dashboard = Schema.decodeUnknownSync(Dashboard)(await response.json())
  if (dashboard.notifications._tag !== "Loaded") throw new Error("no notifications")
  const [about] = dashboard.notifications.items
  if (about === undefined) throw new Error("no notification about #9")
  /** A panel's read of acme/web's issue `number`, its description and comments. */
  const readDetail = async (number: number) => {
    const query = new URLSearchParams({
      org: "acme",
      repo: "web",
      repoId: String(WEB),
      number: String(number),
    })
    const detail = await call(`/api/board/issue?${query}`, { headers: { cookie } })
    expect(detail.status).toBe(200)
    return Schema.decodeUnknownSync(CardDetail)(await detail.json())
  }
  return { queryClient, dashboard, about, readDetail }
}

describe("a notification about acme/web#9 on a Forgejo served under acme/web#42's path", () => {
  it("opens #9's preview, which offers Mark read for it", async () => {
    const { dashboard, about } = await setUp()

    expect(notificationRef(about)).toBe("acme/web#9")
    const preview = findPreview(dashboard, "acme/web#9", WEB)
    expect(preview?.issue).toMatchObject({ repoId: WEB, number: 9, url: about.url })
    expect(preview?.notification).toBe(about)
    expect(notificationState(preview?.notification ?? null, null)).toBe("unread")
  })

  it("is not offered for Mark read on #42's preview", async () => {
    const { dashboard } = await setUp()

    const preview = findPreview(dashboard, "acme/web#42", WEB)
    if (preview === undefined) throw new Error("no preview of #42")
    expect(preview.issue.number).toBe(42)
    expect(preview.notification).toBeNull()
    expect(withNotificationNow(dashboard, preview).notification).toBeNull()
    expect(notificationState(preview.notification, null)).toBeNull()
  })

  it("links its row to #9's page", async () => {
    const { queryClient, about } = await setUp()

    const page = notificationPage(about)
    expect(page).toEqual({
      owner: "acme",
      repo: "web",
      repoId: WEB,
      number: 9,
      url: `${FORGEJO}/acme/web/issues/9`,
    })
    expect(forgejoUrl(queryClient, page)).toBe(`${FORGEJO}/acme/web/issues/9`)
  })
})

describe("the text of acme/web#9 on a Forgejo served under acme/web#42's path", () => {
  it("decides each link by the issue it opens past Forgejo's own path", async () => {
    const { dashboard, readDetail } = await setUp()
    const preview = findPreview(dashboard, "acme/web#9", WEB)
    if (preview === undefined) throw new Error("no preview of #9")

    const detail = await readDetail(9)

    expect(links(detail.bodyHtml)).toEqual([`${FORGEJO}/acme/web/issues/8`])
    expect(
      links(detail.bodyHtml).map((href) => linkedRepoPage(href, "acme/web", preview.issue)),
    ).toEqual([{ number: 8 }])
    // Forgejo's own page names no repository, and a page outside Forgejo's path is elsewhere.
    expect(linkedRepoPage(FORGEJO, "acme/web", preview.issue)).toBeNull()
    expect(linkedRepoPage(`${FORGEJO_URL}/acme/web/issues/8`, "acme/web", preview.issue)).toBeNull()
  })
})
