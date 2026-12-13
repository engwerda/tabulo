import { type FormEvent, type ReactNode, useId, useLayoutEffect, useRef, useState } from "react"
import { MAX_SPRINT_NAME, type Sprint } from "../../shared/api.ts"
import type { SprintFields } from "../board/writes.ts"
import { XIcon } from "../ui/icons.tsx"
import { buttonClass, inputClass } from "../ui/primitives.tsx"
import { type SprintDraft, sprintDays, sprintDraftErrors } from "./plan-view.ts"

export const dialogClass =
  "m-auto max-h-[calc(100dvh-2rem)] animate-palette-in overflow-hidden rounded-2xl border border-zinc-200 bg-white p-0 text-zinc-900 shadow-pop outline-none backdrop:bg-zinc-950/40 backdrop:backdrop-blur-[3px] dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100 dark:backdrop:bg-black/60"

export const dangerButton =
  "inline-flex h-8 pointer-coarse:h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-red-600 px-3 text-sm font-medium text-white shadow-sm shadow-red-600/20 transition hover:bg-red-500 active:bg-red-700 dark:bg-red-500 dark:hover:bg-red-400"

/** A modal dialog that opens as it mounts and tells `onClose` once it closes. */
export const useModal = (focus: () => HTMLElement | null) => {
  const dialog = useRef<HTMLDialogElement>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: it opens once, as it mounts
  useLayoutEffect(() => {
    const element = dialog.current
    if (element === null || element.open) return
    element.showModal()
    focus()?.focus()
  }, [])
  return { dialog, close: () => dialog.current?.close() }
}

const Field = ({
  id,
  label,
  error,
  hint,
  children,
}: {
  id: string
  label: string
  error: string | undefined
  hint?: ReactNode
  children: ReactNode
}) => (
  <div className="grid content-start gap-1.5">
    <label htmlFor={id} className="text-sm font-medium text-zinc-800 dark:text-zinc-200">
      {label}
    </label>
    {children}
    {error !== undefined ? (
      <p id={`${id}-error`} className="text-xs text-red-600 dark:text-red-400">
        {error}
      </p>
    ) : (
      hint
    )}
  </div>
)

/** What the add or edit dialog starts from: a new sprint's defaults, or the sprint as it is. */
export type SprintDialogMode =
  | { readonly _tag: "Add"; readonly draft: SprintDraft }
  | { readonly _tag: "Edit"; readonly sprint: Sprint }

/**
 * Adds a sprint to the board or changes one's name and days. It checks the draft as the server
 * would and says what is wrong beside each field; once the draft is valid, Save hands it to the
 * page, which shows it at once while it is saved, and the dialog closes.
 */
export const SprintDialog = ({
  boardName,
  mode,
  onSave,
  onClose,
}: {
  readonly boardName: string
  readonly mode: SprintDialogMode
  readonly onSave: (fields: SprintFields) => void
  readonly onClose: () => void
}) => {
  const id = useId()
  const nameInput = useRef<HTMLInputElement>(null)
  const startInput = useRef<HTMLInputElement>(null)
  const endInput = useRef<HTMLInputElement>(null)
  const { dialog, close } = useModal(() => nameInput.current)
  const initial = mode._tag === "Add" ? mode.draft : mode.sprint
  const [draft, setDraft] = useState<SprintDraft>({
    name: initial.name,
    startsOn: initial.startsOn,
    endsOn: initial.endsOn,
  })
  // Errors show once the member tries to save, and then follow the draft.
  const [checked, setChecked] = useState(false)
  const errors = sprintDraftErrors(draft)
  const shown = checked ? errors : { name: undefined, startsOn: undefined, endsOn: undefined }
  const valid = Object.values(errors).every((error) => error === undefined)
  const unchanged =
    draft.name.trim() === initial.name &&
    draft.startsOn === initial.startsOn &&
    draft.endsOn === initial.endsOn

  const save = (event: FormEvent) => {
    event.preventDefault()
    if (!valid) {
      setChecked(true)
      const first =
        errors.name !== undefined
          ? nameInput
          : errors.startsOn !== undefined
            ? startInput
            : endInput
      first.current?.focus()
      return
    }
    if (mode._tag === "Add" || !unchanged) {
      onSave({ name: draft.name.trim(), startsOn: draft.startsOn, endsOn: draft.endsOn })
    }
    close()
  }

  const change = (field: keyof SprintDraft) => (event: { target: HTMLInputElement }) =>
    setDraft((current) => ({ ...current, [field]: event.target.value }))
  const described = (field: keyof SprintDraft) =>
    shown[field] === undefined ? undefined : `${id}-${field}-error`
  const days = errors.startsOn === undefined && errors.endsOn === undefined ? sprintDays(draft) : 0

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes a modal dialog natively; the click is on the backdrop
    <dialog
      ref={dialog}
      aria-labelledby={`${id}-title`}
      onClose={onClose}
      onClick={(event) => {
        if (event.target === dialog.current && unchanged) close()
      }}
      className={`${dialogClass} w-[min(26rem,calc(100vw-1.5rem))]`}
    >
      <form onSubmit={save} noValidate className="flex flex-col">
        <div className="flex items-center justify-between gap-3 border-b border-zinc-100 px-5 py-3.5 dark:border-zinc-800">
          <div className="min-w-0">
            <h2 id={`${id}-title`} className="text-[0.9375rem] font-semibold tracking-tight">
              {mode._tag === "Add" ? "New sprint" : `Edit ${mode.sprint.name}`}
            </h2>
            <p className="truncate text-xs text-zinc-500 dark:text-zinc-400">{boardName}</p>
          </div>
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
        <div className="grid gap-4 px-5 py-4">
          <Field id={`${id}-name`} label="Name" error={shown.name}>
            <input
              ref={nameInput}
              id={`${id}-name`}
              value={draft.name}
              onChange={change("name")}
              autoComplete="off"
              aria-invalid={shown.name !== undefined || undefined}
              aria-describedby={described("name")}
              className={inputClass}
            />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id={`${id}-startsOn`} label="First day" error={shown.startsOn}>
              <input
                ref={startInput}
                id={`${id}-startsOn`}
                type="date"
                value={draft.startsOn}
                onChange={change("startsOn")}
                aria-invalid={shown.startsOn !== undefined || undefined}
                aria-describedby={described("startsOn")}
                className={inputClass}
              />
            </Field>
            <Field
              id={`${id}-endsOn`}
              label="Last day"
              error={shown.endsOn}
              hint={
                days > 0 && (
                  <p className="text-xs text-zinc-500 dark:text-zinc-400">
                    {days === 1 ? "1 day" : `${days} days`}, both days included
                  </p>
                )
              }
            >
              <input
                ref={endInput}
                id={`${id}-endsOn`}
                type="date"
                value={draft.endsOn}
                min={draft.startsOn || undefined}
                onChange={change("endsOn")}
                aria-invalid={shown.endsOn !== undefined || undefined}
                aria-describedby={described("endsOn")}
                className={inputClass}
              />
            </Field>
          </div>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            A name has at most {MAX_SPRINT_NAME} characters.
          </p>
        </div>
        <div className="flex justify-end gap-2 border-t border-zinc-100 px-5 py-3 dark:border-zinc-800">
          <button type="button" onClick={close} className={buttonClass.secondary}>
            Cancel
          </button>
          <button type="submit" className={buttonClass.primary}>
            {mode._tag === "Add" ? "Add sprint" : "Save"}
          </button>
        </div>
      </form>
    </dialog>
  )
}

/**
 * Asks before a sprint is deleted, and says what happens to its issues: they go back to the
 * backlog in their order. Keep it has focus, so Enter does not delete.
 */
export const SprintDeleteDialog = ({
  sprint,
  issues,
  onDelete,
  onClose,
}: {
  readonly sprint: Sprint
  /** How many issues the sprint holds, listed or not; null when the page cannot count them. */
  readonly issues: number | null
  readonly onDelete: () => void
  readonly onClose: () => void
}) => {
  const id = useId()
  const keep = useRef<HTMLButtonElement>(null)
  const { dialog, close } = useModal(() => keep.current)
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes a modal dialog natively; the click is on the backdrop
    <dialog
      ref={dialog}
      role="alertdialog"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-detail`}
      onClose={onClose}
      onClick={(event) => {
        if (event.target === dialog.current) close()
      }}
      className={`${dialogClass} w-[min(24rem,calc(100vw-1.5rem))]`}
    >
      <div className="px-5 pt-4 pb-3">
        <h2 id={`${id}-title`} className="text-[0.9375rem] font-semibold tracking-tight">
          Delete {sprint.name}?
        </h2>
        <p
          id={`${id}-detail`}
          className="mt-1.5 text-sm text-pretty text-zinc-600 dark:text-zinc-400"
        >
          {issues === 0
            ? "It holds no issues."
            : issues === null
              ? "Its issues go back to the backlog, in their place."
              : `Its ${issues === 1 ? "issue goes" : `${issues} issues go`} back to the backlog, in ${issues === 1 ? "its place" : "their order"}.`}{" "}
          This cannot be undone.
        </p>
      </div>
      <div className="flex justify-end gap-2 border-t border-zinc-100 px-5 py-3 dark:border-zinc-800">
        <button ref={keep} type="button" onClick={close} className={buttonClass.secondary}>
          Keep it
        </button>
        <button
          type="button"
          onClick={() => {
            onDelete()
            close()
          }}
          className={dangerButton}
        >
          Delete sprint
        </button>
      </div>
    </dialog>
  )
}

/**
 * Asks before Start makes a sprint active ahead of its first day, focused on Not yet. A sprint
 * started early keeps its days.
 */
export const SprintStartDialog = ({
  sprint,
  startsOn,
  onStart,
  onClose,
}: {
  readonly sprint: Sprint
  /** The sprint's first day, as `startsLater` says it. */
  readonly startsOn: string
  readonly onStart: () => void
  readonly onClose: () => void
}) => {
  const id = useId()
  const notYet = useRef<HTMLButtonElement>(null)
  const { dialog, close } = useModal(() => notYet.current)
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes a modal dialog natively; the click is on the backdrop
    <dialog
      ref={dialog}
      role="alertdialog"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-detail`}
      onClose={onClose}
      onClick={(event) => {
        if (event.target === dialog.current) close()
      }}
      className={`${dialogClass} w-[min(24rem,calc(100vw-1.5rem))]`}
    >
      <div className="px-5 pt-4 pb-3">
        <h2 id={`${id}-title`} className="text-[0.9375rem] font-semibold tracking-tight">
          {sprint.name} starts {startsOn}. Start it now?
        </h2>
        <p
          id={`${id}-detail`}
          className="mt-1.5 text-sm text-pretty text-zinc-600 dark:text-zinc-400"
        >
          It becomes the board's active sprint today and keeps its days.
        </p>
      </div>
      <div className="flex justify-end gap-2 border-t border-zinc-100 px-5 py-3 dark:border-zinc-800">
        <button ref={notYet} type="button" onClick={close} className={buttonClass.secondary}>
          Not yet
        </button>
        <button
          type="button"
          onClick={() => {
            onStart()
            close()
          }}
          className={buttonClass.primary}
        >
          Start now
        </button>
      </div>
    </dialog>
  )
}
