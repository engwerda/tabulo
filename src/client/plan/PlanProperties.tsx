import { useIsMutating, useQuery, useQueryClient } from "@tanstack/react-query"
import { type KeyboardEvent, useId, useRef, useState } from "react"
import { Link } from "wouter"
import { MAX_POINTS, type PlanItem, type Sprint } from "../../shared/api.ts"
import { fetchOpenEpics } from "../api.ts"
import { boardWriteKey } from "../board/board-view.ts"
import type { IssueSprint } from "../board/card-plan.ts"
import type { ChosenEpic } from "../board/writes.ts"
import { epicChoices } from "../epics/epics-view.ts"
import { Property } from "../issue/IssuePanel.tsx"
import { orgViewHref } from "../scope/views.ts"
import { ErrorNotice } from "../ui/ErrorNotice.tsx"
import { BacklogAddIcon, ChevronDownIcon, EnterIcon, RefreshIcon, XIcon } from "../ui/icons.tsx"
import { inputClass, MenuOption, Popover, propertyTrigger } from "../ui/primitives.tsx"
import { SearchField } from "../ui/SearchField.tsx"
import {
  COMMON_POINTS,
  isNewSprint,
  openEpicsRead,
  type PointsChoice,
  parsePoints,
  pointsChoice,
  pointsLabel,
  pointsStep,
} from "./plan-view.ts"

const muted = "text-zinc-500 dark:text-zinc-400"

const pickClass = (selected: boolean) =>
  `flex h-8 items-center justify-center rounded-lg text-sm font-medium tabular-nums transition pointer-coarse:h-11 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-indigo-500 ${
    selected
      ? "bg-indigo-50 text-indigo-700 ring-1 ring-indigo-300 ring-inset dark:bg-indigo-500/15 dark:text-indigo-200 dark:ring-indigo-400/40"
      : "bg-zinc-50 text-zinc-700 ring-1 ring-zinc-200/80 ring-inset hover:bg-zinc-100 hover:text-zinc-900 dark:bg-zinc-800/50 dark:text-zinc-200 dark:ring-zinc-700/60 dark:hover:bg-zinc-800 dark:hover:text-zinc-50"
  }`

const clearClass =
  "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm text-zinc-700 transition pointer-coarse:min-h-11 hover:bg-zinc-100 focus-visible:bg-zinc-100 focus-visible:outline-none dark:text-zinc-300 dark:hover:bg-zinc-800 dark:focus-visible:bg-zinc-800"

/** An estimate as the trigger and the read-only row show it: the number, then its unit, quiet. */
const PointsValue = ({ points }: { points: number | null }) =>
  points === null ? (
    <span className={muted}>None</span>
  ) : (
    <span className="tabular-nums">
      <span className="font-medium text-zinc-900 dark:text-zinc-50">{points}</span>{" "}
      <span className={muted}>{points === 1 ? "point" : "points"}</span>
    </span>
  )

/**
 * The issue a picker was opened on, as the preview showed it then: a refresh while it is open may
 * give the preview another issue of the same name, which a choice then does not reach (`pickedAs`).
 * It follows the preview while the picker is closed.
 */
const useOpenedOn = (issue: PlanItem, open: boolean) => {
  const openedOn = useRef(issue)
  if (!open) openedOn.current = issue
  return openedOn
}

type PointsPickerProps = {
  /** The issue the preview shows. */
  readonly issue: PlanItem
  readonly points: number | null
  /** The issue is New, so an estimate puts it in the backlog. */
  readonly fresh: boolean
  readonly estimating: boolean
  /** What a screen reader hears of the issue's latest estimate, from the picker or a Retry. */
  readonly said: string
  /** Sends the estimate of `picked`, the issue the picker was opened on. */
  readonly onEstimate: (picked: PlanItem, points: number | null) => void
}

/** Whether the screen's main pointer is a finger, whose taps a soft keyboard would cover. */
const coarsePointer = () => window.matchMedia("(pointer: coarse)").matches

/**
 * The estimate as a picker that reads as its value. Its panel takes a typed number, Enter or the
 * return button to set it, or nothing to clear it, and offers the common estimates one press each,
 * in rows that the arrow keys walk. A digit pressed on the closed picker opens it with the digit
 * typed. On a touch screen the panel opens on the estimates, so no keyboard covers them.
 */
const PointsPicker = ({
  issue,
  points,
  fresh,
  estimating,
  said,
  onEstimate,
}: PointsPickerProps) => {
  const [open, setOpen] = useState(false)
  const openedOn = useOpenedOn(issue, open)
  const [draft, setDraft] = useState("")
  // Whether the member typed the draft, whose caret then follows it, rather than the panel filling
  // it with the estimate, which focus selects so that typing replaces it.
  const typed = useRef(false)
  const field = useRef<HTMLInputElement>(null)
  const picks = useRef<Array<HTMLButtonElement | null>>([])
  const clear = useRef<HTMLButtonElement>(null)
  const fieldId = useId()
  const hintId = useId()
  const parsed = parsePoints(draft)
  const entered = pointsChoice(parsed, points)
  // The estimate shown chosen, or the first.
  const chosenPick = () => {
    const chosen = COMMON_POINTS.findIndex((value) => value === points)
    return picks.current[Math.max(chosen, 0)]
  }

  const openOn = (text: string, onDigit: boolean) => {
    setDraft(text)
    typed.current = onDigit
    setOpen(true)
  }
  const choose = (choice: PointsChoice, close: () => void) => {
    if (choice._tag === "Invalid") {
      field.current?.focus()
      return
    }
    close()
    if (choice._tag !== "Unchanged") onEstimate(openedOn.current, choice.points)
  }
  const hint =
    parsed === undefined
      ? `An estimate is a whole number from 0 to ${MAX_POINTS}.`
      : parsed === null
        ? points === null
          ? "Type a number, or pick one."
          : "Enter clears the estimate."
        : parsed === points
          ? `It is ${pointsLabel(parsed)}.`
          : `Enter sets ${pointsLabel(parsed)}.`

  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <Popover
        open={open}
        onOpenChange={(next) => {
          if (next) openOn(points === null ? "" : String(points), false)
          else setOpen(false)
        }}
        onTriggerKeyDown={(event) => {
          if (open || !/^[0-9]$/.test(event.key)) return
          if (event.metaKey || event.ctrlKey || event.altKey) return
          event.preventDefault()
          openOn(event.key, true)
        }}
        initialFocus={() => (typed.current || !coarsePointer() ? field.current : chosenPick())}
        chevron={false}
        accessibleLabel={`Points: ${points === null ? "none" : pointsLabel(points)}. Change`}
        triggerClass={propertyTrigger}
        containerClass="relative min-w-0"
        panelClass="w-64 p-1.5"
        label={
          <>
            <PointsValue points={points} />
            <ChevronDownIcon className="size-3.5 shrink-0 text-zinc-400" />
          </>
        }
      >
        {(close) => (
          // biome-ignore lint/a11y/noStaticElementInteractions: arrow keys move among the controls inside
          <div
            onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
              const index = picks.current.indexOf(event.target as HTMLButtonElement)
              if (index === -1) return
              if (/^[0-9]$/.test(event.key)) {
                // A digit goes on in the field: after what the member typed, or in place of the
                // estimate the panel opened with.
                event.preventDefault()
                setDraft(typed.current ? draft + event.key : event.key)
                typed.current = true
                field.current?.focus()
                return
              }
              const step = pointsStep(index, event.key, clear.current !== null)
              if (step === undefined) return
              event.preventDefault()
              event.stopPropagation()
              if (step.to === "pick") picks.current[step.index]?.focus()
              else if (step.to === "field") field.current?.focus()
              else clear.current?.focus()
            }}
          >
            <form
              onSubmit={(event) => {
                event.preventDefault()
                choose(entered, close)
              }}
            >
              <label htmlFor={fieldId} className="sr-only">
                Points, a whole number from 0 to {MAX_POINTS}
              </label>
              <span className="relative block">
                <input
                  ref={field}
                  id={fieldId}
                  type="text"
                  inputMode="numeric"
                  autoComplete="off"
                  enterKeyHint="done"
                  value={draft}
                  placeholder={`0 to ${MAX_POINTS}`}
                  aria-invalid={parsed === undefined}
                  aria-describedby={hintId}
                  onChange={(event) => {
                    setDraft(event.currentTarget.value)
                    typed.current = true
                  }}
                  onFocus={(event) => {
                    const input = event.currentTarget
                    if (!typed.current) input.select()
                    else input.setSelectionRange(input.value.length, input.value.length)
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
                    event.preventDefault()
                    event.stopPropagation()
                    if (event.key === "ArrowDown") chosenPick()?.focus()
                  }}
                  className={`${inputClass} pr-10 tabular-nums pointer-coarse:pr-12 aria-invalid:border-rose-400 aria-invalid:focus:ring-rose-500/15 dark:aria-invalid:border-rose-500/70`}
                />
                {/* Enter does the same; this is the press a touch screen has for it. */}
                <button
                  type="submit"
                  tabIndex={-1}
                  aria-label={
                    entered._tag === "Set" && entered.points === null
                      ? "Clear the estimate"
                      : "Save the estimate"
                  }
                  title="Save (Enter)"
                  className={`absolute inset-y-0 right-0 flex w-9 items-center justify-center rounded-r-lg transition pointer-coarse:w-11 ${
                    entered._tag === "Set"
                      ? "text-indigo-600 hover:text-indigo-700 dark:text-indigo-400 dark:hover:text-indigo-300"
                      : "text-zinc-400 hover:text-zinc-600 dark:text-zinc-500 dark:hover:text-zinc-300"
                  }`}
                >
                  <span className="flex h-5 min-w-5 items-center justify-center rounded border border-current/30 border-b-2 px-1 pointer-coarse:h-7 pointer-coarse:min-w-7">
                    <EnterIcon className="size-3 pointer-coarse:size-4" />
                  </span>
                </button>
              </span>
              <p
                id={hintId}
                aria-live="polite"
                className={`px-1 pt-1.5 pb-2 text-xs ${
                  parsed === undefined ? "text-rose-600 dark:text-rose-400" : muted
                }`}
              >
                {hint}
              </p>
            </form>
            <div role="menu" aria-label="Common estimates" className="grid grid-cols-5 gap-1">
              {COMMON_POINTS.map((value, index) => (
                <button
                  key={value}
                  ref={(element) => {
                    picks.current[index] = element
                  }}
                  type="button"
                  role="menuitemradio"
                  aria-checked={value === points}
                  aria-label={pointsLabel(value)}
                  tabIndex={-1}
                  onClick={() => choose(pointsChoice(value, points), close)}
                  className={pickClass(value === points)}
                >
                  {value}
                </button>
              ))}
            </div>
            {points !== null && (
              <div
                role="menu"
                aria-label="Estimate"
                className="mt-1.5 border-t border-zinc-100 pt-1.5 dark:border-zinc-800"
              >
                <button
                  ref={clear}
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  onClick={() => choose(pointsChoice(null, points), close)}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return
                    // Down stays: Clear is the panel's last control.
                    event.preventDefault()
                    event.stopPropagation()
                    if (event.key === "ArrowUp") picks.current.at(-1)?.focus()
                  }}
                  className={clearClass}
                >
                  <XIcon className="size-4 text-zinc-400" />
                  Clear estimate
                </button>
              </div>
            )}
            {fresh && (
              <p className="mt-1.5 flex items-start gap-2 rounded-lg bg-indigo-50/70 px-2 py-1.5 text-xs text-indigo-900 dark:bg-indigo-500/10 dark:text-indigo-200">
                <BacklogAddIcon className="mt-px size-3.5 shrink-0" />
                An estimate adds it to the bottom of the backlog.
              </p>
            )}
          </div>
        )}
      </Popover>
      {estimating && (
        <span aria-hidden="true" className={`flex items-center gap-1 text-2xs ${muted}`}>
          <RefreshIcon className="size-3 animate-spin" />
          Saving
        </span>
      )}
      <span className="sr-only" aria-live="polite">
        {said}
      </span>
    </span>
  )
}

/**
 * The sprint the issue is in, as a picker that reads as its value: none, which is the backlog for
 * a planned issue, or one of the board's sprints. Choosing one moves the issue there.
 */
const SprintPicker = ({
  issue,
  sprint,
  fresh,
  sprints,
  hints,
  onSprint,
}: {
  /** The issue the preview shows. */
  issue: PlanItem
  sprint: number | null
  /** The issue is New, so None puts it in the backlog, and no choice is the one it has. */
  fresh: boolean
  sprints: ReadonlyArray<Sprint>
  /** What tells apart each sprint that shares its name with another (`sprintHints`). */
  hints: ReadonlyMap<number, string>
  /**
   * Moves `picked`, the issue the picker was opened on, to `sprint`, or to the backlog for null.
   */
  onSprint: (picked: PlanItem, sprint: number | null) => void
}) => {
  const [open, setOpen] = useState(false)
  const openedOn = useOpenedOn(issue, open)
  const current = sprints.find((each) => each.id === sprint)
  const choices = sprints.filter((each) => !isNewSprint(each.id))
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      focusFirstItem
      chevron={false}
      accessibleLabel={`Sprint: ${current?.name ?? "none"}. Change`}
      triggerClass={propertyTrigger}
      containerClass="relative min-w-0"
      panelClass="w-64 p-1"
      label={
        <>
          <SprintValue sprint={current} />
          <ChevronDownIcon className={`size-3.5 shrink-0 ${muted}`} />
        </>
      }
    >
      {(close) => (
        <div role="menu" aria-label="Sprint">
          {[null, ...choices].map((choice) => (
            <MenuOption
              key={choice?.id ?? "none"}
              selected={!fresh && (choice?.id ?? null) === sprint}
              onSelect={() => {
                close()
                if (fresh || (choice?.id ?? null) !== sprint) {
                  onSprint(openedOn.current, choice?.id ?? null)
                }
              }}
            >
              {choice === null ? (
                <span>
                  None <span className={muted}>· backlog</span>
                </span>
              ) : (
                <span className="flex min-w-0 flex-col">
                  <span className="truncate">{choice.name}</span>
                  <span className={`text-xs break-words ${muted}`}>
                    {choice.state === "active" ? "Active" : "Planned"}
                    {hints.has(choice.id) && ` · ${hints.get(choice.id)}`}
                  </span>
                </span>
              )}
            </MenuOption>
          ))}
        </div>
      )}
    </Popover>
  )
}

/** An epic as the trigger and the read-only row show it: its title, which a long one truncates. */
const EpicValue = ({ epic }: { epic: ChosenEpic | null }) =>
  epic === null ? (
    <span className={muted}>None</span>
  ) : (
    <span title={epic.title} className="truncate font-medium text-zinc-900 dark:text-zinc-50">
      {epic.title}
    </span>
  )

/** The open epics a picker offers (`openEpicsRead`), settled while no write is pending. */
const openEpicsQuery = (org: string, settled: boolean) =>
  openEpicsRead(org, settled, () => fetchOpenEpics(org))

/**
 * The epic the issue is in, as a picker that reads as its value: none, or one of the
 * organization's open epics (`GET /api/epics/open`), read when it opens and as its page refreshes
 * while it is open, which the search narrows by title. Choosing one puts the issue in it, which
 * takes it out of any other; None takes it out.
 */
const EpicPicker = ({
  org,
  issue,
  epic,
  fresh,
  choosing,
  onEpic,
}: {
  org: string
  /** The issue the preview shows. */
  issue: PlanItem
  epic: ChosenEpic | null
  /** The issue is New, so an epic puts it in the backlog, and None changes nothing. */
  fresh: boolean
  /** Whether an epic choice for the issue is on its way. */
  choosing: boolean
  /** Puts `picked`, the issue the picker was opened on, in `epic`, or in none for null. */
  onEpic: (picked: PlanItem, epic: ChosenEpic | null) => void
}) => {
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState("")
  const openedOn = useOpenedOn(issue, open)
  const choose = (choice: ChosenEpic | null, close: () => void) => {
    close()
    if ((choice?.id ?? null) !== (epic?.id ?? null)) onEpic(openedOn.current, choice)
  }
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <Popover
        open={open}
        onOpenChange={(next) => {
          // The read enters the cache on the click: entering it while a board renders would change
          // the cache that the board's views follow in the middle of its render.
          if (next) void queryClient.prefetchQuery(openEpicsQuery(org, true))
          setOpen(next)
          if (!next) setSearch("")
        }}
        chevron={false}
        accessibleLabel={`Epic: ${epic?.title ?? "none"}. Change`}
        triggerClass={propertyTrigger}
        containerClass="relative min-w-0"
        panelClass="w-72 p-1.5"
        label={
          <>
            <EpicValue epic={epic} />
            <ChevronDownIcon className={`size-3.5 shrink-0 ${muted}`} />
          </>
        }
      >
        {(close) => (
          <EpicChoices
            org={org}
            epic={epic}
            fresh={fresh}
            search={search}
            onSearch={setSearch}
            onChoose={(choice) => choose(choice, close)}
            close={close}
          />
        )}
      </Popover>
      {choosing && (
        <span aria-hidden="true" className={`flex items-center gap-1 text-2xs ${muted}`}>
          <RefreshIcon className="size-3 animate-spin" />
          Saving
        </span>
      )}
      <span className="sr-only" aria-live="polite">
        {choosing ? "Saving the epic" : ""}
      </span>
    </span>
  )
}

/**
 * The open epics an epic picker offers, read while it is open, and again as its page refreshes
 * while no write of the organization is pending (`openEpicsRead`), with None and the search.
 */
const EpicChoices = ({
  org,
  epic,
  fresh,
  search,
  onSearch,
  onChoose,
  close,
}: {
  org: string
  epic: ChosenEpic | null
  fresh: boolean
  search: string
  onSearch: (search: string) => void
  onChoose: (choice: ChosenEpic | null) => void
  close: () => void
}) => {
  const settled = useIsMutating({ mutationKey: boardWriteKey(org) }) === 0
  const epics = useQuery(openEpicsQuery(org, settled))
  const text = search.trim()
  const listed = epics.data?.epics ?? []
  const { unlisted, shown } = epicChoices(listed, epic, search)
  if (epics.isError && epics.data === undefined) {
    return (
      <ErrorNotice
        bare
        title="Could not load the epics"
        onRetry={() => void epics.refetch()}
        retrying={epics.isFetching}
        className="p-1.5 [&>button]:ml-11"
      >
        {epics.error.message}
      </ErrorNotice>
    )
  }
  return (
    <>
      <SearchField
        label="Search epics"
        value={search}
        onChange={onSearch}
        inMenu
        className="mb-1"
      />
      <div role="menu" aria-label="Epic" className="scroll-thin max-h-72 overflow-y-auto">
        {text === "" && (
          <MenuOption
            selected={!fresh && epic === null}
            onSelect={() => (fresh ? close() : onChoose(null))}
          >
            <span className={muted}>None</span>
          </MenuOption>
        )}
        {epics.isPending && (
          <div role="status" className="space-y-1 p-1">
            <span className="sr-only">Loading epics</span>
            {["w-3/5", "w-4/5", "w-2/5"].map((width) => (
              <div key={width} className="flex h-8 items-center px-1 pointer-coarse:h-11">
                <span
                  className={`h-3 animate-shimmer rounded bg-zinc-200 dark:bg-zinc-800 ${width}`}
                />
              </div>
            ))}
          </div>
        )}
        {unlisted !== null && epics.data !== undefined && text === "" && (
          <MenuOption selected disabled onSelect={close}>
            <span className="flex min-w-0 flex-col">
              <span className="truncate">{unlisted.title}</span>
              <span className={`text-xs ${muted}`}>{unlisted.said}</span>
            </span>
          </MenuOption>
        )}
        {shown.map((choice) => (
          <MenuOption
            key={choice.id}
            selected={choice.id === epic?.id}
            onSelect={() => onChoose(choice)}
          >
            <span title={choice.title} className="min-w-0 flex-1 truncate">
              {choice.title}
            </span>
            {choice.twin && (
              <span className={`shrink-0 text-xs tabular-nums ${muted}`}>
                <span className="sr-only">, epic </span>
                <span aria-hidden="true">#</span>
                {choice.id}
              </span>
            )}
          </MenuOption>
        ))}
      </div>
      {epics.data !== undefined && listed.length === 0 ? (
        <p className={`px-2 py-1.5 text-xs ${muted}`}>
          {org} has no open epics.{" "}
          <Link
            href={orgViewHref("epics", { org })}
            className="rounded-sm font-medium text-indigo-700 hover:underline dark:text-indigo-300"
          >
            Add one on the Epics page
          </Link>
          .
        </p>
      ) : (
        epics.data !== undefined &&
        shown.length === 0 && (
          <p className={`px-2 py-1.5 text-sm ${muted}`}>No open epic matches.</p>
        )
      )}
      {fresh && (
        <p className="mt-1.5 flex items-start gap-2 rounded-lg bg-indigo-50/70 px-2 py-1.5 text-xs text-indigo-900 dark:bg-indigo-500/10 dark:text-indigo-200">
          <BacklogAddIcon className="mt-px size-3.5 shrink-0" />
          An epic adds it to the bottom of the backlog.
        </p>
      )}
    </>
  )
}

const SprintValue = ({ sprint }: { sprint: Sprint | undefined }) =>
  sprint === undefined ? (
    <span className={muted}>None</span>
  ) : (
    <span className="truncate font-medium text-zinc-900 dark:text-zinc-50">{sprint.name}</span>
  )

/**
 * A sprint the board's plan does not list, which no picker here changes: another board's, by name
 * as the plan names it, whose board's Plan page changes an open issue's sprint, which the row links
 * to; or one the plan does not name, which is unavailable.
 */
const OutsideSprint = ({
  sprint,
  open,
}: {
  sprint: Exclude<IssueSprint, { _tag: "Board" }>
  /** The issue is open, so a plan places it. */
  open: boolean
}) =>
  sprint._tag === "Unknown" ? (
    <span className={`block px-1.5 py-1 ${muted}`}>Unavailable</span>
  ) : (
    <span className="flex min-w-0 flex-col gap-0.5 px-1.5 py-1">
      <span className="min-w-0 break-words">
        <span className="font-medium text-zinc-900 dark:text-zinc-50">{sprint.name}</span>
        <span className={muted}> on {sprint.board.name ?? "another board"}</span>
      </span>
      {open && (
        <span className={`text-xs ${muted}`}>
          Change it on{" "}
          <Link
            href={sprint.board.plan}
            className="rounded-sm font-medium text-indigo-700 hover:underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center dark:text-indigo-300"
          >
            {sprint.board.name === null
              ? "that board's Plan page"
              : `${sprint.board.name}'s Plan page`}
          </Link>
          .
        </span>
      )}
    </span>
  )

type PlanPropertiesProps = {
  readonly org: string
  /** The issue the preview shows, which a picker keeps from its opening. */
  readonly issue: PlanItem
  /** The issue's estimate, or null without one. */
  readonly points: number | null
  /** The issue has no plan, so an estimate puts it in the backlog. */
  readonly fresh: boolean
  /** Whether the viewer may change the issue's plan here. */
  readonly editable: boolean
  /** Whether an estimate of the issue is on its way. */
  readonly estimating: boolean
  /** What a screen reader hears of the issue's latest estimate. */
  readonly said: string
  /** Sends the estimate of `picked`, the issue the picker was opened on. */
  readonly onEstimate: (picked: PlanItem, points: number | null) => void
  /**
   * The issue's sprint: one of `sprints`, or none in the backlog or New, which the picker changes,
   * or one the board's plan does not list, which it never does.
   */
  readonly sprint: IssueSprint
  /** The board's sprints. */
  readonly sprints: ReadonlyArray<Sprint>
  /** What tells apart each sprint that shares its name with another (`sprintHints`). */
  readonly sprintHints: ReadonlyMap<number, string>
  /** Whether the viewer may move the issue to another sprint or the backlog here. */
  readonly movable: boolean
  /**
   * Moves `picked`, the issue the picker was opened on, to `sprint`, or to the backlog for null.
   */
  readonly onSprint: (picked: PlanItem, sprint: number | null) => void
  /** Whether an epic choice for the issue is on its way. */
  readonly choosingEpic: boolean
  /** Puts `picked`, the issue the picker was opened on, in `epic`, or in none for null. */
  readonly onEpic: (picked: PlanItem, epic: ChosenEpic | null) => void
}

/**
 * The issue's plan as its preview shows it beside the description, besides its place: its
 * sprint, its estimate, and its epic, which a member changes here unless the board's plan does not
 * list the sprint. A board without sprints shows no sprint for an issue in none.
 */
export const PlanProperties = ({
  org,
  issue,
  points,
  fresh,
  editable,
  estimating,
  said,
  onEstimate,
  sprint,
  sprints,
  sprintHints,
  movable,
  onSprint,
  choosingEpic,
  onEpic,
}: PlanPropertiesProps) => (
  <>
    {(sprint._tag !== "Board" || sprint.id !== null || sprints.length > 0) && (
      <Property name="Sprint">
        {sprint._tag !== "Board" ? (
          <OutsideSprint sprint={sprint} open={issue.state === "open"} />
        ) : movable ? (
          <SprintPicker
            issue={issue}
            sprint={sprint.id}
            fresh={fresh}
            sprints={sprints}
            hints={sprintHints}
            onSprint={onSprint}
          />
        ) : (
          <span className="block px-1.5 py-1">
            <SprintValue sprint={sprints.find((each) => each.id === sprint.id)} />
          </span>
        )}
      </Property>
    )}
    <PlanPointsProperty
      issue={issue}
      points={points}
      fresh={fresh}
      editable={editable}
      estimating={estimating}
      said={said}
      onEstimate={onEstimate}
    />
    <Property name="Epic">
      {editable ? (
        <EpicPicker
          org={org}
          issue={issue}
          epic={issue.plan?.epic ?? null}
          fresh={fresh}
          choosing={choosingEpic}
          onEpic={onEpic}
        />
      ) : (
        <span className="block min-w-0 px-1.5 py-1">
          <EpicValue epic={issue.plan?.epic ?? null} />
        </span>
      )}
    </Property>
  </>
)

const PlanPointsProperty = ({
  issue,
  points,
  fresh,
  editable,
  estimating,
  said,
  onEstimate,
}: Pick<
  PlanPropertiesProps,
  "issue" | "points" | "fresh" | "editable" | "estimating" | "said" | "onEstimate"
>) => (
  <Property name="Points">
    {editable ? (
      <PointsPicker
        issue={issue}
        points={points}
        fresh={fresh}
        estimating={estimating}
        said={said}
        onEstimate={onEstimate}
      />
    ) : (
      <span className="block px-1.5 py-1">
        <PointsValue points={points} />
      </span>
    )}
  </Property>
)
