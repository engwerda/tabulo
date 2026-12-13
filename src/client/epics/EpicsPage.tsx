import { useIsMutating, useQuery, useQueryClient } from "@tanstack/react-query"
import { lazy, type ReactNode, useEffect } from "react"
import { useSearchParams } from "wouter"
import type { Epic } from "../../shared/api.ts"
import { fetchEpics, fetchOrgs } from "../api.ts"
import { writingBoards } from "../board/board-sync.ts"
import { boardWriteKey } from "../board/board-view.ts"
import { useLastBoard } from "../board/use-last-board.ts"
import { useIssuePreview } from "../issue/use-issue-preview.tsx"
import { Glyph } from "../palette/icons.tsx"
import { ORGS } from "../scope/OrgPicker.tsx"
import { ScopeBar } from "../scope/ScopeBar.tsx"
import { orgDisplayName } from "../scope/views.ts"
import { ErrorNotice } from "../ui/ErrorNotice.tsx"
import { PlusIcon, SortIcon, XIcon } from "../ui/icons.tsx"
import { PageTitle } from "../ui/PageTitle.tsx"
import {
  buttonClass,
  cardClass,
  MenuOption,
  Popover,
  Segmented,
  touchTarget,
} from "../ui/primitives.tsx"
import { SearchField } from "../ui/SearchField.tsx"
import { EpicCard } from "./EpicCard.tsx"
import { EpicDeleteDialog, EpicDialog } from "./EpicDialog.tsx"
import { rebaseRename, renameNotice, seenEpic } from "./epic-writes.ts"
import {
  type EpicSort,
  epicPreviewHome,
  epicPreviewMiss,
  epicSummary,
  epicsQueryKey,
  findEpicPreview,
  incompleteNotice,
  readEpicFilters,
  readOpenEpics,
  sharedTitles,
  visibleEpics,
  withEpicOpen,
} from "./epics-view.ts"
import { ImportEpicsDialog } from "./ImportEpicsDialog.tsx"
import { useEpicWrites } from "./use-epic-writes.tsx"

// The panel and its HTML sanitizer load when a preview first opens, not with the page.
const EpicPanel = lazy(() => import("./EpicPanel.tsx").then((m) => ({ default: m.EpicPanel })))

const STATES = [
  { value: "", label: "All" },
  { value: "open", label: "Open" },
  { value: "closed", label: "Closed" },
] as const

type SortOption = { readonly value: EpicSort; readonly label: string; readonly short: string }

const UPDATED: SortOption = { value: "updated", label: "Recently updated", short: "Updated" }

const SORTS: ReadonlyArray<SortOption> = [
  UPDATED,
  { value: "progress", label: "Most progress", short: "Progress" },
  { value: "issues", label: "Most issues", short: "Issues" },
]

const LoadingEpics = () => (
  <div role="status">
    <span className="sr-only">Loading epics</span>
    <div aria-hidden="true">
      <div className={`${cardClass} h-[5.5rem] animate-shimmer`} />
      <div className="mt-6 h-8 w-full max-w-md animate-shimmer rounded-lg bg-zinc-200/60 dark:bg-zinc-800/60" />
      <div className="mt-4 grid gap-4 lg:grid-cols-2 xl:grid-cols-3">
        {[1, 2, 3].map((key) => (
          <div key={key} className={`${cardClass} p-5 max-lg:[&:nth-child(n+2)]:hidden`}>
            <div className="h-4 w-3/4 animate-shimmer rounded bg-zinc-100 dark:bg-zinc-800" />
            <div className="mt-3 h-3 w-1/3 animate-shimmer rounded bg-zinc-100 dark:bg-zinc-800" />
            <div className="mt-7 h-2 animate-shimmer rounded-full bg-zinc-100 dark:bg-zinc-800" />
            <div className="mt-3 h-3 w-1/2 animate-shimmer rounded bg-zinc-100 dark:bg-zinc-800" />
            <div className="mt-6 h-6 w-24 animate-shimmer rounded bg-zinc-100 dark:bg-zinc-800" />
          </div>
        ))}
      </div>
    </div>
  </div>
)

/** A menu of single choices behind a button, for the sort order. */
const ChoiceMenu = <T extends string>({
  name,
  label,
  value,
  options,
  onChange,
  triggerClass,
}: {
  name: string
  label: ReactNode
  value: T
  options: ReadonlyArray<{ readonly value: T; readonly label: ReactNode }>
  onChange: (value: T) => void
  triggerClass: string
}) => (
  <Popover
    label={label}
    align="end"
    focusFirstItem
    triggerClass={`${triggerClass} min-w-0`}
    containerClass="relative min-w-0"
    panelClass="w-56 p-1.5"
  >
    {(close) => (
      <div role="menu" aria-label={name}>
        {options.map((option) => (
          <MenuOption
            key={option.value}
            selected={option.value === value}
            onSelect={() => {
              onChange(option.value)
              close()
            }}
          >
            {option.label}
          </MenuOption>
        ))}
      </div>
    )}
  </Popover>
)

/** What an epic is, and how a member starts one or brings in the ones labeled in Forgejo. */
const NoEpics = ({
  orgName,
  member,
  onAdd,
  onImport,
}: {
  orgName: string
  member: boolean
  onAdd: () => void
  onImport: () => void
}) => (
  <section aria-labelledby="no-epics" className={`${cardClass} max-w-2xl p-4 sm:p-5`}>
    <div className="flex items-start gap-3.5">
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">
        <Glyph name="epics" className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <h2 id="no-epics" className="text-sm font-semibold">
          No epics in {orgName} yet
        </h2>
        <p className="mt-1 text-sm text-pretty text-zinc-600 dark:text-zinc-400">
          An epic gathers the issues of a large piece of work, from any repository of the
          organization, and shows how far along they are. Add an issue to an epic from its preview
          on a board or the Plan page.
        </p>
        <p className="mt-2 text-sm text-pretty text-zinc-600 dark:text-zinc-400">
          Epics you track as labeled issues in Forgejo come in with Import from labels.
        </p>
        {member ? (
          <div className="mt-4 flex flex-wrap gap-2">
            <button type="button" onClick={onAdd} className={buttonClass.primary}>
              <PlusIcon className="size-3.5" />
              New epic
            </button>
            <button type="button" onClick={onImport} className={buttonClass.secondary}>
              Import from labels
            </button>
          </div>
        ) : (
          <p className="mt-3 text-xs text-zinc-500 dark:text-zinc-400">
            Members of {orgName} add epics.
          </p>
        )}
      </div>
    </div>
  </section>
)

const Stat = ({
  label,
  value,
  detail,
  tone = "",
}: {
  label: string
  value: ReactNode
  detail: string
  tone?: string
}) => (
  <div className="min-w-0 px-3 py-3.5 sm:px-5 sm:py-4">
    <dt className="text-xs text-zinc-500 dark:text-zinc-400">{label}</dt>
    <dd className={`mt-1 text-2xl/7 font-semibold tracking-tight tabular-nums ${tone}`}>{value}</dd>
    <dd className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">{detail}</dd>
  </div>
)

export const EpicsPage = ({ org }: { org: string }) => {
  const queryClient = useQueryClient()
  const lastBoard = useLastBoard(org)
  const [params, setParams] = useSearchParams()
  const filters = readEpicFilters(params)
  const openEpics = readOpenEpics(params)
  const orgs = useQuery({ queryKey: ORGS, queryFn: fetchOrgs })
  const member = orgs.data?.some((each) => each.name.toLowerCase() === org.toLowerCase()) ?? false
  const orgName = orgDisplayName(orgs.data, org)
  const writes = useEpicWrites(org)
  const epics = useQuery({
    queryKey: epicsQueryKey(org),
    queryFn: () => fetchEpics(org),
    // A write on its way reads the epics again once it ends; a read before then would show the
    // epics as they were before it.
    refetchInterval: () => (writingBoards(queryClient, org) ? false : 60_000),
  })
  const all = epics.data?.epics ?? []
  const shown = visibleEpics(all, params)
  const twins = sharedTitles(all)
  const preview = useIssuePreview({
    find: (ref) => (epics.data === undefined ? undefined : findEpicPreview(epics.data, ref)),
    fresh: epics.isFetchedAfterMount && epics.isSuccess,
    missing: (ref) => (epics.data === undefined ? null : epicPreviewMiss(epics.data, ref)),
    homeSection: (previewed) => epicPreviewHome(previewed, shown),
    render: (previewed, controls) => (
      <EpicPanel
        org={org}
        preview={previewed}
        columns={epics.data?.columns ?? []}
        board={lastBoard}
        {...controls}
      />
    ),
  })
  const set = (key: string, value: string) =>
    setParams(
      (current) => {
        const next = new URLSearchParams(current)
        if (value === "") next.delete(key)
        else next.set(key, value)
        return next
      },
      { replace: true },
    )
  const setEpicOpen = (id: number, open: boolean) =>
    setParams((current) => withEpicOpen(current, id, open), { replace: true })
  const clearFilters = () =>
    setParams(
      (current) => {
        const next = new URLSearchParams(current)
        for (const key of ["q", "state"]) next.delete(key)
        return next
      },
      { replace: true },
    )
  const filtered = filters.text !== "" || filters.state !== ""
  // The summary covers the epics the filters show, as the cards do.
  const summary = epicSummary(shown)
  const notice = epics.data === undefined ? "" : incompleteNotice(epics.data.incomplete)
  const sort = SORTS.find(({ value }) => value === filters.sort) ?? UPDATED
  const add = () => writes.setDialog({ _tag: "Add", draft: "" })
  const startImport = () => writes.setDialog({ _tag: "Import" })
  // A rename or deletion keeps the epic as the member saw it when they opened its dialog.
  const actions = member
    ? {
        rename: (epic: Epic) =>
          writes.setDialog({ _tag: "Rename", seen: seenEpic(epic), draft: epic.title }),
        setState: (epic: Epic, state: Epic["state"]) => writes.update(seenEpic(epic), { state }),
        remove: (epic: Epic) =>
          writes.setDialog({ _tag: "Delete", seen: seenEpic(epic), issues: epic.progress.total }),
      }
    : undefined
  const dialog = writes.dialog
  // A dialog closes as the member saves from it, before its write is sent (`nextDialog`).
  const closeDialog = (saved = false) => writes.dialogEvent({ _tag: "Closed", saved })
  const savedFrom = () => writes.dialogEvent({ _tag: "Saved" })
  // Once no write is on its way, the read that every write's end starts has landed or failed.
  const writing = useIsMutating({ mutationKey: boardWriteKey(org) }) > 0
  const readFailed = epics.isError && !epics.isFetching && !writing
  // After the server refused the version a rename named, its dialog takes the epic as the page's
  // next read that lists it shows it, once.
  const { setDialog } = writes
  useEffect(() => {
    const rebased = rebaseRename(dialog, epics.data?.epics)
    if (rebased !== dialog) setDialog(rebased)
  }, [dialog, epics.data, setDialog])

  return (
    <main className="pb-12">
      <div className="mx-auto max-w-screen-2xl px-4 sm:px-6">
        <ScopeBar org={org} view="epics" />
        <PageTitle
          title="Epics"
          meta="Large pieces of work, tracked through their issues."
          actions={
            member &&
            all.length > 0 && (
              <>
                <button type="button" onClick={startImport} className={buttonClass.secondary}>
                  Import from labels
                </button>
                <button type="button" onClick={add} className={buttonClass.primary}>
                  <PlusIcon className="size-3.5" />
                  New epic
                </button>
              </>
            )
          }
        />
        {epics.isError && (
          <ErrorNotice
            title={`Could not ${epics.data === undefined ? "load" : "refresh"} epics`}
            onRetry={() => void epics.refetch()}
            retrying={epics.isFetching}
            className="mb-4"
          >
            {epics.error.message}
          </ErrorNotice>
        )}
        {(epics.data?.failedRepos.length ?? 0) > 0 && (
          <ErrorNotice
            tone="warning"
            title="Could not list the issues of some repositories"
            onRetry={() => void epics.refetch()}
            retrying={epics.isFetching}
            className="mb-4"
          >
            {`${epics.data?.failedRepos.map(({ repo, message }) => `${repo} (${message})`).join(", ")}. Tabulo read their issues one by one instead, as far as its limits reach.`}
          </ErrorNotice>
        )}
        {notice !== "" && (
          <ErrorNotice
            tone="warning"
            title="Some issues were not read"
            onRetry={() => void epics.refetch()}
            retrying={epics.isFetching}
            className="mb-4"
          >
            {notice}
          </ErrorNotice>
        )}
        {epics.data === undefined ? (
          epics.isError ? null : (
            <LoadingEpics />
          )
        ) : all.length === 0 ? (
          <NoEpics orgName={orgName} member={member} onAdd={add} onImport={startImport} />
        ) : (
          <>
            <dl
              aria-label={
                filtered ? "Summary of the epics shown" : `Summary of the epics of ${orgName}`
              }
              className={`${cardClass} grid grid-cols-3 divide-x divide-zinc-100 dark:divide-zinc-800`}
            >
              <Stat
                label={filtered ? "Epics shown" : "Epics"}
                value={shown.length}
                detail={`${summary.total} ${summary.total === 1 ? "issue" : "issues"}`}
              />
              <Stat
                label="Completion"
                value={
                  <>
                    {summary.percent}
                    <span className="ml-px text-base font-medium text-zinc-500 dark:text-zinc-400">
                      %
                    </span>
                  </>
                }
                detail={`${summary.done} of ${summary.total} done`}
              />
              <Stat
                label="At risk"
                value={summary.atRisk}
                detail="Open, nothing done"
                tone={summary.atRisk > 0 ? "text-amber-700 dark:text-amber-400" : ""}
              />
            </dl>
            <search
              aria-label="Filter epics"
              className="mt-6 mb-4 flex flex-wrap items-center gap-2"
            >
              <SearchField
                label="Search epics"
                placeholder="Search epics"
                value={filters.text}
                onChange={(text) => set("q", text)}
                className="w-full sm:w-64"
              />
              <Segmented
                label="Epic state"
                options={STATES}
                value={filters.state}
                onChange={(value) => set("state", value)}
              />
              {filtered && (
                <button type="button" onClick={clearFilters} className={buttonClass.ghost}>
                  <XIcon className="size-3.5" />
                  Clear
                </button>
              )}
              <div className="ml-auto flex items-center gap-1">
                <p
                  aria-live="polite"
                  className="text-xs text-zinc-500 tabular-nums max-sm:sr-only dark:text-zinc-400"
                >
                  {filtered
                    ? `${shown.length} of ${all.length}`
                    : `${all.length} ${all.length === 1 ? "epic" : "epics"}`}
                  <span className="sr-only">{epics.isFetching ? ", refreshing" : ""}</span>
                </p>
                <ChoiceMenu
                  name="Sort by"
                  value={filters.sort}
                  onChange={(value) => set("sort", value === "updated" ? "" : value)}
                  triggerClass={`${buttonClass.ghost} ${touchTarget}`}
                  label={
                    <>
                      <SortIcon className="size-4 text-zinc-500 dark:text-zinc-400" />
                      <span className="sr-only">Sort: </span>
                      <span className="max-sm:hidden">{sort.label}</span>
                      <span className="sm:hidden">{sort.short}</span>
                    </>
                  }
                  options={SORTS}
                />
              </div>
            </search>
            {shown.length > 0 ? (
              <div className="grid items-start gap-4 lg:grid-cols-2 xl:grid-cols-3">
                {shown.map((epic) => (
                  <EpicCard
                    key={epic.id}
                    org={org}
                    epic={epic}
                    twin={twins.has(epic.id)}
                    columns={epics.data.columns}
                    expanded={openEpics.has(String(epic.id))}
                    onExpandedChange={(open) => setEpicOpen(epic.id, open)}
                    onPreview={preview.open}
                    actions={actions}
                    saving={writes.saving(epic)}
                  />
                ))}
              </div>
            ) : (
              <p className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 py-10 text-sm text-zinc-600 dark:text-zinc-400">
                No epics match these filters.
                <button
                  type="button"
                  onClick={clearFilters}
                  className="rounded-md font-medium text-zinc-900 underline-offset-2 hover:underline dark:text-zinc-100"
                >
                  Clear filters
                </button>
              </p>
            )}
          </>
        )}
      </div>
      {preview.panel}
      {dialog?._tag === "Add" && (
        <EpicDialog
          orgName={orgName}
          renaming={undefined}
          draft={dialog.draft}
          message={dialog.error}
          sends
          onSave={(title) => {
            savedFrom()
            writes.add(title)
          }}
          onClose={closeDialog}
        />
      )}
      {dialog?._tag === "Rename" && (
        <EpicDialog
          orgName={orgName}
          renaming={dialog.seen.title}
          draft={dialog.draft}
          {...renameNotice(dialog, readFailed)}
          onReadAgain={() => void epics.refetch()}
          onSave={(title) => {
            savedFrom()
            writes.update(dialog.seen, { title })
          }}
          onClose={closeDialog}
        />
      )}
      {dialog?._tag === "Delete" && (
        <EpicDeleteDialog
          title={dialog.seen.title}
          issues={dialog.issues}
          onDelete={() => {
            savedFrom()
            writes.remove(dialog.seen)
          }}
          onClose={closeDialog}
        />
      )}
      {dialog?._tag === "Import" && (
        <ImportEpicsDialog org={org} orgName={orgName} onClose={() => closeDialog()} />
      )}
    </main>
  )
}
