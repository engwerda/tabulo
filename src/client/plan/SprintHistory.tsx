import type { UseQueryResult } from "@tanstack/react-query"
import { useId } from "react"
import type { BoardSprintList } from "../../shared/api.ts"
import { ChartCard } from "../charts/ChartCard.tsx"
import { StackedColumns } from "../charts/columns.tsx"
import { DataTable } from "../charts/DataTable.tsx"
import { ErrorNotice } from "../ui/ErrorNotice.tsx"
import { ClockIcon } from "../ui/icons.tsx"
import { cardClass } from "../ui/primitives.tsx"
import {
  dayRange,
  historyEmptyNote,
  historyNote,
  historyRefreshFailedNote,
  historyView,
  pointsLabel,
  velocity,
} from "./plan-view.ts"

const muted = "text-zinc-500 dark:text-zinc-400"

/** The id of the History heading. */
export const HISTORY_HEADING = "plan-history-heading"

/** A mean of points as the page says it: whole, or to one decimal. */
const meanLabel = (mean: number) =>
  Number.isInteger(mean) ? String(mean) : mean.toFixed(1).replace(/\.0$/, "")

/** A sprint's name on the chart's axis, which the tooltip and the table give in full. */
const axisLabel = (name: string) => (name.length > 12 ? `${name.slice(0, 11)}…` : name)

/**
 * The board's closed sprints: the points each finished, oldest first, with their mean (its
 * velocity), and each sprint's days and totals, latest first. The totals are those frozen when the
 * sprint closed. The page reads the board's history as often as its plan (`planPageReads`); a
 * read that fails after one answered says so beside the sprints it answered, or that it answered
 * none, without the empty state's advice, which only a read that answers shows.
 */
export const SprintHistory = ({
  history,
  today,
  active,
}: {
  history: UseQueryResult<BoardSprintList>
  /** The browser's date, by which a sprint's days leave out the year of this one. */
  today: string
  /** Whether the board has an active sprint, which a member closes to start its history. */
  active: boolean
}) => {
  const descriptionId = useId()
  const view = historyView(history)
  const closed = view._tag === "Shown" ? view.closed : undefined
  const { sprints, mean } = velocity(closed ?? [])
  const refreshFailed = historyRefreshFailedNote(view)
  const retry = () => void history.refetch()
  return (
    <section aria-labelledby={HISTORY_HEADING} aria-describedby={descriptionId} className="mt-8">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2
          id={HISTORY_HEADING}
          tabIndex={-1}
          className="text-sm font-semibold text-zinc-900 focus:outline-none dark:text-zinc-100"
        >
          History
        </h2>
        <p id={descriptionId} className={`text-xs ${muted}`}>
          {historyNote(closed?.length)}
        </p>
      </div>
      {refreshFailed !== null && (
        <ErrorNotice
          tone="warning"
          title="Could not refresh the sprint history"
          onRetry={retry}
          retrying={history.isFetching}
          className={view._tag === "Shown" ? "mb-3" : ""}
        >
          {refreshFailed}
        </ErrorNotice>
      )}
      {view._tag === "Failed" ? (
        <ErrorNotice
          title="Could not load the sprint history"
          onRetry={retry}
          retrying={history.isFetching}
        >
          {view.message}
        </ErrorNotice>
      ) : view._tag === "Loading" ? (
        <div
          role="status"
          className={`${cardClass} grid gap-3 p-5`}
          aria-label="Loading the sprint history"
        >
          <div className="h-4 w-40 animate-pulse rounded bg-zinc-100 dark:bg-zinc-800" />
          <div className="h-28 animate-pulse rounded-lg bg-zinc-100 dark:bg-zinc-800" />
        </div>
      ) : view._tag === "Empty" ? (
        <div className={`${cardClass} flex flex-col items-center px-6 py-8 text-center`}>
          <span
            aria-hidden="true"
            className="grid size-10 place-items-center rounded-xl bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400"
          >
            <ClockIcon className="size-5" />
          </span>
          <p className="mt-3 text-sm font-medium text-zinc-900 dark:text-zinc-100">
            No sprint has closed yet
          </p>
          <p className={`mt-1 max-w-sm text-sm text-pretty ${muted}`}>{historyEmptyNote(active)}</p>
        </div>
      ) : view._tag === "WasEmpty" ? null : (
        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,25rem)] lg:gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,28rem)]">
          <ChartCard
            title="Velocity"
            description={
              mean === null
                ? undefined
                : `${meanLabel(mean)} ${mean === 1 ? "point" : "points"} per sprint on average, over ${sprints.length === 1 ? "1 sprint" : `${sprints.length} sprints`}`
            }
            table={
              <DataTable
                caption="Points finished per closed sprint, latest first"
                columns={["Sprint", "Days", "Issues", "Points"]}
                rows={sprints
                  .map((sprint) => ({
                    key: String(sprint.id),
                    cells: [sprint.name, dayRange(sprint, today), sprint.issues, sprint.points],
                  }))
                  .reverse()}
              />
            }
          >
            <StackedColumns
              categories={sprints.map((sprint) => ({
                key: String(sprint.id),
                label: axisLabel(sprint.name),
              }))}
              series={[
                {
                  label: "Points finished",
                  color: "var(--chart-1)",
                  values: sprints.map((sprint) => sprint.points),
                },
              ]}
              height={180}
              capLabels
              ariaLabel={`Points finished in each of the last ${sprints.length === 1 ? "closed sprint" : `${sprints.length} closed sprints`}, oldest first${mean === null ? "" : `; ${meanLabel(mean)} on average`}.`}
              tooltipTitle={(index) => {
                const sprint = sprints[index]
                return sprint === undefined ? "" : `${sprint.name} · ${dayRange(sprint, today)}`
              }}
            />
          </ChartCard>
          <ul
            aria-label="Closed sprints, latest first"
            className={`${cardClass} divide-y divide-zinc-100 dark:divide-zinc-800/80`}
          >
            {view.closed.map((sprint) => (
              <li key={sprint.id} className="flex items-center gap-3 px-4 py-2.5">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-zinc-900 dark:text-zinc-100">
                    {sprint.name}
                  </p>
                  <p className={`text-xs ${muted}`}>{dayRange(sprint, today)}</p>
                </div>
                <p className={`shrink-0 text-right text-xs tabular-nums ${muted}`}>
                  <span className="font-medium text-zinc-900 dark:text-zinc-100">
                    {pointsLabel(sprint.done?.points ?? 0)}
                  </span>
                  <br />
                  {sprint.done?.issues === 1
                    ? "1 issue finished"
                    : `${sprint.done?.issues ?? 0} issues finished`}
                </p>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}
