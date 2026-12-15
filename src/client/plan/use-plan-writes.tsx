import { useMutation, useQueryClient } from "@tanstack/react-query"
import { useEffect, useSyncExternalStore } from "react"
import { type IdentityKey, identityKey, type PlanItem } from "../../shared/api.ts"
import { boardReads, placeIssue, setEpic, setPoints } from "../api.ts"
import {
  epicWrites,
  orgReads,
  orgViews,
  pendingWrites,
  placeWrites,
  placingQueue,
  pointsWrites,
  sprintNow,
  storePlan,
  writesAhead,
} from "../board/board-sync.ts"
import { cardMountKey } from "../board/board-view.ts"
import { moveToast } from "../board/card-notices.tsx"
import { placementOutcome, retryWithheld } from "../board/placement-outcome.ts"
import { identityOf } from "../board/projection.ts"
import {
  type ChosenEpic,
  type IssuePlacement,
  itemEpic,
  itemEstimate,
  madeEpic,
  madeEstimate,
  madePlacement,
  type PlaceOrigin,
  type PlaceWrite,
  pickedAs,
  placedAgain,
  planPlacement,
} from "../board/writes.ts"
import { sentence } from "../format.ts"
import { IssueRef } from "../ui/IssueRef.tsx"
import { type ToastInput, useToast } from "../ui/toast.tsx"
import { epicFailedNotice, epicNotices, epicSavedNotice } from "./epic-notices.ts"
import { estimateNotices, estimateSavedNotice } from "./estimate-notices.ts"
import {
  didNotMoveNotice,
  type FailedPlacement,
  missedAs,
  type NotSent,
  notChosenNotice,
  notEstimatedNotice,
  placedIssue,
  placementFailedNotice,
  placementNotices,
  readPlansInto,
  retryWithheldNotice,
} from "./place-notices.ts"
import {
  listName,
  type PickedIssue,
  type Placement,
  planQueryKey,
  type ShownPlan,
} from "./plan-view.ts"

/**
 * The notices that a placement failed, by the issue's identity in its organization
 * (`placementNotices`): a later placement of the issue takes its notice and Retry back as the
 * member makes it, on whichever page and board it was made, so the notices outlive the page that
 * showed them, and each lets go of what it holds once it leaves. Each is what dismisses its toast.
 */
const failedNotices = placementNotices<{ dismiss: () => void }>((notice) => notice.dismiss())

/**
 * How the member's latest estimate of each issue went, which the issue's preview says to a screen
 * reader (`estimateSaid`), and what dismisses the notice of each that failed, by the issue's
 * identity (`estimateNotices`). An estimate may end after the page that made it is gone, so both
 * outlive it, and whichever page shows the issue's preview says how the estimate went.
 */
const estimates = estimateNotices<() => void>((dismiss) => dismiss())

/**
 * What dismisses the notice of each epic choice that failed, by the issue's identity
 * (`epicNotices`), which outlives the page that made the choice as an estimate's does.
 */
const epicChoices = epicNotices<() => void>((dismiss) => dismiss())

/** The toast key of an issue: a newer toast about it replaces an older one. */
const aboutIssue = (issue: IdentityKey) => `plan:${issue}`

/**
 * The placements, estimates, and epic choices a page makes of the issues of `board`'s plan, as the
 * Plan page and the board's card panel make them: on the plan as it shows now, with every write of
 * the organization on its way (`shownPlan`), queued behind those writes, and told by the notices
 * both pages share. `landed` learns of an issue an estimate or epic choice takes out of New, by
 * `cardMountKey`.
 */
export const usePlanWrites = (
  org: string,
  board: string,
  {
    offlineNotice,
    landed,
  }: {
    readonly offlineNotice: (detail: string) => void
    readonly landed: (mountKey: string) => void
  },
) => {
  const queryClient = useQueryClient()
  const toast = useToast()
  // How the latest estimate of each issue went, which only that issue's preview says.
  const news = useSyncExternalStore(estimates.listen, estimates.news)
  // A placement that could not be confirmed says nothing more once a read of its plan shows its
  // issue where the member put it. An estimate that could not be confirmed is said saved, and its
  // notice closes, once a read shows its points, and a saved one someone else changed since is not
  // said again if it comes back.
  // An epic choice that could not be confirmed says nothing more once a read shows its issue in it.
  useEffect(
    () => readPlansInto(queryClient, org, failedNotices, estimates, epicChoices),
    [queryClient, org],
  )

  /** The plan as the page shows it now, with every write of the organization on its way. */
  const shownPlan = () => orgViews(queryClient, org).plans.get(board)

  /**
   * Shows `notice` about the placement of `issue`, which tells of `failed`'s failure when given.
   */
  const placeFailed = (issue: IdentityKey, notice: ToastInput, failed?: FailedPlacement) => {
    const shown = { dismiss: () => {} }
    shown.dismiss = toast({ ...notice, onDismiss: () => failedNotices.gone(issue, shown) })
    failedNotices.shown(issue, shown, failed)
  }

  /** Says that `picked`, the issue the member picked up, did not move, and why. */
  const didNotMove = (picked: PickedIssue, why: NotSent) => {
    const issue = identityKey(shownPlan()?.org ?? org, picked)
    placeFailed(issue, moveToast({ ...didNotMoveNotice(picked, why), key: aboutIssue(issue) }))
  }

  const place = useMutation({
    // One at a time with the board's writes, in the order the member made them: a placement can
    // name an issue that the one before it put in the backlog, and a later move of the same issue
    // must land last.
    ...placeWrites(
      queryClient,
      org,
      (request) => placeIssue(queryClient, request),
      boardReads(queryClient),
      failedNotices,
    ),
    onSuccess: (result, { shown, placement }) => {
      // Every plan and board of the organization shares the one order.
      storePlan(queryClient, org, result)
      if (shown.plan !== null) return
      toast({
        tone: "success",
        title: (
          <>
            Added <IssueRef repo={shown.repo} number={shown.number} /> to{" "}
            {listName(shownPlan()?.sprints ?? [], placement.toSprint)}
          </>
        ),
        detail: shown.title,
        key: aboutIssue(identityKey(org, shown)),
      })
    },
    // The issue goes back to where the plan has it, as it leaves the queue the page shows.
    onError: (error, write) => {
      // A later placement of the same issue decides where it ends, and tells how that went.
      if (placedAgain(write, pendingWrites(queryClient, org))) return
      const outcome = placementOutcome({ write, error }, placingQueue(queryClient, org))
      const told = placementFailedNotice(
        outcome,
        shownPlan()?.sprints ?? [],
        sprintNow(queryClient, org),
        // The plan read itself again before the write ended, and may show it saved.
        queryClient.getQueryData<ShownPlan>(planQueryKey(org, write.board)),
      )
      if (told === undefined) return
      const { retry, ...notice } = told
      const issue = placedIssue(write)
      placeFailed(
        issue,
        {
          ...moveToast({ ...notice, key: aboutIssue(issue) }),
          ...(retry === undefined
            ? {}
            : { action: { label: "Retry", run: () => retryPlacementNow(retry, write) } }),
        },
        outcome,
      )
    },
  })

  const estimate = useMutation({
    // In the one queue with the board's moves and the page's placements: an estimate of a New
    // issue puts it in the backlog, and a placement beside it may follow.
    ...pointsWrites(
      queryClient,
      org,
      (request) => setPoints(queryClient, request),
      boardReads(queryClient),
      estimates,
    ),
    onSuccess: (result, write) => {
      storePlan(queryClient, org, result)
      estimates.saved(write, pendingWrites(queryClient, org))
      const saved = estimateSavedNotice(write, result.plan)
      if (saved === undefined) return
      toast(moveToast({ ...saved, key: aboutIssue(identityKey(write.org, write)) }))
    },
    // The issue shows its estimate as the plan has it, as the write leaves the queue. None offers
    // Retry: the server refuses a refused one again, and one that may have been saved would undo
    // another member's estimate since, so the plan reads itself again and shows the issue's points.
    onError: (error, write) => {
      // A later estimate of the same issue decides its points, and tells how that went.
      // The boards and plans read themselves again before the write ended, and may show it saved.
      const newest = orgReads(queryClient, org).known.get(identityOf(write))
      const outcome = estimates.failed(write, error, pendingWrites(queryClient, org), newest)
      if (outcome === undefined) return
      const unknown = outcome === "unknown"
      const name = <IssueRef repo={write.repo} number={write.number} />
      // The server refused it, as for an archived or renamed repository, and would again.
      const stays =
        write.fromNew && write.points !== null ? "It stays New." : "It keeps the estimate it had."
      const shown = { dismiss: () => {} }
      shown.dismiss = toast({
        tone: "warning",
        ...(unknown
          ? {
              title: <>Could not confirm the estimate of {name}</>,
              detail: `${sentence(error.message)} Refreshing the plan…`,
            }
          : {
              title: <>Could not save the estimate of {name}</>,
              detail: `${sentence(error.message)} ${stays}`,
            }),
        key: `${aboutIssue(identityKey(write.org, write))}:points`,
        onDismiss: () => estimates.gone(write, shown.dismiss),
      })
      estimates.shown(write, shown.dismiss)
    },
  })

  /**
   * Sets the estimate of `picked`, the issue whose preview's picker the member opened, queued
   * behind the organization's other writes; every board and plan shows it at once, and a New issue
   * moves to the bottom of the backlog (`landed`). Its notices tell how it went, and the issue's
   * preview says so to a screen reader. Nothing goes, and a notice says so, when the plan no longer
   * lists that issue under its key (`pickedAs`), as once another issue took its name while the
   * picker was open.
   */
  const estimateItem = (picked: PlanItem, points: number | null) => {
    const shown = shownPlan()
    if (shown === undefined) return
    const item = pickedAs(shown, picked)
    if (item === undefined) {
      const issue = identityKey(shown.org, picked)
      toast(
        moveToast({
          ...notEstimatedNotice(picked, missedAs(shown, picked)),
          key: `${aboutIssue(issue)}:points`,
        }),
      )
      return
    }
    if (item.plan === null && points !== null) landed(cardMountKey(item))
    const made = itemEstimate(shown.org, item, points)
    if (!navigator.onLine) {
      offlineNotice(
        `The estimate of ${made.repo}#${made.number} is saved once you are back online.`,
      )
    }
    estimates.saving(made)
    estimate.mutate(madeEstimate(made))
  }

  const chooseEpic = useMutation({
    // In the one queue with the other writes, as an estimate: a choice for a New issue puts it in
    // the backlog, and a placement beside it may follow.
    ...epicWrites(
      queryClient,
      org,
      (request) => setEpic(queryClient, request),
      boardReads(queryClient),
      epicChoices,
    ),
    onSuccess: (result, write) => {
      storePlan(queryClient, org, result)
      epicChoices.saved(write)
      const saved = epicSavedNotice(write, result.plan)
      if (saved === undefined) return
      toast(moveToast({ ...saved, key: `${aboutIssue(identityKey(write.org, write))}:epic` }))
    },
    // The issue shows its epic as the plan has it, as the write leaves the queue. None offers
    // Retry, as no estimate's does (`epicFailedNotice`).
    onError: (error, write) => {
      const newest = orgReads(queryClient, org).known.get(identityOf(write))
      const outcome = epicChoices.failed(write, error, pendingWrites(queryClient, org), newest)
      if (outcome === undefined) return
      const shown = { dismiss: () => {} }
      shown.dismiss = toast({
        ...moveToast({
          ...epicFailedNotice(write, error, outcome),
          key: `${aboutIssue(identityKey(write.org, write))}:epic`,
        }),
        onDismiss: () => epicChoices.gone(write, shown.dismiss),
      })
      epicChoices.shown(write, shown.dismiss, outcome)
    },
  })

  /**
   * Puts `picked`, the issue whose preview's epic picker the member opened, in `epic`, or takes it
   * out of its epic for null, queued behind the organization's other writes; every board and plan
   * shows it at once, and a New issue moves to the bottom of the backlog (`landed`). Nothing goes,
   * and a notice says so, when the plan no longer lists that issue under its key (`pickedAs`).
   */
  const chooseEpicOf = (picked: PlanItem, epic: ChosenEpic | null) => {
    const shown = shownPlan()
    if (shown === undefined) return
    const item = pickedAs(shown, picked)
    const issue = identityKey(shown.org, picked)
    if (item === undefined) {
      toast(
        moveToast({
          ...notChosenNotice(picked, missedAs(shown, picked)),
          key: `${aboutIssue(issue)}:epic`,
        }),
      )
      return
    }
    if (item.plan === null && epic !== null) landed(cardMountKey(item))
    const made = itemEpic(shown.org, item, epic)
    if (!navigator.onLine) {
      offlineNotice(`The epic of ${made.repo}#${made.number} is saved once you are back online.`)
    }
    chooseEpic.mutate(madeEpic(made))
  }

  /**
   * A placement of `picked`, an issue the plan shows, from a drop, its row's menu, or a preview.
   * False when it did not start, as when the plan no longer lists the issue under the key it had
   * when the member picked it up, or the issues around the place changed, which a notice says.
   */
  const startPlace = (placement: Placement, picked: PickedIssue) => {
    const shown = shownPlan()
    if (shown === undefined) return false
    if (pickedAs(shown, picked) === undefined) {
      didNotMove(picked, missedAs(shown, picked))
      return false
    }
    const made = planPlacement(shown, placement, picked)
    if (made === undefined) {
      didNotMove(picked, "around")
      return false
    }
    sendPlacement(made)
    return true
  }

  /**
   * Queues a placement behind the organization's other writes; the plan shows it at once where it
   * can, and a refusal puts the issue back. Retry names its issue, so it goes whether or not the
   * plan lists it, and the server decides.
   */
  const sendPlacement = (made: IssuePlacement, origin: PlaceOrigin = "plan") => {
    const { repo, number } = made.shown
    if (!navigator.onLine) {
      offlineNotice(`${repo}#${number} takes its place in the plan once you are back online.`)
    }
    const write = madePlacement(made, writesAhead(queryClient, org), origin)
    // As it goes, it closes the issue's earlier notice and Retry (`placeWrites`).
    place.mutate(write)
  }

  /**
   * Retry of the failed placement `failed`, which sends nothing once its notice is gone, as when
   * the member placed its issue again since (`failedNotices`), or once a sprint it names is gone or
   * going.
   */
  const retryPlacementNow = (retry: IssuePlacement, failed: PlaceWrite) => {
    if (failedNotices.retries(failed) === undefined) return
    const withheld = retryWithheld(retry, sprintNow(queryClient, org))
    if (withheld !== undefined) {
      const issue = placedIssue(retry)
      placeFailed(
        issue,
        moveToast({ ...retryWithheldNotice(retry, withheld), key: aboutIssue(issue) }),
      )
      return
    }
    sendPlacement(retry, "retry")
  }

  return { news, shownPlan, startPlace, estimateItem, chooseEpic: chooseEpicOf }
}
