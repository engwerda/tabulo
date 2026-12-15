import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react"
import { useLocation, useSearchParams } from "wouter"
import {
  type BoardCard,
  type CardUpdateResult,
  DEFAULT_BOARD_ID,
  DEFAULT_BOARD_NAME,
  identityKey,
  MAX_BOARDS,
  sameIssue,
} from "../../shared/api.ts"
import {
  boardReads,
  fetchBoard,
  fetchOrgRepos,
  fetchOrgs,
  fetchPlan,
  fetchSprints,
  moveCard,
  RequestFailed,
  readClock,
  readTimesOf,
  setAssignee,
} from "../api.ts"
import { EpicTwinsProvider } from "../epics/EpicChip.tsx"
import { absoluteTime, relativeTime, sentence } from "../format.ts"
import { copyIssueLink } from "../issue/copy-link.ts"
import { panelMountKey, sentAbout } from "../issue/panel-issue.ts"
import { useForgejoLinks } from "../issue/use-forgejo-links.ts"
import { ShortcutsDialog, usePageShortcuts } from "../palette/ShortcutsDialog.tsx"
import { usePageCommands } from "../palette/use-palette-groups.ts"
import { PlanProperties } from "../plan/PlanProperties.tsx"
import { estimateSaid, localDay, planPageReads, sprintHints } from "../plan/plan-view.ts"
import { usePlanWrites } from "../plan/use-plan-writes.tsx"
import { ORGS, OrgSwitcher } from "../scope/OrgPicker.tsx"
import { forgetBoard, rememberBoard } from "../scope/remembered.ts"
import {
  boardIdFromPath,
  boardViewHref,
  canonicalBoardHref,
  type OrgViewParams,
} from "../scope/views.ts"
import { useViewer } from "../session.ts"
import { browserStorage } from "../stored-data.ts"
import { ErrorNotice } from "../ui/ErrorNotice.tsx"
import { IssueRef } from "../ui/IssueRef.tsx"
import { ColumnsIcon, PlusIcon, SearchIcon } from "../ui/icons.tsx"
import { buttonClass, isTypingTarget, touchTarget } from "../ui/primitives.tsx"
import { RepoPaletteProvider } from "../ui/repo-palette.tsx"
import { useToast } from "../ui/toast.tsx"
import type { CardActions } from "./BoardCardView.tsx"
import { BoardColumns } from "./BoardColumns.tsx"
import { BoardFiltersBar } from "./BoardFiltersBar.tsx"
import { BoardSettingsDialog, type SettingsMode } from "./BoardSettingsDialog.tsx"
import { BoardSprint } from "./BoardSprint.tsx"
import { BoardSwitcher, useBoardList } from "./BoardSwitcher.tsx"
import { boardCommands } from "./board-commands.ts"
import {
  type BoardDraft,
  columnSave,
  draftOf,
  dropColumn,
  placeColumnAsIn,
  toUpdateRequest,
} from "./board-settings.ts"
import { sprintBar } from "./board-sprint.ts"
import {
  dragHolds,
  holdForDrag,
  moveWrites,
  orgQueue,
  orgViews,
  pendingWrites,
  storeBoardCard,
  storeComment,
  undoWhenSaved,
  writesAhead,
  writingBoards,
} from "./board-sync.ts"
import {
  ALL_ISSUES,
  boardQueryKey,
  boardWriteKey,
  CARD_PARAM,
  CARD_REPO_PARAM,
  type CardMove,
  cardRef,
  cardRepoId,
  FILTER_PARAMS,
  isAnswered,
  isFiltered,
  ME,
  matchesFilters,
  panelCard,
  panelCardNow,
  panelCards,
  panelOnBoard,
  panelRepoFailed,
  readFilters,
  type ShownBoard,
  type ShownCard,
  sameKeys,
  settingsMutationKey,
  shownSprint,
  unloadedColumns,
  withCardParams,
  withFilter,
  withoutCardParams,
  withoutFilters,
} from "./board-view.ts"
import { CardPanel, focusCardOrBoard } from "./CardPanel.tsx"
import { moveToast } from "./card-notices.tsx"
import { cardPlan } from "./card-plan.ts"
import { listingRead, newIssueRepos } from "./composer.ts"
import { aboutCard, movedNotice, moveFailedNotice } from "./move-notices.ts"
import {
  BoardNotFound,
  EmptyBoard,
  FailedRepos,
  Notice,
  OptionsMenu,
  OrgNotFound,
  useNow,
  useOnline,
} from "./page-parts.tsx"
import { BOARD_SHORTCUTS } from "./shortcuts.ts"
import { useBoardUpdate } from "./use-board-writes.ts"
import { useComposer } from "./use-composer.tsx"
import { useColumnsInUse, useHeldBoard } from "./use-held-board.ts"
import { useOrgViews } from "./use-org-views.ts"
import {
  boardMove,
  type IssueMove,
  issueMove,
  type MoveOrigin,
  madeMove,
  movedAgain,
  pickerEnd,
  retryMove,
  seenFrom,
  undoMove,
  writtenCard,
} from "./writes.ts"

const REFRESH_MS = 60_000
const WAITING = "Changes waiting"
const WAITING_DETAIL =
  "Someone changed the board. Their changes show once you stop using it. Select to show them now (R)."
const WAITING_DETAIL_ID = "board-changes-waiting-detail"
const NO_COMMANDS: ReturnType<typeof boardCommands> = []

// The command menu gives focus back to where it was as it closes, after its command runs, so a
// command that moves focus waits until the menu has closed.
const afterPaletteCloses = (run: () => void) => () => void window.setTimeout(run)

/**
 * A change to a card's assignees, labels, or milestone. `done` says what happened in the toast
 * ("Added Kind/Bug to api#3"), `issue` names the issue if it fails, and `undo` reverses it.
 */
export type CardUpdate = {
  readonly run: () => Promise<CardUpdateResult>
  readonly done: string
  readonly issue: Pick<BoardCard, "repo" | "repoId" | "number">
  /** Reverses the change, and says what that did ("Removed Kind/Bug from api#3"). */
  readonly undo?: { readonly run: () => Promise<CardUpdateResult>; readonly done: string }
}

const COLUMN_ORDER_TOAST = "columns"

const storage = browserStorage("localStorage")

const collapsedKeyBeforeBoards = (org: string) => `tabulo.board.collapsed.${org.toLowerCase()}`
const collapsedKey = (org: string, board: string) =>
  board === DEFAULT_BOARD_ID
    ? collapsedKeyBeforeBoards(org)
    : `${collapsedKeyBeforeBoards(org)}/${board}`
const readCollapsed = (key: string): ReadonlySet<string> => {
  try {
    const parsed: unknown = JSON.parse(storage.read(key) ?? "[]")
    return new Set(Array.isArray(parsed) ? parsed.filter((key) => typeof key === "string") : [])
  } catch {
    return new Set()
  }
}

const BoardSkeleton = () => (
  <div className="flex h-full gap-3 overflow-hidden px-4 pb-4 sm:px-6" aria-hidden="true">
    {[5, 3, 4, 2, 3].map((count, column) => (
      <div
        // biome-ignore lint/suspicious/noArrayIndexKey: placeholders have no identity
        key={column}
        className="flex min-w-[14.5rem] flex-1 flex-col gap-1.5 rounded-xl bg-zinc-100/70 p-1.5 dark:bg-zinc-900/60"
      >
        <div className="mx-1.5 my-2.5 h-4 w-24 animate-shimmer rounded bg-zinc-200 dark:bg-zinc-800" />
        {Array.from({ length: count }, (_, card) => (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: placeholders have no identity
            key={card}
            className="h-[5.5rem] animate-shimmer rounded-xl border border-zinc-200/70 bg-white dark:border-zinc-800 dark:bg-zinc-900"
            style={{ animationDelay: `${(column + card) * 80}ms` }}
          />
        ))}
      </div>
    ))}
  </div>
)

const NoMatches = ({ query, onClear }: { query: string; onClear: () => void }) => (
  <div className="grid flex-1 place-items-center px-6 pb-16">
    <div className="max-w-sm text-center">
      <div className="mx-auto grid size-12 place-items-center rounded-xl bg-zinc-100 text-zinc-400 dark:bg-zinc-900">
        <SearchIcon className="size-5" />
      </div>
      <h2 className="mt-5 text-base font-semibold tracking-tight">
        {query === "" ? "No cards match the filters" : `No cards match “${query}”`}
      </h2>
      <p className="mt-1.5 text-sm text-zinc-600 dark:text-zinc-400">
        Try other words or fewer filters.
      </p>
      <button type="button" onClick={onClear} className={`${buttonClass.secondary} mt-5`}>
        Clear filters
      </button>
    </div>
  </div>
)

export const BoardPage = ({ org, board }: OrgViewParams) => {
  const [params] = useSearchParams()
  const [, navigate] = useLocation()
  const canonical = canonicalBoardHref("board", org, board, params)
  useEffect(() => {
    if (canonical !== null) navigate(canonical, { replace: true })
  }, [canonical, navigate])
  const boardId = boardIdFromPath(board)
  return <BoardView key={boardId} org={org} boardId={boardId} />
}

const BoardView = ({ org, boardId }: { org: string; boardId: string }) => {
  const queryClient = useQueryClient()
  const toast = useToast()
  const viewer = useViewer()
  const now = useNow()
  const [, navigate] = useLocation()
  const [params, setParams] = useSearchParams()
  const filters = readFilters(params)
  // The search box updates at once; the board catches up without blocking the next keystroke.
  const searchText = useDeferredValue(filters.text)
  const boardFilters = { ...filters, text: searchText }
  const selectedRef = params.get(CARD_PARAM)
  const [dragging, setDragging] = useState(false)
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
  const [dismissedFailures, setDismissedFailures] = useState<string | null>(null)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [settings, setSettings] = useState<SettingsMode | null>(null)
  const [collapsed, setCollapsed] = useState(() => readCollapsed(collapsedKey(org, boardId)))
  const composer = useComposer(org, boardId)
  const { composing } = composer
  const searchInput = useRef<HTMLInputElement>(null)
  // Where focus goes when the shortcuts dialog closes and what had it before is gone: the control
  // it was opened from, or the board's options after a key press from the page.
  const shortcutsOpener = useRef<HTMLElement | null>(null)
  const openShortcuts = () => {
    const active = document.activeElement
    shortcutsOpener.current =
      active instanceof HTMLElement && active !== document.body
        ? active
        : document.querySelector<HTMLElement>('button[aria-label^="Board options"]')
    setShortcutsOpen(true)
  }

  const repos = useQuery({
    queryKey: ["org-repos", org],
    queryFn: ({ client }) => fetchOrgRepos(client, org),
  })
  const orgs = useQuery({ queryKey: ORGS, queryFn: fetchOrgs })
  const boards = useBoardList(org)
  const repoRemoval = useBoardUpdate(org)
  // Column drags save through their own observer, so the pending state of `repoRemoval`
  // stays the repository removal's.
  const columnOrderSave = useBoardUpdate(org)

  const boardKey = boardQueryKey(org, boardId)
  const writeKey = boardWriteKey(org)
  // A refetch that lands during a drag or before a write is stored would undo it on screen.
  const moving = useIsMutating({ mutationKey: writeKey }) > 0
  // Any settings save of the organization, also one from a dialog that already closed. Saves go one
  // at a time in the organization's queue; a second made while the first waits names the version
  // the first makes, so it answers 409 if the first failed.
  const settingsKey = settingsMutationKey(org)
  const savingSettings = useIsMutating({ mutationKey: settingsKey }) > 0
  const settingsSavePending = () => queryClient.isMutating({ mutationKey: settingsKey }) > 0
  const settled = !dragging && !moving
  const board = useQuery({
    queryKey: boardKey,
    queryFn: ({ client }) => fetchBoard(client, org, boardId),
    refetchInterval: settled ? REFRESH_MS : false,
    refetchOnWindowFocus: settled,
    refetchOnReconnect: settled,
    refetchOnMount: settled,
  })
  const columnsArea = useColumnsInUse()
  // Every cached board and plan of the organization shows the organization's moves and placements
  // the server has not confirmed yet, for example while offline, from one projection, so they
  // agree on the order of the cards they share. The cache holds the boards as the server has them.
  // A board that answered 404 is left out, since nothing may act on its last answer. A settings
  // save on its way, a column drag's among them, shows by the settings it sends. The cache takes
  // the server's answer, so a save that fails leaves nothing to put back.
  const { views, writes: queued } = useOrgViews(org)
  const live = views.boards.get(boardId)
  // The filters on a board: its active sprint's cards alone unless the address asks for all.
  const visibleOn = (shown: ShownBoard) => (card: ShownCard) =>
    matchesFilters(card, boardFilters, viewer.login, shown.sprint?.id ?? null)
  // Judged on the live board: a held board keeps showing a column that a settings save hid, and
  // with it the composer, which would hold the board for good.
  const composerShown =
    composing !== null && live?.columns.some((column) => column.key === composing) === true
  const {
    shown: data,
    read: shownRead,
    visible,
    waiting,
    announcement,
    land,
  } = useHeldBoard(
    live,
    board.data,
    {
      using: columnsArea.inUse || composerShown || dragging,
      writing: moving,
      reading: board.isFetching,
      // A failed read counts as fetched in TanStack Query, but shows nothing new.
      fetched: board.isFetchedAfterMount && !board.isError,
    },
    visibleOn,
  )
  const shownBoard = useRef(data)
  shownBoard.current = data
  const cardEpics = useMemo(() => data?.cards.map((card) => card.plan?.epic) ?? [], [data])
  // While a write is pending its end reads the boards again; an answer read now predates the
  // write and would put a moved card back. With no board loaded there is nothing to put back.
  const refresh = () => {
    // A drag holds the board still, and reads it as it ends.
    if (dragHolds(queryClient, boardKey)) return
    if (board.data === undefined || !writingBoards(queryClient, org)) {
      land()
      void board.refetch()
    }
  }
  const boardMissing =
    board.error instanceof RequestFailed && board.error.code === "board_not_found"
  const orgMissing =
    board.error instanceof RequestFailed &&
    board.error.status === 404 &&
    board.error.code === undefined

  const loaded = board.isSuccess
  useEffect(() => {
    if (loaded) rememberBoard(org, boardId)
  }, [loaded, org, boardId])
  // A board deleted while on screen says so in place instead of opening the default board.
  const loadedBefore = board.data !== undefined
  useEffect(() => {
    if (!boardMissing) return
    const wasLast = forgetBoard(org, boardId)
    if (!wasLast || loadedBefore) return
    toast({
      tone: "info",
      title: "The board you used last is gone",
      detail: "Someone deleted it, so Tabulo opened the default board.",
    })
    navigate(boardViewHref("board", org, DEFAULT_BOARD_ID), { replace: true })
  }, [boardMissing, org, boardId, loadedBefore, toast, navigate])

  /** Opens the panel of `card`, naming its repository, or closes it for null. */
  const setCardParam = (card: ShownCard | null, replace: boolean) =>
    setParams(
      (current) => (card === null ? withoutCardParams(current) : withCardParams(current, card)),
      { replace },
    )

  const columnTitle = (key: string) =>
    data?.columns.find((column) => column.key === key)?.title ?? key

  // Writes wait while the browser is offline; one notice says so and goes away once it is back.
  const online = useOnline()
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

  // The card panel's Sprint and Points rows place and estimate the card on the board's plan, as
  // the Plan page does, which the page reads while a card's panel is open.
  useQuery({
    ...planPageReads(org, boardId, settled, {
      plan: () => fetchPlan(queryClient, org, boardId),
      history: () => fetchSprints(org, boardId),
    }).plan,
    enabled: selectedRef !== null,
  })
  const planWrites = usePlanWrites(org, boardId, { offlineNotice, landed: () => {} })
  const today = localDay(now)

  // Cards whose move or placement the server has not confirmed yet, by `cardMountKey`.
  const saving = new Set(queued.map(writtenCard))

  /** This board as it shows before any hold: as the server has it, with the writes on their way. */
  const boardNow = () => orgViews(queryClient, org).boards.get(boardId)

  const move = useMutation({
    ...moveWrites(
      queryClient,
      org,
      (request) => moveCard(queryClient, request),
      boardReads(queryClient),
    ),
    onSuccess: (answer, write) => {
      const { card, was } = answer
      storeBoardCard(queryClient, org, answer)
      // Undo puts the card back where the server says it was.
      const offered =
        write.origin === "undo"
          ? null
          : { label: "Undo", run: () => startUndo(issueMove(write, card, undoMove(card.key, was))) }
      const notice = movedNotice(answer, write, columnTitle, offered)
      if (notice !== null) toast(moveToast(notice))
    },
    onError: (error, write) => {
      // A later move of the card, made on top of this one, is not sent now; its notice tells.
      if (movedAgain(write, pendingWrites(queryClient, org))) return
      const again = retryMove(write, error, orgQueue(queryClient, org).created)
      const retry = {
        label: "Retry",
        run: () => (write.origin === "undo" ? startUndo(again) : sendMove(again, "retry")),
      }
      toast(moveToast(moveFailedNotice(error, write, columnTitle, retry)))
    },
  })

  /**
   * Moves a card the board shows, from a drag, its menu, or its panel; a drag names the repository
   * of the card it picked up (`picked`).
   */
  const notOnBoard = (gone: Pick<ShownCard, "repo" | "repoId" | "number">) => {
    land()
    toast({
      tone: "warning",
      title: (
        <>
          <IssueRef repo={gone.repo} number={gone.number} /> is no longer on this board
        </>
      ),
      detail: "Someone changed it meanwhile, so it did not move.",
      key: aboutCard(gone),
    })
  }

  const startMove = (cardMove: CardMove, picked?: BoardCard) => {
    const current = boardNow()
    const made = current === undefined ? undefined : boardMove(current, cardMove)
    if (made === undefined) {
      const gone = shownBoard.current?.cards.find((candidate) => candidate.key === cardMove.key)
      if (gone !== undefined) notOnBoard(gone)
      return
    }
    // From the column the member sees the card in, so the server refuses a move made on a held
    // layout that is out of date.
    sendMove(seenFrom(made, shownBoard.current, picked), "board")
  }

  /**
   * Sends a move, and offers to put the card back where it was unless the move is an Undo. Undo
   * and Retry go from the column their notice names, never the one the board shows now or one an
   * earlier move of the card on its way puts it in, so the server refuses them when the card moved
   * or closed since; they go whether or not the board shows the card, and the answer lands as any
   * answer does.
   */
  const sendMove = (made: IssueMove, origin: MoveOrigin) => {
    if (!navigator.onLine) {
      offlineNotice(`${made.repo}#${made.number} moves in Forgejo once you are back online.`)
    }
    // The queued move shows in the same render that ends the drag, so the dropped card's overlay
    // settles into its new place rather than flying back to the old one.
    move.mutate(
      madeMove(made, {
        ahead: writesAhead(queryClient, org),
        origin,
        madeAt: new Date().toISOString(),
      }),
    )
  }

  /**
   * Undo, or its Retry, of a move. It goes only once no write of the organization is pending,
   * since the board can show where the rank it names lands only among ranks the server has
   * stored; until then the notice says so and offers it again.
   */
  const startUndo = (undo: IssueMove) =>
    undoWhenSaved(
      queryClient,
      org,
      () => sendMove(undo, "undo"),
      (again) => stillSaving({ label: "Undo", run: again }, aboutCard(undo), navigator.onLine),
    )

  /**
   * Puts a card first in another column, from its menu or panel, before its first planned card
   * whether or not a filter hides it, as a new issue goes, so it shows first in every view. The
   * move names the card the member chose it on (`picked`), as a drag does, so the server refuses
   * it once the board has another repository's issue under its key.
   */
  const moveToTop = (card: ShownCard, toColumn: string) => {
    if (toColumn === card.column) return
    const top = { key: card.key, toColumn, target: { _tag: "End", end: "top" } } as const
    startMove(top, isAnswered(card) ? card : undefined)
  }

  /**
   * `action` comes back on the notice, since the toast that offered it closes when clicked, and
   * the notice takes the place of the toasts keyed `key`. Offline, the writes wait until the
   * member is back online, and so does the action.
   */
  const stillSaving = (
    action?: { readonly label: string; readonly run: () => void },
    key = COLUMN_ORDER_TOAST,
    online = true,
  ) =>
    toast({
      tone: "info",
      title: online ? "The board is still being saved" : "You are offline",
      detail: online
        ? "Try again once it is saved."
        : `${action?.label ?? "It"} works once you are back online and the board is saved.`,
      ...(action === undefined ? {} : { key, action }),
    })

  /**
   * `arrange` runs against the board's newest settings as the member sees them when the save
   * starts, also for Undo and Retry, so they move only this column and never send back an order
   * someone has changed since (`columnSave`). The board shows the order while the save is on its
   * way, and the cache takes the server's answer. `again` is the button that offers it once more
   * when a pending save turns it away.
   */
  const arrangeColumns = (
    key: string,
    arrange: (draft: BoardDraft) => BoardDraft,
    kind: "move" | "undo",
    again: "Undo" | "Retry",
  ) => {
    const current = boardNow()
    if (current === undefined) return
    if (settingsSavePending()) {
      stillSaving({ label: again, run: () => arrangeColumns(key, arrange, kind, again) })
      return
    }
    // A drop places the column among the columns the person sees; on a held order it would save
    // an order nobody chose.
    const shown = shownBoard.current
    if (kind === "move" && shown !== undefined && !sameKeys(shown.allColumns, current.allColumns)) {
      land()
      toast({
        tone: "warning",
        title: "Someone changed the columns meanwhile",
        detail: "The column did not move. The board now shows the columns as they are; try again.",
        key: COLUMN_ORDER_TOAST,
      })
      return
    }
    const save = columnSave(org, current, arrange)
    if (save === undefined) return
    const title = current.allColumns.find((column) => column.key === key)?.title ?? key
    if (!navigator.onLine) {
      offlineNotice(`The ${title} column moves for everyone once you are back online.`)
    }
    // The promise settles even once the page is gone, where mutate's callbacks would not run.
    columnOrderSave.mutateAsync(save.request).then(
      () =>
        toast({
          tone: "success",
          title: kind === "undo" ? `Moved the ${title} column back` : `Moved the ${title} column`,
          key: COLUMN_ORDER_TOAST,
          ...(kind === "undo"
            ? {}
            : {
                action: {
                  label: "Undo",
                  run: () =>
                    arrangeColumns(
                      key,
                      (latest) => placeColumnAsIn(latest, key, save.before),
                      "undo",
                      "Undo",
                    ),
                },
              }),
        }),
      (error: Error) => {
        if (error instanceof RequestFailed && error.code === "board_changed") {
          toast({
            tone: "warning",
            title: "Someone changed the board meanwhile",
            detail: "The columns did not move. The board has been reloaded; try again.",
            key: COLUMN_ORDER_TOAST,
          })
          return
        }
        toast({
          tone: "error",
          title: `Could not move the ${title} column`,
          detail: error.message,
          key: COLUMN_ORDER_TOAST,
          action: {
            label: "Retry",
            run: () =>
              arrangeColumns(
                key,
                (latest) => placeColumnAsIn(latest, key, save.after),
                kind,
                "Retry",
              ),
          },
        })
      },
    )
  }

  const update = useMutation({
    mutationKey: [...writeKey, "update"],
    mutationFn: ({ run, issue }: CardUpdate) =>
      sentAbout(queryClient, { org, repo: issue.repo, repoId: issue.repoId }, run),
    onSuccess: (answer, { done, issue, undo }) => {
      const { card } = answer
      // Every board and plan shows an issue as its newest read has it, so the answer goes on all.
      storeBoardCard(queryClient, org, answer)
      toast({
        tone: "success",
        title: done,
        key: aboutCard(card),
        ...(undo === undefined
          ? {}
          : { action: { label: "Undo", run: () => update.mutate({ ...undo, issue }) } }),
      })
    },
    onError: (error, variables) =>
      toast({
        tone: "error",
        title: `Could not change ${cardRef(variables.issue)}`,
        key: aboutCard(variables.issue),
        detail: error.message,
        action: { label: "Retry", run: () => update.mutate(variables) },
      }),
  })

  const toggleAssigned = (card: ShownCard) => {
    // A new issue on its way shows no assign action.
    if (!isAnswered(card)) return
    const assigned = card.assignees.some((assignee) => assignee.login === viewer.login)
    const set = (to: boolean) => () =>
      setAssignee(queryClient, {
        org,
        repo: card.repo,
        repoId: card.repoId,
        number: card.number,
        login: viewer.login,
        assigned: to,
      })
    update.mutate({
      run: set(!assigned),
      undo: {
        run: set(assigned),
        done: assigned
          ? `Assigned ${card.repo}#${card.number} to you`
          : `Unassigned you from ${card.repo}#${card.number}`,
      },
      issue: card,
      done: assigned
        ? `Unassigned you from ${card.repo}#${card.number}`
        : `Assigned ${card.repo}#${card.number} to you`,
    })
  }

  const toggleCollapsed = (column: string) =>
    setCollapsed((current) => {
      const next = new Set(current)
      if (next.has(column)) next.delete(column)
      else next.add(column)
      storage.write(collapsedKey(org, boardId), JSON.stringify([...next]))
      return next
    })

  const creatable = data === undefined ? [] : newIssueRepos(org, data, repos.data)
  const canCreate = data?.viewerCanArrange === true && creatable.length > 0
  const firstCreatable = data?.columns.find((column) => column._tag !== "Done")
  // The columns whose cards the board's own read did not list: every column while the board shows
  // a repository that read did not list, as one that failed or while a save that adds one waits,
  // and a column that read hid. Empty, they have not loaded yet rather than hold no cards. A held
  // board is judged by the read its cards came from.
  const unloaded = unloadedColumns(data, shownRead)

  // The open card stays the issue of the repository the address names, which an address that names
  // none gets once it shows the card, and stays open while a read fails to load its repository.
  const panelRepoId = cardRepoId(params)
  const keptPanel = useRef<BoardCard | undefined>(undefined)
  const selectedCard =
    selectedRef === null || data === undefined
      ? undefined
      : panelCardNow(data, views.owners, selectedRef, panelRepoId, keptPanel.current).card
  keptPanel.current = selectedCard
  const selectedOnBoard = selectedCard !== undefined && panelOnBoard(live, selectedCard)
  const shownRepoId = selectedCard?.repoId
  // A card's Forgejo address (`forgejoUrl`): none once the newest claim of its name, as a held board
  // shows a card under a name a newer read read as another repository's, names another repository;
  // a card's open menu follows.
  const forgejoLink = useForgejoLinks()
  const cardUrl = (card: ShownCard) =>
    isAnswered(card) ? forgejoLink({ ...card, owner: org }) : null
  const linked = (card: ShownCard) => cardUrl(card) !== null
  const copyLink = (card: ShownCard) => {
    const url = cardUrl(card)
    if (url !== null) copyIssueLink(toast, url, "issue")
  }
  // When the address came to name its card, by the clock reads are dated by: only a board read
  // sent since says the board does not have the issue, so a link to an issue the cached board does
  // not list as that issue waits for the board's next read.
  const askedCard = selectedRef === null ? null : JSON.stringify([selectedRef, panelRepoId ?? null])
  const asked = useRef({ card: null as string | null, at: 0, readAgain: false })
  if (asked.current.card !== askedCard) {
    asked.current = { card: askedCard, at: readClock(), readAgain: false }
  }
  useEffect(() => {
    if (shownRepoId === undefined || panelRepoId !== undefined) return
    setParams(
      (current) => {
        const next = new URLSearchParams(current)
        next.set(CARD_REPO_PARAM, String(shownRepoId))
        return next
      },
      { replace: true },
    )
  }, [shownRepoId, panelRepoId, setParams])
  const selectedColumn =
    selectedCard === undefined || data === undefined || !selectedOnBoard
      ? []
      : panelCards(data.cards, selectedCard, visible)
  // The open card's place among them, and the key the columns mark it by: none when the board does
  // not have the panel's issue, whatever card it has under its key (`panelOnBoard`).
  const selectedIndex =
    selectedCard === undefined
      ? -1
      : selectedColumn.findIndex(
          (card) => card.key === selectedCard.key && card.repoId === selectedCard.repoId,
        )
  const selectedKey = selectedIndex === -1 ? null : (selectedCard?.key ?? null)
  const step = (offset: -1 | 1) => {
    const target = selectedColumn[selectedIndex + offset]
    if (target !== undefined) setCardParam(target, true)
  }
  // What hides the open card from the columns: the filters, or the sprint alone.
  const selectedHidden =
    selectedCard === undefined || visible(selectedCard)
      ? null
      : matchesFilters(selectedCard, { ...boardFilters, sprint: ALL_ISSUES }, viewer.login)
        ? "sprint"
        : "filters"

  /**
   * The open card's sprint, estimate, and epic, which a member sets once the board's plan lists the
   * card;
   * the panel shows and writes them from the issue as the plan lists it now, whatever a held board
   * shows (`cardPlan`). Until then they show as the board knows them, and a sprint the plan does
   * not list as the page's reads name it.
   */
  const planRows = (card: BoardCard) => {
    const { issue, listed, sprint, sprints, points, fresh } = cardPlan(
      views.plans.get(boardId),
      card,
      { org, board: boardId, active: data?.sprint ?? null, boards: boards.data?.boards ?? [] },
    )
    const arrange = data?.viewerCanArrange === true && issue.readOnlyReason === null && listed
    return (
      <PlanProperties
        // A picker belongs to one issue, by its identity, so nothing it holds or says reaches
        // another's panel.
        key={identityKey(org, card)}
        org={data?.org ?? org}
        issue={issue}
        points={points}
        fresh={fresh}
        editable={arrange}
        estimating={queued.some((write) => write._tag === "Points" && sameIssue(write, issue))}
        said={estimateSaid(planWrites.news.get(identityKey(data?.org ?? org, issue)), points)}
        onEstimate={planWrites.estimateItem}
        sprint={sprint}
        sprints={sprints}
        sprintHints={sprintHints(sprints, today)}
        movable={arrange && issue.state === "open"}
        onSprint={(picked, sprint) => {
          const plan = planWrites.shownPlan()
          if (plan === undefined) return
          const target = { _tag: "End", end: pickerEnd(plan, picked, sprint) } as const
          planWrites.startPlace({ key: picked.key, toSprint: sprint, target }, picked)
        }}
        choosingEpic={queued.some((write) => write._tag === "Epic" && sameIssue(write, issue))}
        onEpic={planWrites.chooseEpic}
      />
    )
  }

  // Opening the panel adds a history entry, so Back closes it. Closing goes back to that entry
  // only if the board's address is unchanged since; otherwise it would undo a new filter. A card
  // that arrives through a new entry, from the board or from elsewhere such as the command
  // palette, counts as opened here; one in the address on load, or reached with Back or Forward,
  // does not, since the entry before it may not be this board.
  const pushedFrom = useRef<string | null>(null)
  const boardAddress = () =>
    withoutCardParams(new URLSearchParams(window.location.search)).toString()
  const shownRef = useRef(selectedRef)
  // The address Back or Forward last went to. Captured, so it is known before the router's own
  // listener re-renders the board and runs the effect below.
  const popped = useRef<string | null>(null)
  useEffect(() => {
    const listener = () => {
      popped.current = window.location.href
    }
    window.addEventListener("popstate", listener, { capture: true })
    return () => window.removeEventListener("popstate", listener, { capture: true })
  }, [])
  useEffect(() => {
    const previous = shownRef.current
    shownRef.current = selectedRef
    const viaHistory = popped.current === window.location.href
    popped.current = null
    if (selectedRef === null) pushedFrom.current = null
    else if (previous === null && !viaHistory) pushedFrom.current = boardAddress()
  })
  const openPanel = (card: ShownCard) => setCardParam(card, selectedRef !== null)
  const closePanel = () => {
    if (pushedFrom.current !== null && pushedFrom.current === boardAddress()) {
      window.history.back()
    } else {
      setCardParam(null, true)
    }
    pushedFrom.current = null
    if (selectedCard !== undefined) focusCardOrBoard(selectedCard, selectedCard.column)
  }

  // A card in the address that the board does not have, such as a closed issue's old link. The
  // board as it is now decides, also while the page holds it as the member uses it, and only by a
  // read sent since the address named the card, which waits while a drag holds the board still. A
  // write on its way, whose end reads the board again, may still change what the board shows.
  useEffect(() => {
    if (selectedRef === null || live === undefined || moving) return
    const now = panelCard(live.cards, selectedRef, panelRepoId)
    if (now.card !== undefined) return
    const read = board.data === undefined ? undefined : readTimesOf(board.data)
    if (read === undefined || read.sentAt < asked.current.at) {
      if (!asked.current.readAgain && !board.isFetching && !dragHolds(queryClient, boardKey)) {
        asked.current.readAgain = true
        void board.refetch()
      }
      return
    }
    if (now.replaced) {
      toast({
        tone: "warning",
        title: `${selectedRef} is now another issue`,
        detail: "Its repository was renamed or replaced meanwhile, so Tabulo closed its details.",
      })
      setCardParam(null, true)
      return
    }
    // A repository that failed to load this time keeps its card open until it loads again.
    if (panelRepoFailed(live.failedRepos, views.owners, selectedRef, panelRepoId)) return
    toast({
      tone: "warning",
      title: `${selectedRef} is not on this board`,
      detail: "It may be closed, in a repository the board does not show, or in a hidden column.",
    })
    setCardParam(null, true)
  })

  const openComposer = composer.open

  const toggleMine = () =>
    setParams(
      (current) => {
        const next = new URLSearchParams(current)
        const assignees = next.getAll(FILTER_PARAMS.assignee)
        next.delete(FILTER_PARAMS.assignee)
        const toggled = assignees.includes(ME)
          ? assignees.filter((assignee) => assignee !== ME)
          : [ME, ...assignees]
        for (const assignee of toggled) next.append(FILTER_PARAMS.assignee, assignee)
        return next
      },
      { replace: true },
    )

  // Single-key shortcuts; BOARD_SHORTCUTS lists them.
  usePageShortcuts(BOARD_SHORTCUTS)
  const shortcuts = useRef<(event: KeyboardEvent) => void>(() => {})
  shortcuts.current = (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return
    if (isTypingTarget(event.target) || shortcutsOpen || dragging) return
    if (document.querySelector("dialog[open]") !== null) return
    const key = event.key
    if (key === "?") openShortcuts()
    else if (key === "/") searchInput.current?.focus()
    else if (key === "r" || key === "R") refresh()
    else if (key === "m" || key === "M") toggleMine()
    else if ((key === "n" || key === "N") && canCreate && firstCreatable !== undefined) {
      openComposer(firstCreatable.key)
    } else if (selectedCard !== undefined && (key === "j" || key === "J")) step(1)
    else if (selectedCard !== undefined && (key === "k" || key === "K")) step(-1)
    else if (selectedCard !== undefined && (key === "o" || key === "O")) {
      const url = cardUrl(selectedCard)
      if (url !== null) window.open(url, "_blank", "noreferrer")
    } else if (
      selectedCard !== undefined &&
      (key === "a" || key === "A") &&
      selectedCard.state === "open" &&
      selectedCard.readOnlyReason === null
    ) {
      toggleAssigned(selectedCard)
    } else if (selectedCard !== undefined && key === "Escape") closePanel()
    else return
    event.preventDefault()
  }
  useEffect(() => {
    const listener = (event: KeyboardEvent) => shortcuts.current(event)
    document.addEventListener("keydown", listener)
    return () => document.removeEventListener("keydown", listener)
  }, [])

  // Cards are memoized, so they get one actions object for good that calls the latest handlers.
  const latestActions = useRef<CardActions | null>(null)
  latestActions.current = {
    open: openPanel,
    moveTo: moveToTop,
    toggleAssigned,
    copyLink,
  }
  const actions = useMemo<CardActions>(
    () => ({
      open: (card) => latestActions.current?.open(card),
      moveTo: (card, column) => latestActions.current?.moveTo(card, column),
      toggleAssigned: (card) => latestActions.current?.toggleAssigned(card),
      copyLink: (card) => latestActions.current?.copyLink(card),
    }),
    [],
  )
  // A card's link keeps the board's filters, but not the search text, so typing does not re-render
  // every card.
  const hrefBase = (() => {
    const next = withoutCardParams(params)
    next.delete(FILTER_PARAMS.text)
    return next.toString()
  })()

  const allFailed =
    data !== undefined &&
    data.failedRepos.length > 0 &&
    data.failedRepos.length === data.board.repos.length
  const orgTitle =
    orgs.data?.find((candidate) => candidate.name.toLowerCase() === org.toLowerCase())?.fullName ||
    org
  const canChangeBoards =
    data?.viewerCanArrange ??
    orgs.data?.some((candidate) => candidate.name.toLowerCase() === org.toLowerCase()) === true
  const canEditBoard = data?.viewerCanArrange === true
  const editBoard = (focus?: "repos" | "columns") => {
    if (data === undefined) return
    // The dialog would start from the version that the pending save replaces.
    if (settingsSavePending()) {
      stillSaving({ label: "Edit board", run: () => editBoard(focus) }, undefined, navigator.onLine)
      return
    }
    // The board's newest settings, which a read of its plan may have brought.
    const latest = boardNow() ?? data
    setSettings({ _tag: "Edit", board: latest, ...(focus ? { focus } : {}) })
  }
  const removeFailed = () => {
    if (data === undefined || settingsSavePending()) return
    const failed = new Set(failures.map((failure) => failure.repo.toLowerCase()))
    const loading = data.board.repos.filter((repo) => !failed.has(repo.toLowerCase()))
    repoRemoval.mutate(toUpdateRequest(org, data, { ...draftOf(data), repos: loading }), {
      onSuccess: (saved) =>
        toast({
          tone: "success",
          title: `Removed ${failures.length === 1 ? failures[0]?.repo : `${failures.length} repositories`} from ${saved.name}`,
        }),
      onError: (error) => {
        if (error instanceof RequestFailed && error.code === "board_changed") {
          toast({
            tone: "warning",
            title: "Someone changed the board meanwhile",
            detail: "Nothing was removed. The board has been reloaded; try again.",
          })
        } else {
          toast({ tone: "error", title: "Could not change the board", detail: error.message })
        }
      },
    })
  }
  const clearFilters = () => setParams((current) => withoutFilters(current), { replace: true })

  const failures = data?.failedRepos ?? []
  const failureId = failures.map((failure) => `${failure.repo}:${failure.message}`).join("|")
  const filtered = isFiltered(boardFilters)
  // The sprint the board shows the issues of, which a new issue joins; null while it shows all.
  const sprint = data === undefined ? null : shownSprint(data, filters.sprint)
  const bar = data?.sprint == null ? undefined : sprintBar(data, shownRead, data.sprint)
  const sprintEmpty = sprint !== null && bar?.empty === true
  const showAll = (all: boolean) =>
    setParams((current) => withFilter(current, "sprint", all ? [ALL_ISSUES] : []))
  const shownCount = data === undefined ? 0 : data.cards.filter(visible).length
  const onlyDefaultColumns = data?.allColumns.every((column) => column._tag !== "Status")
  const noMatches = filtered && shownCount === 0 && data !== undefined && data.cards.length > 0
  const composerView = composer.view(
    data === undefined
      ? undefined
      : {
          board: data,
          canCreate,
          filteredOut: noMatches,
          repos: creatable,
          listed: repos.data ?? [],
          listingRead: listingRead(repos),
          sprint,
          allIssues: filters.sprint === ALL_ISSUES,
          pending: queued,
          offlineNotice,
          openCard: openPanel,
          expand: (column) => {
            if (collapsed.has(column)) toggleCollapsed(column)
          },
        },
  )
  const loadedAt = new Date(board.dataUpdatedAt).toISOString()
  // After a failed refresh the cards are older than the last attempt, so say when they were read.
  const refreshFailed = data !== undefined && board.isError && !allFailed
  const updated =
    data === undefined
      ? null
      : board.isFetching
        ? "Refreshing…"
        : refreshFailed
          ? `Refresh failed, last loaded ${relativeTime(loadedAt, now)}`
          : waiting
            ? WAITING
            : `Updated ${relativeTime(loadedAt, now)}`
  // On a phone the board's options sit beside Filters, which leaves the organization's name room.
  const filtersShown =
    data !== undefined && !allFailed && data.board.repos.length > 0 && data.columns.length > 0

  const atBoardLimit = (boards.data?.boards.length ?? 0) >= MAX_BOARDS
  usePageCommands(
    data === undefined
      ? NO_COMMANDS
      : boardCommands({
          filtersShown,
          cards: data.cards,
          filters,
          newIssueColumn:
            canCreate && firstCreatable !== undefined ? columnTitle(firstCreatable.key) : null,
          newIssue: () => {
            if (firstCreatable !== undefined) openComposer(firstCreatable.key)
          },
          toggleMine,
          setFilter: (filter, values) =>
            setParams((current) => withFilter(current, filter, values), { replace: true }),
          clearFilters,
          focusSearch: afterPaletteCloses(() => searchInput.current?.focus()),
          refresh,
          updated: updated ?? "",
          boardName: data.board.name,
          editBoard: canEditBoard ? afterPaletteCloses(() => editBoard()) : null,
          newBoard:
            canChangeBoards && !atBoardLimit
              ? afterPaletteCloses(() => setSettings({ _tag: "Create" }))
              : null,
        }),
  )

  return (
    <RepoPaletteProvider repos={data?.board.repos ?? []}>
      <main className="flex h-[calc(100dvh-3.5rem-1px-var(--tab-bar-height))] min-h-0 flex-col">
        <h1 className="sr-only">Board for {orgTitle}</h1>
        {/*
          One row on a wide screen: scope, search and filters, then the board's actions. Narrower,
          the filters take a row of their own under the scope and actions; on a phone the board's
          options move down beside them.
        */}
        <div
          className={`grid items-center gap-x-2 gap-y-2.5 px-4 pt-3 pb-3 sm:px-6 ${
            filtersShown
              ? "grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[minmax(0,1fr)_auto_auto] min-[84rem]:grid-cols-[auto_minmax(0,1fr)_auto_auto]"
              : "grid-cols-[minmax(0,1fr)_auto]"
          }`}
        >
          <div className="col-start-1 row-start-1 flex min-w-0 items-center gap-1.5">
            <OrgSwitcher org={org} view="board" />
            {!orgMissing && (
              <>
                <span aria-hidden="true" className="text-zinc-300 dark:text-zinc-700">
                  /
                </span>
                <BoardSwitcher
                  view="board"
                  org={org}
                  boardId={boardId}
                  name={boardMissing ? "No such board" : data?.board.name}
                  onEdit={canEditBoard ? () => editBoard() : undefined}
                  onCreate={canChangeBoards ? () => setSettings({ _tag: "Create" }) : undefined}
                />
              </>
            )}
          </div>
          {filtersShown && (
            <>
              <BoardFiltersBar
                cards={data.cards}
                filters={filters}
                setParams={setParams}
                searchInput={searchInput}
                shown={shownCount}
                total={data.cards.length}
                className="col-start-1 row-start-2 sm:col-span-3 min-[84rem]:col-span-1 min-[84rem]:col-start-2 min-[84rem]:row-start-1 min-[84rem]:ml-2"
              />
              <OptionsMenu
                name="Board options"
                updated={updated}
                refreshing={board.isFetching}
                onRefresh={refresh}
                onShortcuts={openShortcuts}
                className="col-start-2 row-start-2 self-start sm:row-start-1 sm:self-center min-[84rem]:col-start-3"
              />
            </>
          )}
          <div
            className={`col-start-2 row-start-1 flex shrink-0 items-center justify-end gap-1 ${
              filtersShown ? "sm:col-start-3 min-[84rem]:col-start-4" : ""
            }`}
          >
            {waiting && (
              <>
                <button
                  type="button"
                  onClick={(event) => {
                    const button = event.currentTarget
                    refresh()
                    // Showing the changes removes the button; focus stays in the header.
                    requestAnimationFrame(() => {
                      if (!button.isConnected && document.activeElement === document.body) {
                        document
                          .querySelector<HTMLElement>('button[aria-label^="Board options"]')
                          ?.focus()
                      }
                    })
                  }}
                  title={WAITING_DETAIL}
                  aria-describedby={WAITING_DETAIL_ID}
                  className="mr-1 inline-flex items-center gap-1.5 rounded-full bg-indigo-50 px-2 py-0.5 text-xs font-medium whitespace-nowrap text-indigo-800 transition hover:bg-indigo-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500 dark:bg-indigo-500/15 dark:text-indigo-200 dark:hover:bg-indigo-500/25"
                >
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-indigo-500" />
                  {WAITING}
                </button>
                <span id={WAITING_DETAIL_ID} hidden>
                  {WAITING_DETAIL}
                </span>
              </>
            )}
            {!online && (
              <span className="mr-1 inline-flex items-center gap-1.5 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900 dark:bg-amber-500/15 dark:text-amber-200">
                <span aria-hidden="true" className="size-1.5 rounded-full bg-amber-500" />
                Offline
              </span>
            )}
            {!filtersShown && !boardMissing && !orgMissing && (
              <OptionsMenu
                name="Board options"
                updated={updated}
                refreshing={board.isFetching}
                onRefresh={refresh}
                onShortcuts={openShortcuts}
              />
            )}
            {canCreate && firstCreatable !== undefined && (
              <button
                type="button"
                onClick={(event) => openComposer(firstCreatable.key, event.currentTarget)}
                className={`${buttonClass.primary} ${touchTarget} ml-1 max-sm:w-8 max-sm:px-0`}
                title="New issue (N)"
              >
                <PlusIcon className="size-4" />
                <span className="max-sm:sr-only">New issue</span>
              </button>
            )}
          </div>
          <p className="sr-only" aria-live="polite">
            {board.isFetching ? "Refreshing board" : ""}
          </p>
          <p className="sr-only" aria-live="polite">
            {announcement !== null && <span key={announcement.id}>{announcement.text}</span>}
          </p>
        </div>

        {filtersShown && data.sprint !== null && bar !== undefined && (
          <BoardSprint
            sprint={data.sprint}
            bar={bar}
            today={today}
            all={sprint === null}
            onShowAll={showAll}
            className="mx-4 mb-3 sm:mx-6"
          />
        )}
        {filtersShown && sprintEmpty && !filtered && (
          <Notice className="mx-4 mb-3 sm:mx-6">
            {data.sprint?.name} has no issues on this board yet. Add some on the{" "}
            <a
              href={boardViewHref("plan", org, boardId)}
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return
                event.preventDefault()
                navigate(boardViewHref("plan", org, boardId))
              }}
              className="font-medium text-indigo-600 hover:underline dark:text-indigo-400"
            >
              Plan page
            </a>
            , create one here, or{" "}
            <button
              type="button"
              onClick={() => showAll(true)}
              className="font-medium text-indigo-600 hover:underline dark:text-indigo-400"
            >
              show all issues
            </button>
            .
          </Notice>
        )}
        {refreshFailed && (
          <ErrorNotice
            tone="warning"
            title="Could not refresh the board"
            onRetry={refresh}
            retrying={board.isFetching}
            className="mx-4 mb-3 sm:mx-6"
          >
            {sentence(board.error?.message ?? "")} The cards shown were loaded{" "}
            <time dateTime={loadedAt} title={absoluteTime(loadedAt)}>
              {relativeTime(loadedAt, now)}
            </time>
            .
          </ErrorNotice>
        )}
        {failures.length > 0 &&
          failures.length < (data?.board.repos.length ?? 0) &&
          dismissedFailures !== failureId && (
            <ErrorNotice
              tone="warning"
              title="Could not load some repositories"
              onRetry={refresh}
              retrying={board.isFetching}
              className="mx-4 mb-3 sm:mx-6"
            >
              <FailedRepos
                failures={failures}
                action={
                  canChangeBoards
                    ? {
                        label: repoRemoval.isPending
                          ? "Removing…"
                          : `Remove ${failures.length === 1 ? "it" : "them"} from the board`,
                        run: removeFailed,
                        pending: savingSettings,
                      }
                    : undefined
                }
                onDismiss={() => setDismissedFailures(failureId)}
              />
            </ErrorNotice>
          )}
        {data !== undefined && !data.viewerCanArrange && (
          <Notice className="mx-4 mb-3 sm:mx-6">
            You can view this board. Only members of {data.org} can move cards, add issues, and
            change boards.
          </Notice>
        )}
        {onlyDefaultColumns && (
          <Notice className="mx-4 mb-3 sm:mx-6">
            <span className="flex items-center gap-1.5">
              <ColumnsIcon className="size-4 text-zinc-400" />
              Add exclusive labels such as{" "}
              <code className="font-mono text-xs">Status/In Progress</code> to {org} in Forgejo to
              get more columns between Todo and Done.
            </span>
          </Notice>
        )}

        {/* The board area, under the toolbar: on a wide screen the card panel sits inside it. */}
        <div className="relative flex min-h-0 flex-1 flex-col">
          {orgMissing ? (
            <OrgNotFound org={org} view="board" />
          ) : boardMissing ? (
            <BoardNotFound
              org={org}
              view="board"
              defaultName={
                boards.data?.boards.find((listed) => listed.id === DEFAULT_BOARD_ID)?.name ??
                DEFAULT_BOARD_NAME
              }
            />
          ) : data === undefined ? (
            board.isError ? (
              <ErrorNotice
                title="Could not load the board"
                onRetry={refresh}
                retrying={board.isFetching}
                className="mx-4 sm:mx-6"
              >
                {board.error.message}
              </ErrorNotice>
            ) : (
              <div className="min-h-0 flex-1">
                <BoardSkeleton />
              </div>
            )
          ) : allFailed ? (
            <ErrorNotice
              title={
                data.failedRepos.length === 1
                  ? `Could not load ${data.failedRepos[0]?.repo}`
                  : "Could not load any of the repositories"
              }
              onRetry={refresh}
              retrying={board.isFetching}
              className="mx-4 sm:mx-6"
            >
              <FailedRepos
                failures={data.failedRepos}
                named={data.failedRepos.length === 1}
                action={
                  canChangeBoards
                    ? { label: "Choose other repositories", run: () => editBoard("repos") }
                    : undefined
                }
              />
            </ErrorNotice>
          ) : data.board.repos.length === 0 ? (
            data.board.unreadableRepos > 0 ? (
              <EmptyBoard
                title="You cannot read this board's repositories"
                action={
                  canChangeBoards && (
                    <button
                      type="button"
                      onClick={() => editBoard("repos")}
                      className={`${buttonClass.secondary} mt-6`}
                    >
                      Edit board
                    </button>
                  )
                }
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
                  canChangeBoards && (
                    <button
                      type="button"
                      onClick={() => editBoard("repos")}
                      className={`${buttonClass.primary} mt-6`}
                    >
                      Choose repositories
                    </button>
                  )
                }
              >
                {canChangeBoards
                  ? `Choose the repositories of ${data.board.name}. Everyone who opens it sees their issues.`
                  : `A member of ${orgTitle} can choose its repositories.`}
              </EmptyBoard>
            )
          ) : data.columns.length === 0 ? (
            <EmptyBoard
              title="Every column of this board is hidden"
              action={
                canChangeBoards && (
                  <button
                    type="button"
                    onClick={() => editBoard("columns")}
                    className={`${buttonClass.primary} mt-6`}
                  >
                    Edit board
                  </button>
                )
              }
            >
              {canChangeBoards
                ? "Show at least one column in the board's settings."
                : `A member of ${orgTitle} can show them again.`}
            </EmptyBoard>
          ) : noMatches ? (
            <NoMatches query={boardFilters.text.trim()} onClear={clearFilters} />
          ) : (
            <div ref={columnsArea.ref} {...columnsArea.handlers} className="min-h-0 flex-1">
              <EpicTwinsProvider org={org} epics={cardEpics} readAt={board.dataUpdatedAt}>
                <BoardColumns
                  board={data}
                  unloaded={unloaded}
                  saving={saving}
                  panelOpen={selectedCard !== undefined}
                  visible={visible}
                  hidden={filtered ? "filters" : sprint !== null ? "sprint" : null}
                  viewer={viewer.login}
                  selectedKey={selectedKey}
                  collapsed={collapsed}
                  onToggleCollapsed={toggleCollapsed}
                  composing={canCreate ? composing : null}
                  onCompose={openComposer}
                  canCreate={canCreate}
                  composer={composerView}
                  actions={actions}
                  linked={linked}
                  hrefBase={hrefBase}
                  onMove={(cardMove, picked) => startMove(cardMove, picked)}
                  onStayed={(picked) => {
                    // The board as it is now, not as the page holds it while the member uses it.
                    const now = boardNow()?.cards.find((card) => card.key === picked.key)
                    if (now === undefined || !sameIssue(now, picked)) notOnBoard(picked)
                  }}
                  onArrange={(key, overKey) =>
                    arrangeColumns(key, (draft) => dropColumn(draft, key, overKey), "move", "Retry")
                  }
                  columnsLocked={savingSettings}
                  onDragChange={(isDragging) => {
                    setDragging(isDragging)
                    dragEnd.current?.()
                    dragEnd.current = isDragging ? holdForDrag(queryClient, org, boardKey) : null
                  }}
                />
              </EpicTwinsProvider>
            </div>
          )}

          {data !== undefined && selectedCard !== undefined && (
            <CardPanel
              key={panelMountKey(selectedCard)}
              org={data.org}
              card={selectedCard}
              columns={data.columns}
              viewer={viewer.login}
              movable={
                data.viewerCanArrange && selectedCard.readOnlyReason === null && selectedOnBoard
              }
              position={{
                index: selectedIndex,
                count: selectedColumn.length,
                hidden: selectedHidden,
              }}
              plan={planRows(selectedCard)}
              onStep={step}
              onMoveTo={(column) => moveToTop(selectedCard, column)}
              onToggleAssigned={() => toggleAssigned(selectedCard)}
              onUpdate={(change) => update.mutate(change)}
              onCommented={(issue) => storeComment(queryClient, org, issue)}
              updating={update.isPending}
              onClose={closePanel}
            />
          )}
        </div>
        {settings !== null && (
          <BoardSettingsDialog org={org} mode={settings} onClose={() => setSettings(null)} />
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
