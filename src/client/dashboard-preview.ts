import type { Dashboard, DashboardItem, NotificationItem } from "../shared/api.ts"
import { type PanelIssue, panelIssue } from "./issue/panel-issue.ts"

/** The dashboard's item sections in page order. */
export const ITEM_SECTIONS = ["reviewRequests", "assigned", "mentioned", "created"] as const
export type ItemSection = (typeof ITEM_SECTIONS)[number]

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

/**
 * A notification names no number, but an issue's or pull request's address ends in one: the last
 * segments of its path, whatever path Forgejo is served under.
 */
export const numberIn = (url: string) => {
  const path = URL.canParse(url) ? new URL(url).pathname : ""
  const match = /\/(?:issues|pulls)\/(\d+)\/?$/.exec(path)
  return match?.[1] === undefined ? null : Number(match[1])
}

/** The notification subjects a preview can show: Forgejo's issues and pull requests. */
const PREVIEWABLE: Partial<Record<string, PanelIssue["kind"]>> = { Issue: "issue", Pull: "pull" }

type NotificationTarget = {
  readonly notification: NotificationItem
  readonly ref: string
  readonly kind: PanelIssue["kind"]
  readonly number: number
}

const notificationTarget = (notification: NotificationItem): NotificationTarget | null => {
  const kind = PREVIEWABLE[notification.subjectType]
  const number = numberIn(notification.url)
  if (kind === undefined || number === null) return null
  return { notification, ref: `${notification.repo}#${number}`, kind, number }
}

/**
 * The issue or pull request a notification is about, or null for a commit, a repository, or an
 * address without a number.
 */
export const notificationRef = (notification: NotificationItem) =>
  notificationTarget(notification)?.ref ?? null

const loadedItems = (data: Dashboard) =>
  ITEM_SECTIONS.flatMap((key) => {
    const section = data[key]
    return section._tag === "Loaded" ? section.items : []
  })

const notificationTargets = (data: Dashboard) =>
  (data.notifications._tag === "Loaded" ? data.notifications.items : []).flatMap(
    (notification) => notificationTarget(notification) ?? [],
  )

/** The repository ids of the items and notifications the dashboard lists under `ref`. */
export const listedRepoIds = (data: Dashboard, ref: string) => {
  const wanted = ref.toLowerCase()
  return [
    ...loadedItems(data)
      .filter((item) => itemRef(item).toLowerCase() === wanted)
      .map((item) => item.repoId),
    ...notificationTargets(data)
      .filter((target) => target.ref.toLowerCase() === wanted)
      .map((target) => target.notification.repoId),
  ]
}

/**
 * The preview of `ref` from the loaded sections, matching without regard to case as Forgejo's
 * names do; undefined when no loaded section lists it. Sections read apart may list issues of two
 * repositories under one name, after another repository took the name, and one issue under two
 * names, after its repository was renamed. So a preview opened from a row of the repository
 * `repoId` shows that one, under the name a section lists it by now when none lists it under
 * `ref`'s, and its item and notification are those of the same repository id and number, whatever
 * name each section lists it under.
 */
export const findPreview = (data: Dashboard, ref: string, repoId?: number): Preview | undefined => {
  const wanted = ref.toLowerCase()
  const ofRepo = (candidate: number) => repoId === undefined || candidate === repoId
  const items = loadedItems(data)
  const targets = notificationTargets(data)
  const fromItem = (item: DashboardItem): Preview => {
    const about = targets.find(
      ({ notification, number }) => notification.repoId === item.repoId && number === item.number,
    )
    return {
      ref: itemRef(item),
      issue: panelIssue(item.repo, item.repoId, item.number, {
        kind: item.kind,
        title: item.title,
        url: item.url,
        closed: item.state === "closed",
      }),
      item,
      notification: about?.notification ?? null,
    }
  }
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
  const item = items.find(
    (candidate) => itemRef(candidate).toLowerCase() === wanted && ofRepo(candidate.repoId),
  )
  if (item !== undefined) return fromItem(item)
  const about = targets.find(
    (target) => target.ref.toLowerCase() === wanted && ofRepo(target.notification.repoId),
  )
  if (about !== undefined) return fromNotification(about)
  // The issue the row opened under another name, as once its repository was renamed since.
  if (repoId === undefined) return undefined
  const number = Number(wanted.slice(wanted.lastIndexOf("#") + 1))
  const renamed = items.find(
    (candidate) => candidate.repoId === repoId && candidate.number === number,
  )
  if (renamed !== undefined) return fromItem(renamed)
  const renamedAbout = targets.find(
    (target) => target.notification.repoId === repoId && target.number === number,
  )
  return renamedAbout === undefined ? undefined : fromNotification(renamedAbout)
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
