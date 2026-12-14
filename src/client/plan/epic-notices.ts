import { type CardPlan, type IdentityKey, identityKey } from "../../shared/api.ts"
import { failedRequestAs, RequestFailed } from "../api.ts"
import { isAnswered } from "../board/board-view.ts"
import type { MoveNotice } from "../board/move-notices.ts"
import { type EpicWrite, epicChosenAgain, type OrgWrite } from "../board/writes.ts"
import { sentence } from "../format.ts"
import type { ShownPlan } from "./plan-view.ts"

/** The issue an epic choice names, by which its notice is kept. */
type Chosen = Pick<EpicWrite, "org" | "repoId" | "number">

const keyOf = (write: Chosen) => identityKey(write.org, write)

/** The epic `write` gives its issue, by id, null for none. */
const chosenId = (write: Pick<EpicWrite, "epic">) => write.epic?.id ?? null

/**
 * Whether `newest`, the newest plan the server answered of `write`'s issue, is in the chosen epic
 * and was written since `sentOver`, the revision of the newest plan of the issue the server had
 * answered when the choice was sent, so the choice was saved, or someone else's of the same epic
 * since. A plan from before it, as a read kept from then has, shows nothing.
 */
export const epicChosenAsRead = (
  write: EpicWrite,
  sentOver: number | undefined,
  newest: CardPlan | undefined,
) =>
  newest !== undefined &&
  sentOver !== undefined &&
  (newest.epic?.id ?? null) === chosenId(write) &&
  newest.revision > sentOver

/**
 * What the page says once the server saved `write`, a choice of an epic for an issue the member saw
 * New, with `plan`, the plan it answered: that it added the issue to the backlog only when the
 * answer is the plan it gave the issue, new in the backlog at revision 1 (`plan-epic.sql`);
 * otherwise someone placed the issue before it, which keeps that place. Nothing of a choice for an
 * issue the member saw planned, which its preview shows.
 */
export const epicSavedNotice = (
  write: EpicWrite,
  plan: CardPlan | null,
): Omit<MoveNotice, "key"> | undefined => {
  if (!write.fromNew || plan === null || plan.epic === null) return undefined
  const issue = { repo: write.repo, number: write.number }
  return plan.sprint === null && plan.revision === 1
    ? {
        tone: "success",
        title: { before: "Added ", issue, after: " to the backlog" },
        detail: `It is in the epic “${plan.epic.title}”.`,
      }
    : {
        tone: "success",
        title: { before: "Added ", issue, after: ` to “${plan.epic.title}”` },
        detail: "It keeps its place in the plan.",
      }
}

/**
 * What the page says of `write`, an epic choice that ended with `error` as `outcome` tells: not
 * saved, with why the server refused it, or not confirmed, while the plan reads itself again,
 * quoting no answer, which a gateway may have written. A refusal says nothing of where the issue
 * is now, which someone may have changed since the member saw it; the picker shows it. None offers
 * Retry: the server refuses a refused one again, and one that may have been saved would undo
 * another member's choice since.
 */
export const epicFailedNotice = (
  write: Pick<EpicWrite, "repo" | "number" | "epic">,
  error: Error,
  outcome: "failed" | "unknown",
): Omit<MoveNotice, "key"> => {
  const issue = { repo: write.repo, number: write.number }
  if (outcome === "unknown") {
    return {
      tone: "warning",
      title: { before: "Could not confirm the epic of ", issue, after: "" },
      detail: "Tabulo reads the plan again to show whether it was saved.",
    }
  }
  const code = error instanceof RequestFailed ? error.code : undefined
  // The server refuses a choice of an epic with `plan_changed` only when the epic is closed
  // (`plan-epic-refusal.sql`).
  const why =
    code === "epic_not_found"
      ? "The epic was deleted."
      : code === "plan_changed"
        ? "The epic is closed, and a closed epic takes no issue."
        : sentence(error.message)
  return {
    tone: "warning",
    title:
      write.epic === null
        ? { before: "Could not take ", issue, after: " out of its epic" }
        : { before: "Could not add ", issue, after: ` to “${write.epic.title}”` },
    detail: why,
  }
}

/**
 * The notice of each epic choice that failed, by the issue's identity (`identityKey`), never its
 * key, as `estimateNotices` keeps estimates': an issue that took the name of the chosen one shows
 * none. A choice may end after the page that made it is gone, so the notices outlive it. A saved
 * choice for the issue closes its notice (`saved`), and so does a read of a plan that shows the
 * issue in the epic of one that could not be confirmed (`read`); a notice that leaves the page lets
 * go of what it held (`gone`). A later choice for the issue on its way decides its epic and tells
 * how it went, so an earlier one's end tells nothing (`epicChosenAgain`).
 */
export const epicNotices = <N>(dismiss: (notice: N) => void): EpicNotices<N> => {
  const sentOver = new WeakMap<EpicWrite, number>()
  const shown = new Map<IdentityKey, N>()
  // The epic each choice that could not be confirmed gives its issue, while its notice shows.
  const unconfirmed = new Map<IdentityKey, number | null>()
  const closeKey = (key: IdentityKey) => {
    const notice = shown.get(key)
    shown.delete(key)
    unconfirmed.delete(key)
    if (notice !== undefined) dismiss(notice)
  }
  return {
    sent: (write, revision) => {
      sentOver.set(write, revision)
    },
    saved: (write) => closeKey(keyOf(write)),
    failed: (write, error, pending, newest) => {
      if (epicChosenAgain(write, pending)) return undefined
      const outcome = failedRequestAs(error) === "unknown" ? "unknown" : "failed"
      // A read since it ended, as each that lists its issue reads itself again then, may show it
      // saved.
      if (outcome === "unknown" && epicChosenAsRead(write, sentOver.get(write), newest)) {
        return undefined
      }
      return outcome
    },
    shown: (write, notice, outcome) => {
      const key = keyOf(write)
      closeKey(key)
      shown.set(key, notice)
      if (outcome === "unknown") unconfirmed.set(key, chosenId(write))
    },
    read: (plan) => {
      for (const item of plan.items) {
        if (!isAnswered(item)) continue
        const key = identityKey(plan.org, item)
        const epic = unconfirmed.get(key)
        if (epic !== undefined && (item.plan?.epic?.id ?? null) === epic) closeKey(key)
      }
    },
    gone: (write, notice) => {
      const key = keyOf(write)
      if (shown.get(key) !== notice) return
      shown.delete(key)
      unconfirmed.delete(key)
    },
    notice: (write) => shown.get(keyOf(write)),
  }
}

/** The notices of the member's epic choices that failed (`epicNotices`). */
export type EpicNotices<N> = {
  /**
   * `write` goes to the server now, and `revision` is the revision of the newest plan of its issue
   * the server answered by then, 0 without one: a later one in its epic shows it saved.
   */
  readonly sent: (write: EpicWrite, revision: number) => void
  /** The server saved `write`: the issue's notice closes. */
  readonly saved: (write: EpicWrite) => void
  /**
   * `write` failed with `error` while `pending` are on their way, and `newest` is the newest plan
   * of its issue the server answered once it ended: not saved (`failed`), or not confirmed
   * (`unknown`, `failedRequestAs`), unless `newest` shows it saved since it was `sent`
   * (`epicChosenAsRead`); undefined, and nothing to say, then or when a later choice for the issue
   * is among `pending`.
   */
  readonly failed: (
    write: EpicWrite,
    error: Error,
    pending: ReadonlyArray<OrgWrite>,
    newest: CardPlan | undefined,
  ) => "failed" | "unknown" | undefined
  /** Shows `notice` that `write` ended as `outcome`, in place of the issue's notice before it. */
  readonly shown: (write: EpicWrite, notice: N, outcome: "failed" | "unknown") => void
  /** `plan`, a read of a board's plan, came: the notice of a choice it confirms closes. */
  readonly read: (plan: ShownPlan) => void
  /** `notice` about `write`'s issue left the page. */
  readonly gone: (write: Chosen, notice: N) => void
  /** The notice about `write`'s issue that shows, if any. */
  readonly notice: (write: Chosen) => N | undefined
}
