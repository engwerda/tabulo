import { useMutation, useQuery } from "@tanstack/react-query"
import { useId, useRef, useState } from "react"
import { type ImportEpicsPreview, type ImportEpicsResult, MAX_REPOS } from "../../shared/api.ts"
import {
  failedRequestAs,
  fetchOrgRepos,
  importEpics,
  previewEpicImport,
  RequestFailed,
} from "../api.ts"
import { boardWriteKey } from "../board/board-view.ts"
import { placeScope } from "../plan/plan-view.ts"
import { dialogClass, useModal } from "../plan/SprintDialog.tsx"
import { RepoChecklist } from "../scope/RepoPicker.tsx"
import { ErrorNotice } from "../ui/ErrorNotice.tsx"
import { LockIcon, RefreshIcon, XIcon } from "../ui/icons.tsx"
import { buttonClass } from "../ui/primitives.tsx"
import { importResultText, previewText } from "./import-view.ts"

const muted = "text-zinc-500 dark:text-zinc-400"

/** Where the dialog is: choosing, the dry run's answer for the repositories it named, or done. */
type Stage =
  | { readonly _tag: "Choose" }
  | {
      readonly _tag: "Preview"
      readonly repos: ReadonlyArray<string>
      readonly preview: ImportEpicsPreview
    }
  | { readonly _tag: "Done"; readonly result: ImportEpicsResult }

const importMutationKey = (org: string) => [...boardWriteKey(org), "import"] as const

/**
 * Imports the epics the parser finds in labeled issues of at most 20 repositories: a dry run
 * first, whose titles the dialog lists, marking those from private repositories, which become
 * readable to everyone who can see the organization, then the import. No title shows before the
 * dry run answers. The import goes in the organization's one queue, so the Epics page, the plans,
 * and the boards read themselves again once it ends. Running it again adds nothing new.
 */
export const ImportEpicsDialog = ({
  org,
  onClose,
}: {
  readonly org: string
  readonly onClose: () => void
}) => {
  const id = useId()
  const search = useRef<HTMLInputElement>(null)
  const done = useRef<HTMLButtonElement>(null)
  const { dialog, close } = useModal(() => search.current)
  const repos = useQuery({ queryKey: ["org-repos", org], queryFn: () => fetchOrgRepos(org) })
  const [chosen, setChosen] = useState<ReadonlyArray<string>>([])
  const [stage, setStage] = useState<Stage>({ _tag: "Choose" })
  const tooMany = chosen.length > MAX_REPOS

  const preview = useMutation({
    mutationFn: (names: ReadonlyArray<string>) => previewEpicImport({ org, repos: names }),
    onSuccess: (answer, names) => setStage({ _tag: "Preview", repos: names, preview: answer }),
  })
  const run = useMutation({
    mutationKey: importMutationKey(org),
    scope: placeScope(org),
    mutationFn: (names: ReadonlyArray<string>) => importEpics({ org, repos: names }),
    onSuccess: (result) => {
      setStage({ _tag: "Done", result })
      requestAnimationFrame(() => done.current?.focus())
    },
  })

  const working = preview.isPending || run.isPending
  const failure = stage._tag === "Choose" ? preview.error : run.error
  // An import that may have been saved can run again: it adds nothing twice. Tabulo's own 503
  // says that it imported nothing.
  const unconfirmed =
    failure !== null &&
    run.isError &&
    failedRequestAs(failure) === "unknown" &&
    !(failure instanceof RequestFailed && failure.code === "import_incomplete")

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes a modal dialog natively; the click is on the backdrop
    <dialog
      ref={dialog}
      aria-labelledby={`${id}-title`}
      aria-busy={working || undefined}
      onClose={onClose}
      onClick={(event) => {
        if (event.target === dialog.current && !working) close()
      }}
      onCancel={(event) => {
        // The import goes on whatever the dialog does, so it stays to say how it ended.
        if (run.isPending) event.preventDefault()
      }}
      className={`${dialogClass} flex w-[min(30rem,calc(100vw-1.5rem))] flex-col`}
    >
      <div className="flex items-center justify-between gap-3 border-b border-zinc-100 px-5 py-3.5 dark:border-zinc-800">
        <div className="min-w-0">
          <h2 id={`${id}-title`} className="text-[0.9375rem] font-semibold tracking-tight">
            Import from labels
          </h2>
          <p className={`truncate text-xs ${muted}`}>{org}</p>
        </div>
        <button
          type="button"
          onClick={close}
          disabled={run.isPending}
          aria-label="Close"
          title="Close (Esc)"
          className={`${buttonClass.iconSmall} -mr-1.5`}
        >
          <XIcon className="size-4" />
        </button>
      </div>

      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {failure !== null && (
          <ErrorNotice
            tone="warning"
            title={
              unconfirmed
                ? "Could not confirm the import"
                : stage._tag === "Choose"
                  ? "Could not check these repositories"
                  : "Nothing was imported"
            }
            className="mb-4"
          >
            {unconfirmed
              ? `${failure.message.replace(/\.?$/, ".")} The Epics page reads itself again to show what was added. Importing again adds nothing twice.`
              : failure.message}
          </ErrorNotice>
        )}

        {stage._tag === "Choose" && (
          <>
            <p className="text-sm text-pretty text-zinc-600 dark:text-zinc-400">
              Tabulo finds the issues labeled as epics in these repositories and adds each as an
              epic, with the issues its description lists or that name it as their parent. Choose at
              most {MAX_REPOS}.
            </p>
            <div className="mt-3">
              {repos.isError ? (
                <ErrorNotice
                  title="Could not load the repositories"
                  onRetry={() => void repos.refetch()}
                  retrying={repos.isFetching}
                >
                  {repos.error.message}
                </ErrorNotice>
              ) : repos.data === undefined ? (
                <div
                  role="status"
                  className="h-40 animate-shimmer rounded-lg bg-zinc-100 dark:bg-zinc-800"
                >
                  <span className="sr-only">Loading repositories</span>
                </div>
              ) : (
                <RepoChecklist
                  repos={repos.data.filter((repo) => !repo.archived)}
                  selected={chosen}
                  onChange={setChosen}
                  legend="Repositories to import from"
                  searchRef={search}
                  searchDescribedBy={`${id}-count`}
                />
              )}
            </div>
            <p
              id={`${id}-count`}
              aria-live="polite"
              className={`mt-2 text-xs ${tooMany ? "text-red-600 dark:text-red-400" : muted}`}
            >
              {tooMany
                ? `${chosen.length} chosen; choose at most ${MAX_REPOS}.`
                : `${chosen.length} of at most ${MAX_REPOS} chosen.`}
            </p>
          </>
        )}

        {stage._tag === "Preview" && <PreviewList preview={stage.preview} />}

        {stage._tag === "Done" && <ImportResult result={stage.result} />}
      </div>

      <div className="flex justify-end gap-2 border-t border-zinc-100 px-5 py-3 dark:border-zinc-800">
        {stage._tag === "Choose" && (
          <>
            <button type="button" onClick={close} className={buttonClass.secondary}>
              Cancel
            </button>
            <button
              type="button"
              aria-disabled={chosen.length === 0 || tooMany || working || undefined}
              onClick={() => {
                if (chosen.length === 0 || tooMany || working) return
                preview.mutate(chosen)
              }}
              className={buttonClass.primary}
            >
              {preview.isPending && <RefreshIcon className="size-3.5 animate-spin" />}
              {preview.isPending ? "Checking…" : "Check"}
            </button>
          </>
        )}
        {stage._tag === "Preview" && (
          <>
            <button
              type="button"
              disabled={run.isPending}
              onClick={() => {
                run.reset()
                setStage({ _tag: "Choose" })
              }}
              className={buttonClass.secondary}
            >
              Back
            </button>
            {stage.preview.preview.length > 0 || stage.preview.unread > 0 ? (
              <button
                type="button"
                aria-disabled={run.isPending || undefined}
                onClick={() => {
                  if (!run.isPending) run.mutate(stage.repos)
                }}
                className={buttonClass.primary}
              >
                {run.isPending && <RefreshIcon className="size-3.5 animate-spin" />}
                {run.isPending
                  ? "Importing…"
                  : run.isError
                    ? "Try again"
                    : `Import ${stage.preview.preview.length === 1 ? "1 epic" : `${stage.preview.preview.length} epics`}`}
              </button>
            ) : (
              <button type="button" onClick={close} className={buttonClass.primary}>
                Done
              </button>
            )}
          </>
        )}
        {stage._tag === "Done" && (
          <button ref={done} type="button" onClick={close} className={buttonClass.primary}>
            Done
          </button>
        )}
      </div>
    </dialog>
  )
}

const PreviewList = ({ preview }: { preview: ImportEpicsPreview }) => {
  const text = previewText(preview)
  return (
    <section aria-label="What the import adds">
      <h3 className="text-sm font-semibold">{text.title}</h3>
      {preview.preview.length === 0 && (
        <p className={`mt-1 text-sm ${muted}`}>
          Every epic of these repositories is in Tabulo already, or none is labeled as one.
        </p>
      )}
      {preview.preview.length > 0 && (
        <ul className="mt-2 divide-y divide-zinc-100 rounded-lg border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
          {preview.preview.map((epic, index) => (
            <li
              // Titles repeat; the dry run's order is the import's.
              // biome-ignore lint/suspicious/noArrayIndexKey: the list does not reorder
              key={index}
              className="flex items-start gap-2 px-3 py-2 text-sm"
            >
              <span className="min-w-0 flex-1 wrap-anywhere">{epic.title}</span>
              {epic.private && (
                <span className={`inline-flex shrink-0 items-center gap-1 text-xs ${muted}`}>
                  <LockIcon className="size-3.5" />
                  Private
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {text.privateNote !== "" && (
        <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-pretty text-amber-900 dark:bg-amber-500/10 dark:text-amber-200">
          {text.privateNote}
        </p>
      )}
      {text.unreadNote !== "" && (
        <p className={`mt-3 text-xs text-pretty ${muted}`}>{text.unreadNote}</p>
      )}
    </section>
  )
}

const ImportResult = ({ result }: { result: ImportEpicsResult }) => {
  const text = importResultText(result)
  return (
    <section role="status" aria-label="Import result">
      <h3 className="text-sm font-semibold">{text.title}</h3>
      {text.detail !== "" && (
        <p className="mt-1 text-sm text-pretty text-zinc-600 dark:text-zinc-400">{text.detail}</p>
      )}
    </section>
  )
}
