import { type ReactNode, useId, useState } from "react"
import type { Sprint } from "../../shared/api.ts"
import { ClockIcon, RefreshIcon } from "../ui/icons.tsx"
import { Popover, touchTarget } from "../ui/primitives.tsx"
import { menuItemClass } from "./PlanRow.tsx"
import { Section, SectionNote } from "./PlanSection.tsx"
import {
  dayRange,
  daysLeftLabel,
  isNewSprint,
  pointsLabel,
  type SprintList,
  sprintListId,
  sprintProgress,
} from "./plan-view.ts"

/** What a member does with the board's sprints from the Plan page. */
export type SprintActions = {
  readonly add: () => void
  readonly edit: (sprint: Sprint) => void
  readonly start: (sprint: Sprint) => void
  readonly remove: (sprint: Sprint) => void
}

const muted = "text-zinc-500 dark:text-zinc-400"

const StateBadge = ({ sprint }: { sprint: Sprint }) =>
  sprint.state === "active" ? (
    <span className="shrink-0 rounded-md bg-emerald-50 px-1.5 text-2xs leading-5 font-medium text-emerald-700 ring-1 ring-emerald-600/15 ring-inset dark:bg-emerald-500/10 dark:text-emerald-300 dark:ring-emerald-400/20">
      Active
    </span>
  ) : (
    <span className="shrink-0 rounded-md bg-zinc-100 px-1.5 text-2xs leading-5 font-medium text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
      Planned
    </span>
  )

/** The active sprint's progress: its listed issues done, and their points when it has some. */
const Progress = ({ list }: { list: SprintList }) => {
  const { issues, points } = sprintProgress(list.items)
  const byPoints = points.total > 0
  const share = byPoints ? points.done / points.total : issues.done / Math.max(issues.total, 1)
  return (
    <div className="border-b border-zinc-100 px-4 py-2.5 dark:border-zinc-800">
      <div className={`flex flex-wrap items-baseline justify-between gap-x-3 text-xs ${muted}`}>
        <span>
          <span className="font-medium text-zinc-900 tabular-nums dark:text-zinc-100">
            {issues.done}
          </span>{" "}
          of <span className="tabular-nums">{issues.total}</span>{" "}
          {issues.total === 1 ? "issue" : "issues"} done
        </span>
        {byPoints && (
          <span className="tabular-nums">
            {points.done} of {pointsLabel(points.total)}
          </span>
        )}
      </div>
      <div
        aria-hidden="true"
        className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800"
      >
        <div
          className="h-full rounded-full bg-chart-positive transition-[width] duration-300"
          style={{ width: `${Math.round(share * 100)}%` }}
        />
      </div>
    </div>
  )
}

/** A sprint's menu: start it while it is planned, edit its name and days, or delete it. */
const SprintMenu = ({
  sprint,
  activeSprint,
  actions,
}: {
  sprint: Sprint
  activeSprint: Sprint | null
  actions: SprintActions
}) => {
  const [open, setOpen] = useState(false)
  const blockedId = useId()
  // A board has at most one active sprint, and #24 ends one; until it ends, no other starts.
  const blocked = activeSprint !== null && activeSprint.id !== sprint.id ? activeSprint : null
  return (
    <Popover
      align="end"
      chevron={false}
      focusFirstItem
      open={open}
      onOpenChange={setOpen}
      accessibleLabel={`Actions for ${sprint.name}`}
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
        <div role="menu" aria-label={`Actions for ${sprint.name}`}>
          {sprint.state === "planned" && (
            <button
              type="button"
              role="menuitem"
              aria-disabled={blocked !== null || undefined}
              aria-describedby={blocked === null ? undefined : blockedId}
              className={`${menuItemClass} aria-disabled:opacity-60 aria-disabled:hover:bg-transparent`}
              onClick={() => {
                if (blocked !== null) return
                close()
                actions.start(sprint)
              }}
            >
              <span className="flex min-w-0 flex-col">
                Start sprint
                {blocked !== null && (
                  <span id={blockedId} className={`text-xs ${muted}`}>
                    {blocked.name} is active
                  </span>
                )}
              </span>
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className={menuItemClass}
            onClick={() => {
              close()
              actions.edit(sprint)
            }}
          >
            Edit sprint…
          </button>
          <div className="my-1 border-t border-zinc-100 dark:border-zinc-800" />
          <button
            type="button"
            role="menuitem"
            className={`${menuItemClass} text-red-600 hover:bg-red-50 focus-visible:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40 dark:focus-visible:bg-red-950/40`}
            onClick={() => {
              close()
              actions.remove(sprint)
            }}
          >
            Delete sprint…
          </button>
        </div>
      )}
    </Popover>
  )
}

/** A sprint without issues, which is also where its first issue drops. */
export const EmptySprint = ({
  sprint,
  arrangeable,
  over,
}: {
  sprint: Sprint
  arrangeable: boolean
  over: boolean
}) => (
  <li
    className={`m-3 rounded-lg border-2 border-dashed px-6 py-6 text-center text-sm text-pretty transition-colors ${
      over
        ? "border-indigo-300 bg-indigo-50/60 text-indigo-700 dark:border-indigo-400/50 dark:bg-indigo-500/[0.08] dark:text-indigo-200"
        : `border-zinc-200 dark:border-zinc-800 ${muted}`
    }`}
  >
    {isNewSprint(sprint.id)
      ? "Issues go in once the sprint is saved."
      : !arrangeable
        ? "No issues in this sprint yet."
        : over
          ? `Drop to add it to ${sprint.name}`
          : "Drag issues here from the backlog or New."}
  </li>
)

/**
 * A sprint of the board as the Plan page lists it: its name, state, and days, its progress while
 * it is active, its issues in plan order, and how many more it holds that the page does not list.
 */
export const SprintSection = ({
  sprintList,
  activeSprint,
  today,
  arrangeable,
  saving,
  over,
  actions,
  children,
}: {
  sprintList: SprintList
  /** The board's active sprint, which keeps every other from starting. */
  activeSprint: Sprint | null
  /** The browser's date, which says how many days the sprint has left. */
  today: string
  arrangeable: boolean
  /** Whether a write of the sprint is on its way, so it takes no other until it ends. */
  saving: boolean
  over: boolean
  actions: SprintActions
  children: ReactNode
}) => {
  const { sprint, items, unlisted } = sprintList
  const active = sprint.state === "active"
  const { points } = sprintProgress(items)
  const description = [
    dayRange(sprint, today),
    daysLeftLabel(sprint, today),
    ...(!active && points.total > 0 ? [pointsLabel(points.total)] : []),
  ].join(" · ")
  return (
    <Section
      list={sprintListId(sprint.id)}
      title={
        <>
          <span className="truncate">{sprint.name}</span>
          <StateBadge sprint={sprint} />
        </>
      }
      description={description}
      icon={<ClockIcon className="size-4" />}
      iconClass={
        active
          ? "bg-emerald-50 text-emerald-600 dark:bg-emerald-500/10 dark:text-emerald-400"
          : undefined
      }
      count={items.length}
      highlighted={over}
      droppable={!isNewSprint(sprint.id)}
      tools={
        saving ? (
          <span className={`flex shrink-0 items-center gap-1 text-2xs ${muted}`}>
            <RefreshIcon className="size-3 animate-spin" />
            Saving
          </span>
        ) : (
          arrangeable && (
            <SprintMenu sprint={sprint} activeSprint={activeSprint} actions={actions} />
          )
        )
      }
      banner={active && items.length > 0 && <Progress list={sprintList} />}
      footer={
        unlisted > 0 && (
          <SectionNote>
            {unlisted === 1
              ? "1 more issue in this sprint is not listed here: it closed before the board's Done window, or its repository is one this board does not show you."
              : `${unlisted} more issues in this sprint are not listed here: they closed before the board's Done window, or their repositories are ones this board does not show you.`}
          </SectionNote>
        )
      }
    >
      {children}
    </Section>
  )
}
