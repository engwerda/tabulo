import { type FormEvent, useId, useRef, useState } from "react"
import { MAX_EPIC_TITLE } from "../../shared/api.ts"
import { dangerButton, dialogClass, useModal } from "../plan/SprintDialog.tsx"
import { XIcon } from "../ui/icons.tsx"
import { buttonClass, inputClass } from "../ui/primitives.tsx"
import { epicTitleError } from "./epic-writes.ts"

/**
 * The `returnValue` of a dialog the member saved from: the page closed it as they saved, so the
 * close its element tells of afterwards closes nothing, and the dialog of a write that failed
 * meanwhile stays (`nextDialog`).
 */
const SAVED = "saved"

/**
 * Adds an epic or renames one: a title, checked as the server checks it once the member tries to
 * save. A dialog that opens again after its write failed starts from what the member typed, and
 * says why; while it cannot send, its save says so and does nothing.
 */
export const EpicDialog = ({
  orgName,
  renaming,
  draft,
  message,
  sends,
  readAgain = false,
  onReadAgain,
  onSave,
  onClose,
}: {
  /** The organization's name as the page shows it. */
  readonly orgName: string
  /** The epic's title as the member sees it, when the dialog renames it. */
  readonly renaming: string | undefined
  readonly draft: string
  /** Why the member's last save of the same dialog failed, or what the page knows since. */
  readonly message: string | undefined
  /** Whether a save sends the title now. */
  readonly sends: boolean
  /** Whether the page's read failed, so the message offers to read again (`onReadAgain`). */
  readonly readAgain?: boolean | undefined
  readonly onReadAgain?: (() => void) | undefined
  readonly onSave: (title: string) => void
  /** The dialog closed, after a save (`saved`) or as the member dismissed it. */
  readonly onClose: (saved: boolean) => void
}) => {
  const id = useId()
  const input = useRef<HTMLInputElement>(null)
  const { dialog, close } = useModal(() => input.current)
  const [title, setTitle] = useState(draft)
  const [checked, setChecked] = useState(false)
  const invalid = epicTitleError(title)
  const shown = checked ? invalid : undefined
  const unchanged = title.trim() === (renaming ?? "")

  const save = (event: FormEvent) => {
    event.preventDefault()
    if (!sends) return
    if (invalid !== undefined) {
      setChecked(true)
      input.current?.focus()
      return
    }
    if (unchanged) {
      close()
      return
    }
    onSave(title.trim())
    dialog.current?.close(SAVED)
  }

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes a modal dialog natively; the click is on the backdrop
    <dialog
      ref={dialog}
      aria-labelledby={`${id}-title`}
      onClose={(event) => onClose(event.currentTarget.returnValue === SAVED)}
      onClick={(event) => {
        if (event.target === dialog.current && title === draft) close()
      }}
      className={`${dialogClass} w-[min(26rem,calc(100vw-1.5rem))]`}
    >
      <form onSubmit={save} noValidate className="flex flex-col">
        <div className="flex items-center justify-between gap-3 border-b border-zinc-100 px-5 py-3.5 dark:border-zinc-800">
          <div className="min-w-0">
            <h2 id={`${id}-title`} className="text-[0.9375rem] font-semibold tracking-tight">
              {renaming === undefined ? "New epic" : "Rename epic"}
            </h2>
            <p className="truncate text-xs text-zinc-500 dark:text-zinc-400">{orgName}</p>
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
        <div className="grid gap-1.5 px-5 py-4">
          {message !== undefined && (
            <div
              role="alert"
              className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:bg-amber-500/10 dark:text-amber-200"
            >
              <p className="min-w-0 flex-1 basis-48 text-pretty">{message}</p>
              {readAgain && onReadAgain !== undefined && (
                <button
                  type="button"
                  onClick={onReadAgain}
                  className="-my-0.5 rounded-md px-1.5 py-0.5 font-semibold text-amber-950 underline underline-offset-2 hover:bg-amber-100 focus-visible:outline-2 focus-visible:outline-amber-600 dark:text-amber-100 dark:hover:bg-amber-500/15"
                >
                  Read again
                </button>
              )}
            </div>
          )}
          <label
            htmlFor={`${id}-input`}
            className="text-sm font-medium text-zinc-800 dark:text-zinc-200"
          >
            Title
          </label>
          <input
            ref={input}
            id={`${id}-input`}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            autoComplete="off"
            aria-invalid={shown !== undefined || undefined}
            aria-describedby={`${id}-hint`}
            className={inputClass}
          />
          <p
            id={`${id}-hint`}
            className={`text-xs ${shown === undefined ? "text-zinc-500 dark:text-zinc-400" : "text-red-600 dark:text-red-400"}`}
          >
            {shown ??
              `Everyone who can see ${orgName} reads it. At most ${MAX_EPIC_TITLE} characters.`}
          </p>
        </div>
        <div className="flex justify-end gap-2 border-t border-zinc-100 px-5 py-3 dark:border-zinc-800">
          <button type="button" onClick={close} className={buttonClass.secondary}>
            Cancel
          </button>
          {/* While it cannot send, Rename looks disabled and stays focusable, so its reason reads. */}
          <button
            type="submit"
            aria-disabled={!sends || undefined}
            className={`${buttonClass.primary} aria-disabled:cursor-not-allowed aria-disabled:opacity-60 aria-disabled:hover:bg-indigo-600 aria-disabled:active:bg-indigo-600`}
          >
            {renaming === undefined ? "Add epic" : "Rename"}
          </button>
        </div>
      </form>
    </dialog>
  )
}

/**
 * Asks before an epic is deleted, and says what happens to its issues: they leave the epic and
 * keep the rest of their plans. Keep it has focus, so Enter does not delete.
 */
export const EpicDeleteDialog = ({
  title,
  issues,
  onDelete,
  onClose,
}: {
  readonly title: string
  /** How many issues the epic holds, those not available to the member included. */
  readonly issues: number
  readonly onDelete: () => void
  /** The dialog closed, after Delete (`saved`) or as the member dismissed it. */
  readonly onClose: (saved: boolean) => void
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
      onClose={(event) => onClose(event.currentTarget.returnValue === SAVED)}
      onClick={(event) => {
        if (event.target === dialog.current) close()
      }}
      className={`${dialogClass} w-[min(24rem,calc(100vw-1.5rem))]`}
    >
      <div className="px-5 pt-4 pb-3">
        <h2
          id={`${id}-title`}
          className="text-[0.9375rem] font-semibold tracking-tight wrap-anywhere"
        >
          Delete “{title}”?
        </h2>
        <p
          id={`${id}-detail`}
          className="mt-1.5 text-sm text-pretty text-zinc-600 dark:text-zinc-400"
        >
          {issues === 0
            ? "It holds no issues."
            : `Its ${issues === 1 ? "issue stays where it is and leaves" : `${issues} issues stay where they are and leave`} the epic, keeping ${issues === 1 ? "its" : "their"} sprint and estimate.`}{" "}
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
            dialog.current?.close(SAVED)
          }}
          className={dangerButton}
        >
          Delete epic
        </button>
      </div>
    </dialog>
  )
}
