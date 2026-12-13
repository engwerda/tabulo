import { matchQuery, type QueryClient } from "@tanstack/react-query"
import {
  type IdentityKey,
  identityKey,
  MAX_SPRINT_ISSUES,
  type Sprint,
  sameIssue,
} from "../../shared/api.ts"
import { failedRequestAs, RequestFailed } from "../api.ts"
import { isAnswered } from "../board/board-view.ts"
import type { NoticeTitle } from "../board/move-notices.ts"
import {
  type EarlierFailure,
  type PlacementOutcome,
  retryWithheld,
  type SprintNow,
} from "../board/placement-outcome.ts"
import {
  type IssuePlacement,
  NeighbourNotSaved,
  notSavedBeside,
  type PlaceWrite,
} from "../board/writes.ts"
import { sentence } from "../format.ts"
import {
  everyPlanQueryKey,
  listItems,
  listName,
  type PickedIssue,
  planLists,
  type ShownPlan,
  sprintListId,
} from "./plan-view.ts"

// What the Plan page says about a placement that was not saved, and the Retry it offers.

/** A notice about a placement that was not saved, as the Plan page shows it. */
export type PlacementNotice = {
  readonly tone: "warning" | "error"
  readonly title: NoticeTitle
  readonly detail: string
  /** What Retry places, when the notice offers it. */
  readonly retry?: IssuePlacement
}

const READS_AGAIN = "Refreshing the plan…"

/** A sprint as a notice names it. */
type SprintName = Pick<Sprint, "id" | "name">

/**
 * Why the page sent nothing for the issue the member picked up (`PickedIssue`): the plan lists it
 * under another key (`changed`), as once its repository was renamed, or no more (`gone`), so
 * `pickedAs` does not find it; or, for a placement, the issues around the place chosen for it
 * changed (`around`, `planPlacement`).
 */
export type NotSent = "around" | "changed" | "gone"

/** Why `plan` does not list `picked` under its key: it lists it under another, or not at all. */
export const missedAs = (plan: ShownPlan, picked: PickedIssue): "changed" | "gone" =>
  plan.items.some((item) => isAnswered(item) && sameIssue(item, picked)) ? "changed" : "gone"

const NO_LONGER_LISTED = "It is no longer in this plan, so nothing was saved."

/**
 * What the Plan page says when it sends no placement of `picked`, the issue the member picked up,
 * and why (`NotSent`). It asks the member to move the issue again only where the plan still lists
 * it.
 */
export const didNotMoveNotice = (picked: PickedIssue, why: NotSent): PlacementNotice => ({
  tone: "warning",
  title: {
    before: "",
    issue: { repo: picked.repo, number: picked.number },
    after: " did not move",
  },
  detail:
    why === "around"
      ? "The issues around the place you chose changed before it was saved."
      : why === "changed"
        ? "It changed while you moved it, so nothing was saved. Move it again."
        : NO_LONGER_LISTED,
})

/**
 * What the Plan page says when it sends no estimate of `picked`, the issue whose preview's picker
 * the member opened, as the plan no longer lists it under its key (`NotSent`).
 */
export const notEstimatedNotice = (
  picked: PickedIssue,
  why: Exclude<NotSent, "around">,
): PlacementNotice => ({
  tone: "warning",
  title: {
    before: "The estimate of ",
    issue: { repo: picked.repo, number: picked.number },
    after: " was not saved",
  },
  detail:
    why === "changed"
      ? "It changed while you estimated it, so nothing was saved. Estimate it again."
      : NO_LONGER_LISTED,
})

/**
 * What the page says when it sends no epic choice for `picked`, the issue whose preview's picker
 * the member opened, as the plan no longer lists it under its key (`NotSent`).
 */
export const notChosenNotice = (
  picked: PickedIssue,
  why: Exclude<NotSent, "around">,
): PlacementNotice => ({
  tone: "warning",
  title: {
    before: "The epic of ",
    issue: { repo: picked.repo, number: picked.number },
    after: " was not saved",
  },
  detail:
    why === "changed"
      ? "It changed while you chose its epic, so nothing was saved. Choose it again."
      : NO_LONGER_LISTED,
})

/**
 * What a placement's Retry says when the sprint it would go into or out of is gone, whoever deleted
 * or closed it, or is being deleted or closed by the member's write on its way.
 */
const WITHHELD: Record<Exclude<SprintNow, "listed">, string> = {
  gone: "The sprint was deleted or closed meanwhile, so Retry would change nothing.",
  deleting: "The sprint is being deleted, so Retry would change nothing.",
  closing: "The sprint is being closed, so Retry would change nothing.",
}

/**
 * Why the server refused a placement into `target`, or the member's placement before it, as a
 * notice says it. The server answers `plan_changed` when the issue is in none of the lists the
 * placement names, which says only that its place no longer matches them: not who moved it, which
 * may be someone else or the member's own writes whose end the client cannot tell, nor when, since
 * a Retry names the lists the first try named, from before the page's last read. An issue it was
 * dropped beside that is no longer there, a rank it shares, and a closed or full sprint have codes
 * of their own, which say no more of who did it.
 */
const reasonOf = (error: Error, target: string) => {
  if (error instanceof NeighbourNotSaved) return notSavedBeside(error)
  // Only the Worker's refusals: a gateway may answer any status with any code.
  switch (refusedAs(error)) {
    case "plan_changed":
      return "Its place in the plan no longer matches the move."
    case "neighbour_moved":
      return "An issue it was dropped beside moved meanwhile."
    case "rank_tie":
      return "Two issues where it was dropped share a place in the order."
    case "sprint_closed":
      return `${target} closed meanwhile.`
    case "sprint_full":
      return `${target} is full: ${HOLDS}`
  }
  return sentence(error.message)
}

const HOLDS = `a sprint holds at most ${MAX_SPRINT_ISSUES} issues.`

/** The code of the Worker's refusal of a placement; none for any other failure (`reasonOf`). */
const refusedAs = (error: Error) =>
  error instanceof RequestFailed && error.status < 500 ? error.code : undefined

/**
 * What the Plan page says about a placement that was not saved, `outcome` as `placementOutcome`
 * says it ended, naming lists as the page shows `sprints`, or a sprint gone since as the page
 * showed it when the member made the placements it tells (`namedSprints`), with the Retry the
 * outcome offers. When the member's last placement of the issue before it failed too (`earlier`),
 * whose own notice this one silences, one notice says both: its own reason, unless that one failed
 * for the same, and that that one was not saved and why, or may not have been. A refusal of the
 * lists it names (`plan_changed`) says the issue's place no longer matches the move; a neighbour no
 * longer there, a shared rank, and a closed or full sprint say so instead (`reasonOf`). One that
 * may have been saved says it could not be confirmed, as the plan, which reads itself again, may
 * show it saved. A Retry into or out of a sprint known to have ended, one the page listed as the
 * member made the placement and the plans no longer list, or one a deletion of the member's on its
 * way removes, is not offered, and the notice says which (`retryWithheld`). None shows
 * for one that may have been saved when `read`, the plan of its board as read once it ended, shows
 * its issue where the member put it (`placedAsRead`), as for sprint writes.
 */
export const placementFailedNotice = (
  outcome: PlacementOutcome,
  sprints: ReadonlyArray<SprintName>,
  now: (sprint: number) => SprintNow,
  read: ShownPlan | undefined,
): PlacementNotice | undefined => {
  if (lostPlacement(outcome.error) && read !== undefined && placedAsRead(outcome.saved, read)) {
    return undefined
  }
  const { retry } = outcome
  const withheld = retry === undefined ? undefined : retryWithheld(retry, now)
  const offered = withheld === undefined ? retry : undefined
  const named = namedSprints(sprints, outcome)
  const notice = placementWording(outcome, named, offered !== undefined, withheld)
  return offered === undefined ? notice : { ...notice, retry: offered }
}

/**
 * Whether a placement that failed with `error` may have been saved: it was sent, and its answer
 * says nothing of whether the server saved it (`failedRequestAs`). Its notice says it could not be
 * confirmed.
 */
const lostPlacement = (error: Error) =>
  !(error instanceof NeighbourNotSaved) && failedRequestAs(error) === "unknown"

/**
 * Whether `read`, a read of the plan `write` was made on, shows its issue where the member put it:
 * in the list it names, at the end it names or below the issue it was dropped under and above the
 * one it was dropped over, where the read lists them there, with a plan written since the member
 * saw it (`CardPlan.revision`). A sprint the read does not list holds nothing. A neighbour the drop
 * names the repository id of is that repository's issue of its number, under any name, as a read
 * may list it under its repository's new name and another repository's issue under its key; so
 * `write` is the placement as the server took it, with the keys and ids new issues got
 * (`PlacementOutcome.saved`).
 */
export const placedAsRead = (write: PlaceWrite, read: ShownPlan) => {
  if (read.board.id !== write.board) return false
  const { toSprint, target } = write.placement
  const list = listItems(planLists(read), toSprint === null ? "backlog" : sprintListId(toSprint))
  const at = list.findIndex((item) => sameIssue(item, write.shown))
  const plan = list[at]?.plan
  if (plan == null || plan.revision <= (write.shown.plan?.revision ?? 0)) return false
  if (target._tag === "End") return at === (target.end === "top" ? 0 : list.length - 1)
  const indexOf = (key: string | null, repoId: number | undefined) => {
    if (key === null) return -1
    const number = Number(key.slice(key.lastIndexOf("#") + 1))
    return list.findIndex((item) =>
      repoId === undefined ? item.key === key : item.repoId === repoId && item.number === number,
    )
  }
  const above = indexOf(target.afterKey, target.afterRepoId)
  const below = indexOf(target.beforeKey, target.beforeRepoId)
  return above < at && (below === -1 || at < below)
}

/**
 * The sprints a placement's notice names lists by: `shown`, as the page shows them now, then those
 * the page showed when the member made each placement the notice tells, so a sprint deleted since
 * keeps the name the member saw.
 */
const namedSprints = (
  shown: ReadonlyArray<SprintName>,
  { write, earlier }: PlacementOutcome,
): ReadonlyArray<SprintName> => {
  const named = new Map(shown.map((sprint) => [sprint.id, sprint]))
  for (const told of [write, earlier?.write]) {
    if (told === undefined) continue
    for (const sprint of told.sprints) if (!named.has(sprint.id)) named.set(sprint.id, sprint)
  }
  return [...named.values()]
}

/**
 * What a placement's notice says, whether it offers Retry (`offered`) or withholds it, and why
 * (`withheld`).
 */
const placementWording = (
  { write, error, earlier }: PlacementOutcome,
  sprints: ReadonlyArray<SprintName>,
  offered: boolean,
  withheld: Exclude<SprintNow, "listed"> | undefined,
): PlacementNotice => {
  const { shown } = write
  const issue = { repo: shown.repo, number: shown.number }
  const ref = `${shown.repo}#${shown.number}`
  const target = listName(sprints, write.placement.toSprint)
  const adding = shown.plan === null
  const outcome = adding ? `was not added to ${target}` : "did not move"
  const own = reasonOf(error, target)
  // The member's placement before it failed too, and its own notice is silenced, so this one tells
  // both, whatever this one failed for, and a reason they share once.
  const told = earlier === undefined ? undefined : earlierSaid(earlier, sprints, own)
  // This one's reason, and what Retry needs before it goes (`hint`), then that one's, which may
  // name another sprint.
  const both = (own: string, hint = "") =>
    told === undefined
      ? `${own}${hint}`
      : own === told.why
        ? `${told.said}${hint}`
        : `${own}${hint} ${told.said}`
  if (error instanceof NeighbourNotSaved) {
    return {
      tone: "warning",
      title: { before: "", issue, after: " did not move" },
      detail: both(notSavedBeside(error)),
    }
  }
  // Before any refusal by its code: a gateway's answer may carry any code, and says nothing of
  // whether the server saved the placement. It may have been saved with its answer lost, so the
  // plan, which reads itself again, may show it where it went.
  if (lostPlacement(error)) {
    const added = told?.added ?? adding
    return {
      tone: "warning",
      title: added
        ? { before: "Could not confirm that ", issue, after: ` was added to ${target}` }
        : {
            before: "Could not confirm the move of ",
            issue,
            after: told === undefined ? "" : ` to ${target}`,
          },
      detail: `${both(own)} ${READS_AGAIN}`,
    }
  }
  const code = error instanceof RequestFailed ? error.code : undefined
  // A settings save took the issue's repository off the board, or someone deleted the board.
  if (code === "off_board" || code === "board_not_found") {
    return {
      tone: "warning",
      title: adding
        ? "The board changed before the issue could be added"
        : "The board changed before the move could be saved",
      detail: both(
        `${code === "off_board" ? sentence(error.message) : "Someone deleted this board meanwhile."} ${ref} ${outcome}.`,
      ),
    }
  }
  // The issue's repository was renamed away and another took its name, so the request names that
  // one's issue, which the server does not place in its stead. The plan reads itself again, as
  // after every 409, and shows the issue under its repository's new name.
  if (code === "issue_replaced") {
    return {
      tone: "warning",
      title: adding
        ? { before: "Could not add ", issue, after: ` to ${target}` }
        : { before: "Could not move ", issue, after: "" },
      detail: `${both(`${own} Nothing changed.`)} ${READS_AGAIN}`,
    }
  }
  // Someone closed the issue after the plan listed it, and a plan places only open issues.
  if (code === "issue_closed") {
    return {
      tone: "warning",
      title: { before: "", issue, after: " is closed" },
      detail: both(`It was closed after the plan listed it, so it ${outcome}.`),
    }
  }
  if (code === "sprint_not_found") {
    return {
      tone: "warning",
      title: adding
        ? "The sprint was deleted before the issue could be added"
        : "The sprint was deleted before the move could be saved",
      detail: both(`Someone deleted it meanwhile, so ${ref} ${outcome}.`),
    }
  }
  if (code === "sprint_closed") {
    return {
      tone: "warning",
      title: adding
        ? "The sprint closed before the issue could be added"
        : "The sprint closed before the move could be saved",
      detail: both(`${target} closed meanwhile, so ${ref} ${outcome}.`),
    }
  }
  // Retry of a placement into a full sprint goes once an issue left it.
  const retryHint =
    offered && withheld === undefined && code === "sprint_full"
      ? ` Move an issue out of ${target}, then Retry.`
      : ""
  if (told !== undefined) {
    const after =
      withheld !== undefined ? ` ${WITHHELD[withheld]}` : offered ? "" : ` ${READS_AGAIN}`
    return {
      tone: offered ? "error" : "warning",
      title: {
        before: told.added ? "Could not add " : "Could not move ",
        issue,
        after: ` to ${target}`,
      },
      detail: `${both(own, retryHint)}${after}`,
    }
  }
  // The same placement would answer 409 again, so the plan reads itself again, once no write is on
  // its way, and the member places the issue anew. The issue is not where the placement said, so
  // the notice is about the issue, not the plan.
  if (code === "plan_changed") {
    return {
      tone: "warning",
      title: { before: "", issue, after: adding ? ` was not added to ${target}` : " did not move" },
      detail: `${own} ${READS_AGAIN}`,
    }
  }
  if (code === "neighbour_moved" || code === "rank_tie") {
    return {
      tone: "warning",
      title: adding
        ? "The plan changed before the issue could be added"
        : "The plan changed before the move could be saved",
      detail: `${own.slice(0, -1)}, so ${ref} ${outcome}. ${READS_AGAIN}`,
    }
  }
  return {
    tone: "error",
    title: adding
      ? { before: "Could not add ", issue, after: ` to ${target}` }
      : { before: "Could not move ", issue, after: "" },
    detail: `${own}${retryHint}${withheld === undefined ? "" : ` ${WITHHELD[withheld]}`}`,
  }
}

/**
 * What a placement's notice says of the member's placement before it that failed too
 * (`PlacementOutcome.earlier`): whether it added the issue (`added`), that it was not saved and why
 * (`why`), or that it may not have been. `own` is the notice's own reason, which may already say
 * how many issues a sprint holds.
 */
const earlierSaid = (earlier: EarlierFailure, sprints: ReadonlyArray<SprintName>, own: string) => {
  const added = earlier.write.shown.plan === null
  const target = listName(sprints, earlier.write.placement.toSprint)
  if (!earlier.notSaved) {
    return {
      added,
      said: added
        ? `It may not have been added to ${target}.`
        : `Its move to ${target} may not have been saved.`,
      why: undefined,
    }
  }
  const why = reasonOf(earlier.error, target)
  // A full or closed sprint is named once, and how many issues a sprint holds is said once.
  switch (refusedAs(earlier.error)) {
    case "sprint_full": {
      const limit = own !== why && own.endsWith(HOLDS) ? "." : `: ${HOLDS}`
      return {
        added,
        said: added
          ? `It was not added to ${target}, which is full${limit}`
          : `Its move to ${target}, which is full, was not saved${limit}`,
        why,
      }
    }
    case "sprint_closed":
      return {
        added,
        said: added
          ? `It was not added to ${target}, which closed meanwhile.`
          : `Its move to ${target}, which closed meanwhile, was not saved.`,
        why,
      }
  }
  const said = added ? `It was not added to ${target}` : `Its move to ${target} was not saved`
  return { added, said: `${said}: ${why}`, why }
}

/**
 * What the Plan page says when the member chooses Retry of `retry` once the sprint it would go into
 * or out of is gone or being deleted (`withheld`), so Retry sends nothing.
 */
export const retryWithheldNotice = (
  retry: IssuePlacement,
  withheld: Exclude<SprintNow, "listed">,
): PlacementNotice => ({
  tone: "warning",
  title: {
    before: "",
    issue: { repo: retry.shown.repo, number: retry.shown.number },
    after: " did not move",
  },
  detail: WITHHELD[withheld],
})

/**
 * The notices about the member's placements that show, one per issue, by its identity
 * (`identityKey`), never its key, each with the failed placement it tells of, if any, whose Retry
 * it may send again: a placement of an issue that took the name of the placed one closes no notice
 * of it, and its Retry stays the placed issue's. The member's next placement of the issue decides
 * where it ends, so it closes the issue's notice, whose Retry would name the list the issue was in
 * before (`close`, which `placeWrites` calls as the member makes one); a newer notice of the issue
 * takes the place of the one before (`shown`), a read of the plan closes one that could not confirm
 * a placement once it shows the issue where the member put it (`read`), and a notice that leaves
 * the page, dismissed or timed out, lets go of what it held (`gone`). A Retry sends only while its
 * notice shows (`retries`). The Plan page and the tests' client both keep their notices so.
 */
export const placementNotices = <N>(dismiss: (notice: N) => void): PlacementNotices<N> => {
  const live = new Map<IdentityKey, { readonly notice: N; readonly failed?: FailedPlacement }>()
  const close = (key: IdentityKey) => {
    const shown = live.get(key)
    live.delete(key)
    if (shown !== undefined) dismiss(shown.notice)
  }
  return {
    shown: (key, notice, failed) => {
      close(key)
      live.set(key, failed === undefined ? { notice } : { notice, failed })
    },
    close,
    read: (read) => {
      for (const [key, { failed }] of live) {
        if (failed === undefined || !lostPlacement(failed.error)) continue
        if (placedAsRead(failed.saved, read)) close(key)
      }
    },
    gone: (key, notice) => {
      if (live.get(key)?.notice === notice) live.delete(key)
    },
    retries: (failed) => {
      const shown = live.get(placedIssue(failed))
      return shown?.failed?.write === failed ? shown.notice : undefined
    },
  }
}

/**
 * Lets each of `readers` read each plan of `org` that the cache stores, a read or a store of an
 * answer (`PlacementNotices.read`, `EstimateNotices.read`), from now on; answers what stops it.
 */
export const readPlansInto = (
  queryClient: QueryClient,
  org: string,
  ...readers: ReadonlyArray<{ readonly read: (plan: ShownPlan) => void }>
) =>
  queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "success") return
    if (!matchQuery({ queryKey: everyPlanQueryKey(org) }, event.query)) return
    const plan: ShownPlan | undefined = event.query.state.data
    if (plan !== undefined) for (const reader of readers) reader.read(plan)
  })

/** The issue `write` places, by its identity, by which its notice is kept. */
export const placedIssue = (write: Pick<PlaceWrite, "org" | "shown">) =>
  identityKey(write.org, write.shown)

/**
 * A placement that failed, and how, and as the server took it, with the keys and repository ids
 * new issues got (`PlacementOutcome.saved`).
 */
export type FailedPlacement = Pick<PlacementOutcome, "write" | "error" | "saved">

/** The notices about the member's placements that show (`placementNotices`). */
export type PlacementNotices<N> = {
  /** Shows `notice` about the issue `key`, which tells of `failed`'s failure when given. */
  readonly shown: (key: IdentityKey, notice: N, failed?: FailedPlacement) => void
  /** Closes the notice about the issue `key`. */
  readonly close: (key: IdentityKey) => void
  /**
   * `read`, a read of a board's plan, came: the notices it shows confirmed by it close
   * (`placedAsRead`).
   */
  readonly read: (read: ShownPlan) => void
  /** `notice` left the page. */
  readonly gone: (key: IdentityKey, notice: N) => void
  /** The notice that tells of `failed`'s failure while it shows, whose Retry may send. */
  readonly retries: (failed: PlaceWrite) => N | undefined
}
