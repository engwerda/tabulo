import { useId, useState } from "react"
import type { BoardColumn, Epic, EpicIssue } from "../../shared/api.ts"
import { AvatarStack } from "../Avatar.tsx"
import { absoluteTime, relativeTime } from "../format.ts"
import { type ForgejoPage, forgejoPage } from "../issue/preview.ts"
import { type OpenPreview, previewLink, previewSection } from "../issue/use-issue-preview.tsx"
import { menuItemClass } from "../plan/PlanRow.tsx"
import { pointsLabel } from "../plan/plan-view.ts"
import { IssueRef } from "../ui/IssueRef.tsx"
import { ChevronDownIcon, IssueClosedIcon, IssueOpenIcon } from "../ui/icons.tsx"
import { cardClass, Popover, touchTarget } from "../ui/primitives.tsx"
import { completion, epicSection, isAtRisk, type ReadEpicIssue, shortRepo } from "./epics-view.ts"

const muted = "text-zinc-500 dark:text-zinc-400"

type ForgejoLink = (page: ForgejoPage) => string | null

const chipClass =
  "inline-flex max-w-full items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-1.5 py-px text-2xs font-medium text-zinc-700 dark:border-zinc-700/80 dark:bg-zinc-800/60 dark:text-zinc-300"

/** The board's own colors: a status column takes its Forgejo label's color, as its dot does. */
const columnColor = (column: BoardColumn) =>
  column._tag === "Todo"
    ? "var(--chart-axis)"
    : column._tag === "Done"
      ? "var(--chart-positive)"
      : column.label.color

export const ColumnChip = ({
  column,
  columns,
}: {
  column: string
  columns: ReadonlyArray<BoardColumn>
}) => {
  const details = columns.find(({ key }) => key === column)
  return (
    <span className={chipClass}>
      <span
        aria-hidden="true"
        className="size-2 shrink-0 rounded-full"
        style={{
          backgroundColor: details === undefined ? "var(--chart-axis)" : columnColor(details),
        }}
      />
      <span className="truncate">{details?.title ?? column}</span>
    </span>
  )
}

/** How a bar segment or a legend dot is drawn: with classes, or with a color the data gives. */
type Paint = { readonly className?: string; readonly color?: string }

const UNAVAILABLE_BAR =
  "bg-[repeating-linear-gradient(-45deg,var(--color-zinc-300)_0_1px,transparent_1px_4px)] dark:bg-[repeating-linear-gradient(-45deg,var(--color-zinc-600)_0_1px,transparent_1px_4px)]"

/** Open is neutral; a closed epic counts as done, in the Done column's green. */
const StateChip = ({ state }: { state: Epic["state"] }) => (
  <span className={`${chipClass} shrink-0`}>
    <span
      aria-hidden="true"
      className={`size-2 rounded-full ${
        state === "open"
          ? "border-[1.5px] border-zinc-500 dark:border-zinc-400"
          : "bg-chart-positive"
      }`}
    />
    {state === "open" ? "Open" : "Closed"}
  </span>
)

const AtRiskChip = () => (
  <span
    title="Open, with issues of which none is done"
    className="inline-flex shrink-0 items-center rounded-md bg-amber-50 px-1.5 py-px text-2xs font-medium text-amber-800 ring-1 ring-amber-200 ring-inset dark:bg-amber-500/10 dark:text-amber-300 dark:ring-amber-500/30"
  >
    At risk
  </span>
)

/** Closed issues are done, in the same green as the Done column. */
const IssueIcon = ({ issue }: { issue: Pick<ReadEpicIssue, "state"> }) =>
  issue.state === "closed" ? (
    <IssueClosedIcon className="mt-0.5 size-4 shrink-0 text-chart-positive" />
  ) : (
    <IssueOpenIcon className={`mt-0.5 size-4 shrink-0 ${muted}`} />
  )

const IssueRow = ({
  org,
  issue,
  columns,
  onPreview,
  forgejoLink,
}: {
  org: string
  issue: EpicIssue
  columns: ReadonlyArray<BoardColumn>
  onPreview: OpenPreview
  forgejoLink: ForgejoLink
}) => {
  if (issue._tag === "Unavailable") {
    return (
      <li className="flex items-start gap-3 px-4 py-2.5 sm:px-5">
        <span
          aria-hidden="true"
          className="mt-0.5 size-4 shrink-0 rounded-full border-[1.5px] border-dashed border-zinc-300 dark:border-zinc-600"
        />
        <span className={`min-w-0 text-sm ${muted}`}>
          Unavailable
          <span className="block text-xs">
            Not available to you, or Tabulo could not read it now
          </span>
        </span>
      </li>
    )
  }
  return (
    // The title's link stretches over the row, so the whole row is one target.
    <li className="relative flex items-start gap-3 px-4 py-2.5 transition hover:bg-zinc-100/60 sm:px-5 dark:hover:bg-zinc-800/40">
      <IssueIcon issue={issue} />
      <div className="min-w-0 flex-1">
        <a
          {...previewLink(issue.key, onPreview, issue.repoId)}
          href={forgejoLink(forgejoPage(issue.repo, issue)) ?? ""}
          target="_blank"
          rel="noreferrer"
          className="block rounded-sm text-sm font-medium wrap-anywhere text-zinc-900 before:absolute before:inset-0 hover:text-indigo-700 dark:text-zinc-100 dark:hover:text-indigo-300"
        >
          <span className="sr-only">Issue, {issue.state}, </span>
          {issue.title}
        </a>
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
          <IssueRef
            repo={shortRepo(org, issue.repo)}
            number={issue.number}
            className={`text-xs ${muted}`}
          />
          <ColumnChip column={issue.column} columns={columns} />
          {issue.points !== null && (
            <span className={`text-xs tabular-nums ${muted}`}>{pointsLabel(issue.points)}</span>
          )}
        </div>
      </div>
      {issue.assignees.length > 0 && <AvatarStack people={issue.assignees} size="xs" />}
    </li>
  )
}

/** What a member does with an epic from its card. */
export type EpicActions = {
  readonly rename: (epic: Epic) => void
  readonly setState: (epic: Epic, state: Epic["state"]) => void
  readonly remove: (epic: Epic) => void
}

const EpicMenu = ({
  epic,
  saving,
  actions,
}: {
  epic: Epic
  /** A write of the epic is on its way, so it takes no other until it ends. */
  saving: boolean
  actions: EpicActions
}) => {
  const [open, setOpen] = useState(false)
  const savingId = useId()
  const waiting = {
    "aria-disabled": saving || undefined,
    "aria-describedby": saving ? savingId : undefined,
  }
  const act = (close: () => void, run: () => void) => () => {
    if (saving) return
    close()
    run()
  }
  return (
    <Popover
      align="end"
      chevron={false}
      focusFirstItem
      open={open}
      onOpenChange={setOpen}
      accessibleLabel={`Actions for ${epic.title}`}
      triggerClass={`inline-flex size-7 shrink-0 items-center justify-center rounded-md text-zinc-500 transition hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-700/60 dark:hover:text-zinc-100 ${touchTarget}`}
      panelClass="w-60 p-1"
      label={
        <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="currentColor">
          <circle cx="3.5" cy="8" r="1.25" />
          <circle cx="8" cy="8" r="1.25" />
          <circle cx="12.5" cy="8" r="1.25" />
        </svg>
      }
    >
      {(close) => (
        <div role="menu" aria-label={`Actions for ${epic.title}`}>
          {saving && (
            <p id={savingId} className={`px-2 py-1.5 text-xs ${muted}`}>
              Saving {epic.title}. It takes other changes once it is saved.
            </p>
          )}
          <button
            type="button"
            role="menuitem"
            {...waiting}
            className={menuItemClass}
            onClick={act(close, () => actions.rename(epic))}
          >
            Rename epic…
          </button>
          <button
            type="button"
            role="menuitem"
            {...waiting}
            className={menuItemClass}
            onClick={act(close, () =>
              actions.setState(epic, epic.state === "open" ? "closed" : "open"),
            )}
          >
            {epic.state === "open" ? "Close epic" : "Reopen epic"}
          </button>
          <div className="my-1 border-t border-zinc-100 dark:border-zinc-800" />
          <button
            type="button"
            role="menuitem"
            {...waiting}
            className={`${menuItemClass} text-red-600 hover:bg-red-50 focus-visible:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40 dark:focus-visible:bg-red-950/40`}
            onClick={act(close, () => actions.remove(epic))}
          >
            Delete epic…
          </button>
        </div>
      )}
    </Popover>
  )
}

export const EpicCard = ({
  org,
  epic,
  twin,
  columns,
  expanded,
  onExpandedChange,
  onPreview,
  forgejoLink,
  actions,
  saving,
}: {
  org: string
  epic: Epic
  /** Another listed epic has its title, so the card shows its id too, as the epic picker does. */
  twin: boolean
  columns: ReadonlyArray<BoardColumn>
  /** Whether the issues show; the page keeps it, so Back brings it back. */
  expanded: boolean
  onExpandedChange: (expanded: boolean) => void
  onPreview: OpenPreview
  /** The Forgejo address of an issue the page lists (`forgejoUrl`). */
  forgejoLink: ForgejoLink
  /** What a member does with the epic; undefined for a viewer who is not one. */
  actions: EpicActions | undefined
  /** A write of the epic is on its way. */
  saving: boolean
}) => {
  const issuesId = useId()
  const headingId = useId()
  const { progress } = epic
  const read = Object.values(progress.byColumn).reduce((sum, count) => sum + count, 0)
  const unavailable = progress.total - read
  // Done first, then each column by how close it is to done, so the bar fills from the left.
  const byProgress = [
    ...columns.filter((column) => column._tag === "Done"),
    ...columns.filter((column) => column._tag !== "Done").reverse(),
  ]
  // Only progress has ink: Todo is the bar's empty track, and Unavailable is hatched.
  const segments: Array<{
    key: string
    title: string
    count: number
    bar: Paint
    dot: Paint
  }> = byProgress.map((column) => ({
    key: column.key,
    title: column.title,
    count: progress.byColumn[column.key] ?? 0,
    bar:
      column._tag === "Todo"
        ? { className: "bg-zinc-200 dark:bg-zinc-800" }
        : { color: columnColor(column) },
    dot: { color: columnColor(column) },
  }))
  if (unavailable > 0)
    segments.push({
      key: "unavailable",
      title: "Unavailable",
      count: unavailable,
      bar: { className: UNAVAILABLE_BAR },
      dot: { className: "border border-dashed border-zinc-400 dark:border-zinc-500" },
    })
  const filled = segments.filter(({ count }) => count > 0)
  const percent = completion(progress)
  const count = epic.issues.length
  const link = epic.issue
  return (
    <article
      {...previewSection(epicSection(epic))}
      aria-labelledby={headingId}
      aria-busy={saving || undefined}
      className={`${cardClass} min-w-0 overflow-hidden`}
    >
      <div className="p-4 sm:p-5">
        <div className="flex items-start justify-between gap-3">
          <h3
            id={headingId}
            title={epic.title}
            className="min-w-0 text-base/6 font-semibold tracking-tight wrap-anywhere"
          >
            {epic.title}
            {twin && (
              <span className="ml-1.5 font-normal text-zinc-500 tabular-nums dark:text-zinc-400">
                <span className="sr-only">, epic </span>
                <span aria-hidden="true">#</span>
                {epic.id}
              </span>
            )}
          </h3>
          <div className="flex shrink-0 items-center gap-1.5">
            {isAtRisk(epic) && <AtRiskChip />}
            <StateChip state={epic.state} />
            {actions !== undefined && <EpicMenu epic={epic} saving={saving} actions={actions} />}
          </div>
        </div>
        {link !== null && (
          <p className={`mt-1 flex min-w-0 items-center gap-1.5 text-xs ${muted}`}>
            Described by
            {link._tag === "Issue" ? (
              <a
                {...previewLink(link.key, onPreview, link.repoId)}
                href={forgejoLink(forgejoPage(link.repo, link)) ?? ""}
                target="_blank"
                rel="noreferrer"
                className="min-w-0 truncate rounded-sm font-medium text-zinc-700 hover:text-indigo-700 hover:underline dark:text-zinc-300 dark:hover:text-indigo-300"
              >
                <IssueRef repo={shortRepo(org, link.repo)} number={link.number} />
              </a>
            ) : (
              <span title="Not available to you, or Tabulo could not read it now">
                an unavailable issue
              </span>
            )}
          </p>
        )}

        {progress.total === 0 ? (
          <p className={`mt-5 text-sm ${muted}`}>
            No issues yet. Add one from an issue's preview on a board or the Plan page.
          </p>
        ) : (
          <>
            <div className="mt-5 flex items-baseline justify-between gap-3">
              <p className="text-sm text-zinc-600 tabular-nums dark:text-zinc-400">
                <span className="font-semibold text-zinc-900 dark:text-zinc-100">
                  {progress.done}
                </span>{" "}
                of {progress.total} done
                {progress.points.total > 0 && (
                  <span className="block text-xs">
                    {progress.points.done} of {pointsLabel(progress.points.total)} done
                  </span>
                )}
              </p>
              <p className="text-2xl/none font-semibold tracking-tight tabular-nums">
                {percent}
                <span className={`ml-px text-sm font-medium ${muted}`}>%</span>
                <span className="sr-only"> complete</span>
              </p>
            </div>
            <div
              role="img"
              aria-label={filled.map(({ title, count }) => `${title}: ${count}`).join(", ")}
              className="mt-2.5 flex h-2 gap-0.5 overflow-hidden rounded-full"
            >
              {filled.map(({ key, count, bar }) => (
                <span
                  key={key}
                  className={`min-w-0 first:rounded-l-full last:rounded-r-full ${bar.className ?? ""}`}
                  style={{
                    width: `${(count / progress.total) * 100}%`,
                    backgroundColor: bar.color,
                  }}
                />
              ))}
            </div>
            <ul
              aria-hidden="true"
              className={`mt-2.5 flex flex-wrap gap-x-3.5 gap-y-1 text-xs ${muted}`}
            >
              {filled.map(({ key, title, count, dot }) => (
                <li key={key} className="flex items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className={`size-2 rounded-full ${dot.className ?? ""}`}
                    style={{ backgroundColor: dot.color }}
                  />
                  {title}
                  <span className="font-medium text-zinc-800 tabular-nums dark:text-zinc-200">
                    {count}
                  </span>
                </li>
              ))}
            </ul>
          </>
        )}

        <div className={`mt-4 flex min-h-6 items-center text-xs ${muted}`}>
          <time dateTime={epic.updatedAt} title={absoluteTime(epic.updatedAt)} className="ml-auto">
            Updated {relativeTime(epic.updatedAt)}
          </time>
        </div>
      </div>
      {count > 0 && (
        <>
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={issuesId}
            onClick={() => onExpandedChange(!expanded)}
            className="flex h-10 w-full items-center justify-between gap-2 border-t pointer-coarse:h-11 border-zinc-100 px-4 text-left text-xs font-medium text-zinc-600 transition hover:bg-zinc-50 hover:text-zinc-900 focus-visible:-outline-offset-2 sm:px-5 dark:border-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-800/50 dark:hover:text-zinc-100"
          >
            <span>
              {expanded ? "Hide" : "Show"} {count} {count === 1 ? "issue" : "issues"}
              <span className="sr-only"> of {epic.title}</span>
            </span>
            <ChevronDownIcon
              className={`size-4 transition-transform ${muted} ${expanded ? "rotate-180" : ""}`}
            />
          </button>
          <ul
            id={issuesId}
            hidden={!expanded}
            aria-label={`Issues of ${epic.title}`}
            className="divide-y divide-zinc-100 border-t border-zinc-100 bg-zinc-50/50 dark:divide-zinc-800 dark:border-zinc-800 dark:bg-zinc-950/20"
          >
            {epic.issues.map((issue, index) => (
              <IssueRow
                org={org}
                // An unavailable issue names nothing, so its place among the issues keys it.
                key={
                  issue._tag === "Issue" ? `${issue.repoId}:${issue.key}` : `unavailable-${index}`
                }
                issue={issue}
                columns={columns}
                onPreview={onPreview}
                forgejoLink={forgejoLink}
              />
            ))}
          </ul>
        </>
      )}
    </article>
  )
}
