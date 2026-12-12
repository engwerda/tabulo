import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { lazy, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { Link, useLocation, useSearchParams } from "wouter"
import {
  DEFAULT_BOARD_ID,
  DEFAULT_BOARD_NAME,
  type IdentityKey,
  identityKey,
  type PlanItem,
  sameIssue,
} from "../../shared/api.ts"
import { fetchBoard, fetchOrgs, fetchPlan, placeIssue, RequestFailed, setPoints } from "../api.ts"
import { BoardSwitcher, useBoardList } from "../board/BoardSwitcher.tsx"
import {
  orgQueue,
  orgReads,
  orgViews,
  pendingWrites,
  placeWrites,
  pointsWrites,
  sprintNow,
  storeComment,
  storePlan,
  writesAhead,
  writingBoards,
} from "../board/board-sync.ts"
import { boardWriteKey, isAnswered, type ShownCard } from "../board/board-view.ts"
import { moveToast } from "../board/card-notices.tsx"
import {
  BoardNotFound,
  EmptyBoard,
  FailedRepos,
  Notice,
  OptionsMenu,
  OrgNotFound,
  useNow,
  useOnline,
} from "../board/page-parts.tsx"
import { placementOutcome, retryWithheld } from "../board/placement-outcome.ts"
import { identityOf } from "../board/projection.ts"
import { useOrgViews } from "../board/use-org-views.ts"
import {
  type IssuePlacement,
  itemEstimate,
  madeEstimate,
  madePlacement,
  type PlaceOrigin,
  type PlaceWrite,
  pickedAs,
  pickerEnd,
  placedAgain,
  planPlacement,
  writtenKey,
} from "../board/writes.ts"
import { absoluteTime, relativeTime, sentence } from "../format.ts"
import { copyIssueLink } from "../issue/copy-link.ts"
import { PREVIEW_PARAM } from "../issue/preview.ts"
import { useIssuePreview } from "../issue/use-issue-preview.tsx"
import { ShortcutsDialog } from "../palette/ShortcutsDialog.tsx"
import { ORGS, OrgSwitcher } from "../scope/OrgPicker.tsx"
import { forgetBoard, rememberBoard } from "../scope/remembered.ts"
import {
  boardIdFromPath,
  boardViewHref,
  canonicalBoardHref,
  type OrgViewParams,
} from "../scope/views.ts"
import { ErrorNotice } from "../ui/ErrorNotice.tsx"
import { IssueRef } from "../ui/IssueRef.tsx"
import { buttonClass, cardClass, isTypingTarget, pageContainer } from "../ui/primitives.tsx"
import { RepoPaletteProvider } from "../ui/repo-palette.tsx"
import { type ToastInput, useToast } from "../ui/toast.tsx"
import { estimateNotices, estimateSavedNotice } from "./estimate-notices.ts"
import { focusRow, type RowActions, rowOf } from "./PlanRow.tsx"
import { PlanSections } from "./PlanSections.tsx"
import {
  didNotMoveNotice,
  type FailedPlacement,
  missedAs,
  type NotSent,
  notEstimatedNotice,
  placedIssue,
  placementFailedNotice,
  placementNotices,
  readPlansInto,
  retryWithheldNotice,
} from "./place-notices.ts"
import {
  type BacklogEnd,
  estimateSaid,
  findPlanPreview,
  listName,
  localDay,
  type PickedIssue,
  type Placement,
  planItemRef,
  planLists,
  planPreviewMiss,
  planQueryKey,
  planSectionId,
  type ShownPlan,
  sprintLists,
} from "./plan-view.ts"
import { SprintHistory } from "./SprintHistory.tsx"
import { BoardSprints, NewSprintButton, OPEN_BOARD_LINK } from "./SprintSection.tsx"
import { PLAN_SHORTCUTS } from "./shortcuts.ts"
import { useSprintWrites } from "./use-sprint-writes.tsx"

// The panel and its HTML sanitizer load when a preview first opens, not with the page.
const PlanPanel = lazy(() => import("./PlanPanel.tsx").then((m) => ({ default: m.PlanPanel })))

const REFRESH_MS = 60_000
/** How long a row that a menu moved shows where it went. */
const LANDED_MS = 1600

/**
 * The notices that a placement failed, by the issue's identity in its organization
 * (`placementNotices`): a later placement of the issue takes its notice and Retry back as the
 * member makes it, on whichever board's plan it was made, so the notices outlive the page that
 * showed them, and each lets go of what it holds once it leaves. Each is what dismisses its toast.
 */
const failedNotices = placementNotices<{ dismiss: () => void }>((notice) => notice.dismiss())

/**
 * How the member's latest estimate of each issue went, which the issue's preview says to a screen
 * reader (`estimateSaid`), and what dismisses the notice of each that failed, by the issue's
 * identity (`estimateNotices`). An estimate may end after the page that made it is gone, so both
 * outlive it, and whichever Plan page shows the issue's preview says how the estimate went.
 */
const estimates = estimateNotices<() => void>((dismiss) => dismiss())

/** The toast key of an issue: a newer toast about it replaces an older one. */
const aboutIssue = (issue: IdentityKey) => `plan:${issue}`

const LIST_GRID =
  "grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,25rem)] lg:gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,28rem)]"

const PlanSkeleton = () => (
  <div role="status">
    <span className="sr-only">Loading the plan</span>
    <div aria-hidden="true" className={LIST_GRID}>
      {[7, 4].map((rows, section) => (
        <div key={rows} className={`${cardClass} overflow-hidden`}>
          <div className="flex items-center gap-3 border-b border-zinc-100 px-4 py-3 dark:border-zinc-800">
            <span className="size-8 animate-shimmer rounded-lg bg-zinc-200/70 dark:bg-zinc-800" />
            <span className="grid flex-1 gap-1.5">
              <span className="h-3.5 w-20 animate-shimmer rounded bg-zinc-200/70 dark:bg-zinc-800" />
              <span className="h-3 w-44 max-w-full animate-shimmer rounded bg-zinc-200/50 dark:bg-zinc-800/70" />
            </span>
          </div>
          <div className="divide-y divide-zinc-100 dark:divide-zinc-800/80">
            {Array.from({ length: rows }, (_, row) => (
              <div
                // biome-ignore lint/suspicious/noArrayIndexKey: placeholders have no identity
                key={row}
                className="flex items-start gap-3 px-4 py-3"
              >
                <span className="mt-0.5 size-4 animate-shimmer rounded bg-zinc-200/60 dark:bg-zinc-800" />
                <span className="grid flex-1 gap-2">
                  <span
                    className="h-3.5 animate-shimmer rounded bg-zinc-200/70 dark:bg-zinc-800"
                    style={{
                      width: `${50 + ((row * 23 + section * 11) % 40)}%`,
                      animationDelay: `${(row + section) * 80}ms`,
                    }}
                  />
                  <span className="h-3 w-36 animate-shimmer rounded bg-zinc-200/50 dark:bg-zinc-800/70" />
                </span>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  </div>
)

export const PlanPage = ({ org, board }: OrgViewParams) => {
  const [params] = useSearchParams()
  const [, navigate] = useLocation()
  const canonical = canonicalBoardHref("plan", org, board, params)
  useEffect(() => {
    if (canonical !== null) navigate(canonical, { replace: true })
  }, [canonical, navigate])
  const boardId = boardIdFromPath(board)
  return <PlanView key={boardId} org={org} boardId={boardId} />
}

const PlanView = ({ org, boardId }: { org: string; boardId: string }) => {
  const queryClient = useQueryClient()
  const toast = useToast()
  const now = useNow()
  const online = useOnline()
  const [, navigate] = useLocation()
  const [params] = useSearchParams()
  const [dragging, setDragging] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [dismissedFailures, setDismissedFailures] = useState<string | null>(null)
  const [landed, setLanded] = useState<string | null>(null)
  // How the latest estimate of each issue went, which only that issue's preview says.
  const news = useSyncExternalStore(estimates.listen, estimates.news)
  // Where focus goes when the shortcuts dialog closes and what had it before is gone.
  const shortcutsOpener = useRef<HTMLElement | null>(null)
  const openShortcuts = () => {
    const active = document.activeElement
    shortcutsOpener.current =
      active instanceof HTMLElement && active !== document.body
        ? active
        : document.querySelector<HTMLElement>('button[aria-label^="Plan options"]')
    setShortcutsOpen(true)
  }

  const orgs = useQuery({ queryKey: ORGS, queryFn: fetchOrgs })
  const boards = useBoardList(org)
  const planKey = planQueryKey(org, boardId)
  const writeKey = boardWriteKey(org)
  // A refetch that lands during a drag or before a placement is stored would undo it on screen.
  const writing = useIsMutating({ mutationKey: writeKey }) > 0
  const settled = !dragging && !writing
  const plan = useQuery({
    queryKey: planKey,
    queryFn: () => fetchPlan(org, boardId),
    refetchInterval: settled ? REFRESH_MS : false,
    refetchOnWindowFocus: settled,
    refetchOnReconnect: settled,
    refetchOnMount: settled,
  })
  // The plan shows the organization's placements and board moves the server has not stored yet,
  // from the projection every board and plan of the organization shows, so they agree on the
  // order. A plan that answered 404 is left out, since nothing may act on its last answer.
  const { views, writes: queued, queue } = useOrgViews(org)
  const data = views.plans.get(boardId)
  const lists = useMemo(() => (data === undefined ? undefined : planLists(data)), [data])
  // A placement that could not be confirmed says nothing more once a read of its plan shows its
  // issue where the member put it. An estimate that could not be confirmed is said saved, and its
  // notice closes, once a read shows its points, and a saved one someone else changed since is not
  // said again if it comes back.
  useEffect(() => readPlansInto(queryClient, org, failedNotices, estimates), [queryClient, org])
  const boardMissing = plan.error instanceof RequestFailed && plan.error.code === "board_not_found"
  const orgMissing =
    plan.error instanceof RequestFailed &&
    plan.error.status === 404 &&
    plan.error.code === undefined

  // The board and its plan share the last board, so `g b` and `g p` open the same one.
  const loaded = plan.isSuccess
  useEffect(() => {
    if (loaded) rememberBoard(org, boardId)
  }, [loaded, org, boardId])
  // A board deleted while on screen says so in place instead of opening the default board.
  const loadedBefore = plan.data !== undefined
  useEffect(() => {
    if (!boardMissing) return
    const wasLast = forgetBoard(org, boardId)
    if (!wasLast || loadedBefore) return
    toast({
      tone: "info",
      title: "The board you used last is gone",
      detail: "Someone deleted it, so Tabulo opened the default board's plan.",
    })
    navigate(boardViewHref("plan", org, DEFAULT_BOARD_ID), { replace: true })
  }, [boardMissing, org, boardId, loadedBefore, toast, navigate])

  useEffect(() => {
    if (landed === null) return
    const timer = setTimeout(() => setLanded(null), LANDED_MS)
    return () => clearTimeout(timer)
  }, [landed])

  // While a write is pending its end reads the plan again; an answer read now predates the
  // write and would put a placed issue back.
  const refresh = () => {
    if (plan.data === undefined || !writingBoards(queryClient, org)) void plan.refetch()
  }

  // Writes wait while the browser is offline; one notice says so and goes away once it is back.
  const dismissOffline = useRef<(() => void) | null>(null)
  const offlineNotice = (detail: string) => {
    dismissOffline.current?.()
    dismissOffline.current = toast({ tone: "info", title: "You are offline", detail })
  }
  useEffect(() => {
    if (online) {
      dismissOffline.current?.()
      dismissOffline.current = null
    }
  }, [online])

  // Issues whose placement or move the server has not confirmed yet, for example while offline.
  const saving = new Set(queued.map(writtenKey))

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
    const issue = identityKey(data?.org ?? org, picked)
    placeFailed(issue, moveToast({ ...didNotMoveNotice(picked, why), key: aboutIssue(issue) }))
  }

  const place = useMutation({
    // One at a time with the board's writes, in the order the member made them: a placement can
    // name an issue that the one before it put in the backlog, and a later move of the same issue
    // must land last.
    ...placeWrites(
      queryClient,
      org,
      placeIssue,
      { board: fetchBoard, plan: fetchPlan },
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
      const queue = orgQueue(queryClient, org)
      const told = placementFailedNotice(
        placementOutcome({ write, error }, queue),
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
        { write, error },
      )
    },
  })

  const estimate = useMutation({
    // In the one queue with the board's moves and the page's placements: an estimate of a New
    // issue puts it in the backlog, and a placement beside it may follow.
    ...pointsWrites(queryClient, org, setPoints, { board: fetchBoard, plan: fetchPlan }, estimates),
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

  const today = localDay(now)
  const sprintPage = useSprintWrites(org, boardId, {
    read: plan.data,
    plan: data,
    lists,
    changing: queue.changing,
    today,
    offlineNotice,
  })

  /** New sprint where the page has no backlog to show it in, below an empty state's words. */
  const newSprint = (look: string) => (
    <NewSprintButton
      openSprints={data?.sprints.length ?? 0}
      onAdd={sprintPage.actions.add}
      className={`${look} mt-6`}
    />
  )

  /**
   * Sets the estimate of `picked`, the issue whose preview's picker the member opened, queued
   * behind the organization's other writes; every board and plan shows it at once, and a New issue
   * moves to the bottom of the backlog, where the page shows it landed. Its notices tell how it
   * went, and the issue's preview says so to a screen reader. Nothing goes, and a notice says so,
   * when the plan no longer lists that issue under its key (`pickedAs`), as once another issue took
   * its name while the picker was open.
   */
  const estimateItem = (picked: PlanItem, points: number | null) => {
    const shown = shownPlan()
    if (shown === undefined) return
    const item = pickedAs(shown, picked)
    if (item === undefined) {
      const issue = identityKey(data?.org ?? org, picked)
      toast(
        moveToast({
          ...notEstimatedNotice(picked, missedAs(shown, picked)),
          key: `${aboutIssue(issue)}:points`,
        }),
      )
      return
    }
    if (item.plan === null && points !== null) setLanded(item.key)
    const made = itemEstimate(data?.org ?? org, item, points)
    if (!navigator.onLine) {
      offlineNotice(
        `The estimate of ${made.repo}#${made.number} is saved once you are back online.`,
      )
    }
    estimates.saving(made)
    estimate.mutate(madeEstimate(made))
  }

  /** The plan as the page shows it now, with every write of the organization on its way. */
  const shownPlan = () => orgViews(queryClient, org).plans.get(boardId)

  /**
   * A placement of `picked`, an issue the plan shows, from a drop, its row's menu, or its preview.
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

  /**
   * Puts an issue at an end of a list, `toSprint`'s or the backlog's, from its menu or its
   * preview. Focus that was on its row follows it; out of New, it goes to the next New issue, so
   * triage goes on from there.
   */
  const placeIn = (item: ShownCard, toSprint: number | null, end: BacklogEnd) => {
    const shown = shownPlan()
    if (shown === undefined || !isAnswered(item)) return
    const { fresh } = planLists(shown)
    const hadFocus = rowOf(item.key)?.contains(document.activeElement) === true
    const freshIndex = fresh.findIndex((other) => other.key === item.key)
    if (!startPlace({ key: item.key, toSprint, target: { _tag: "End", end } }, item)) return
    setLanded(item.key)
    if (freshIndex !== -1) {
      // Before the row leaves New, so focus never drops to the page.
      if (!hadFocus) return
      const nextNew = fresh.filter((other) => other.key !== item.key)
      const nextFocus = nextNew[Math.min(freshIndex, nextNew.length - 1)]
      if (nextFocus !== undefined) focusRow(nextFocus.key)
      else document.getElementById(`plan-${planSectionId("fresh")}-heading`)?.focus()
      return
    }
    requestAnimationFrame(() => {
      rowOf(item.key)?.scrollIntoView({ block: "nearest", behavior: "smooth" })
      if (hadFocus) focusRow(item.key)
    })
  }

  /**
   * Moves `picked`, the issue the preview's Sprint picker was opened on, to `sprint`, or the
   * backlog for null, at the end the issue as the plan shows it now takes (`pickerEnd`).
   */
  const pickSprint = (picked: PlanItem, sprint: number | null) => {
    const shown = shownPlan()
    if (shown !== undefined) placeIn(picked, sprint, pickerEnd(shown, picked, sprint))
  }

  const preview = useIssuePreview({
    find: (ref) =>
      data === undefined || lists === undefined ? undefined : findPlanPreview(data.org, lists, ref),
    fresh: plan.isFetchedAfterMount && plan.isSuccess,
    missing: (ref) => (data === undefined ? null : planPreviewMiss(data, ref)),
    homeSection: (previewed) => planSectionId(previewed.list),
    render: (previewed, controls) =>
      data !== undefined &&
      lists !== undefined && (
        <PlanPanel
          preview={previewed}
          listed={
            findPlanPreview(data.org, lists, planItemRef(data.org, previewed.item)) !== undefined
          }
          failure={data.failedRepos.find(
            (failed) => failed.repo.toLowerCase() === previewed.item.repo.toLowerCase(),
          )}
          board={data.board}
          columns={data.columns}
          viewerCanArrange={data.viewerCanArrange}
          sprints={lists === undefined ? [] : sprintLists(lists).map((each) => each.sprint)}
          today={today}
          onPlaceIn={placeIn}
          onPickSprint={pickSprint}
          onEstimate={estimateItem}
          estimating={queued.some(
            (write) => write._tag === "Points" && sameIssue(write, previewed.item),
          )}
          estimateSaid={estimateSaid(
            news.get(identityKey(data.org, previewed.item)),
            previewed.item.plan?.points ?? null,
          )}
          onCommented={(key) => storeComment(queryClient, org, key)}
          {...controls}
        />
      ),
    shortcuts: PLAN_SHORTCUTS,
  })
  const previewRef = params.get(PREVIEW_PARAM)
  const selectedKey =
    previewRef === null || data === undefined || lists === undefined
      ? null
      : (findPlanPreview(data.org, lists, previewRef)?.item.key ?? null)

  // Rows are memoized, so they get one actions object for good that calls the latest handlers.
  const latestActions = useRef<RowActions | null>(null)
  latestActions.current = {
    preview: preview.open,
    placeIn,
    copyLink: (item) => copyIssueLink(toast, item.url, "issue"),
  }
  const actions = useMemo<RowActions>(
    () => ({
      preview: (ref, link) => latestActions.current?.preview(ref, link),
      placeIn: (item, toSprint, end) => latestActions.current?.placeIn(item, toSprint, end),
      copyLink: (item) => latestActions.current?.copyLink(item),
    }),
    [],
  )

  // Single-key shortcuts; PLAN_SHORTCUTS lists them.
  const shortcuts = useRef<(event: KeyboardEvent) => void>(() => {})
  shortcuts.current = (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return
    if (isTypingTarget(event.target) || shortcutsOpen || dragging) return
    if (document.querySelector("dialog[open]") !== null) return
    if (event.key === "?") openShortcuts()
    else if (event.key === "r" || event.key === "R") refresh()
    else return
    event.preventDefault()
  }
  useEffect(() => {
    const listener = (event: KeyboardEvent) => shortcuts.current(event)
    document.addEventListener("keydown", listener)
    return () => document.removeEventListener("keydown", listener)
  }, [])

  const orgTitle =
    orgs.data?.find((candidate) => candidate.name.toLowerCase() === org.toLowerCase())?.fullName ||
    org
  // The board's sprints, with their menus, whatever else the page shows instead of its lists, so a
  // member can always manage what keeps the board from being deleted.
  const boardSprints = lists !== undefined && data !== undefined && (
    <BoardSprints
      sprints={sprintLists(lists)}
      activeSprint={lists.active?.sprint ?? null}
      today={today}
      arrangeable={data.viewerCanArrange}
      saving={sprintPage.saving}
      actions={sprintPage.actions}
    />
  )
  const failures = data?.failedRepos ?? []
  const failureId = failures.map((failure) => `${failure.repo}:${failure.message}`).join("|")
  const allFailed =
    data !== undefined && failures.length > 0 && failures.length === data.board.repos.length
  const loadedAt = new Date(plan.dataUpdatedAt).toISOString()
  // After a failed refresh the lists are older than the last attempt, so say when they were read.
  const refreshFailed = data !== undefined && plan.isError && !allFailed
  const updated =
    data === undefined
      ? null
      : plan.isFetching
        ? "Refreshing…"
        : refreshFailed
          ? `Refresh failed, last loaded ${relativeTime(loadedAt, now)}`
          : `Updated ${relativeTime(loadedAt, now)}`
  const defaultName =
    boards.data?.boards.find((listed) => listed.id === DEFAULT_BOARD_ID)?.name ?? DEFAULT_BOARD_NAME

  return (
    <RepoPaletteProvider repos={data?.board.repos ?? []}>
      <main className="flex flex-1 flex-col pb-12">
        <h1 className="sr-only">Plan for {orgTitle}</h1>
        <div className={`${pageContainer} flex flex-1 flex-col`}>
          <div className="flex items-center gap-2 py-3">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <OrgSwitcher org={org} view="plan" />
              {!orgMissing && (
                <>
                  <span aria-hidden="true" className="text-zinc-300 dark:text-zinc-700">
                    /
                  </span>
                  <BoardSwitcher
                    view="plan"
                    org={org}
                    boardId={boardId}
                    name={boardMissing ? "No such board" : data?.board.name}
                  />
                </>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {!online && (
                <span className="mr-1 inline-flex items-center gap-1.5 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900 dark:bg-amber-500/15 dark:text-amber-200">
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-amber-500" />
                  Offline
                </span>
              )}
              {!boardMissing && !orgMissing && (
                <OptionsMenu
                  name="Plan options"
                  updated={updated}
                  refreshing={plan.isFetching}
                  onRefresh={refresh}
                  onShortcuts={openShortcuts}
                />
              )}
            </div>
            <p className="sr-only" aria-live="polite">
              {plan.isFetching ? "Refreshing the plan" : ""}
            </p>
          </div>

          {refreshFailed && (
            <ErrorNotice
              tone="warning"
              title="Could not refresh the plan"
              onRetry={refresh}
              retrying={plan.isFetching}
              className="mb-4"
            >
              {sentence(plan.error?.message ?? "")} The issues shown were loaded{" "}
              <time dateTime={loadedAt} title={absoluteTime(loadedAt)}>
                {relativeTime(loadedAt, now)}
              </time>
              .
            </ErrorNotice>
          )}
          {failures.length > 0 && !allFailed && dismissedFailures !== failureId && (
            <ErrorNotice
              tone="warning"
              title="Could not load some repositories"
              onRetry={refresh}
              retrying={plan.isFetching}
              className="mb-4"
            >
              <FailedRepos failures={failures} onDismiss={() => setDismissedFailures(failureId)} />
            </ErrorNotice>
          )}
          {data !== undefined && !data.viewerCanArrange && (
            <Notice className="mb-4">
              You can view this plan. Only members of {data.org} can rank and triage its issues.
            </Notice>
          )}

          {orgMissing ? (
            <OrgNotFound org={org} view="plan" />
          ) : boardMissing ? (
            <BoardNotFound org={org} view="plan" defaultName={defaultName} />
          ) : data === undefined || lists === undefined ? (
            plan.isError ? (
              <ErrorNotice
                title="Could not load the plan"
                onRetry={refresh}
                retrying={plan.isFetching}
              >
                {plan.error.message}
              </ErrorNotice>
            ) : (
              <PlanSkeleton />
            )
          ) : allFailed ? (
            <>
              <ErrorNotice
                title={
                  failures.length === 1
                    ? `Could not load ${failures[0]?.repo}`
                    : "Could not load any of the repositories"
                }
                onRetry={refresh}
                retrying={plan.isFetching}
              >
                <FailedRepos failures={failures} named={failures.length === 1} />
              </ErrorNotice>
              {data.viewerCanArrange && (
                <div className="flex justify-center">{newSprint(buttonClass.secondary)}</div>
              )}
              <div className="mt-6">{boardSprints}</div>
            </>
          ) : data.board.repos.length === 0 ? (
            <>
              {data.board.unreadableRepos > 0 ? (
                <EmptyBoard
                  title="You cannot read this board's repositories"
                  action={data.viewerCanArrange && newSprint(buttonClass.secondary)}
                >
                  {data.board.name} shows{" "}
                  {data.board.unreadableRepos === 1
                    ? "1 repository"
                    : `${data.board.unreadableRepos} repositories`}{" "}
                  that your Forgejo account cannot read.
                </EmptyBoard>
              ) : (
                <EmptyBoard
                  title="This board has no repositories yet"
                  action={
                    data.viewerCanArrange && (
                      <Link
                        id={OPEN_BOARD_LINK}
                        href={boardViewHref("board", org, boardId)}
                        className={`${buttonClass.primary} mt-6`}
                      >
                        Open the board
                      </Link>
                    )
                  }
                >
                  {data.viewerCanArrange
                    ? `Choose the repositories of ${data.board.name} on the board. Its plan shows their open issues.`
                    : `A member of ${orgTitle} can choose its repositories.`}
                </EmptyBoard>
              )}
              {boardSprints}
            </>
          ) : data.items.length === 0 && data.sprints.length === 0 ? (
            <EmptyBoard
              title="No open issues to plan"
              action={data.viewerCanArrange && newSprint(buttonClass.secondary)}
            >
              When someone opens an issue in one of the board's repositories, it shows up here as
              New.
            </EmptyBoard>
          ) : (
            <PlanSections
              plan={data}
              lists={lists}
              today={today}
              saving={saving}
              sprintsSaving={sprintPage.saving}
              landed={landed}
              selectedKey={selectedKey}
              actions={actions}
              sprintActions={sprintPage.actions}
              onPlace={startPlace}
              onDragChange={(isDragging) => {
                setDragging(isDragging)
                if (isDragging) void queryClient.cancelQueries({ queryKey: planKey })
              }}
            />
          )}
          {!orgMissing && !boardMissing && data !== undefined && (
            <SprintHistory history={sprintPage.history} today={today} />
          )}
        </div>
        {preview.panel}
        {sprintPage.dialogs}
        <ShortcutsDialog
          open={shortcutsOpen}
          onClose={() => setShortcutsOpen(false)}
          returnFocus={shortcutsOpener}
        />
      </main>
    </RepoPaletteProvider>
  )
}
