import { type CardPlan, type IdentityKey, identityKey } from "../../shared/api.ts"
import { failedRequestAs } from "../api.ts"
import type { MoveNotice } from "../board/move-notices.ts"
import { estimatedAgain, type OrgWrite, type PointsWrite } from "../board/writes.ts"
import {
  type EstimateNews,
  type EstimateOutcome,
  newsAsRead,
  pointsLabel,
  type ShownPlan,
} from "./plan-view.ts"

/** The issue an estimate names, by which its news and notice are kept. */
type Estimated = Pick<PointsWrite, "org" | "repoId" | "number">

/** An estimate as its news tells it: its issue and its points. */
type Told = Estimated & Pick<PointsWrite, "points">

const keyOf = (write: Estimated) => identityKey(write.org, write)

/**
 * What the page says once the server saved `write`, an estimate of an issue the member saw New,
 * with `plan`, the plan it answered: that the estimate added the issue to the backlog only when the
 * answer is the plan it gave the issue, new in the backlog at revision 1 (`plan-points.sql`);
 * otherwise someone placed the issue before it, which keeps that place, and the page says only that
 * it was estimated. Nothing of a cleared estimate, which plans nothing, or of an estimate of an
 * issue the member saw planned, which its preview tells.
 */
export const estimateSavedNotice = (
  write: PointsWrite,
  plan: CardPlan | null,
): Omit<MoveNotice, "key"> | undefined => {
  if (!write.fromNew || plan === null || plan.points === null) return undefined
  const issue = { repo: write.repo, number: write.number }
  const points = pointsLabel(plan.points)
  return plan.sprint === null && plan.revision === 1
    ? {
        tone: "success",
        title: { before: "Added ", issue, after: " to the backlog" },
        detail: `Estimated at ${points}.`,
      }
    : {
        tone: "success",
        title: { before: "Estimated ", issue, after: ` at ${points}` },
        detail: "It keeps its place in the plan.",
      }
}

/**
 * Whether `newest`, the newest plan the server answered of `write`'s issue, has its points and was
 * written since `sentOver`, the revision of the newest plan of the issue the server had answered
 * when the estimate was sent, so the estimate was saved, or someone else's of the same points since.
 * A plan from before it, as a read kept from then has, shows nothing; one the page only projected,
 * of a write ahead of it that the server refused, is no plan the server answered.
 */
export const estimatedAsRead = (
  write: PointsWrite,
  sentOver: number | undefined,
  newest: CardPlan | undefined,
) =>
  newest !== undefined &&
  sentOver !== undefined &&
  newest.points === write.points &&
  newest.revision > sentOver

/**
 * The news of the member's estimates, which an issue's preview says to a screen reader
 * (`estimateSaid`), and the notice of each that failed, by the issue's identity (`identityKey`),
 * never its key: an issue that took the name of the estimated one shows neither. An estimate may
 * end after the page that made it is gone, so both outlive it. A saved estimate of the issue closes
 * its notice (`saved`), and so does a read of a plan that shows the points of one that could not be
 * confirmed (`read`), whose news then says it was saved; a notice that leaves the page lets go of
 * what it held (`gone`). A later estimate of the issue on its way decides its points and says how
 * it went, so an earlier one's end tells nothing (`estimatedAgain`). The Plan page and the tests'
 * client both keep their estimates' news so.
 */
export const estimateNotices = <N>(dismiss: (notice: N) => void): EstimateNotices<N> => {
  let news: ReadonlyMap<IdentityKey, EstimateNews> = new Map()
  const sentOver = new WeakMap<PointsWrite, number>()
  const shown = new Map<IdentityKey, N>()
  const listeners = new Set<() => void>()
  const changed = (next: ReadonlyMap<IdentityKey, EstimateNews>) => {
    news = next
    for (const listener of listeners) listener()
  }
  const closeKey = (key: IdentityKey) => {
    const notice = shown.get(key)
    shown.delete(key)
    if (notice !== undefined) dismiss(notice)
  }
  const tell = (write: Told, outcome: EstimateOutcome) =>
    changed(new Map(news).set(keyOf(write), { points: write.points, outcome }))
  return {
    news: () => news,
    listen: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    saving: (write) => tell(write, "saving"),
    sent: (write, revision) => {
      sentOver.set(write, revision)
    },
    saved: (write, pending) => {
      closeKey(keyOf(write))
      if (!estimatedAgain(write, pending)) tell(write, "saved")
    },
    failed: (write, error, pending, newest) => {
      if (estimatedAgain(write, pending)) return undefined
      const outcome = failedRequestAs(error) === "unknown" ? "unknown" : "failed"
      // A read since it ended, as each that lists its issue reads itself again then, may show it
      // saved.
      if (outcome === "unknown" && estimatedAsRead(write, sentOver.get(write), newest)) {
        tell(write, "saved")
        return undefined
      }
      tell(write, outcome)
      return outcome
    },
    shown: (write, notice) => {
      closeKey(keyOf(write))
      shown.set(keyOf(write), notice)
    },
    read: (plan) => {
      const read = newsAsRead(news, plan)
      if (read === news) return
      for (const [key, each] of read) {
        if (each.outcome === "saved" && news.get(key)?.outcome === "unknown") closeKey(key)
      }
      changed(read)
    },
    gone: (write, notice) => {
      if (shown.get(keyOf(write)) === notice) shown.delete(keyOf(write))
    },
    notice: (write) => shown.get(keyOf(write)),
  }
}

/** The news of the member's estimates and the notices of those that failed (`estimateNotices`). */
export type EstimateNotices<N> = {
  /** How the latest estimate of each issue went, by its identity; a new map once it changes. */
  readonly news: () => ReadonlyMap<IdentityKey, EstimateNews>
  /** Calls `listener` once the news changes; answers what stops it. */
  readonly listen: (listener: () => void) => () => void
  /** The member made `write`, the latest estimate of its issue. */
  readonly saving: (write: Told) => void
  /**
   * `write` goes to the server now, once the writes before it ended, and `revision` is the revision
   * of the newest plan of its issue the server answered by then, 0 without one: a later one with
   * its points shows it saved (`estimatedAsRead`).
   */
  readonly sent: (write: PointsWrite, revision: number) => void
  /**
   * The server saved `write` while `pending` are on their way: the issue's notice closes, and its
   * news says so unless a later estimate of it is among them.
   */
  readonly saved: (write: PointsWrite, pending: ReadonlyArray<OrgWrite>) => void
  /**
   * `write` failed with `error` while `pending` are on their way, and `newest` is the newest plan
   * of its issue the server answered once it ended (`keepNewestPlans`): its news says it was not
   * saved (`failed`), or could not be confirmed (`unknown`, `failedRequestAs`), which it answers for
   * its notice, unless `newest` shows it saved since it was `sent` (`estimatedAsRead`), as its news
   * then says; undefined, and nothing said, when a later estimate of the issue is among them.
   */
  readonly failed: (
    write: PointsWrite,
    error: Error,
    pending: ReadonlyArray<OrgWrite>,
    newest: CardPlan | undefined,
  ) => "failed" | "unknown" | undefined
  /** Shows `notice` that `write` failed, in place of the issue's notice before it. */
  readonly shown: (write: Estimated, notice: N) => void
  /**
   * `plan`, a read of a board's plan, came: the news of each issue it shows as it shows it
   * (`newsAsRead`), and the notice of an estimate it confirms closes.
   */
  readonly read: (plan: ShownPlan) => void
  /** `notice` about `write`'s issue left the page. */
  readonly gone: (write: Estimated, notice: N) => void
  /** The notice about `write`'s issue that shows, if any. */
  readonly notice: (write: Estimated) => N | undefined
}
