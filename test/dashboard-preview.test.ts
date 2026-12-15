import { QueryClient } from "@tanstack/react-query"
import { describe, expect, it } from "vitest"
import { heardRead } from "../src/client/api.ts"
import { keepNameOwners } from "../src/client/board/board-sync.ts"
import {
  findPreview,
  homeSections,
  type ItemSection,
  itemRef,
  notificationPage,
  notificationRef,
  notificationState,
  type Preview,
  withNotificationNow,
  withoutNotification,
} from "../src/client/dashboard-preview.ts"
import { panelMountKey } from "../src/client/issue/panel-issue.ts"
import { claimedTaken, type HeldPreview, previewNow } from "../src/client/issue/preview.ts"
import {
  Dashboard,
  type DashboardItem,
  type NotificationItem,
  type Section,
} from "../src/shared/api.ts"
import { toNotificationItem } from "../src/worker/dashboard.ts"
import { testRepoId } from "./fixtures.ts"

const item = (
  repo: string,
  number: number,
  fields: Partial<DashboardItem> = {},
): DashboardItem => ({
  kind: "issue",
  repo,
  repoId: testRepoId(repo),
  number,
  title: `Issue ${number}`,
  url: `https://forgejo.example/${repo}/issues/${number}`,
  state: "open",
  labels: [],
  author: "grace",
  updatedAt: "2026-11-06T10:00:00Z",
  comments: 0,
  ...fields,
})

/**
 * The unread notification Forgejo lists about the page `url` of `repo`, as Tabulo answers it, on
 * the Forgejo whose own address is `forgejo`.
 */
const notification = (
  id: number,
  subjectType: string,
  repo: string,
  url: string,
  { title = `Notification ${id}`, forgejo = "https://forgejo.example" } = {},
): NotificationItem =>
  toNotificationItem({
    id,
    subject: { title, type: subjectType, html_url: url },
    repository: { id: testRepoId(repo), full_name: repo, html_url: `${forgejo}/${repo}` },
    updated_at: "2026-11-07T08:00:00Z",
  })

const loaded = <A>(items: ReadonlyArray<A>): Section<A> => ({
  _tag: "Loaded",
  items,
  total: items.length,
})

const failed = { _tag: "Failed", message: "Forgejo had a problem (HTTP 500)" } as const

const dashboard = (sections: Partial<Omit<Dashboard, "user">> = {}): Dashboard => ({
  user: { id: 7, login: "ada", name: "Ada Lovelace", avatarUrl: "https://forgejo.example/a" },
  reviewRequests: loaded([]),
  assigned: loaded([]),
  mentioned: loaded([]),
  created: loaded([]),
  notifications: loaded([]),
  ...sections,
})

describe("itemRef", () => {
  it("writes an item's reference as owner/repo#number", () => {
    expect(itemRef(item("acme/web", 8))).toBe("acme/web#8")
  })
})

describe("notificationRef", () => {
  it.each([
    ["Issue", "https://forgejo.example/acme/web/issues/12", "acme/web#12"],
    ["Pull", "https://forgejo.example/acme/web/pulls/3#issuecomment-9", "acme/web#3"],
    ["Issue", "https://forgejo.example/acme/web/issues/9?page=41", "acme/web#9"],
  ])(
    "names the issue or pull request of a %s notification, as %s ends",
    (subjectType, url, ref) => {
      expect(notificationRef(notification(1, subjectType, "acme/web", url))).toBe(ref)
    },
  )

  it("names the issue of a notification on a Forgejo under a path that looks like an issue's", () => {
    const forgejo = "https://forgejo.example/issues/41"
    const url = `${forgejo}/acme/web/issues/9#issuecomment-2`

    expect(notificationRef(notification(1, "Issue", "acme/web", url, { forgejo }))).toBe(
      "acme/web#9",
    )
  })

  it.each([
    ["a commit", "Commit", "https://forgejo.example/acme/web/issues/12"],
    ["a repository", "Repository", "https://forgejo.example/acme/web/pulls/3"],
    ["an issue address without a number", "Issue", "https://forgejo.example/acme/web/issues"],
    ["an empty address", "Pull", ""],
  ])("names nothing for %s", (_, subjectType, url) => {
    expect(notificationRef(notification(1, subjectType, "acme/web", url))).toBeNull()
  })

  it.each([
    ["a pull request's files", "Pull", "https://forgejo.example/acme/web/pulls/9/files"],
    ["a pull request's commits", "Pull", "https://forgejo.example/acme/web/pulls/9/commits"],
    ["a pull request's diff", "Pull", "https://forgejo.example/acme/web/pulls/9.diff"],
  ])("names nothing for %s, which the preview does not show", (_, subjectType, url) => {
    expect(notificationRef(notification(1, subjectType, "acme/web", url))).toBeNull()
  })
})

describe("notificationPage", () => {
  it.each([
    ["an issue", "https://forgejo.example/acme/web/issues/9", 9],
    ["an issue's comment", "https://forgejo.example/acme/web/issues/9#issuecomment-2", 9],
    ["a pull request's files", "https://forgejo.example/acme/web/pulls/9/files", 9],
    ["a pull request's diff", "https://forgejo.example/acme/web/pulls/9.diff", 9],
    [
      "an issue, whose query holds another's path",
      "https://forgejo.example/acme/web/issues/9?to=/issues/8",
      9,
    ],
    ["a commit", "https://forgejo.example/acme/web/commit/a1b2c3", null],
    [
      "a commit, whose query holds an issue's path",
      "https://forgejo.example/acme/web/commit/a1?to=/issues/8",
      null,
    ],
    [
      "a commit, whose fragment holds an issue's path",
      "https://forgejo.example/acme/web/commit/a1#/issues/8",
      null,
    ],
    ["the repository", "https://forgejo.example/acme/web", null],
    [
      "a file named like an issue",
      "https://forgejo.example/acme/web/src/branch/main/issues/9",
      null,
    ],
    ["an empty address", "", null],
  ])(
    "links %s by the number of the issue or pull request whose page it opens",
    (_, url, number) => {
      expect(notificationPage(notification(1, "Pull", "acme/web", url))).toEqual({
        owner: "acme",
        repo: "web",
        repoId: testRepoId("acme/web"),
        number,
        url,
      })
    },
  )

  it.each([
    ["an issue", "https://forgejo.example/issues/41", "/acme/web/issues/9"],
    ["a pull request's files", "https://forgejo.example/forgejo", "/acme/web/pulls/9/files"],
  ])("links %s on a Forgejo under a path by its number past that path", (_, forgejo, path) => {
    const url = `${forgejo}${path}`

    expect(notificationPage(notification(1, "Pull", "acme/web", url, { forgejo }))).toEqual({
      owner: "acme",
      repo: "web",
      repoId: testRepoId("acme/web"),
      number: 9,
      url,
    })
  })
})

describe("findPreview", () => {
  it("finds an item in any section, matching the reference without regard to case", () => {
    const found = item("acme/web", 8, { title: "Document the release process" })
    const preview = findPreview(dashboard({ created: loaded([found]) }), "ACME/Web#8")

    expect(preview).toEqual({
      ref: "acme/web#8",
      issue: {
        key: "acme/web#8",
        owner: "acme",
        repo: "web",
        repoId: found.repoId,
        number: 8,
        kind: "issue",
        title: "Document the release process",
        url: "https://forgejo.example/acme/web/issues/8",
        closed: false,
      },
      item: found,
      notification: null,
    })
  })

  it("previews a pull request item as a pull request and a closed item as closed", () => {
    const pull = item("acme/api", 42, {
      kind: "pull",
      state: "closed",
      url: "https://forgejo.example/acme/api/pulls/42",
    })
    const preview = findPreview(dashboard({ mentioned: loaded([pull]) }), "acme/api#42")

    expect(preview?.issue).toMatchObject({ kind: "pull", closed: true, url: pull.url })
  })

  it.each<[ItemSection, ItemSection]>([
    ["reviewRequests", "assigned"],
    ["assigned", "mentioned"],
    ["mentioned", "created"],
  ])("takes the item from %s over %s, as the page orders them", (first, second) => {
    const earlier = item("acme/web", 7, { title: "Earlier", author: "ada" })
    const later = item("acme/web", 7, { title: "Later", author: "grace" })
    const data = dashboard({ [second]: loaded([later]), [first]: loaded([earlier]) })

    expect(findPreview(data, "acme/web#7")?.item).toBe(earlier)
    expect(findPreview(data, "acme/web#7")?.issue.title).toBe("Earlier")
  })

  it("tells an item listed higher apart from another repository's issue under its name", () => {
    // The assigned section was read before another repository took web's name, the mentions after.
    const first = item("acme/web", 9)
    const replacement = item("acme/web", 9, { repoId: testRepoId("acme/web") + 1, title: "New" })
    const mentionedAgain = item("acme/api", 4)
    const data = dashboard({
      assigned: loaded([first, item("acme/api", 4)]),
      mentioned: loaded([replacement, mentionedAgain]),
    })

    const home = homeSections(data)

    expect(home(first)).toBe("assigned")
    expect(home(replacement)).toBe("mentioned")
    expect(home(mentionedAgain)).toBe("assigned")
  })

  it("previews the issue of the row's repository when sections list another under its name", () => {
    // The assigned section was read after another repository took web's name, the notifications
    // before.
    const replacement = item("acme/web", 9, { repoId: testRepoId("acme/web") + 1, title: "New" })
    const first = notification(56, "Issue", "acme/web", "https://forgejo.example/acme/web/issues/9")
    const data = dashboard({ assigned: loaded([replacement]), notifications: loaded([first]) })

    const fromNotification = findPreview(data, "acme/web#9", first.repoId)
    expect(fromNotification?.item).toBeNull()
    expect(fromNotification?.notification).toBe(first)
    expect(fromNotification?.issue.repoId).toBe(first.repoId)
    const fromItem = findPreview(data, "acme/web#9", replacement.repoId)
    expect(fromItem?.item).toBe(replacement)
    expect(fromItem?.notification).toBeNull()
    // A preview no row opened, as from a link, attaches no notification of another repository.
    expect(findPreview(data, "acme/web#9")?.notification).toBeNull()
  })

  it("keeps one panel for an issue across its repository's rename, and mounts a replacement's afresh", () => {
    // A refresh after web was renamed site lists the issue the member opened as site#9.
    const before = item("acme/web", 9)
    const after = { ...item("acme/site", 9), repoId: before.repoId }
    const replacement = item("acme/web", 9, { repoId: before.repoId + 1, title: "New" })
    const opened = findPreview(dashboard({ assigned: loaded([before]) }), "acme/web#9")
    const refreshed = findPreview(
      dashboard({ assigned: loaded([after]) }),
      "acme/web#9",
      before.repoId,
    )
    const taken = findPreview(dashboard({ assigned: loaded([replacement]) }), "acme/web#9")
    if (opened === undefined || refreshed === undefined || taken === undefined) {
      throw new Error("no preview")
    }

    expect(refreshed.issue.key).toBe("acme/site#9")
    expect(panelMountKey(refreshed.issue)).toBe(panelMountKey(opened.issue))
    expect(panelMountKey(taken.issue)).not.toBe(panelMountKey(opened.issue))
  })

  it("previews, from a link, the issue the page lists first under its name, in page order", () => {
    // The notifications were read before another repository took web's name, the mentions after;
    // Unread notifications come before Mentions on the page, and Assigned before both.
    const first = notification(56, "Issue", "acme/web", "https://forgejo.example/acme/web/issues/9")
    const replacement = item("acme/web", 9, { repoId: testRepoId("acme/web") + 1, title: "New" })
    const data = dashboard({ notifications: loaded([first]), mentioned: loaded([replacement]) })

    const fromLink = findPreview(data, "acme/web#9")
    expect(fromLink?.issue.repoId).toBe(first.repoId)
    expect(fromLink?.notification).toBe(first)
    expect(fromLink?.item).toBeNull()
    const assigned = { ...replacement, title: "Assigned" }
    expect(findPreview({ ...data, assigned: loaded([assigned]) }, "acme/web#9")?.issue.repoId).toBe(
      replacement.repoId,
    )
  })

  it("attaches the item and notification of the issue a section lists under its repository's other name", () => {
    // The assigned section was read before web was renamed site, the notifications after.
    const before = item("acme/web", 9)
    const after = {
      ...notification(56, "Issue", "acme/site", "https://forgejo.example/acme/site/issues/9"),
      repoId: before.repoId,
    }
    const data = dashboard({ assigned: loaded([before]), notifications: loaded([after]) })

    const fromItem = findPreview(data, "acme/web#9", before.repoId)
    expect(fromItem?.item).toBe(before)
    expect(fromItem?.notification).toBe(after)
    const fromNotification = findPreview(data, "acme/site#9", before.repoId)
    expect(fromNotification?.issue).toMatchObject({ key: "acme/site#9", repoId: before.repoId })
    expect(fromNotification?.item).toBe(before)
    expect(fromNotification?.notification).toBe(after)
  })

  it("finds the issue the row opened under its repository's new name once a refresh lists it so", () => {
    // The member opened web#9; a refresh after web was renamed site lists it as site#9 only.
    const opened = item("acme/web", 9)
    const renamed = { ...item("acme/site", 9), repoId: opened.repoId }
    const unread = {
      ...notification(57, "Issue", "acme/site", "https://forgejo.example/acme/site/issues/9"),
      repoId: opened.repoId,
    }

    const fromItem = findPreview(
      dashboard({ assigned: loaded([renamed]), notifications: loaded([unread]) }),
      "acme/web#9",
      opened.repoId,
    )
    expect(fromItem?.issue).toMatchObject({ key: "acme/site#9", repoId: opened.repoId })
    expect(fromItem?.item).toBe(renamed)
    expect(fromItem?.notification).toBe(unread)
    const fromNotification = findPreview(
      dashboard({ notifications: loaded([unread]) }),
      "acme/web#9",
      opened.repoId,
    )
    expect(fromNotification?.notification).toBe(unread)
    // Another repository's #9, and a preview no row opened, find nothing under another name.
    expect(
      findPreview(dashboard({ notifications: loaded([unread]) }), "acme/web#9"),
    ).toBeUndefined()
    expect(
      findPreview(dashboard({ notifications: loaded([unread]) }), "acme/web#9", opened.repoId + 1),
    ).toBeUndefined()
  })

  describe("as the page shows it over successive reads", () => {
    /** A session's cache, which every read the dashboard makes names repositories into. */
    const session = () => {
      const queryClient = new QueryClient()
      keepNameOwners(queryClient)
      return queryClient
    }
    /** Reads `data` as the dashboard into `queryClient`'s session, as the page does. */
    const readInto = async (queryClient: QueryClient, data: Dashboard) => {
      queryClient.setQueryData(
        ["dashboard"],
        await heardRead(queryClient, Dashboard, async () => data),
      )
    }
    /**
     * The preview of `ref` the page shows for each read, and whether another repository took its
     * issue's name by the session's claims, which each read fed, as `useIssuePreview` tells them.
     */
    const previewsOver = async (
      ref: string,
      entry: number | undefined,
      reads: ReadonlyArray<Dashboard>,
    ) => {
      const queryClient = session()
      let held: HeldPreview<Preview> | null = null
      const previews = []
      for (const data of reads) {
        await readInto(queryClient, data)
        const now: ReturnType<typeof previewNow<Preview>> = previewNow(
          entry,
          held,
          ref,
          (wanted, repoId) => findPreview(data, wanted, repoId),
        )
        held = now.held
        // The panel shows the notification the read lists about the issue, as `Dashboard` does.
        const shown = now.shown && withNotificationNow(data, now.shown)
        const { issue } = shown ?? {}
        const taken =
          issue !== undefined &&
          claimedTaken(queryClient)(`${issue.owner}/${issue.repo}`, issue.repoId)
        previews.push({ ...now, shown, nameTaken: taken })
      }
      return previews
    }
    const shownOver = async (
      ref: string,
      entry: number | undefined,
      reads: ReadonlyArray<Dashboard>,
    ) =>
      (await previewsOver(ref, entry, reads)).map(
        (now) => now.shown && [now.shown.issue.key, now.shown.issue.repoId],
      )
    const web = item("acme/web", 9)
    const renamed = { ...item("acme/site", 9), repoId: web.repoId }
    const replacement = { ...item("acme/web", 9, { title: "New" }), repoId: web.repoId + 1 }

    it("offers Mark read for a notification that came since a refresh stopped listing the issue", async () => {
      const pull = item("acme/web", 9, { kind: "pull" })
      const files = notification(
        62,
        "Pull",
        "acme/web",
        "https://forgejo.example/acme/web/pulls/9/files",
      )
      const reads = [
        dashboard({ reviewRequests: loaded([pull]) }),
        dashboard({ notifications: loaded([files]) }),
        dashboard(),
      ]

      const shown = (await previewsOver("acme/web#9", pull.repoId, reads)).map((now) => now.shown)

      expect(shown.map((preview) => preview?.item)).toEqual([pull, pull, pull])
      expect(shown.map((preview) => preview?.notification)).toEqual([null, files, null])
      expect(notificationState(shown[1]?.notification ?? null, null)).toBe("unread")
      // The files notification still opens no preview of its own.
      expect(findPreview(reads[1] as Dashboard, "acme/web#9", pull.repoId)).toBeUndefined()
    })

    it("keeps a shared link's issue once its repository is renamed and another takes the name", async () => {
      expect(
        await shownOver("acme/web#9", undefined, [
          dashboard({ assigned: loaded([web]) }),
          dashboard({ assigned: loaded([renamed]) }),
          dashboard({ assigned: loaded([renamed, replacement]) }),
          dashboard({ assigned: loaded([replacement]) }),
        ]),
      ).toEqual([
        ["acme/web#9", web.repoId],
        ["acme/site#9", web.repoId],
        ["acme/site#9", web.repoId],
        ["acme/site#9", web.repoId],
      ])
    })

    it("keeps showing a row's issue under its new name once a read no longer lists it", async () => {
      expect(
        await shownOver("acme/web#9", web.repoId, [
          dashboard({ assigned: loaded([web]) }),
          dashboard({ assigned: loaded([renamed]) }),
          dashboard({ assigned: loaded([]) }),
        ]),
      ).toEqual([
        ["acme/web#9", web.repoId],
        ["acme/site#9", web.repoId],
        ["acme/site#9", web.repoId],
      ])
    })

    it("says another repository took the name of an issue it keeps, whose link opens that one", async () => {
      const previews = await previewsOver("acme/web#9", undefined, [
        dashboard({ assigned: loaded([web]) }),
        dashboard({ assigned: loaded([replacement]) }),
      ])

      expect(
        previews.map((now) => now.shown && [now.shown.issue.key, now.shown.issue.repoId]),
      ).toEqual([
        ["acme/web#9", web.repoId],
        ["acme/web#9", web.repoId],
      ])
      expect(previews.map((now) => now.nameTaken)).toEqual([false, true])
    })

    it("says another repository took the name once the page lists any issue of it under the name", async () => {
      const other = { ...item("acme/web", 10), repoId: replacement.repoId }

      const previews = await previewsOver("acme/web#9", web.repoId, [
        dashboard({ assigned: loaded([web]) }),
        dashboard({ assigned: loaded([other]) }),
      ])

      expect(previews.map((now) => now.shown?.issue.repoId)).toEqual([web.repoId, web.repoId])
      expect(previews.map((now) => now.nameTaken)).toEqual([false, true])
    })

    it("says another repository took the name of a pull request's repository that it lists", async () => {
      // The preview is of web#9; a pull request of api references it, and api's name changed hands.
      const api = item("acme/api", 3, { kind: "pull" })
      const taker = { ...item("acme/api", 4), repoId: api.repoId + 1 }
      const queryClient = session()
      await readInto(queryClient, dashboard({ assigned: loaded([web, taker]) }))
      const taken = claimedTaken(queryClient)

      expect(taken("acme/api", api.repoId)).toBe(true)
      expect(taken("ACME/API", taker.repoId)).toBe(false)
      expect(taken("acme/web", web.repoId)).toBe(false)
      expect(taken("acme/docs", 77)).toBe(false)
    })

    it("says nothing was taken of an issue it keeps under its own name or finds under a new one", async () => {
      expect(
        (
          await previewsOver("acme/web#9", web.repoId, [
            dashboard({ assigned: loaded([web]) }),
            dashboard({ assigned: loaded([]) }),
            dashboard({ assigned: loaded([renamed, replacement]) }),
            dashboard({ assigned: loaded([replacement]) }),
          ])
        ).map((now) => now.nameTaken),
      ).toEqual([false, false, false, false])
    })

    const original = notification(
      7,
      "Issue",
      "acme/web",
      "https://forgejo.example/acme/web/issues/9",
    )
    const replaced = { ...original, id: 8, repoId: replacement.repoId }

    it.each([
      ["a section lists the other and the notifications the issue", [replacement], [original]],
      ["the notifications list the other and a section the issue", [web], [replaced]],
    ])(
      "says another repository took the name of an issue it finds while %s",
      async (_, items, notes) => {
        const [preview] = await previewsOver("acme/web#9", web.repoId, [
          dashboard({ assigned: loaded(items), notifications: loaded(notes) }),
        ])

        expect(preview?.shown?.issue.repoId).toBe(web.repoId)
        expect(preview?.nameTaken).toBe(true)
      },
    )
  })

  it("attaches the unread notification about the same issue", () => {
    const pull = item("acme/api", 42, { kind: "pull" })
    const other = notification(54, "Pull", "acme/api", "https://forgejo.example/acme/api/pulls/41")
    const about = notification(55, "Pull", "Acme/API", "https://forgejo.example/Acme/API/pulls/42")
    const data = dashboard({
      reviewRequests: loaded([pull]),
      notifications: loaded([other, about]),
    })

    const preview = findPreview(data, "acme/api#42")

    expect(preview?.item).toBe(pull)
    expect(preview?.notification).toBe(about)
  })

  it("attaches a notification about a page under the item's, which opens no preview itself", () => {
    const pull = item("acme/web", 9, { kind: "pull" })
    const files = notification(
      59,
      "Pull",
      "acme/web",
      "https://forgejo.example/acme/web/pulls/9/files",
    )
    const commit = notification(
      60,
      "Commit",
      "acme/web",
      "https://forgejo.example/acme/web/pulls/9",
    )
    const elsewhere = notification(
      61,
      "Pull",
      "acme/api",
      "https://forgejo.example/acme/api/pulls/9/files",
    )
    const data = dashboard({
      assigned: loaded([pull]),
      notifications: loaded([commit, elsewhere, files]),
    })

    const preview = findPreview(data, "acme/web#9", pull.repoId)

    expect(preview?.item).toBe(pull)
    expect(preview?.notification).toBe(files)
    expect(notificationState(preview?.notification ?? null, null)).toBe("unread")
    expect(notificationRef(files)).toBeNull()
    expect(findPreview(dashboard({ notifications: loaded([files]) }), "acme/web#9")).toBeUndefined()
  })

  it.each([
    ["Issue", "issue", "https://forgejo.example/acme/web/issues/9"],
    ["Pull", "pull", "https://forgejo.example/acme/web/pulls/9"],
  ] as const)("builds a preview from a %s notification alone", (subjectType, kind, url) => {
    const alone = notification(56, subjectType, "acme/web", url, {
      title: "Translate the sign-in page",
    })

    expect(findPreview(dashboard({ notifications: loaded([alone]) }), "acme/web#9")).toEqual({
      ref: "acme/web#9",
      issue: {
        key: "acme/web#9",
        owner: "acme",
        repo: "web",
        repoId: alone.repoId,
        number: 9,
        kind,
        title: "Translate the sign-in page",
        url,
        closed: false,
      },
      item: null,
      notification: alone,
    })
  })

  it("does not preview a commit or repository notification", () => {
    const data = dashboard({
      notifications: loaded([
        notification(57, "Commit", "acme/web", "https://forgejo.example/acme/web/issues/12"),
        notification(58, "Repository", "acme/web", "https://forgejo.example/acme/web/pulls/13"),
      ]),
    })

    expect(findPreview(data, "acme/web#12")).toBeUndefined()
    expect(findPreview(data, "acme/web#13")).toBeUndefined()
  })

  it("skips sections that failed to load", () => {
    const found = item("acme/web", 8)
    const data = dashboard({
      reviewRequests: failed,
      assigned: loaded([found]),
      mentioned: failed,
      notifications: failed,
    })

    expect(findPreview(data, "acme/web#8")).toMatchObject({ item: found, notification: null })
  })

  it("returns undefined for a reference no section lists", () => {
    const data = dashboard({
      assigned: loaded([item("acme/web", 8)]),
      notifications: loaded([
        notification(55, "Issue", "acme/web", "https://forgejo.example/acme/web/issues/9"),
      ]),
    })

    expect(findPreview(data, "acme/web#10")).toBeUndefined()
    expect(findPreview(data, "acme/api#8")).toBeUndefined()
    expect(findPreview(data, "acme/web")).toBeUndefined()
  })
})

describe("withoutNotification", () => {
  const read = notification(55, "Issue", "acme/web", "https://forgejo.example/acme/web/issues/9")
  const unread = notification(56, "Pull", "acme/api", "https://forgejo.example/acme/api/pulls/4")

  it("drops the notification and counts one fewer", () => {
    const data = dashboard({ notifications: { _tag: "Loaded", items: [read, unread], total: 31 } })

    expect(withoutNotification(data, 55).notifications).toEqual({
      _tag: "Loaded",
      items: [unread],
      total: 30,
    })
  })

  it("leaves the dashboard as it is when the notification is not listed", () => {
    const data = dashboard({ notifications: loaded([unread]) })

    expect(withoutNotification(data, 55)).toBe(data)
    expect(withoutNotification(dashboard({ notifications: failed }), 55).notifications).toBe(failed)
  })
})

describe("notificationState", () => {
  const unread = notification(55, "Issue", "acme/web", "https://forgejo.example/acme/web/issues/9")

  it("is unread while the dashboard lists a notification the viewer has not marked", () => {
    expect(notificationState(unread, null)).toBe("unread")
  })

  it("is marked once the viewer marked it, whether or not the dashboard still lists it", () => {
    expect(notificationState(null, unread)).toBe("marked")
    expect(notificationState(unread, unread)).toBe("marked")
  })

  it("is unread again for a later update of the thread the viewer marked", () => {
    const later = { ...unread, updatedAt: "2026-11-07T12:00:00Z" }

    expect(notificationState(later, unread)).toBe("unread")
  })

  it("is unread for another notification than the one marked", () => {
    const other = notification(56, "Issue", "acme/web", "https://forgejo.example/acme/web/issues/9")

    expect(notificationState(other, unread)).toBe("unread")
  })

  it("is null without a notification", () => {
    expect(notificationState(null, null)).toBeNull()
  })
})
