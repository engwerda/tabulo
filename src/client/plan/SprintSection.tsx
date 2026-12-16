import { type ReactNode, useId, useState } from "react"
import { MAX_OPEN_SPRINTS, type Sprint } from "../../shared/api.ts"
import type { SprintWait } from "../board/writes.ts"
import { ClockIcon, PlusIcon, RefreshIcon } from "../ui/icons.tsx"
import { Popover, touchTarget } from "../ui/primitives.tsx"
import { menuItemClass } from "./PlanRow.tsx"
import { Section, SectionNote, sectionHeadingId } from "./PlanSection.tsx"
import {
  dayRange,
  daysLeftLabel,
  isNewSprint,
  pointsLabel,
  pointsProgress,
  type SprintList,
  sprintFullNote,
  sprintListId,
  sprintProgress,
} from "./plan-view.ts"

/** What a member does with the board's sprints from the Plan page. */
export type SprintActions = {
  readonly add: () => void
  readonly edit: (sprint: Sprint) => void
  readonly start: (sprint: Sprint) => void
  /** Asks how to close the active sprint (`CloseSprintDialog`). */
  readonly close: (sprint: Sprint) => void
  readonly remove: (sprint: Sprint) => void
}

const muted = "text-zinc-500 dark:text-zinc-400"

/** The id of a sprint's menu button, where focus goes back once a write of the sprint is made. */
export const sprintMenuId = (sprint: number) => `sprint-${sprint}-actions`

/** The id of the New sprint button, which the page shows once. */
export const NEW_SPRINT_BUTTON = "plan-new-sprint"

/** The id of the link to the board that a plan without repositories shows in their place. */
export const OPEN_BOARD_LINK = "plan-open-board"

/** Opens the add dialog while the board has fewer open sprints than it may. */
export const NewSprintButton = ({
  openSprints,
  onAdd,
  className,
}: {
  /** How many planned or active sprints the board has. */
  openSprints: number
  onAdd: () => void
  className: string
}) => {
  const full = openSprints >= MAX_OPEN_SPRINTS
  return (
    <button
      id={NEW_SPRINT_BUTTON}
      type="button"
      onClick={() => {
        if (!full) onAdd()
      }}
      aria-disabled={full || undefined}
      title={
        full
          ? `A board can have at most ${MAX_OPEN_SPRINTS} planned or active sprints`
          : "Add a sprint to this board"
      }
      className={`${className} aria-disabled:opacity-60`}
    >
      <PlusIcon className="size-3.5" />
      New sprint
    </button>
  )
}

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

/**
 * The active sprint's progress: its listed issues done, and their points when it has some, with how
 * many issues those leave out for having no estimate.
 */
const Progress = ({ list }: { list: SprintList }) => {
  const counts = sprintProgress(list.items)
  const { issues, points } = counts
  const byPoints = points.total > 0
  const pointsSaid = pointsProgress(counts)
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
        {pointsSaid !== null && <span className="tabular-nums">{pointsSaid}</span>}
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

/** What a sprint's menu says while it waits (`SprintWait`). */
const WAITING: Record<SprintWait, (name: string) => string> = {
  saving: (name) => `Saving ${name}. It takes other changes once it is saved.`,
  reading: (name) =>
    `Someone changed ${name}. It takes changes once the plan shows it as it is now.`,
}

/**
 * A sprint's menu: start it while it is planned, close it while it is active, edit its name and
 * days, or delete it. While the sprint waits, for a write of it on its way or a read that shows it
 * as the server has it (`waiting`), its button stays where it is, so focus can come back to it,
 * and its items wait and say why.
 */
const SprintMenu = ({
  sprint,
  activeSprint,
  waiting,
  actions,
}: {
  sprint: Sprint
  activeSprint: Sprint | null
  waiting: SprintWait | undefined
  actions: SprintActions
}) => {
  const [open, setOpen] = useState(false)
  const blockedId = useId()
  const savingId = useId()
  const saving = waiting !== undefined
  // A board has at most one active sprint; until it closes, no other starts.
  const blocked = activeSprint !== null && activeSprint.id !== sprint.id ? activeSprint : null
  const waits = {
    "aria-disabled": saving || undefined,
    "aria-describedby": saving ? savingId : undefined,
  }
  const itemClass = `${menuItemClass} aria-disabled:opacity-60 aria-disabled:hover:bg-transparent`
  return (
    <Popover
      triggerId={sprintMenuId(sprint.id)}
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
          {waiting !== undefined && (
            <p id={savingId} className={`px-2 py-1.5 text-xs ${muted}`}>
              {WAITING[waiting](sprint.name)}
            </p>
          )}
          {sprint.state === "planned" && (
            <button
              type="button"
              role="menuitem"
              aria-disabled={saving || blocked !== null || undefined}
              aria-describedby={saving ? savingId : blocked === null ? undefined : blockedId}
              className={itemClass}
              onClick={() => {
                if (saving || blocked !== null) return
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
          {sprint.state === "active" && (
            <button
              type="button"
              role="menuitem"
              {...waits}
              className={itemClass}
              onClick={() => {
                if (saving) return
                close()
                actions.close(sprint)
              }}
            >
              Close sprint…
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            {...waits}
            className={itemClass}
            onClick={() => {
              if (saving) return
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
            {...waits}
            className={`${itemClass} text-red-600 hover:bg-red-50 focus-visible:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40 dark:focus-visible:bg-red-950/40`}
            onClick={() => {
              if (saving) return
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

/** A sprint without listed issues, which is also where its first issue drops. */
export const EmptySprint = ({
  sprintList,
  arrangeable,
  over,
}: {
  /** The sprint, and how many issues it holds that the page does not list. */
  sprintList: Pick<SprintList, "sprint" | "unlisted" | "leastUnlisted">
  /** Whether issues drop into it here. */
  arrangeable: boolean
  over: boolean
}) => {
  const { sprint, unlisted } = sprintList
  const full = sprintFullNote({ ...sprintList, items: [] })
  return (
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
          ? unlisted === 0
            ? "No issues in this sprint yet."
            : "The plan lists none of its issues."
          : full !== undefined
            ? full
            : over
              ? `Drop to add it to ${sprint.name}`
              : "Drag issues here from the backlog or New."}
    </li>
  )
}

/**
 * A sprint of the board as the Plan page lists it: its name, state, and days, its progress while
 * it is active, its issues in plan order, and how many more it holds that the page does not list.
 */
export const SprintSection = ({
  sprintList,
  activeSprint,
  today,
  arrangeable,
  waiting,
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
  /** Why the sprint takes no write now, if it waits (`sprintWait`). */
  waiting: SprintWait | undefined
  over: boolean
  actions: SprintActions
  children: ReactNode
}) => {
  const { sprint, items, unlisted } = sprintList
  const active = sprint.state === "active"
  // An empty sprint's drop area says it itself.
  const full = items.length === 0 ? undefined : sprintFullNote(sprintList)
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
      // A sprint the page lists none of the issues of says how many it holds in its note alone, and
      // says no number while the page cannot count those it leaves out.
      count={items.length === 0 && unlisted !== 0 ? undefined : items.length}
      highlighted={over}
      droppable={!isNewSprint(sprint.id)}
      tools={
        <>
          {waiting !== undefined && (
            <span className={`flex shrink-0 items-center gap-1 text-2xs ${muted}`}>
              <RefreshIcon className="size-3 animate-spin" />
              {waiting === "saving" ? "Saving" : "Reloading"}
            </span>
          )}
          {arrangeable && (
            <SprintMenu
              sprint={sprint}
              activeSprint={activeSprint}
              waiting={waiting}
              actions={actions}
            />
          )}
        </>
      }
      banner={active && items.length > 0 && <Progress list={sprintList} />}
      footer={
        <>
          {full !== undefined && arrangeable && <SectionNote>{full}</SectionNote>}
          {unlisted !== null && unlisted > 0 && (
            <SectionNote>
              {unlisted === 1
                ? "1 more issue in this sprint is not listed here: it closed too long ago for the plan to list, or its repository failed to load or is one this board does not show you."
                : `${unlisted} more issues in this sprint are not listed here: they closed too long ago for the plan to list, or their repositories failed to load or are ones this board does not show you.`}
            </SectionNote>
          )}
        </>
      }
    >
      {children}
    </Section>
  )
}

/**
 * The board's sprints where the page lists no issues to plan into them, as when the member can read
 * none of the board's repositories: each with its menu and how many issues it holds unlisted.
 */
export const BoardSprints = ({
  sprints,
  activeSprint,
  today,
  arrangeable,
  waitOf,
  actions,
}: {
  sprints: ReadonlyArray<SprintList>
  activeSprint: Sprint | null
  today: string
  arrangeable: boolean
  /** Why each sprint takes no write now, if it waits (`sprintWait`). */
  waitOf: (sprint: number) => SprintWait | undefined
  actions: SprintActions
}) =>
  sprints.length > 0 && (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
      {sprints.map((sprintList) => {
        const { sprint } = sprintList
        return (
          <SprintSection
            key={sprint.id}
            sprintList={sprintList}
            activeSprint={activeSprint}
            today={today}
            arrangeable={arrangeable}
            waiting={waitOf(sprint.id)}
            over={false}
            actions={actions}
          >
            <ul aria-labelledby={sectionHeadingId(sprintListId(sprint.id))}>
              <EmptySprint sprintList={sprintList} arrangeable={false} over={false} />
            </ul>
          </SprintSection>
        )
      })}
    </div>
  )
