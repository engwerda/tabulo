import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { lazy, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { Link, useLocation, useSearchParams } from "wouter"
import {
  DEFAULT_BOARD_ID,
  DEFAULT_BOARD_NAME,
  type Plan,
  type PlanItem,
  type Sprint,
} from "../../shared/api.ts"
import {
  createSprint,
  deleteSprint,
  fetchOrgs,
  fetchPlan,
  placeIssue,
  RequestFailed,
  setPoints,
  startSprint,
  updateSprint,
} from "../api.ts"
import { BoardSwitcher, useBoardList } from "../board/BoardSwitcher.tsx"
import {
  orgQueue,
  orgViews,
  pendingWrites,
  placeWrites,
  pointsWrites,
  sprintWrites,
  storeComment,
  storePlan,
  storeSprint,
  storeSprintDeleted,
  undoWhenSaved,
  writesAhead,
  writingBoards,
} from "../board/board-sync.ts"
import { boardWriteKey } from "../board/board-view.ts"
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
import { shownIssue } from "../board/projection.ts"
import { useOrgViews } from "../board/use-org-views.ts"
import {
  EstimateOvertaken,
  estimatedAgain,
  type IssueEstimate,
  type IssuePlacement,
  itemEstimate,
  madeEstimate,
  madePlacement,
  madeSprint,
  NeighbourNotSaved,
  notSavedBeside,
  PlacementSkipped,
  type PointsWrite,
  placedAgain,
  planPlacement,
  retryEstimate,
  retryPlacement,
  type SprintFields,
  type SprintWrite,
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
import { focusRow, type RowActions, rowOf } from "./PlanRow.tsx"
import { PlanSections } from "./PlanSections.tsx"
import {
  type BacklogEnd,
  type EstimateNews,
  type EstimateOutcome,
  estimateSaid,
  findPlanPreview,
  listName,
  localDay,
  nextSprintDraft,
  type Placement,
  planItemRef,
  planLists,
  planPreviewMiss,
  planQueryKey,
  planSectionId,
  pointsLabel,
  sprintLists,
  uncontradicted,
} from "./plan-view.ts"
import { SprintDeleteDialog, SprintDialog, type SprintDialogMode } from "./SprintDialog.tsx"
import type { SprintActions } from "./SprintSection.tsx"
import { PLAN_SHORTCUTS } from "./shortcuts.ts"

// The panel and its HTML sanitizer load when a preview first opens, not with the page.
const PlanPanel = lazy(() => import("./PlanPanel.tsx").then((m) => ({ default: m.PlanPanel })))

const REFRESH_MS = 60_000
/** How long a row that a menu moved shows where it went. */
const LANDED_MS = 1600

/**
 * Notices that a placement failed, by card key, which names the organization and the issue. A
 * later placement of the issue takes its notice back once the server stores it, on whichever
 * board's plan it was made, so the notices outlive the page that showed them.
 */
const failedNotices = new Map<string, () => void>()

/**
 * A failed estimate's notice, or the notice its Retry shows while it waits, and the estimates of
 * its issue that the server saved since it failed, which Retry would undo (`retryEstimate`).
 */
type FailedEstimate = {
  readonly savedSince: Array<PointsWrite>
  dismiss: () => void
}

/**
 * The notice of each failed estimate, by card key. A later estimate of the issue takes it back,
 * and its Retry with it, once the server stores it.
 */
const failedEstimates = new Map<string, FailedEstimate>()

/**
 * What each issue's preview says to a screen reader of the issue's latest estimate, by card key
 * (`estimateSaid`). A notice's Retry outlives the page that showed the notice, so the news does
 * too, and whichever Plan page shows the issue's preview says how the estimate went.
 */
let estimateNews: ReadonlyMap<string, EstimateNews> = new Map()
const estimateListeners = new Set<() => void>()

const tellEstimate = (write: Pick<PointsWrite, "key" | "points">, outcome: EstimateOutcome) => {
  estimateNews = new Map(estimateNews).set(write.key, { points: write.points, outcome })
  for (const listener of estimateListeners) listener()
}

/** Forgets each saved estimate that `plan` contradicts (`uncontradicted`). */
const forgetContradicted = (plan: Plan) => {
  const kept = uncontradicted(estimateNews, plan)
  if (kept === estimateNews) return
  estimateNews = kept
  for (const listener of estimateListeners) listener()
}

const listenToEstimates = (listener: () => void) => {
  estimateListeners.add(listener)
  return () => {
    estimateListeners.delete(listener)
  }
}

/** The toast key of an issue: a newer toast about it replaces an older one. */
const aboutIssue = ({ repo, number }: { readonly repo: string; readonly number: number }) =>
  `plan:${repo}#${number}`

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
  const news = useSyncExternalStore(listenToEstimates, () => estimateNews)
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
  // A saved estimate someone else changed since is not said again if it comes back.
  useEffect(() => {
    if (data !== undefined) forgetContradicted(data)
  }, [data])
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

  const placeFailed = (item: Pick<PlanItem, "key">, notice: ToastInput) =>
    failedNotices.set(item.key, toast(notice))

  const didNotMove = (
    item: Pick<PlanItem, "key" | "repo" | "number">,
    beside?: NeighbourNotSaved,
  ) =>
    placeFailed(item, {
      tone: "warning",
      title: (
        <>
          <IssueRef repo={item.repo} number={item.number} /> did not move
        </>
      ),
      detail:
        beside === undefined
          ? "The issues around the place you chose changed before it was saved."
          : notSavedBeside(beside),
      key: aboutIssue(item),
    })

  const place = useMutation({
    // One at a time with the board's writes, in the order the member made them: a placement can
    // name an issue that the one before it put in the backlog, and a later move of the same issue
    // must land last.
    ...placeWrites(queryClient, org, placeIssue),
    onSuccess: (result, { shown, placement }) => {
      failedNotices.get(placement.key)?.()
      failedNotices.delete(placement.key)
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
        key: aboutIssue(shown),
      })
    },
    // The issue goes back to where the plan has it, as it leaves the queue the page shows.
    onError: (error, write) => {
      // A later placement of the same issue decides where it ends, and tells how that went.
      if (placedAgain(write, pendingWrites(queryClient, org))) return
      const { shown } = write
      const again = retryPlacement(write, error, orgQueue(queryClient, org).created)
      // Where a New issue was going, which its notices name.
      const target = listName(shownPlan()?.sprints ?? [], write.placement.toSprint)
      if (error instanceof NeighbourNotSaved) {
        didNotMove(shown, error)
        return
      }
      // The member's earlier placement of the issue, which the plan showed this one after, was
      // not saved, so this one was not sent; its notice told nothing, as this one tells both.
      if (error instanceof PlacementSkipped) {
        const sprints = shownPlan()?.sprints ?? []
        const { after, reason } = error
        placeFailed(shown, {
          tone: "error",
          title: (
            <>
              Could not move <IssueRef repo={shown.repo} number={shown.number} />
            </>
          ),
          detail: [
            `Its move to ${listName(sprints, after.placement.toSprint)} failed,`,
            `so its move to ${listName(sprints, write.placement.toSprint)} was not sent.`,
            sentence(reason.message),
          ].join(" "),
          key: aboutIssue(shown),
          action: { label: "Retry", run: () => sendPlacement(again) },
        })
        return
      }
      // A settings save took the issue's repository off the board, or someone deleted the board,
      // after the member placed it.
      if (
        error instanceof RequestFailed &&
        (error.code === "off_board" || error.code === "board_not_found")
      ) {
        const adding = shown.plan === null
        placeFailed(shown, {
          tone: "warning",
          title: adding
            ? "The board changed before the issue could be added"
            : "The board changed before the move could be saved",
          detail: `${error.code === "off_board" ? sentence(error.message) : "Someone deleted this board meanwhile."} ${shown.repo}#${shown.number} ${adding ? `was not added to ${target}` : "did not move"}.`,
          key: aboutIssue(shown),
        })
        return
      }
      // Someone closed the issue after the plan listed it, and a plan places only open issues.
      if (error instanceof RequestFailed && error.code === "issue_closed") {
        placeFailed(shown, {
          tone: "warning",
          title: (
            <>
              <IssueRef repo={shown.repo} number={shown.number} /> is closed
            </>
          ),
          detail: `It was closed after the plan listed it, so it ${shown.plan === null ? `was not added to ${target}` : "did not move"}.`,
          key: aboutIssue(shown),
        })
        return
      }
      // The same placement would answer 409 again, as with two neighbours that share a rank, so
      // the plan reads itself again, once no write is on its way, and the member places the issue
      // anew.
      if (error instanceof RequestFailed && error.code === "plan_changed") {
        const adding = shown.plan === null
        placeFailed(shown, {
          tone: "warning",
          title: adding
            ? "The plan changed before the issue could be added"
            : "The plan changed before the move could be saved",
          detail: `${shown.repo}#${shown.number} ${adding ? `was not added to ${target}` : "did not move"}. The plan reads itself again to show it as it is now.`,
          key: aboutIssue(shown),
        })
        return
      }
      const name = <IssueRef repo={shown.repo} number={shown.number} />
      placeFailed(shown, {
        tone: "error",
        title:
          shown.plan === null ? (
            <>
              Could not add {name} to {target}
            </>
          ) : (
            <>Could not move {name}</>
          ),
        detail: error.message,
        key: aboutIssue(shown),
        action: { label: "Retry", run: () => sendPlacement(again) },
      })
    },
  })

  const estimate = useMutation({
    // In the one queue with the board's moves and the page's placements: an estimate of a New
    // issue puts it in the backlog, and a placement beside it may follow.
    ...pointsWrites(org, setPoints),
    onSuccess: (result, write) => {
      const failure = failedEstimates.get(write.key)
      failure?.savedSince.push(write)
      failure?.dismiss()
      failedEstimates.delete(write.key)
      storePlan(queryClient, org, result)
      // A later estimate of the same issue on its way decides its points, and says how it went.
      if (!estimatedAgain(write, pendingWrites(queryClient, org))) tellEstimate(write, "saved")
      if (!write.fromNew || result.plan?.points == null) return
      toast({
        tone: "success",
        title: (
          <>
            Added <IssueRef repo={write.repo} number={write.number} /> to the backlog
          </>
        ),
        detail: `Estimated at ${pointsLabel(result.plan.points)}.`,
        key: aboutIssue(write),
      })
    },
    // The issue shows its estimate as the plan has it, as the write leaves the queue.
    onError: (error, write) => {
      // A later estimate of the same issue decides its points, and tells how that went.
      if (estimatedAgain(write, pendingWrites(queryClient, org))) return
      tellEstimate(write, "failed")
      const name = <IssueRef repo={write.repo} number={write.number} />
      // The server refused it, as for an archived or renamed repository, and would again.
      const refused = error instanceof RequestFailed && error.status < 500
      const stays =
        write.fromNew && write.points !== null ? "It stays New." : "It keeps the estimate it had."
      const failure: FailedEstimate = { savedSince: [], dismiss: () => {} }
      failure.dismiss = toast({
        tone: refused ? "warning" : "error",
        title: <>Could not save the estimate of {name}</>,
        detail: `${sentence(error.message)} ${stays}`,
        key: `${aboutIssue(write)}:points`,
        ...(refused
          ? {}
          : {
              action: { label: "Retry", run: () => retryWhenSaved(write, failure) },
            }),
      })
      failedEstimates.set(write.key, failure)
    },
  })

  const sprintName = (write: SprintWrite) =>
    write._tag === "SprintCreate"
      ? write.fields.name
      : (data?.sprints.find((sprint) => sprint.id === write.sprint)?.name ?? "The sprint")

  const sprintWrite = useMutation({
    // In the one queue with the organization's other writes, so a placement made after a sprint
    // was added, started, or deleted reaches the server after it.
    ...sprintWrites(queryClient, org, {
      create: createSprint,
      update: updateSprint,
      start: startSprint,
      delete: deleteSprint,
    }),
    onSuccess: (saved, write) => {
      if (saved !== null) {
        storeSprint(queryClient, org, saved)
        return
      }
      storeSprintDeleted(queryClient, org, write.sprint)
      toast({
        tone: "success",
        title: `Deleted ${sprintName(write)}`,
        detail: "Its issues are back in the backlog, in their order.",
        key: `sprint:${write.sprint}`,
      })
    },
    // The page shows the sprint as the plan has it again, as the write leaves the queue. A 409
    // would answer the same again, so nothing goes again on its own.
    onError: (error, write) => {
      const name = sprintName(write)
      const what =
        write._tag === "SprintCreate"
          ? `add ${name}`
          : write._tag === "SprintUpdate"
            ? `save ${name}`
            : write._tag === "SprintStart"
              ? `start ${name}`
              : `delete ${name}`
      const code = error instanceof RequestFailed ? error.code : undefined
      const detail =
        code === "sprint_not_found"
          ? "Someone deleted it meanwhile."
          : code === "board_not_found"
            ? "Someone deleted this board meanwhile."
            : code === "plan_changed"
              ? write._tag === "SprintStart"
                ? "Another sprint of the board started, or someone changed this one, meanwhile. The plan shows it as it is now."
                : "Someone changed it meanwhile. The plan shows it as it is now."
              : `${sentence(error.message)}${error instanceof RequestFailed && error.status < 500 ? "" : " Try again in a moment."}`
      toast({
        tone: code === undefined ? "error" : "warning",
        title: `Could not ${what}`,
        detail,
        key: `sprint:${write.sprint}`,
      })
    },
  })

  /** Queues a write of a sprint behind the organization's other writes; the plan shows it at once. */
  const sendSprint = (write: SprintWrite) => {
    if (!navigator.onLine) {
      offlineNotice(`${sprintName(write)} is saved once you are back online.`)
    }
    sprintWrite.mutate(write)
  }

  const [sprintDialog, setSprintDialog] = useState<SprintDialogMode | null>(null)
  const [deleting, setDeleting] = useState<Sprint | null>(null)
  const today = localDay(now)
  const sprintActions: SprintActions = {
    add: () => setSprintDialog({ _tag: "Add", draft: nextSprintDraft(data?.sprints ?? [], today) }),
    edit: (sprint) => setSprintDialog({ _tag: "Edit", sprint }),
    start: (sprint) =>
      sendSprint({
        _tag: "SprintStart",
        org,
        board: sprint.board,
        sprint: sprint.id,
        version: sprint.version,
      }),
    remove: setDeleting,
  }
  const saveSprint = (fields: SprintFields) => {
    if (sprintDialog === null) return
    sendSprint(
      sprintDialog._tag === "Add"
        ? madeSprint(org, boardId, fields)
        : {
            _tag: "SprintUpdate",
            org,
            board: sprintDialog.sprint.board,
            sprint: sprintDialog.sprint.id,
            version: sprintDialog.sprint.version,
            fields,
          },
    )
  }
  const sprintsSaving = new Set(
    queue.changing.flatMap((change) => (change._tag === "Sprint" ? [change.write.sprint] : [])),
  )

  /**
   * Queues an estimate behind the organization's other writes; every board and plan shows it at
   * once, and a New issue moves to the bottom of the backlog. Retry names its issue, so it goes
   * whether or not the plan lists it, and the server decides. Its notices tell how it went, and
   * the issue's preview says so to a screen reader.
   */
  const sendEstimate = (made: IssueEstimate) => {
    if (!navigator.onLine) {
      offlineNotice(
        `The estimate of ${made.repo}#${made.number} is saved once you are back online.`,
      )
    }
    tellEstimate(made, "saving")
    estimate.mutate(madeEstimate(made))
  }

  /**
   * Retry of a failed estimate. It goes only once no write of the organization is pending, so
   * whether it puts the issue in the backlog comes from how the pages show the issue once the
   * writes before it ended (`retryEstimate`); until then its notice says so and offers it again,
   * and a later estimate of the issue that the server stores takes that notice back too. It sends
   * nothing once such an estimate was saved, which it would undo, and says so.
   */
  const retryWhenSaved = (write: PointsWrite, failure: FailedEstimate) =>
    undoWhenSaved(
      queryClient,
      org,
      () => {
        const shown = shownIssue(orgViews(queryClient, org), write.key)
        const again = retryEstimate(write, shown, failure.savedSince)
        if (!(again instanceof EstimateOvertaken)) {
          sendEstimate(again)
          return
        }
        const { points } = again.later
        toast({
          tone: "info",
          title: (
            <>
              <IssueRef repo={write.repo} number={write.number} /> keeps its later estimate
            </>
          ),
          detail: `${points === null ? "Its estimate was cleared" : `${pointsLabel(points)} was saved`} after this one failed, so Retry sent nothing.`,
          key: `${aboutIssue(write)}:points`,
        })
      },
      (again) => {
        const online = navigator.onLine
        failure.dismiss = toast({
          tone: "info",
          title: online ? "The plan is still being saved" : "You are offline",
          detail: online
            ? "Try again once it is saved."
            : "Retry works once you are back online and the plan is saved.",
          key: `${aboutIssue(write)}:points`,
          action: { label: "Retry", run: again },
        })
        failedEstimates.set(write.key, failure)
      },
    )

  /** Sets the estimate of an issue the plan shows, from its preview. */
  const estimateItem = (item: PlanItem, points: number | null) => {
    // A New issue it plans shows where it went in the backlog.
    if (item.plan === null && points !== null) setLanded(item.key)
    sendEstimate(itemEstimate(data?.org ?? org, item, points))
  }

  /** The plan as the page shows it now, with every write of the organization on its way. */
  const shownPlan = () => orgViews(queryClient, org).plans.get(boardId)

  /**
   * A placement of an issue the plan shows, from a drop, its row's menu, or its preview. False when
   * it did not start, as when the issues around the place changed, which a notice says.
   */
  const startPlace = (placement: Placement) => {
    const shown = shownPlan()
    const made = shown === undefined ? undefined : planPlacement(shown, placement)
    if (made === undefined) {
      const item = shown?.items.find((each) => each.key === placement.key)
      if (item !== undefined) didNotMove(item)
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
  const sendPlacement = (made: IssuePlacement) => {
    const { repo, number } = made.shown
    if (!navigator.onLine) {
      offlineNotice(`${repo}#${number} takes its place in the plan once you are back online.`)
    }
    place.mutate(madePlacement(made, writesAhead(queryClient, org)))
  }

  /**
   * Puts an issue at an end of a list, `toSprint`'s or the backlog's, from its menu or its
   * preview. Focus that was on its row follows it; out of New, it goes to the next New issue, so
   * triage goes on from there.
   */
  const placeIn = (item: PlanItem, toSprint: number | null, end: BacklogEnd) => {
    const shown = shownPlan()
    if (shown === undefined) return
    const { fresh } = planLists(shown)
    const hadFocus = rowOf(item.key)?.contains(document.activeElement) === true
    const freshIndex = fresh.findIndex((other) => other.key === item.key)
    if (!startPlace({ key: item.key, toSprint, target: { _tag: "End", end } })) return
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
          onPlaceIn={placeIn}
          onEstimate={estimateItem}
          estimating={queued.some(
            (write) => write._tag === "Points" && write.key === previewed.item.key,
          )}
          estimateSaid={estimateSaid(
            news.get(previewed.item.key),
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
          ) : data.board.repos.length === 0 ? (
            data.board.unreadableRepos > 0 ? (
              <EmptyBoard title="You cannot read this board's repositories">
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
            )
          ) : data.items.length === 0 && data.sprints.length === 0 ? (
            <EmptyBoard title="No open issues to plan">
              When someone opens an issue in one of the board's repositories, it shows up here as
              New.
            </EmptyBoard>
          ) : (
            <PlanSections
              plan={data}
              lists={lists}
              today={today}
              saving={saving}
              sprintsSaving={sprintsSaving}
              landed={landed}
              selectedKey={selectedKey}
              actions={actions}
              sprintActions={sprintActions}
              onPlace={startPlace}
              onDragChange={(isDragging) => {
                setDragging(isDragging)
                if (isDragging) void queryClient.cancelQueries({ queryKey: planKey })
              }}
            />
          )}
        </div>
        {preview.panel}
        {sprintDialog !== null && data !== undefined && (
          <SprintDialog
            boardName={data.board.name}
            mode={sprintDialog}
            onSave={saveSprint}
            onClose={() => setSprintDialog(null)}
          />
        )}
        {deleting !== null && (
          <SprintDeleteDialog
            sprint={deleting}
            issues={
              (lists === undefined
                ? 0
                : (sprintLists(lists).find((each) => each.sprint.id === deleting.id)?.items
                    .length ?? 0)) + (data?.unlisted[deleting.id] ?? 0)
            }
            onDelete={() =>
              sendSprint({
                _tag: "SprintDelete",
                org,
                board: deleting.board,
                sprint: deleting.id,
                version: deleting.version,
              })
            }
            onClose={() => setDeleting(null)}
          />
        )}
        <ShortcutsDialog
          open={shortcutsOpen}
          onClose={() => setShortcutsOpen(false)}
          returnFocus={shortcutsOpener}
        />
      </main>
    </RepoPaletteProvider>
  )
}
