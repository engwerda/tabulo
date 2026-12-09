import {
  useIsMutating,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query"
import { lazy, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Link, useLocation, useSearchParams } from "wouter"
import {
  DEFAULT_BOARD_ID,
  DEFAULT_BOARD_NAME,
  type PlaceIssueRequest,
  type Plan,
  type PlanItem,
} from "../../shared/api.ts"
import { fetchOrgs, fetchPlan, isNotFound, placeIssue, RequestFailed } from "../api.ts"
import { BoardSwitcher, useBoardList } from "../board/BoardSwitcher.tsx"
import { writingBoards } from "../board/board-sync.ts"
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
import { absoluteTime, relativeTime } from "../format.ts"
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
import { ErrorNotice, sentence } from "../ui/ErrorNotice.tsx"
import { IssueRef } from "../ui/IssueRef.tsx"
import { buttonClass, cardClass, isTypingTarget, pageContainer } from "../ui/primitives.tsx"
import { RepoPaletteProvider } from "../ui/repo-palette.tsx"
import { type ToastInput, useToast } from "../ui/toast.tsx"
import { focusRow, type RowActions, rowOf } from "./PlanRow.tsx"
import { PlanSections, SECTION_IDS } from "./PlanSections.tsx"
import {
  type BacklogEnd,
  everyPlanQueryKey,
  findPlanPreview,
  type Placement,
  placedAgain,
  placedPlan,
  placeMutationKey,
  placeRequest,
  placeScope,
  planItemRef,
  planLists,
  planPreviewMiss,
  planQueryKey,
  type QueuedPlacement,
  queuedPlans,
  unsavedNeighbour,
} from "./plan-view.ts"
import { PLAN_SHORTCUTS } from "./shortcuts.ts"

// The panel and its HTML sanitizer load when a preview first opens, not with the page.
const PlanPanel = lazy(() => import("./PlanPanel.tsx").then((m) => ({ default: m.PlanPanel })))

const REFRESH_MS = 60_000
/** How long a row that a menu moved shows where it went. */
const LANDED_MS = 1600

/**
 * A placement on its way to the server. The organization's placements go one at a time in the
 * order the member made them, and each one's request is resolved when its turn comes, on the
 * plan of the board it was made on.
 */
type PlaceWrite = QueuedPlacement & {
  /** The issue as the member saw it. */
  readonly shown: PlanItem
  /** The request as the page showed the plan, for when that plan has left the cache. */
  readonly request: PlaceIssueRequest
  /** The writes on their way when the member made this one, whose placements it was made among. */
  readonly ahead: ReadonlyArray<PlaceWrite>
}

/** A placement that no longer fit the plan when its turn came, so it was not sent. */
class PlaceSkipped extends Error {
  /** The neighbour it was placed beside whose own placement was not saved, when one was. */
  readonly beside: PlanItem | undefined

  constructor(beside: PlanItem | undefined) {
    super("The placement no longer fits the plan")
    this.beside = beside
  }
}

/**
 * Notices that a placement failed, by card key, which names the organization and the issue. A
 * later placement of the issue takes its notice back once the server stores it, on whichever
 * board's plan it was made, so the notices outlive the page that showed them.
 */
const failedNotices = new Map<string, () => void>()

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
  // Placements the server has not stored yet, in the order the member made them.
  const placeKey = placeMutationKey(org)
  const queued = useMutationState({
    filters: { mutationKey: placeKey, status: "pending" },
    select: (mutation) => mutation.state.variables as PlaceWrite,
  })
  /**
   * This board's plan as the page shows it: `answered` with the placements in `writes` on their
   * way, each placed as the plan of the board it was made on will send it.
   */
  const withWrites = useCallback(
    (answered: Plan | undefined, writes: ReadonlyArray<PlaceWrite>) => {
      if (answered === undefined) return undefined
      const plans = new Map<string, Plan>()
      for (const { board } of writes) {
        const cached = queryClient.getQueryData<Plan>(planQueryKey(org, board))
        if (cached !== undefined) plans.set(board, cached)
      }
      plans.set(boardId, answered)
      return queuedPlans(plans, writes).get(boardId)
    },
    [queryClient, org, boardId],
  )
  // A plan that answered 404 keeps its last answer in the cache, which nothing may act on.
  const answered = isNotFound(plan.error) ? undefined : plan.data
  const data = useMemo(() => withWrites(answered, queued), [withWrites, answered, queued])
  const lists = useMemo(() => (data === undefined ? undefined : planLists(data)), [data])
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

  // Issues whose placement the server has not confirmed yet, for example while offline.
  const saving = new Set(queued.map((write) => write.placement.key))

  const placeFailed = (item: Pick<PlanItem, "key">, notice: ToastInput) =>
    failedNotices.set(item.key, toast(notice))

  const didNotMove = (
    item: Pick<PlanItem, "key" | "repo" | "number">,
    beside?: Pick<PlanItem, "repo" | "number">,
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
          : `It was placed next to ${beside.repo}#${beside.number}, which could not be saved.`,
      key: aboutIssue(item),
    })

  const place = useMutation({
    mutationKey: placeKey,
    // One at a time in the order the member made them: a placement can name an issue that the
    // one before it put in the backlog, and a later move of the same issue must land last.
    scope: placeScope(org),
    mutationFn: async ({ board, placement, request: shownRequest, ahead }: PlaceWrite) => {
      const stored = queryClient.getQueryData<Plan>(planQueryKey(org, board))
      const request = stored === undefined ? shownRequest : placeRequest(stored, placement)
      if (request === undefined) {
        // The writes before it that failed, or were skipped in turn, are why it no longer fits.
        // A retry is a new write of the same placement, so a write names one attempt.
        const notSaved = new Set(
          queryClient
            .getMutationCache()
            .findAll({ mutationKey: placeKey, status: "error" })
            .map((mutation) => mutation.state.variables as PlaceWrite),
        )
        const beside = unsavedNeighbour(
          placement,
          ahead.filter((earlier) => notSaved.has(earlier)).map((earlier) => earlier.placement),
        )
        throw new PlaceSkipped(stored?.items.find((item) => item.key === beside))
      }
      return placeIssue(request)
    },
    onSuccess: (result, { shown, placement }) => {
      failedNotices.get(placement.key)?.()
      failedNotices.delete(placement.key)
      // Every plan of the organization shares the one order.
      queryClient.setQueriesData<Plan>({ queryKey: everyPlanQueryKey(org) }, (current) =>
        current === undefined ? current : placedPlan(current, result),
      )
      if (shown.plan !== null) return
      toast({
        tone: "success",
        title: (
          <>
            Added <IssueRef repo={shown.repo} number={shown.number} /> to the backlog
          </>
        ),
        detail: shown.title,
        key: aboutIssue(shown),
      })
    },
    // The issue goes back to where the plan has it, as it leaves the queue the page shows.
    onError: (error, write) => {
      // A later placement of the same issue decides where it ends, and tells how that went.
      if (placedAgain(write, pendingWrites())) return
      const { shown, placement } = write
      if (error instanceof PlaceSkipped) {
        didNotMove(shown, error.beside)
        return
      }
      // The same placement would answer 409 again, as with two neighbours that share a rank, so
      // the plan reloads and the member places the issue anew.
      if (error instanceof RequestFailed && error.code === "plan_changed") {
        placeFailed(shown, {
          tone: "warning",
          title: "Someone changed the plan meanwhile",
          detail: `${shown.repo}#${shown.number} did not move. The plan has been reloaded; try again.`,
          key: aboutIssue(shown),
        })
        return
      }
      const name = <IssueRef repo={shown.repo} number={shown.number} />
      placeFailed(shown, {
        tone: "error",
        title:
          shown.plan === null ? (
            <>Could not add {name} to the backlog</>
          ) : (
            <>Could not move {name}</>
          ),
        detail: error.message,
        key: aboutIssue(shown),
        action: { label: "Retry", run: () => startPlace(placement) },
      })
    },
  })

  /** The placements on their way now, in the order the member made them. */
  const pendingWrites = () =>
    queryClient
      .getMutationCache()
      .findAll({ mutationKey: placeKey, status: "pending" })
      .map((mutation) => mutation.state.variables as PlaceWrite)

  /** The plan as the page shows it now, with every placement on its way. */
  const shownPlan = (writes = pendingWrites()) =>
    withWrites(queryClient.getQueryData<Plan>(planKey), writes)

  /**
   * Shows the placement at once and queues it behind the organization's other placements; a
   * refusal puts the issue back. False when it did not start.
   */
  const startPlace = (placement: Placement) => {
    const writes = pendingWrites()
    const shown = shownPlan(writes)
    const item = shown?.items.find((each) => each.key === placement.key)
    if (shown === undefined || item === undefined) return false
    const request = placeRequest(shown, placement)
    if (request === undefined) {
      didNotMove(item)
      return false
    }
    if (!navigator.onLine) {
      offlineNotice(
        `${item.repo}#${item.number} takes its place in the plan once you are back online.`,
      )
    }
    place.mutate({
      board: boardId,
      placement,
      shown: item,
      request,
      ahead: writes,
    })
    return true
  }

  /**
   * Puts an issue at an end of the backlog, from its menu or its preview. Focus that was on its
   * row follows it within the backlog; out of New, it goes to the next New issue, so triage
   * goes on from there.
   */
  const placeAt = (item: PlanItem, end: BacklogEnd) => {
    const shown = shownPlan()
    if (shown === undefined) return
    const { fresh } = planLists(shown)
    const hadFocus = rowOf(item.key)?.contains(document.activeElement) === true
    const freshIndex = fresh.findIndex((other) => other.key === item.key)
    if (!startPlace({ key: item.key, target: { _tag: "End", end } })) return
    setLanded(item.key)
    if (freshIndex !== -1) {
      // Before the row leaves New, so focus never drops to the page.
      if (!hadFocus) return
      const nextNew = fresh.filter((other) => other.key !== item.key)
      const nextFocus = nextNew[Math.min(freshIndex, nextNew.length - 1)]
      if (nextFocus !== undefined) focusRow(nextFocus.key)
      else document.getElementById(`plan-${SECTION_IDS.fresh}-heading`)?.focus()
      return
    }
    requestAnimationFrame(() => {
      rowOf(item.key)?.scrollIntoView({ block: "nearest", behavior: "smooth" })
      if (hadFocus) focusRow(item.key)
    })
  }

  const bumpComments = (key: string) =>
    queryClient.setQueryData<Plan>(planKey, (current) =>
      current === undefined
        ? current
        : {
            ...current,
            items: current.items.map((item) =>
              item.key === key ? { ...item, comments: item.comments + 1 } : item,
            ),
          },
    )

  const preview = useIssuePreview({
    find: (ref) =>
      data === undefined || lists === undefined ? undefined : findPlanPreview(data.org, lists, ref),
    fresh: plan.isFetchedAfterMount && plan.isSuccess,
    missing: (ref) => (data === undefined ? null : planPreviewMiss(data, ref)),
    homeSection: (previewed) => SECTION_IDS[previewed.list],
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
          onAddToBacklog={(item) => placeAt(item, "bottom")}
          onCommented={bumpComments}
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
    placeAt,
    copyLink: (item) => copyIssueLink(toast, item.url, "issue"),
  }
  const actions = useMemo<RowActions>(
    () => ({
      preview: (ref, link) => latestActions.current?.preview(ref, link),
      placeAt: (item, end) => latestActions.current?.placeAt(item, end),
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
          ) : data.items.length === 0 ? (
            <EmptyBoard title="No open issues to plan">
              When someone opens an issue in one of the board's repositories, it shows up here as
              New.
            </EmptyBoard>
          ) : (
            <PlanSections
              plan={data}
              lists={lists}
              saving={saving}
              landed={landed}
              selectedKey={selectedKey}
              actions={actions}
              onPlace={startPlace}
              onDragChange={(isDragging) => {
                setDragging(isDragging)
                if (isDragging) void queryClient.cancelQueries({ queryKey: planKey })
              }}
            />
          )}
        </div>
        {preview.panel}
        <ShortcutsDialog
          open={shortcutsOpen}
          onClose={() => setShortcutsOpen(false)}
          returnFocus={shortcutsOpener}
        />
      </main>
    </RepoPaletteProvider>
  )
}
