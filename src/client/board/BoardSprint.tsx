import type { Sprint } from "../../shared/api.ts"
import { dayRange, daysLeftLabel } from "../plan/plan-view.ts"
import { ClockIcon } from "../ui/icons.tsx"
import { Segmented } from "../ui/primitives.tsx"
import type { SprintBar } from "./board-sprint.ts"

const muted = "text-zinc-500 dark:text-zinc-400"

/**
 * The board's active sprint above its columns: its name, days, and days left, its issues on the
 * board done and their points (`sprintBar`), and the switch between its issues and all of them,
 * which the address keeps (`sprint=all`).
 */
export const BoardSprint = ({
  sprint,
  bar: { share, progress },
  today,
  all,
  onShowAll,
  className,
}: {
  sprint: Sprint
  bar: SprintBar
  /** The member's day, `YYYY-MM-DD`. */
  today: string
  /** Whether the board shows every issue rather than the sprint's. */
  all: boolean
  onShowAll: (all: boolean) => void
  className: string
}) => {
  return (
    <section
      data-board-sprint
      aria-label={`Active sprint ${sprint.name}`}
      className={`flex flex-wrap items-center gap-x-4 gap-y-2 ${className}`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="grid size-6 shrink-0 place-items-center rounded-md bg-emerald-50 text-emerald-600 dark:bg-emerald-500/10 dark:text-emerald-400">
          <ClockIcon className="size-3.5" />
        </span>
        <span className="truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100">
          {sprint.name}
        </span>
        <span className={`hidden text-xs whitespace-nowrap sm:inline ${muted}`}>
          {dayRange(sprint, today)}
        </span>
        <span aria-hidden="true" className={`hidden text-xs sm:inline ${muted}`}>
          ·
        </span>
        <span className={`text-xs whitespace-nowrap ${muted}`}>{daysLeftLabel(sprint, today)}</span>
      </div>
      <div className="flex min-w-0 items-center gap-2">
        {share !== null && (
          <div
            role="progressbar"
            aria-label={`${sprint.name} progress`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(share * 100)}
            aria-valuetext={progress}
            className="h-1.5 w-24 shrink-0 overflow-hidden rounded-full bg-zinc-200/70 sm:w-32 dark:bg-zinc-800"
          >
            <div
              className="h-full rounded-full bg-chart-positive transition-[width] duration-300"
              style={{ width: `${Math.round(share * 100)}%` }}
            />
          </div>
        )}
        <span className={`min-w-0 text-xs tabular-nums ${muted}`}>{progress}</span>
      </div>
      <Segmented
        label="Issues to show"
        size="sm"
        className="ml-auto"
        value={all ? "all" : "sprint"}
        onChange={(value) => onShowAll(value === "all")}
        options={[
          { value: "sprint", label: "Sprint", title: `Show the issues of ${sprint.name}` },
          { value: "all", label: "All issues", title: "Show every issue of the board" },
        ]}
      />
    </section>
  )
}
