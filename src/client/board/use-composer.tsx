import { useMutation, useQueryClient } from "@tanstack/react-query"
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { useLocation } from "wouter"
import type { Board, BoardCard } from "../../shared/api.ts"
import { createCard } from "../api.ts"
import { boardViewHref } from "../scope/views.ts"
import { IssueRef } from "../ui/IssueRef.tsx"
import { useToast } from "../ui/toast.tsx"
import { createWrites, orgViews, storeBoardCard } from "./board-sync.ts"
import { composerRepo } from "./board-view.ts"
import { CardComposer } from "./CardComposer.tsx"
import { aboutCard } from "./card-notices.tsx"
import {
  afterCreateFailure,
  askComposer,
  type ComposerAt,
  composerRequests,
  composerTitles,
  createFailedNotice,
  dismissCreateFailure,
  keepCreateFailure,
  rememberedComposerRepo,
  showingBoard,
  takeComposerRequest,
} from "./composer.ts"
import { draftAfterCreate, madeCreate, type OrgWrite, sendingFrom } from "./writes.ts"

/** What the board page tells its composer each time it renders the board. */
export type ComposerPage = {
  /** The board as the page shows it. */
  readonly board: Board
  /** Whether the member can add issues to the board now. */
  readonly canCreate: boolean
  /** Whether the filters hide every card, so the board shows no columns. */
  readonly filteredOut: boolean
  /** The repositories a new issue can go to. */
  readonly repos: ReadonlyArray<string>
  /** The organization's writes on their way. */
  readonly pending: ReadonlyArray<OrgWrite>
  readonly offlineNotice: (detail: string) => void
  readonly openCard: (card: BoardCard) => void
  /** Expands `column` when it is collapsed. */
  readonly expand: (column: string) => void
}

const columnTitle = (board: Board, key: string) =>
  board.allColumns.find((column) => column.key === key)?.title ?? key

const focusTitle = () =>
  requestAnimationFrame(() =>
    document.querySelector<HTMLTextAreaElement>("textarea[data-composer-title]")?.focus(),
  )

/**
 * The new-issue composer of the board `board`: which column it is open in, the titles typed, the
 * repository chosen, and the new issues it sends. A failed new issue's notice offers Edit, which
 * takes the member back to this board, from wherever they are, and opens the composer with its
 * title (`askComposer`). `view` renders the composer each time the page renders the board.
 */
export const useComposer = (org: string, board: string) => {
  const queryClient = useQueryClient()
  const toast = useToast()
  const [, navigate] = useLocation()
  const [composing, setComposing] = useState<string | null>(null)
  const [rememberedRepo, setRememberedRepo] = useState(() => rememberedComposerRepo.read(org))
  // The repository the member chose for new issues on this page, with the select or by sending
  // one there. Once it leaves the board, the composer asks for one rather than pick another.
  const [chosenRepo, setChosenRepo] = useState<string | null>(null)
  useSyncExternalStore(composerTitles.subscribe, composerTitles.version)
  // Escape or Cancel returns focus to the control that opened the composer; without one, such as
  // after the N key, to the column's + button.
  const opener = useRef<HTMLElement | null>(null)
  // The page as it last rendered the board, which a notice and the effects below act through,
  // since they outlive the render that made them.
  const page = useRef<ComposerPage | undefined>(undefined)
  const at = (column: string): ComposerAt => ({ org, board, column })

  const open = (column: string, from: HTMLElement | null = null) => {
    opener.current = from
    setComposing(column)
    page.current?.expand(column)
  }

  const create = useMutation({
    ...createWrites(queryClient, org, createCard),
    onSuccess: ({ card, orderSaved }, write) => {
      storeBoardCard(queryClient, org, card)
      composerTitles.edit({ org, board: write.board, column: write.column }, (title) =>
        draftAfterCreate(title, write.title),
      )
      toast({
        tone: orderSaved ? "success" : "warning",
        title: (
          <>
            Created <IssueRef repo={card.repo} number={card.number} />
          </>
        ),
        key: aboutCard(card),
        detail: orderSaved
          ? card.title
          : "Its place at the top of the column was not saved, so it may show lower down.",
        action: { label: "Open", run: () => page.current?.openCard(card) },
      })
    },
    // The composer keeps the title of an issue that was not created, and the member sends it
    // again from there, the one place that makes it. Edit takes them back to it, from wherever
    // they went meanwhile, while the board it was made on still shows its column.
    onError: (error, write) => {
      const where = { org, board: write.board, column: write.column }
      const edit = () => {
        if (!askComposer(where)) navigate(boardViewHref("board", org, write.board))
      }
      const made = orgViews(queryClient, org).boards.get(write.board)
      const after = afterCreateFailure(made, write.column, edit)
      keepCreateFailure(where, toast(createFailedNotice(error, write, after)))
    },
  })

  // An Edit asked for a composer of this board: the page takes it, and opens the composer once it
  // shows the board.
  useEffect(() => showingBoard({ org, board }), [org, board])
  const requested = useSyncExternalStore(composerRequests.subscribe, composerRequests.current)
  const asked = useRef<ComposerAt | null>(null)
  useEffect(() => {
    if (requested === null) return
    const taken = takeComposerRequest({ org, board })
    if (taken !== null) asked.current = taken
  }, [requested, org, board])
  useEffect(() => {
    const wanted = asked.current
    const shown = page.current
    if (wanted === null || shown === undefined) return
    asked.current = null
    const title = columnTitle(shown.board, wanted.column)
    if (!shown.board.columns.some((column) => column.key === wanted.column)) {
      toast({
        tone: "warning",
        title: `The board no longer shows the ${title} column`,
        detail: "The title you typed stays with that column.",
      })
    } else if (!shown.canCreate) {
      toast({
        tone: "warning",
        title: "The board takes no new issues now",
        detail: "Its repositories are archived or did not load.",
      })
    } else if (shown.filteredOut) {
      toast({
        tone: "info",
        title: "No card matches the filters",
        detail: `Clear the filters to show the ${title} column and its composer.`,
      })
    } else {
      open(wanted.column)
      focusTitle()
    }
  })

  /**
   * The composer as the page shows `shown`, the board, or null; undefined while the page shows no
   * board. The composer closes once the board stops showing it, as when its column goes or no
   * card matches the filters, rather than open again by itself later.
   */
  const view = (shown: ComposerPage | undefined): ReactNode => {
    page.current = shown
    const column = composing
    if (column === null) return null
    if (
      shown === undefined ||
      !shown.canCreate ||
      shown.filteredOut ||
      !shown.board.columns.some((each) => each.key === column)
    ) {
      setComposing(null)
      return null
    }
    const here = at(column)
    return (
      <CardComposer
        key={column}
        columnTitle={columnTitle(shown.board, column)}
        title={composerTitles.read(here)}
        onTitleChange={(title) => composerTitles.edit(here, () => title)}
        sending={sendingFrom(shown.pending, board, column)}
        repos={shown.repos}
        repo={composerRepo(shown.repos, chosenRepo, rememberedRepo)}
        onRepoChange={(repo) => {
          setChosenRepo(repo)
          setRememberedRepo(repo)
          rememberedComposerRepo.write(org, repo)
        }}
        onClose={() => {
          const from = opener.current
          setComposing(null)
          requestAnimationFrame(() =>
            (from?.isConnected
              ? from
              : document.querySelector<HTMLElement>(
                  `button[aria-label="New issue in ${CSS.escape(columnTitle(shown.board, column))}"]`,
                )
            )?.focus(),
          )
        }}
        onCreate={(repo, title) => {
          setChosenRepo(repo)
          dismissCreateFailure(here)
          if (!navigator.onLine) {
            shown.offlineNotice("The new issue is created in Forgejo once you are back online.")
          }
          create.mutate(
            madeCreate(
              { org: shown.board.org, board: shown.board.board.id },
              { repo, title, column },
              new Date().toISOString(),
            ),
          )
        }}
      />
    )
  }

  return { composing, open, view }
}
