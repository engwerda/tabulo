import { useEffect, useId, useRef, useState } from "react"
import { MAX_SPRINT_ISSUES } from "../../shared/api.ts"
import { buttonClass } from "../ui/primitives.tsx"
import {
  closeFinishedNote,
  closePreview,
  closeUnfinishedNote,
  dayRange,
  isNewSprint,
  rolloverChoice,
  rolloverFallbackNote,
  rolloverMayOverflow,
  type SprintList,
  sprintHints,
} from "./plan-view.ts"
import { dialogClass, useModal } from "./SprintDialog.tsx"

const muted = "text-zinc-500 dark:text-zinc-400"

/** `count` issues in words. */
const issues = (count: number) => (count === 1 ? "1 issue" : `${count} issues`)

/**
 * Asks how to close the board's active sprint, and says what happens: its finished issues, those
 * Forgejo has closed, stay in its totals for History and leave the plan; its unfinished ones move
 * to the sprint the member picks, the next planned one at first, or the backlog, as the board's
 * planned sprints are now (`rolloverChoice`), which the radios, the words, and the request share.
 * Sprints that share a name say what tells them apart (`sprintHints`). When the choice moves on by
 * itself, as once someone deletes or starts the chosen sprint, the dialog says so politely and
 * keeps focus where it was, or on the new choice when the option that had it is gone, or on Keep it
 * open when no planned sprint is left. Tabulo checks each issue in Forgejo as it closes the sprint.
 * Keep it open has focus, so Enter closes nothing.
 */
export const CloseSprintDialog = ({
  closing,
  planned,
  today,
  onCloseSprint,
  onClose,
}: {
  /** The active sprint as the page lists it. */
  readonly closing: SprintList
  /** The board's planned sprints, by first day, which its unfinished issues may move to. */
  readonly planned: ReadonlyArray<SprintList>
  /** The browser's date, by which the sprints' days leave out the year of this one. */
  readonly today: string
  readonly onCloseSprint: (rollover: number | null) => void
  readonly onClose: () => void
}) => {
  const id = useId()
  const keep = useRef<HTMLButtonElement>(null)
  const { dialog, close } = useModal(() => keep.current)
  const targets = planned.filter((list) => !isNewSprint(list.sprint.id))
  const [chosen, setChosen] = useState<number | null>(targets[0]?.sprint.id ?? null)
  const rollover = rolloverChoice(targets, chosen)
  const hints = sprintHints(
    targets.map((list) => list.sprint),
    today,
  )
  const { sprint } = closing
  const preview = closePreview(closing)
  const { unlisted } = preview
  const into = targets.find((list) => list.sprint.id === rollover)
  const intoHint = into === undefined ? undefined : hints.get(into.sprint.id)
  const intoName =
    into === undefined
      ? "the backlog"
      : `${into.sprint.name}${intoHint === undefined ? "" : ` (${intoHint})`}`
  const overflow = into !== undefined && rolloverMayOverflow(into, closing)
  // Where the dialog last showed unfinished issues going, which it names once that choice is gone.
  const shownInto = useRef(intoName)
  // The choice that left, named with where the issues go now, as the page names it now.
  const [goneChoice, setGoneChoice] = useState<string | null>(null)
  useEffect(() => {
    if (rollover !== chosen) {
      setGoneChoice(shownInto.current)
      setChosen(rollover)
      const element = dialog.current
      if (element !== null && !element.contains(document.activeElement)) {
        const checked = element.querySelector<HTMLInputElement>("input[type=radio]:checked")
        ;(checked ?? keep.current)?.focus()
      }
    }
    shownInto.current = intoName
  })
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes a modal dialog natively; the click is on the backdrop
    <dialog
      ref={dialog}
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-detail`}
      onClose={onClose}
      onClick={(event) => {
        if (event.target === dialog.current) close()
      }}
      className={`${dialogClass} w-[min(28rem,calc(100vw-1.5rem))]`}
    >
      <div className="flex max-h-[calc(100dvh-2rem)] flex-col">
        <div className="scroll-thin min-h-0 overflow-y-auto px-5 pt-4 pb-4">
          <h2 id={`${id}-title`} className="text-[0.9375rem] font-semibold tracking-tight">
            Close {sprint.name}?
          </h2>
          <div id={`${id}-detail`} className="mt-1.5 grid gap-1 text-sm text-pretty">
            <p className="text-zinc-600 dark:text-zinc-400">{closeFinishedNote(preview)}</p>
            <p className="text-zinc-600 dark:text-zinc-400">
              {closeUnfinishedNote(preview, intoName)}
            </p>
          </div>
          {targets.length > 0 ? (
            <fieldset className="mt-4">
              <legend className="text-sm font-medium text-zinc-800 dark:text-zinc-200">
                Move unfinished issues to
              </legend>
              <div className="mt-2 grid gap-1.5">
                {[...targets.map((list) => list.sprint), null].map((target) => {
                  const value = target?.id ?? null
                  const checked = rollover === value
                  return (
                    <label
                      key={value ?? "backlog"}
                      className={`flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 transition-colors pointer-coarse:py-3 ${
                        checked
                          ? "border-indigo-300 bg-indigo-50/60 dark:border-indigo-500/60 dark:bg-indigo-500/[0.08]"
                          : "border-zinc-200 hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-800/60"
                      }`}
                    >
                      <input
                        type="radio"
                        name={`${id}-rollover`}
                        checked={checked}
                        onChange={() => {
                          setChosen(value)
                          setGoneChoice(null)
                        }}
                        className="size-4 shrink-0 accent-indigo-600"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium text-zinc-900 dark:text-zinc-100">
                          {target === null ? "Backlog" : target.name}
                        </span>
                        <span className={`block text-xs ${muted}`}>
                          {target === null
                            ? "In their place among the ranked work"
                            : `${hints.get(target.id) ?? dayRange(target, today)}${target.id === targets[0]?.sprint.id ? " · Next sprint" : ""}`}
                        </span>
                      </span>
                    </label>
                  )
                })}
              </div>
            </fieldset>
          ) : (
            <p className={`mt-3 text-sm text-pretty ${muted}`}>
              The board has no planned sprint, so unfinished issues go back to the backlog. To move
              them to a new sprint, add it first.
            </p>
          )}
          <div aria-live="polite">
            {goneChoice !== null && (
              <p className="mt-3 rounded-lg bg-indigo-50/70 px-3 py-2 text-xs text-pretty text-indigo-900 dark:bg-indigo-500/10 dark:text-indigo-200">
                {rolloverFallbackNote(goneChoice, intoName)}
              </p>
            )}
          </div>
          {overflow && (
            <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-pretty text-amber-900 dark:bg-amber-500/10 dark:text-amber-200">
              {intoName} may not have room: a sprint holds at most {MAX_SPRINT_ISSUES} issues. If it
              does not, nothing changes and Tabulo says so.
            </p>
          )}
          <p className={`mt-3 text-xs text-pretty ${muted}`}>
            {unlisted === null
              ? "The plan cannot count every issue in it. "
              : unlisted > 0
                ? `${issues(unlisted)} in it ${unlisted === 1 ? "is" : "are"} not listed here; ${unlisted === 1 ? "it moves" : "they move"} too unless finished. `
                : ""}
            Tabulo checks each issue in Forgejo as it closes the sprint. A closed sprint cannot be
            reopened.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-zinc-100 px-5 py-3 dark:border-zinc-800">
          <button ref={keep} type="button" onClick={close} className={buttonClass.secondary}>
            Keep it open
          </button>
          <button
            type="button"
            onClick={() => {
              onCloseSprint(rollover)
              close()
            }}
            className={buttonClass.primary}
          >
            Close sprint
          </button>
        </div>
      </div>
    </dialog>
  )
}
