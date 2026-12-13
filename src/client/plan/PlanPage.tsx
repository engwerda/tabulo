import { useIsMutating, useQuery, useQueryClient } from "@tanstack/react-query"
import { lazy, useEffect, useMemo, useRef, useState } from "react"
import { Link, useLocation, useSearchParams } from "wouter"
import {
  DEFAULT_BOARD_ID,
  DEFAULT_BOARD_NAME,
  identityKey,
  type PlanItem,
  sameIssue,
} from "../../shared/api.ts"
import { fetchOrgs, fetchPlan, fetchSprints, RequestFailed } from "../api.ts"
import { BoardSwitcher, useBoardList } from "../board/BoardSwitcher.tsx"
import { holdForDrag, refreshPlanPage, storeComment } from "../board/board-sync.ts"
import { boardWriteKey, cardMountKey, isAnswered, type ShownCard } from "../board/board-view.ts"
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
import { ownerIds } from "../board/projection.ts"
import { useOrgViews } from "../board/use-org-views.ts"
import { pickerEnd, writtenCard } from "../board/writes.ts"
import { EpicTwinsProvider } from "../epics/EpicChip.tsx"
import { absoluteTime, relativeTime, sentence } from "../format.ts"
import { copyIssueLink } from "../issue/copy-link.ts"
import { panelMountKey } from "../issue/panel-issue.ts"
import { issueRef } from "../issue/preview.ts"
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
import { buttonClass, cardClass, isTypingTarget, pageContainer } from "../ui/primitives.tsx"
import { RepoPaletteProvider } from "../ui/repo-palette.tsx"
import { useToast } from "../ui/toast.tsx"
import { focusRow, type RowActions, rowOf } from "./PlanRow.tsx"
import { PlanSections } from "./PlanSections.tsx"
import {
  type BacklogEnd,
  estimateSaid,
  findPlanPreview,
  localDay,
  planItemRef,
  planLists,
  planPageReads,
  planPreviewMiss,
  planQueryKey,
  planSectionId,
  sprintLists,
} from "./plan-view.ts"
import { SprintHistory } from "./SprintHistory.tsx"
import { BoardSprints, NewSprintButton, OPEN_BOARD_LINK } from "./SprintSection.tsx"
import { PLAN_SHORTCUTS } from "./shortcuts.ts"
import { usePlanWrites } from "./use-plan-writes.tsx"
import { useSprintWrites } from "./use-sprint-writes.tsx"

// The panel and its HTML sanitizer load when a preview first opens, not with the page.
const PlanPanel = lazy(() => import("./PlanPanel.tsx").then((m) => ({ default: m.PlanPanel })))

/** How long a row that a menu moved shows where it went. */
const LANDED_MS = 1600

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
  const reads = planPageReads(org, boardId, settled, {
    plan: () => fetchPlan(org, boardId),
    history: () => fetchSprints(org, boardId),
  })
  const plan = useQuery(reads.plan)
  const history = useQuery(reads.history)
  // The plan shows the organization's placements and board moves the server has not stored yet,
  // from the projection every board and plan of the organization shows, so they agree on the
  // order. A plan that answered 404 is left out, since nothing may act on its last answer.
  const { views, writes: queued, queue } = useOrgViews(org)
  const data = views.plans.get(boardId)
  const lists = useMemo(() => (data === undefined ? undefined : planLists(data)), [data])
  const rowEpics = useMemo(() => data?.items.map((item) => item.plan?.epic) ?? [], [data])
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
  const refresh = () => refreshPlanPage(queryClient, org, boardId)

  // Writes wait while the browser is offline; one notice says so and goes away once it is back.
  const dismissOffline = useRef<(() => void) | null>(null)
  // What the end of the member's drag does (`holdForDrag`).
  const dragEnd = useRef<(() => void) | null>(null)
  // A drag the page does not see end, as a keyboard drag the member leaves with the mouse, ends
  // with the page or its board.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the board the drag held
  useEffect(
    () => () => {
      dragEnd.current?.()
      dragEnd.current = null
    },
    [org, boardId],
  )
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

  // Issues whose placement or move the server has not confirmed yet, for example while offline, by
  // `cardMountKey`.
  const saving = new Set(queued.map(writtenCard))

  const { news, shownPlan, startPlace, estimateItem, chooseEpic } = usePlanWrites(org, boardId, {
    offlineNotice,
    landed: setLanded,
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
   * Puts an issue at an end of a list, `toSprint`'s or the backlog's, from its menu or its
   * preview. Focus that was on its row follows it; out of New, it goes to the next New issue, so
   * triage goes on from there.
   */
  const placeIn = (item: ShownCard, toSprint: number | null, end: BacklogEnd) => {
    const shown = shownPlan()
    if (shown === undefined || !isAnswered(item)) return
    const { fresh } = planLists(shown)
    const hadFocus = rowOf(item)?.contains(document.activeElement) === true
    const freshIndex = fresh.findIndex((other) => other.key === item.key)
    if (!startPlace({ key: item.key, toSprint, target: { _tag: "End", end } }, item)) return
    setLanded(cardMountKey(item))
    if (freshIndex !== -1) {
      // Before the row leaves New, so focus never drops to the page.
      if (!hadFocus) return
      const nextNew = fresh.filter((other) => other.key !== item.key)
      const nextFocus = nextNew[Math.min(freshIndex, nextNew.length - 1)]
      if (nextFocus !== undefined) focusRow(nextFocus)
      else document.getElementById(`plan-${planSectionId("fresh")}-heading`)?.focus()
      return
    }
    requestAnimationFrame(() => {
      rowOf(item)?.scrollIntoView({ block: "nearest", behavior: "smooth" })
      if (hadFocus) focusRow(item)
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
    find: (ref, repoId) =>
      data === undefined || lists === undefined
        ? undefined
        : findPlanPreview(data.org, lists, ref, repoId),
    listed: (repo) => ownerIds(org, views.owners, repo),
    fresh: plan.isFetchedAfterMount && plan.isSuccess,
    missing: (ref) => (data === undefined ? null : planPreviewMiss(data, ref)),
    homeSection: (previewed) => planSectionId(previewed.list),
    render: (previewed, controls) =>
      data !== undefined &&
      lists !== undefined && (
        <PlanPanel
          key={panelMountKey(previewed.issue)}
          preview={previewed}
          listed={
            findPlanPreview(
              data.org,
              lists,
              planItemRef(data.org, previewed.item),
              previewed.item.repoId,
            ) !== undefined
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
          onEpic={chooseEpic}
          choosingEpic={queued.some(
            (write) => write._tag === "Epic" && sameIssue(write, previewed.item),
          )}
          onCommented={(issue) => storeComment(queryClient, org, issue)}
          {...controls}
        />
      ),
    shortcuts: PLAN_SHORTCUTS,
  })
  // The row of the issue the preview shows, while the plan lists that issue.
  const selected =
    preview.shown === undefined || data === undefined || lists === undefined
      ? undefined
      : findPlanPreview(data.org, lists, issueRef(preview.shown.issue), preview.shown.issue.repoId)
  const selectedKey = selected?.item.key ?? null

  // Rows are memoized, so they get one actions object for good that calls the latest handlers.
  const latestActions = useRef<RowActions | null>(null)
  latestActions.current = {
    preview: preview.open,
    placeIn,
    copyLink: (url) => copyIssueLink(toast, url, "issue"),
  }
  const actions = useMemo<RowActions>(
    () => ({
      preview: (ref, link) => latestActions.current?.preview(ref, link),
      placeIn: (item, toSprint, end) => latestActions.current?.placeIn(item, toSprint, end),
      copyLink: (url) => latestActions.current?.copyLink(url),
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
            <EpicTwinsProvider org={org} epics={rowEpics} readAt={plan.dataUpdatedAt}>
              <PlanSections
                plan={data}
                lists={lists}
                today={today}
                saving={saving}
                sprintsSaving={sprintPage.saving}
                landed={landed}
                selectedKey={selectedKey}
                actions={actions}
                forgejoLink={preview.forgejoLink}
                sprintActions={sprintPage.actions}
                onPlace={startPlace}
                onDragChange={(isDragging) => {
                  setDragging(isDragging)
                  dragEnd.current?.()
                  dragEnd.current = isDragging ? holdForDrag(queryClient, org, planKey) : null
                }}
              />
            </EpicTwinsProvider>
          )}
          {!orgMissing && !boardMissing && data !== undefined && (
            <SprintHistory history={history} today={today} active={lists?.active != null} />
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
