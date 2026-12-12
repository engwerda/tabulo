import { useEffect, useId, useRef } from "react"
import { ChevronDownIcon, ClockIcon, RepoIcon } from "../ui/icons.tsx"
import { buttonClass } from "../ui/primitives.tsx"

type CardComposerProps = {
  readonly columnTitle: string
  /** Repositories a new issue can go to: the board's, without archived ones. */
  readonly repos: ReadonlyArray<string>
  /**
   * The repository the new issue goes to, or undefined until the member chooses one, as after the
   * one they chose left the board.
   */
  readonly repo: string | undefined
  readonly onRepoChange: (repo: string) => void
  /** The name of the sprint the new issue joins, or null when it goes to the backlog. */
  readonly sprint: string | null
  /** The title typed, which the board keeps while the tab is open. */
  readonly title: string
  readonly onTitleChange: (title: string) => void
  /**
   * Whether the new issue the composer sent is on its way. It keeps its title, which a failure
   * leaves for the member to send again, and sends nothing more until the server answers.
   */
  readonly sending: boolean
  readonly onCreate: (repo: string, title: string) => void
  /** Closes the composer and keeps the title for next time, as Escape does. */
  readonly onClose: () => void
  /** Throws the title away and closes the composer. */
  readonly onDiscard: () => void
}

/** An inline form at the top of a column that creates issues one after another. */
export const CardComposer = ({
  columnTitle,
  repos,
  repo,
  onRepoChange,
  sprint,
  title,
  onTitleChange,
  sending,
  onCreate,
  onClose,
  onDiscard,
}: CardComposerProps) => {
  const input = useRef<HTMLTextAreaElement>(null)
  const repoSelect = useRef<HTMLSelectElement>(null)
  const repoId = useId()
  const choosing = repo === undefined || !repos.includes(repo)

  useEffect(() => {
    const element = input.current
    element?.focus()
    // A restored draft is picked up where it was left: the caret goes to its end.
    element?.setSelectionRange(element.value.length, element.value.length)
  }, [])

  const submit = () => {
    const trimmed = title.trim()
    if (trimmed === "" || sending) return
    // Its repository left the board: the member chooses where the issue goes.
    if (repo === undefined || choosing) {
      repoSelect.current?.focus()
      return
    }
    onCreate(repo, trimmed)
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation()
          onClose()
        }
      }}
      className="animate-pop-in rounded-xl border border-indigo-300 bg-white p-2.5 shadow-card ring-3 ring-indigo-500/10 dark:border-indigo-500/50 dark:bg-zinc-900"
    >
      <label className="sr-only" htmlFor={`${repoId}-title`}>
        Title of the new issue in {columnTitle}
        {sprint === null ? "" : `, which joins ${sprint}`}
      </label>
      <textarea
        id={`${repoId}-title`}
        ref={input}
        data-composer-title
        value={title}
        rows={2}
        maxLength={255}
        readOnly={sending}
        placeholder="Issue title"
        onChange={(event) => onTitleChange(event.target.value.replace(/\n/g, " "))}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault()
            submit()
          }
        }}
        className="block w-full resize-none bg-transparent text-base sm:text-sm leading-5 font-medium text-zinc-900 placeholder:font-normal placeholder:text-zinc-500 dark:placeholder:text-zinc-400 focus:outline-none read-only:opacity-60 dark:text-zinc-100"
      />
      {/* The buttons move below the chip when both do not fit, so the chip shows its name. */}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {repos.length > 1 || choosing ? (
          // The select fills the chip, so a tap anywhere on it opens the list.
          <label
            className={`relative flex max-w-full items-center rounded-md text-xs has-[select:focus-visible]:outline-2 has-[select:focus-visible]:outline-offset-2 has-[select:focus-visible]:outline-indigo-500 ${
              choosing
                ? "bg-amber-50 text-amber-900 ring-1 ring-amber-300 dark:bg-amber-500/10 dark:text-amber-200 dark:ring-amber-500/40"
                : "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
            }`}
          >
            <RepoIcon className="pointer-events-none absolute left-1.5 size-3.5 text-zinc-500 pointer-coarse:left-2.5 dark:text-zinc-400" />
            <span className="sr-only">Repository</span>
            <select
              ref={repoSelect}
              value={choosing ? "" : repo}
              onChange={(event) => onRepoChange(event.target.value)}
              disabled={sending}
              aria-invalid={choosing}
              className="h-6 max-w-40 min-w-0 cursor-pointer appearance-none truncate rounded-md bg-transparent pr-5 pl-6 font-medium [field-sizing:content] focus:outline-none pointer-coarse:h-11 pointer-coarse:pr-7 pointer-coarse:pl-8"
            >
              {choosing && (
                <option value="" disabled>
                  Choose a repository
                </option>
              )}
              {repos.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
            <ChevronDownIcon className="pointer-events-none absolute right-1 size-3 opacity-60 pointer-coarse:right-2.5" />
          </label>
        ) : (
          <span className="flex min-w-0 items-center gap-1 text-xs text-zinc-500 dark:text-zinc-400">
            <RepoIcon className="size-3.5" />
            <span className="truncate">{repo}</span>
          </span>
        )}
        {sprint !== null && (
          <span
            aria-hidden
            title={`The new issue joins ${sprint}`}
            className="flex min-w-0 items-center gap-1 text-xs text-zinc-500 dark:text-zinc-400"
          >
            <ClockIcon className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <span className="truncate">Joins {sprint}</span>
          </span>
        )}
        <div className="ml-auto flex items-center gap-2">
          {/*
            Escape closes and keeps the title for next time; this button throws it away, but not
            while the new issue is on its way, whose title a failure leaves here to send again:
            then it closes as Escape does, which a touch screen has no key for.
          */}
          <button
            type="button"
            onClick={sending ? onClose : onDiscard}
            className={`${buttonClass.ghost} h-7 px-2 text-xs pointer-coarse:h-11 pointer-coarse:px-3 pointer-coarse:text-sm`}
          >
            {sending ? "Close" : title.trim() === "" ? "Cancel" : "Discard"}
          </button>
          <button
            type="submit"
            disabled={sending || choosing || title.trim() === ""}
            className={`${buttonClass.primary} h-7 px-2.5 text-xs pointer-coarse:h-11 pointer-coarse:px-4 pointer-coarse:text-sm`}
          >
            {sending ? "Adding…" : "Add"}
          </button>
        </div>
      </div>
    </form>
  )
}
