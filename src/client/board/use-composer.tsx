import { useMutation, useQueryClient } from "@tanstack/react-query"
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { useLocation } from "wouter"
import { createCard } from "../api.ts"
import { boardViewHref } from "../scope/views.ts"
import { IssueRef } from "../ui/IssueRef.tsx"
import { useToast } from "../ui/toast.tsx"
import { createWrites, orgViews, storeBoardCard } from "./board-sync.ts"
import type { CreatableRepo, ShownBoard, ShownCard } from "./board-view.ts"
import { CardComposer } from "./CardComposer.tsx"
import {
  afterCreateFailure,
  askComposer,
  type ComposerAt,
  columnTitle,
  composerHolds,
  composerOf,
  composerRequests,
  composerTitles,
  createdAsMade,
  createdDetail,
  createFailedNotice,
  discardTitle,
  dismissCreateFailure,
  draftRepos,
  editOnBoard,
  keepCreateFailure,
  offeredRepos,
  refuseRepo,
  rememberedComposerRepo,
  showingBoard,
  sprintsNow,
  takeComposerRequest,
} from "./composer.ts"
import { aboutCard } from "./move-notices.ts"
import { draftAfterCreate, madeCreate, type OrgWrite, sendingFrom } from "./writes.ts"

/** What the board page tells its composer each time it renders the board. */
export type ComposerPage = {
  /** The board as the page shows it. */
  readonly board: ShownBoard
  /** Whether the member can add issues to the board now. */
  readonly canCreate: boolean
  /** Whether the filters hide every card, so the board shows no columns. */
  readonly filteredOut: boolean
  /** The repositories a new issue can go to, each with its id (`creatableRepos`). */
  readonly repos: ReadonlyArray<CreatableRepo>
  /** The organization's repositories as its listing names them, each with its id. */
  readonly listed: ReadonlyArray<CreatableRepo>
  /** When the listing answered (`Date.now()`), or 0 while it has not. */
  readonly listedAt: number
  /** Whether the listing answered or failed, so the page can say which repositories it takes. */
  readonly listingRead: boolean
  /** The sprint a new issue joins: the board's active sprint while the board shows only its issues. */
  readonly sprint: { readonly id: number; readonly name: string } | null
  /** Whether the address shows every issue (`sprint=all`), whatever sprint the board has. */
  readonly allIssues: boolean
  /** The organization's writes on their way. */
  readonly pending: ReadonlyArray<OrgWrite>
  readonly offlineNotice: (detail: string) => void
  readonly openCard: (card: ShownCard) => void
  /** Expands `column` when it is collapsed. */
  readonly expand: (column: string) => void
}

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
  // one there, by name and id. Once it leaves the board, or the listing has another repository
  // under its name, the composer asks for one rather than pick another (`composerRepo`).
  const [chosenRepo, setChosenRepo] = useState<CreatableRepo | null>(null)
  // The repository the composer showed when it opened, while the member chose none: the member
  // types for it, so it asks as the chosen one does rather than show another under the name.
  const [openedRepo, setOpenedRepo] = useState<CreatableRepo | null>(null)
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
    // The repository the composer shows as it opens: its title's own, when it keeps one.
    setOpenedRepo(
      composerHolds(
        at(column),
        offeredRepos(org, page.current?.repos ?? [], page.current?.listedAt ?? 0),
        null,
        rememberedRepo,
        page.current?.listed,
      ) ?? null,
    )
    setComposing(column)
    page.current?.expand(column)
  }

  const create = useMutation({
    ...createWrites(queryClient, org, createCard),
    onSuccess: (answer, write) => {
      const { card } = answer
      storeBoardCard(queryClient, org, answer)
      const views = orgViews(queryClient, org)
      const all = page.current?.allIssues === true
      const now = sprintsNow(views.boards.get(write.board), views.plans.get(write.board), all)
      composerTitles.edit({ org, board: write.board, column: write.column }, (title) =>
        draftAfterCreate(title, write.title),
      )
      toast({
        tone: createdAsMade(answer, write) ? "success" : "warning",
        title: (
          <>
            Created <IssueRef repo={card.repo} number={card.number} />
          </>
        ),
        key: aboutCard(card),
        detail: createdDetail(answer, write, now),
        action: { label: "Open", run: () => page.current?.openCard(card) },
      })
    },
    // The composer keeps the title of an issue that was not created, and the member sends it
    // again from there, the one place that makes it. Edit takes them back to it, from wherever
    // they went meanwhile, while the board it was made on still shows its column.
    onError: (error, write) => {
      refuseRepo(queryClient, org, error, write, Date.now())
      const where = { org, board: write.board, column: write.column }
      const edit = () => {
        if (!askComposer(composerOf(org, write))) {
          navigate(boardViewHref("board", org, write.board))
        }
      }
      const made = orgViews(queryClient, org).boards.get(write.board)
      const after = afterCreateFailure(made, write.column, edit)
      keepCreateFailure(where, toast(createFailedNotice(error, write, after)))
    },
  })

  // An Edit asked for a composer of this board: the page takes it once it shows the board, which it
  // passes as it renders (`view`), so this runs after every render.
  useEffect(() => showingBoard({ org, board }), [org, board])
  const requested = useSyncExternalStore(composerRequests.subscribe, composerRequests.current)
  useEffect(() => {
    const shown = page.current
    if (requested === null || shown === undefined) return
    // The request waits while the page cannot say whether the board takes new issues.
    if (editOnBoard(requested, shown)._tag === "Waiting") return
    const asked = takeComposerRequest({ org, board })
    if (asked === null) return
    const edit = editOnBoard(asked, shown)
    switch (edit._tag) {
      case "Waiting":
        return
      case "Open":
        // The title goes where it went before, or to the one the member chose there since, and asks
        // for a repository once that one left (`composerHolds`).
        open(edit.column)
        focusTitle()
        return
      case "ColumnHidden":
        toast({
          tone: "warning",
          title: `The board no longer shows the ${edit.title} column`,
          detail: "The title you typed stays with that column.",
        })
        return
      case "TakesNoIssues":
        toast({
          tone: "warning",
          title: "The board takes no new issues now",
          detail: "Its repositories are archived or did not load.",
        })
        return
      case "FilteredOut":
        toast({
          tone: "info",
          title: "No card matches the filters",
          detail: `Clear the filters to show the ${edit.title} column and its composer.`,
        })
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
    // A repository a new issue was refused for waits for a listing read since (`refuseRepo`).
    const offered = offeredRepos(org, shown.repos, shown.listedAt)
    const repo = composerHolds(
      here,
      offered,
      chosenRepo ?? openedRepo,
      rememberedRepo,
      shown.listed,
    )
    const close = () => {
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
    }
    return (
      <CardComposer
        key={column}
        columnTitle={columnTitle(shown.board, column)}
        title={composerTitles.read(here)}
        onTitleChange={(title) => {
          composerTitles.edit(here, () => title)
          if (repo !== undefined) draftRepos.keep(here, repo)
        }}
        sending={sendingFrom(shown.pending, board, column)}
        repos={offered.map(({ name }) => name)}
        sprint={shown.sprint?.name ?? null}
        repo={repo?.name}
        onRepoChange={(name) => {
          // The member picked a name among those the composer shows now, each with its id.
          const picked = offered.find((each) => each.name === name)
          if (picked === undefined) return
          setChosenRepo(picked)
          draftRepos.keep(here, picked)
          setRememberedRepo(picked)
          rememberedComposerRepo.write(org, picked)
        }}
        onClose={close}
        onDiscard={() => {
          discardTitle(here)
          close()
        }}
        onCreate={(name, title) => {
          // The new issue goes to the repository the composer holds, by its id, never to one that
          // has its name now.
          if (repo === undefined || repo.name !== name) return
          setChosenRepo(repo)
          dismissCreateFailure(here)
          if (!navigator.onLine) {
            shown.offlineNotice("The new issue is created in Forgejo once you are back online.")
          }
          create.mutate(
            madeCreate(
              { org: shown.board.org, board: shown.board.board.id },
              {
                repo: repo.name,
                repoId: repo.repoId,
                title,
                column,
                sprint: shown.sprint?.id ?? null,
              },
              new Date().toISOString(),
            ),
          )
        }}
      />
    )
  }

  return { composing, open, view }
}
