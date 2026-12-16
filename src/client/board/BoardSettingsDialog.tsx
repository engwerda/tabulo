import { useQuery, useQueryClient } from "@tanstack/react-query"
import { type FormEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react"
import { useLocation } from "wouter"
import { DEFAULT_BOARD_ID, MAX_BOARD_NAME, MAX_REPOS } from "../../shared/api.ts"
import { fetchBoard, fetchOrgRepos, RequestFailed } from "../api.ts"
import { sentence } from "../format.ts"
import { RepoChecklist } from "../scope/RepoPicker.tsx"
import { forgetBoard } from "../scope/remembered.ts"
import { boardViewHref } from "../scope/views.ts"
import { ErrorNotice } from "../ui/ErrorNotice.tsx"
import { LockIcon, XIcon } from "../ui/icons.tsx"
import { buttonClass, inputClass } from "../ui/primitives.tsx"
import { useToast } from "../ui/toast.tsx"
import { focusNextBoardSwitcher } from "./BoardSwitcher.tsx"
import {
  type BoardDraft,
  columnRows,
  type DraftField,
  type DraftProblem,
  describeFields,
  draftOf,
  draftProblem,
  isDirty,
  moveColumn,
  NEW_BOARD_DRAFT,
  rebaseDraft,
  type SettingsBase,
  setColumnHidden,
  settingsBusy,
  toCreateRequest,
  toUpdateRequest,
} from "./board-settings.ts"
import { readAfterRequests } from "./board-sync.ts"
import { boardListQueryKey, type ShownBoard } from "./board-view.ts"
import { ColumnSettings } from "./ColumnSettings.tsx"
import { useBoardWrites } from "./use-board-writes.ts"

export type SettingsMode =
  | { readonly _tag: "Create" }
  | {
      readonly _tag: "Edit"
      readonly board: ShownBoard
      readonly focus?: "repos" | "columns"
    }

const isCode = (error: unknown, code: string) =>
  error instanceof RequestFailed && error.code === code

const sectionTitle = "text-sm font-medium text-zinc-900 dark:text-zinc-50"
const dangerButton =
  "inline-flex h-8 pointer-coarse:h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-red-600 px-3 text-sm font-medium text-white shadow-sm shadow-red-600/20 transition hover:bg-red-500 active:bg-red-700 aria-disabled:opacity-60 dark:bg-red-500 dark:hover:bg-red-400"
const quietDangerButton =
  "inline-flex h-8 pointer-coarse:h-11 items-center justify-center whitespace-nowrap rounded-lg px-2.5 text-sm font-medium text-red-600 transition hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
const sectionHint = "mt-0.5 text-xs text-zinc-500 dark:text-zinc-400"
const CLASH_TITLE = "Someone else saved this board while you edited it"

export const BoardSettingsDialog = ({
  org,
  mode,
  onClose,
}: {
  readonly org: string
  readonly mode: SettingsMode
  readonly onClose: () => void
}) => {
  const id = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const nameInput = useRef<HTMLInputElement>(null)
  const reposSection = useRef<HTMLElement>(null)
  const repoSearch = useRef<HTMLInputElement>(null)
  const firstColumnBox = useRef<HTMLInputElement>(null)
  const deleteButton = useRef<HTMLButtonElement>(null)
  const keepButton = useRef<HTMLButtonElement>(null)
  const dragging = useRef(false)
  const [announcer, setAnnouncer] = useState<HTMLDialogElement | null>(null)
  const startAt = useRef(mode._tag === "Edit" ? mode.focus : undefined)
  const queryClient = useQueryClient()
  const toast = useToast()
  const [, navigate] = useLocation()
  const writes = useBoardWrites(org)
  const orgRepos = useQuery({
    queryKey: ["org-repos", org],
    queryFn: ({ client }) => fetchOrgRepos(client, org),
  })

  const [base, setBase] = useState<SettingsBase | null>(mode._tag === "Edit" ? mode.board : null)
  const [draft, setDraft] = useState<BoardDraft>(() =>
    base === null ? NEW_BOARD_DRAFT : draftOf(base),
  )
  const [clash, setClash] = useState<{
    readonly theirChanges: ReadonlyArray<DraftField>
    readonly during: "save" | "delete"
  } | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [problemShown, setProblemShown] = useState(false)
  // Focus moves to the field after it says what is wrong with it, so a screen reader reads that.
  const [focusRequest, setFocusRequest] = useState<Pick<DraftProblem, "field"> | null>(null)
  useEffect(() => {
    if (focusRequest === null) return
    if (focusRequest.field === "name") nameInput.current?.focus()
    else (repoSearch.current ?? reposSection.current)?.focus()
  }, [focusRequest])
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  // The reload after a refusal as changed is on its way (`settingsBusy`), and what stops it as the
  // dialog closes.
  const [reloading, setReloading] = useState(false)
  const reload = useRef<AbortController | null>(null)
  useEffect(() => () => reload.current?.abort(), [])
  const confirmShown = useRef(false)
  useEffect(() => {
    if (confirmingDelete) keepButton.current?.focus()
    else if (confirmShown.current) deleteButton.current?.focus()
    confirmShown.current = confirmingDelete
  }, [confirmingDelete])

  const unreadable = base?.board.unreadableRepos ?? 0
  const kept = draft.dropUnreadable ? 0 : unreadable
  const problem = draftProblem(draft, unreadable)
  const busy = settingsBusy({
    creating: writes.create.isPending,
    saving: writes.update.isPending,
    deleting: writes.remove.isPending,
    reloading,
  })
  const pending = busy !== null
  const dirty =
    base === null ? draft.name.trim() !== "" || draft.repos.length > 0 : isDirty(base, draft)

  useLayoutEffect(() => {
    const element = dialog.current
    if (element === null || element.open) return
    element.showModal()
    setAnnouncer(element)
    if (startAt.current === "repos") {
      ;(repoSearch.current ?? reposSection.current)?.focus()
    } else if (startAt.current === "columns") {
      firstColumnBox.current?.focus()
    } else {
      nameInput.current?.focus()
    }
  }, [])

  const close = () => dialog.current?.close()
  // A write's answer comes from its `mutateAsync` promise, which settles after the dialog is gone
  // too, where callbacks given to `mutate` would not run. The dialog can close while a write is in
  // flight; its answer then shows as a toast and opens no board.
  const isOpen = () => dialog.current?.open === true

  const fail = (title: string, message: string) => {
    if (isOpen()) setFailure(sentence(message))
    else toast({ tone: "error", title, detail: sentence(message) })
  }

  const openBoard = (board: string, replace: boolean) => {
    if (!isOpen()) return
    focusNextBoardSwitcher()
    close()
    navigate(boardViewHref("board", org, board), { replace })
  }

  const boardGone = (current: SettingsBase) => {
    forgetBoard(org, current.board.id)
    void queryClient.invalidateQueries({ queryKey: boardListQueryKey(org) })
    toast({
      tone: "warning",
      title: `${current.board.name} was deleted`,
      detail: "Someone deleted it while you edited it, so your changes were not saved.",
    })
    openBoard(DEFAULT_BOARD_ID, true)
  }

  const rebase = async (current: SettingsBase, during: "save" | "delete") => {
    const title = `Could not ${during} ${current.board.name}`
    if (!isOpen()) return fail(title, "Someone else changed it meanwhile")
    setReloading(true)
    const stop = new AbortController()
    reload.current = stop
    try {
      // Not through the board's cache: a card move may still be pending, and the boards are read
      // again once the organization's writes end. Through the gate every board read goes through
      // (`readAfterRequests`), so a write's request sent meanwhile stops it, and it goes again.
      const theirs = await readAfterRequests(
        queryClient,
        org,
        (signal) => fetchBoard(queryClient, org, current.board.id, signal),
        stop.signal,
      )
      if (!isOpen()) return fail(title, "Someone else changed it meanwhile")
      setClash({ theirChanges: rebaseDraft(current, theirs, draft).theirChanges, during })
      setDraft((mine) => rebaseDraft(current, theirs, mine).draft)
      setBase(theirs)
      body.current?.scrollTo({ top: 0 })
    } catch (error) {
      if (isCode(error, "board_not_found")) boardGone(current)
      else if (!isOpen()) fail(title, "Someone else changed it meanwhile")
      else
        fail(
          title,
          `Someone else changed this board, and it could not be loaded again: ${error instanceof Error ? error.message : String(error)}`,
        )
    } finally {
      if (reload.current === stop) reload.current = null
      setReloading(false)
    }
  }

  const remove = (current: SettingsBase) => {
    if (pending) return
    setFailure(null)
    writes.remove
      .mutateAsync({ org, board: current.board.id, version: current.board.version })
      .then(
        () => {
          toast({
            tone: "success",
            title: `Deleted ${current.board.name}`,
            detail: "Its cards keep their order on every board.",
          })
          openBoard(DEFAULT_BOARD_ID, true)
        },
        (error: Error) => {
          if (isCode(error, "board_not_found")) {
            forgetBoard(org, current.board.id)
            void queryClient.invalidateQueries({ queryKey: boardListQueryKey(org) })
            toast({ tone: "info", title: `${current.board.name} was already deleted` })
            openBoard(DEFAULT_BOARD_ID, true)
          } else if (isCode(error, "board_changed")) {
            setConfirmingDelete(false)
            void rebase(current, "delete")
          } else if (isCode(error, "board_has_sprints")) {
            // A sprint's issues leave it only when the member closes or deletes the sprint.
            setConfirmingDelete(false)
            fail(
              `Could not delete ${current.board.name}`,
              `${current.board.name} has planned or active sprints. On its Plan page, close or delete the active sprint and delete the planned ones first`,
            )
          } else {
            fail(`Could not delete ${current.board.name}`, error.message)
          }
        },
      )
  }

  const save = (event: FormEvent) => {
    event.preventDefault()
    if (pending) return
    if (problem !== null) {
      setProblemShown(true)
      setFocusRequest({ field: problem.field })
      return
    }
    setFailure(null)
    if (base === null) {
      writes.create.mutateAsync(toCreateRequest(org, draft)).then(
        (saved) => {
          toast({ tone: "success", title: `Created ${saved.name}` })
          openBoard(saved.id, false)
        },
        (error: Error) => fail("Could not create the board", error.message),
      )
      return
    }
    if (!isDirty(base, draft)) {
      close()
      return
    }
    // Offline, the save waits, as a column drag's does, and the notice says so.
    if (!navigator.onLine) {
      toast({
        tone: "info",
        title: "You are offline",
        detail: `${base.board.name} is saved for everyone once you are back online.`,
      })
    }
    writes.update.mutateAsync(toUpdateRequest(org, base, draft)).then(
      (saved) => {
        toast({ tone: "success", title: `Saved ${saved.name}` })
        close()
      },
      (error: Error) => {
        if (isCode(error, "board_changed")) void rebase(base, "save")
        else if (isCode(error, "board_not_found")) boardGone(base)
        else fail(`Could not save ${base.board.name}`, error.message)
      },
    )
  }

  const reposProblem = problemShown && problem?.field === "repos" ? `${id}-problem` : undefined
  const clashDetail =
    clash === null
      ? ""
      : [
          clash.theirChanges.length === 0
            ? ""
            : `They changed ${describeFields(clash.theirChanges)}.`,
          clash.during === "save"
            ? "Your changes are kept; check them and save again."
            : "Check the board, and delete it again if you still want to.",
        ]
          .filter((part) => part !== "")
          .join(" ")
  const chosen = draft.repos.length + kept
  const rows = base === null ? [] : columnRows(base.allColumns, draft)
  const shown = rows.filter((row) => !row.hidden).length
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes a modal dialog natively; the click is on the backdrop
    <dialog
      ref={dialog}
      aria-labelledby={`${id}-title`}
      onCancel={(event) => {
        if (dragging.current) event.preventDefault()
        else if (confirmingDelete && !writes.remove.isPending) {
          event.preventDefault()
          setConfirmingDelete(false)
        }
      }}
      onClose={() => {
        reload.current?.abort()
        onClose()
        // The browser gives focus back to what had it, or leaves it on <body> when that is gone,
        // such as the button of an empty board that now has repositories.
        window.setTimeout(() => {
          if (document.activeElement !== document.body) return
          document.querySelector<HTMLElement>('button[aria-label^="Board: "]')?.focus()
        })
      }}
      onClick={(event) => {
        if (event.target === dialog.current && !dirty) close()
      }}
      className="m-auto max-h-[calc(100dvh-2rem)] w-[min(34rem,calc(100vw-1.5rem))] animate-palette-in overflow-hidden rounded-2xl border border-zinc-200 bg-white p-0 text-zinc-900 shadow-pop outline-none backdrop:bg-zinc-950/40 backdrop:backdrop-blur-[3px] dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100 dark:backdrop:bg-black/60"
    >
      <form
        onSubmit={save}
        // Enter saves from the name only; in the repository search or on a box it would save the
        // form before the user is done with it.
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            event.target instanceof HTMLInputElement &&
            event.target !== nameInput.current
          ) {
            event.preventDefault()
          }
        }}
        className="flex max-h-[calc(100dvh-2rem)] flex-col"
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-zinc-100 px-5 py-3.5 dark:border-zinc-800">
          <h2 id={`${id}-title`} className="text-[0.9375rem] font-semibold tracking-tight">
            {base === null ? "New board" : `Edit ${base.board.name}`}
          </h2>
          <button
            type="button"
            onClick={close}
            aria-label="Close"
            title="Close (Esc)"
            className={`${buttonClass.iconSmall} -mr-1.5`}
          >
            <XIcon className="size-4" />
          </button>
        </div>

        {/* Mounted from the start, so a screen reader announces the notice when its text comes. */}
        <p role="status" className="sr-only">
          {clash === null ? "" : `${CLASH_TITLE}. ${clashDetail}`}
        </p>
        <div ref={body} className="scroll-thin min-h-0 flex-1 space-y-6 overflow-y-auto px-5 py-4">
          {clash !== null && (
            <ErrorNotice tone="warning" title={CLASH_TITLE} announce={false}>
              {clashDetail}
            </ErrorNotice>
          )}

          <div>
            <label htmlFor={`${id}-name`} className={sectionTitle}>
              Name
            </label>
            <input
              ref={nameInput}
              id={`${id}-name`}
              value={draft.name}
              onChange={(event) =>
                setDraft((current) => ({ ...current, name: event.target.value }))
              }
              maxLength={MAX_BOARD_NAME}
              autoComplete="off"
              placeholder="For example, Design"
              aria-invalid={(problemShown && problem?.field === "name") || undefined}
              aria-describedby={
                problemShown && problem?.field === "name" ? `${id}-problem` : undefined
              }
              className={`${inputClass} mt-1.5`}
            />
          </div>

          <section
            ref={reposSection}
            tabIndex={-1}
            aria-labelledby={`${id}-repos`}
            aria-describedby={reposProblem}
            className="focus:outline-none"
          >
            <div className="flex items-baseline justify-between gap-3">
              <h3 id={`${id}-repos`} className={sectionTitle}>
                Repositories
              </h3>
              <span
                className={`text-xs tabular-nums ${
                  chosen > MAX_REPOS
                    ? "font-medium text-red-600 dark:text-red-400"
                    : "text-zinc-500 dark:text-zinc-400"
                }`}
              >
                {chosen} of {MAX_REPOS}
                <span className="sr-only"> repositories at most</span>
              </span>
            </div>
            <p className={sectionHint}>
              Everyone who opens the board sees the issues of these repositories that they can read.
            </p>
            <div className="mt-2 rounded-xl border border-zinc-200 p-1.5 dark:border-zinc-800">
              {orgRepos.isError ? (
                <ErrorNotice
                  bare
                  title="Could not load the repositories"
                  onRetry={() => void orgRepos.refetch()}
                  retrying={orgRepos.isFetching}
                  className="p-2"
                >
                  {orgRepos.error.message}
                </ErrorNotice>
              ) : orgRepos.data === undefined ? (
                <div role="status" className="space-y-1.5 p-1">
                  <span className="sr-only">Loading the repositories</span>
                  {[0, 1, 2, 3].map((index) => (
                    <div
                      key={index}
                      aria-hidden="true"
                      className="h-7 animate-shimmer rounded-lg bg-zinc-100 dark:bg-zinc-800/70"
                    />
                  ))}
                </div>
              ) : (
                <RepoChecklist
                  repos={orgRepos.data}
                  selected={draft.repos}
                  onChange={(repos) => setDraft((current) => ({ ...current, repos }))}
                  legend="Repositories of the board"
                  searchRef={repoSearch}
                  searchDescribedBy={reposProblem}
                />
              )}
            </div>
            {unreadable > 0 && (
              <div className="mt-3 flex items-start gap-2.5 rounded-xl bg-zinc-50 px-3 py-2.5 text-sm text-zinc-700 dark:bg-zinc-800/50 dark:text-zinc-300">
                <LockIcon className="mt-0.5 size-4 shrink-0 text-zinc-500 dark:text-zinc-400" />
                <div className="min-w-0">
                  <p>
                    This board also has{" "}
                    {unreadable === 1 ? "1 repository" : `${unreadable} repositories`} you cannot
                    read. Members who can read {unreadable === 1 ? "it" : "them"} still see{" "}
                    {unreadable === 1 ? "it" : "them"}.
                  </p>
                  <label className="mt-2 flex cursor-pointer items-center gap-2 pointer-coarse:min-h-11">
                    <input
                      type="checkbox"
                      checked={draft.dropUnreadable}
                      onChange={(event) =>
                        setDraft((current) => ({
                          ...current,
                          dropUnreadable: event.target.checked,
                        }))
                      }
                      className="size-4 shrink-0 cursor-pointer rounded accent-indigo-600"
                    />
                    Remove {unreadable === 1 ? "it" : "them"} when I save
                  </label>
                </div>
              </div>
            )}
          </section>
          {base !== null && (
            <section aria-labelledby={`${id}-columns`}>
              <div className="flex items-baseline justify-between gap-3">
                <h3 id={`${id}-columns`} className={sectionTitle}>
                  Columns
                </h3>
                <span className="text-xs text-zinc-500 tabular-nums dark:text-zinc-400">
                  {shown} of {rows.length} shown
                </span>
              </div>
              <p className={sectionHint}>
                Drag a column by its handle to move it. The board leaves out the cards of a hidden
                column; nothing changes in Forgejo.
              </p>
              <div className="mt-2 rounded-xl border border-zinc-200 p-1.5 dark:border-zinc-800">
                <ColumnSettings
                  rows={rows}
                  onMove={(key, index) => setDraft((current) => moveColumn(current, key, index))}
                  onHiddenChange={(key, hidden) =>
                    setDraft((current) => setColumnHidden(current, key, hidden))
                  }
                  onDraggingChange={(now) => {
                    if (now) dragging.current = true
                    // The cancel event of Escape comes after the drag has ended.
                    else window.setTimeout(() => (dragging.current = false))
                  }}
                  announcer={announcer}
                  firstCheckboxRef={firstColumnBox}
                />
              </div>
              {shown === 0 && rows.length > 0 && (
                <p className="mt-2 text-xs text-amber-700 dark:text-amber-400">
                  The board shows no cards while every column is hidden.
                </p>
              )}
            </section>
          )}
          {base === null && (
            <p className={sectionHint}>
              The board starts with the default board's columns. Arrange them once it exists.
            </p>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-t border-zinc-100 px-5 py-3 dark:border-zinc-800">
          {failure !== null && (
            <p role="alert" className="w-full text-sm text-red-600 dark:text-red-400">
              {failure}
            </p>
          )}
          {busy !== null && (
            <span id={`${id}-busy`} hidden>
              {busy}
            </span>
          )}
          {confirmingDelete && base !== null ? (
            <div className="flex w-full flex-wrap items-center gap-x-3 gap-y-2">
              <p id={`${id}-delete`} className="mr-auto text-sm text-zinc-700 dark:text-zinc-300">
                <span className="font-medium text-zinc-900 dark:text-zinc-50">
                  Delete {base.board.name}?
                </span>{" "}
                Cards and their order stay.
              </p>
              <div className="flex gap-2">
                <button
                  ref={keepButton}
                  type="button"
                  aria-describedby={pending ? `${id}-busy` : `${id}-delete`}
                  aria-disabled={pending || undefined}
                  onClick={() => {
                    if (!pending) setConfirmingDelete(false)
                  }}
                  className={`${buttonClass.secondary} aria-disabled:opacity-60`}
                >
                  Keep it
                </button>
                <button
                  type="button"
                  onClick={() => remove(base)}
                  aria-describedby={`${id}-delete`}
                  aria-disabled={pending || undefined}
                  className={dangerButton}
                >
                  {writes.remove.isPending ? "Deleting…" : "Delete board"}
                </button>
              </div>
            </div>
          ) : (
            <>
              {base !== null && base.board.id !== DEFAULT_BOARD_ID && (
                <button
                  ref={deleteButton}
                  type="button"
                  onClick={() => setConfirmingDelete(true)}
                  className={`${quietDangerButton} -ml-2.5`}
                >
                  Delete board…
                </button>
              )}
              <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-3 gap-y-2">
                {problem !== null && (
                  <p
                    id={`${id}-problem`}
                    className={`text-sm ${
                      problemShown
                        ? "text-red-600 dark:text-red-400"
                        : "text-zinc-500 dark:text-zinc-400"
                    }`}
                  >
                    {sentence(problem.message)}
                  </p>
                )}
                <div className="flex gap-2">
                  <button type="button" onClick={close} className={buttonClass.secondary}>
                    Cancel
                  </button>
                  <button
                    type="submit"
                    aria-disabled={problem !== null || pending || undefined}
                    aria-describedby={problem !== null ? `${id}-problem` : undefined}
                    className={`${buttonClass.primary} aria-disabled:opacity-60`}
                  >
                    {base === null
                      ? pending
                        ? "Creating…"
                        : "Create board"
                      : pending
                        ? "Saving…"
                        : "Save"}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </form>
    </dialog>
  )
}
