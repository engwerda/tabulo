import type { Dashboard, DashboardItem, NotificationItem } from "../shared/api.ts"
import { type PanelIssue, panelIssue } from "./issue/panel-issue.ts"
import { type ForgejoPage, forgejoPage } from "./issue/preview.ts"
import { indexedRepoIds } from "./issue/repo-ids.ts"

/** The dashboard's sections in page order: what waits on the user first. */
export const SECTION_ORDER = [
  "reviewRequests",
  "assigned",
  "notifications",
  "mentioned",
  "created",
] as const
export type SectionKey = (typeof SECTION_ORDER)[number]
export type ItemSection = Exclude<SectionKey, "notifications">

/** The dashboard's item sections in page order. */
export const ITEM_SECTIONS = SECTION_ORDER.filter(
  (key): key is ItemSection => key !== "notifications",
)

/**
 * What the dashboard's preview shows: the issue, the dashboard item that lists it, and the user's
 * unread notification about it.
 */
export type Preview = {
  /** `owner/repo#number`, as the rows and the address write it. */
  readonly ref: string
  readonly issue: PanelIssue
  /**
   * The item from the first item section that lists it, for its labels, author, and update time;
   * null for an issue that only a notification names.
   */
  readonly item: DashboardItem | null
  /** The unread notification about this issue, if the notifications section lists one. */
  readonly notification: NotificationItem | null
}

/** `owner/repo#number` of a dashboard item. */
export const itemRef = (item: DashboardItem) => `${item.repo}#${item.number}`

/**
 * For each item, the first section in page order that lists it: the one that shows it in full.
 * Sections read apart may list issues of two repositories under one name, after another repository
 * took the name, so an item is the same as another only by its repository's id and number.
 */
export const homeSections = (data: Dashboard) => {
  const identity = (item: DashboardItem) => `${item.repoId}#${item.number}`
  const homes = new Map<string, ItemSection>()
  for (const key of ITEM_SECTIONS) {
    const section = data[key]
    if (section._tag !== "Loaded") continue
    for (const item of section.items) {
      if (!homes.has(identity(item))) homes.set(identity(item), key)
    }
  }
  return (item: DashboardItem): ItemSection | undefined => homes.get(identity(item))
}

/** The notification subjects a preview can show: Forgejo's issues and pull requests. */
const PREVIEWABLE: Partial<Record<string, PanelIssue["kind"]>> = { Issue: "issue", Pull: "pull" }

type NotificationTarget = {
  readonly notification: NotificationItem
  readonly ref: string
  readonly kind: PanelIssue["kind"]
  readonly number: number
}

/**
 * A notification names no number, but the address of the issue or pull request it is about does
 * (`NotificationItem.issue`). The preview shows that issue's or pull request's own page, its
 * description and conversation, so a notification whose address opens a page under it, as a pull
 * request's files or diff, opens Forgejo, which shows that page.
 */
const notificationTarget = (notification: NotificationItem): NotificationTarget | null => {
  const kind = PREVIEWABLE[notification.subjectType]
  const { issue } = notification
  if (kind === undefined || issue?.own !== true) return null
  return { notification, ref: `${notification.repo}#${issue.number}`, kind, number: issue.number }
}

/**
 * The issue or pull request a notification is about, or null for a commit, a repository, an
 * address without a number, or one of a page under the issue's (`notificationTarget`).
 */
export const notificationRef = (notification: NotificationItem) =>
  notificationTarget(notification)?.ref ?? null

/**
 * The Forgejo page a notification's row links (`forgejoUrl`), by its repository's name: of the
 * issue or pull request whose page, or a page under it, its address opens
 * (`NotificationItem.issue`), as a pull request's files, whether or not it opens a preview. A link
 * to any of them is decided by the number: by the repository's name, each opens that issue's or
 * pull request's pages of whichever repository has the name.
 */
export const notificationPage = (notification: NotificationItem): ForgejoPage =>
  forgejoPage(notification.repo, {
    repoId: notification.repoId,
    number: notification.issue?.number ?? null,
    url: notification.url,
  })

const loadedItems = (data: Dashboard) =>
  ITEM_SECTIONS.flatMap((key) => {
    const section = data[key]
    return section._tag === "Loaded" ? section.items : []
  })

const loadedNotifications = (data: Dashboard) =>
  data.notifications._tag === "Loaded" ? data.notifications.items : []

const notificationTargets = (data: Dashboard) =>
  loadedNotifications(data).flatMap((notification) => notificationTarget(notification) ?? [])

/**
 * Whether `notification` is about the issue or pull request `number` of the repository `repoId`:
 * its address opens that one's page or a page under it, as a pull request's files, whether or not
 * the notification opens a preview itself (`notificationTarget`), so a preview of the issue offers
 * Mark read for it.
 */
const isAbout = (notification: NotificationItem, repoId: number, number: number) =>
  PREVIEWABLE[notification.subjectType] !== undefined &&
  notification.repoId === repoId &&
  notification.issue?.number === number

/** The notification the loaded section lists about issue `number` of repository `repoId`, or null. */
const notificationAbout = (data: Dashboard, repoId: number, number: number) =>
  loadedNotifications(data).find((notification) => isAbout(notification, repoId, number)) ?? null

/**
 * `preview` with the notification `data` lists about its issue now (`isAbout`). A preview the page
 * still shows after a refresh no longer lists its issue (`holdPreview`) then offers Mark read for a
 * notification that came since, as a pull request's files, and none for one gone.
 */
export const withNotificationNow = (data: Dashboard, preview: Preview): Preview => {
  const notification = notificationAbout(data, preview.issue.repoId, preview.issue.number)
  return notification === preview.notification ? preview : { ...preview, notification }
}

/**
 * The ids of the repositories the dashboard lists items and notifications of under `repo`, an
 * `owner/name`, whatever the case (`indexedRepoIds`).
 */
export const listedRepoIds = indexedRepoIds((data: Dashboard) => [
  ...loadedItems(data),
  ...(data.notifications._tag === "Loaded" ? data.notifications.items : []),
])

/**
 * The preview of `ref` from the loaded sections, matching without regard to case as Forgejo's
 * names do; undefined when no loaded section lists it. Sections read apart may list issues of two
 * repositories under one name, after another repository took the name, and one issue under two
 * names, after its repository was renamed. So a preview opened from a row of the repository
 * `repoId` shows that one, under the name a section lists it by now when none lists it under
 * `ref`'s, and one opened without a row shows the first the page lists, in page order; its item
 * and notification are those of the same repository id and number, whatever name each section
 * lists it under.
 */
export const findPreview = (data: Dashboard, ref: string, repoId?: number): Preview | undefined => {
  const wanted = ref.toLowerCase()
  const ofRepo = (candidate: number) => repoId === undefined || candidate === repoId
  const items = loadedItems(data)
  const targets = notificationTargets(data)
  const fromItem = (item: DashboardItem): Preview => ({
    ref: itemRef(item),
    issue: panelIssue(item.repo, item.repoId, item.number, {
      kind: item.kind,
      title: item.title,
      url: item.url,
      closed: item.state === "closed",
    }),
    item,
    notification: notificationAbout(data, item.repoId, item.number),
  })
  const fromNotification = ({ notification, number, kind, ref }: NotificationTarget): Preview => ({
    ref,
    issue: panelIssue(notification.repo, notification.repoId, number, {
      kind,
      title: notification.title,
      url: notification.url,
      closed: false,
    }),
    item:
      items.find(
        (candidate) => candidate.repoId === notification.repoId && candidate.number === number,
      ) ?? null,
    notification,
  })
  // The first row in page order of the issue `listed` matches by its repository's id, name, and
  // number.
  const firstListed = (listed: (repoId: number, ref: string, number: number) => boolean) => {
    for (const key of SECTION_ORDER) {
      if (key === "notifications") {
        const about = targets.find((target) =>
          listed(target.notification.repoId, target.ref, target.number),
        )
        if (about !== undefined) return fromNotification(about)
        continue
      }
      const section = data[key]
      const item =
        section._tag === "Loaded"
          ? section.items.find((candidate) =>
              listed(candidate.repoId, itemRef(candidate), candidate.number),
            )
          : undefined
      if (item !== undefined) return fromItem(item)
    }
    return undefined
  }
  const named = firstListed(
    (candidate, candidateRef) => candidateRef.toLowerCase() === wanted && ofRepo(candidate),
  )
  if (named !== undefined || repoId === undefined) return named
  // The issue the row opened under another name, as once its repository was renamed since.
  const number = Number(wanted.slice(wanted.lastIndexOf("#") + 1))
  return firstListed(
    (candidate, _, candidateNumber) => candidate === repoId && candidateNumber === number,
  )
}

/**
 * What the preview says about its notification: `unread` while the dashboard lists an update the
 * viewer has not marked read here, `marked` once they have, and null without a notification. A
 * later update of the same thread is unread again.
 */
export const notificationState = (
  listed: NotificationItem | null,
  marked: NotificationItem | null,
): "unread" | "marked" | null => {
  if (listed !== null && (listed.id !== marked?.id || listed.updatedAt !== marked.updatedAt)) {
    return "unread"
  }
  return marked === null ? null : "marked"
}

/** The dashboard without the notification `id`, as Forgejo lists it once it is read. */
export const withoutNotification = (data: Dashboard, id: number): Dashboard => {
  const section = data.notifications
  if (section._tag !== "Loaded") return data
  const items = section.items.filter((notification) => notification.id !== id)
  if (items.length === section.items.length) return data
  return { ...data, notifications: { _tag: "Loaded", items, total: section.total - 1 } }
}
