import { Effect } from "effect"
import type {
  Dashboard,
  DashboardItem,
  IssuePage,
  NotificationItem,
  Section,
} from "../shared/api.ts"
import { forgejoAddress, forgejoBase } from "../shared/forgejo-address.ts"
import {
  describeForgejoError,
  FORGEJO_READ_ERRORS,
  type ForgejoError,
  type ForgejoUnauthorized,
} from "./errors.ts"
import { type AccessToken, ForgejoClient, type IssueSearch, type Page } from "./forgejo/client.ts"
import { type ForgejoIssue, type ForgejoNotification, labelHexColor } from "./forgejo/schemas.ts"

const SECTION_LIMIT = 30
const FORGEJO_CONCURRENCY = 3

export const toDashboardItem = (issue: ForgejoIssue): DashboardItem => ({
  kind: issue.pull_request == null ? "issue" : "pull",
  repo: issue.repository.full_name,
  repoId: issue.repository.id,
  number: issue.number,
  title: issue.title,
  url: issue.html_url,
  state: issue.state,
  labels: issue.labels.map(({ id, name, color }) => ({ id, name, color: labelHexColor(color) })),
  author: issue.user.login,
  updatedAt: issue.updated_at,
  comments: issue.comments,
})

/**
 * The page of an issue or pull request that a notification's address opens (`forgejoAddress`),
 * past Forgejo's own address, which the address of the notification's repository tells
 * (`forgejoBase`); null for another page, as a commit's or the repository's.
 */
const notifiedPage = ({ subject, repository }: ForgejoNotification): IssuePage | null => {
  const base = forgejoBase(repository.html_url, repository.full_name.split("/"))
  if (base === null || !URL.canParse(subject.html_url)) return null
  const opened = forgejoAddress(new URL(subject.html_url), base)
  return opened?.repo === repository.full_name.toLowerCase() ? opened.issue : null
}

export const toNotificationItem = (notification: ForgejoNotification): NotificationItem => ({
  id: notification.id,
  title: notification.subject.title,
  subjectType: notification.subject.type,
  repo: notification.repository.full_name,
  repoId: notification.repository.id,
  url: notification.subject.html_url,
  issue: notifiedPage(notification),
  updatedAt: notification.updated_at,
})

/** A failed read becomes a `Failed` section; only an auth failure escapes. */
const section = <A, B>(
  name: string,
  read: Effect.Effect<Page<A>, ForgejoError>,
  toItem: (item: A) => B,
): Effect.Effect<Section<B>, ForgejoUnauthorized> =>
  read.pipe(
    Effect.map(
      ({ items, total }): Section<B> => ({
        _tag: "Loaded",
        items: items.map(toItem),
        total,
      }),
    ),
    Effect.catchTag(FORGEJO_READ_ERRORS, (error) =>
      Effect.sync((): Section<B> => {
        console.warn(`Dashboard section ${name} failed`, error)
        return { _tag: "Failed", message: describeForgejoError(error) }
      }),
    ),
  )

/** Reads every dashboard section as the user who owns `token`. */
export const loadDashboardSections = (
  token: AccessToken,
): Effect.Effect<Omit<Dashboard, "user">, ForgejoUnauthorized, ForgejoClient> =>
  Effect.gen(function* () {
    const forgejo = yield* ForgejoClient
    const search = (name: IssueSearch) =>
      section(name, forgejo.searchIssues(token, name, SECTION_LIMIT), toDashboardItem)
    return yield* Effect.all(
      {
        reviewRequests: search("review_requested"),
        assigned: search("assigned"),
        mentioned: search("mentioned"),
        created: search("created"),
        notifications: section(
          "notifications",
          forgejo.unreadNotifications(token, SECTION_LIMIT),
          toNotificationItem,
        ),
      },
      { concurrency: FORGEJO_CONCURRENCY },
    )
  })
