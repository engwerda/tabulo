import { useEffect, useRef, useState } from "react"
import { Link } from "wouter"
import {
  type BoardColumn,
  identityKey,
  type PlanItem,
  type SavedBoard,
  type Sprint,
} from "../../shared/api.ts"
import { Avatar } from "../Avatar.tsx"
import { ColumnDot, RepoIssueRef } from "../board/BoardCardView.tsx"
import { type CardLink, panelEntry, type ShownCard } from "../board/board-view.ts"
import type { ChosenEpic } from "../board/writes.ts"
import { absoluteTime, relativeTime, sentence } from "../format.ts"
import { IssuePanel, Property } from "../issue/IssuePanel.tsx"
import type { PanelIssue } from "../issue/panel-issue.ts"
import type { PreviewControls } from "../issue/use-issue-preview.tsx"
import { boardViewHref } from "../scope/views.ts"
import { BacklogAddIcon } from "../ui/icons.tsx"
import { LabelList } from "../ui/LabelChip.tsx"
import { buttonClass } from "../ui/primitives.tsx"
import { PlanProperties } from "./PlanProperties.tsx"
import {
  type BacklogEnd,
  listName,
  listSprint,
  type PlanPreview,
  sprintHints,
} from "./plan-view.ts"

const plain = "block px-1.5 py-1"
const muted = "text-zinc-500 dark:text-zinc-400"

type PlanPanelProps = PreviewControls & {
  readonly preview: PlanPreview
  /**
   * Whether the plan lists the issue now. A preview stays open on an issue that a refresh took
   * out of the plan, with its place as it was.
   */
  readonly listed: boolean
  /** Why the last read could not list the issue's repository, when it could not. */
  readonly failure: { readonly repo: string; readonly message: string } | undefined
  readonly board: SavedBoard
  readonly columns: ReadonlyArray<BoardColumn>
  readonly viewerCanArrange: boolean
  /** The board's sprints, which an issue moves into from here. */
  readonly sprints: ReadonlyArray<Sprint>
  /** The browser's date, which a sprint's days are told by. */
  readonly today: string
  /** Puts the issue at an end of a list: `toSprint`'s, or the backlog's for null. */
  readonly onPlaceIn: (item: ShownCard, toSprint: number | null, end: BacklogEnd) => void
  /**
   * Moves `picked`, the issue the Sprint picker was opened on, to `sprint`, or the backlog for
   * null, at the end the issue as the plan shows it now takes (`pickerEnd`).
   */
  readonly onPickSprint: (picked: PlanItem, sprint: number | null) => void
  /**
   * Sets or clears the estimate of `picked`, the issue the picker was opened on; one of a New issue
   * puts it in the backlog.
   */
  readonly onEstimate: (picked: PlanItem, points: number | null) => void
  /** Whether an estimate of the issue is on its way. */
  readonly estimating: boolean
  /** What a screen reader hears of the issue's latest estimate, from the picker or a Retry. */
  readonly estimateSaid: string
  /** Puts `picked`, the issue the Epic picker was opened on, in `epic`, or in none for null. */
  readonly onEpic: (picked: PlanItem, epic: ChosenEpic | null) => void
  /** Whether an epic choice for the issue is on its way. */
  readonly choosingEpic: boolean
  /** The issue the viewer commented on, which may no longer be the one shown. */
  readonly onCommented: (issue: PanelIssue) => void
}

/**
 * Where the plan has the issue: its place in a sprint or the backlog, or New with a way to plan
 * it.
 */
const PlanPlace = ({
  preview,
  listed,
  failure,
  viewerCanArrange,
  sprints,
  onPlaceIn,
}: Pick<
  PlanPanelProps,
  "preview" | "listed" | "failure" | "viewerCanArrange" | "sprints" | "onPlaceIn"
>) => {
  const { item, list, index, count } = preview
  const place = useRef<HTMLSpanElement>(null)
  const addButton = useRef<HTMLButtonElement>(null)
  // The issue added from here, and whether the add button had focus, which follows the issue to
  // its place in the plan, and back to the button when the add fails and the issue is New again.
  const [added, setAdded] = useState<{ readonly key: string; readonly focus: boolean } | null>(null)
  const ours = added !== null && added.key === item.key && listed
  const landed = ours && list !== "fresh"
  const returned = ours && list === "fresh"
  useEffect(() => {
    if (added === null || !added.focus || !(landed || returned)) return
    const active = document.activeElement
    if (active !== null && active !== document.body) return
    if (landed) place.current?.focus()
    else addButton.current?.focus()
  }, [landed, returned, added])

  if (!listed && failure !== undefined) {
    return (
      <span className={plain}>
        Its place could not be refreshed
        <span className={`block text-xs ${muted}`}>
          Could not load {failure.repo}. {sentence(failure.message)}
        </span>
      </span>
    )
  }
  if (!listed) {
    return (
      <span className={plain}>
        No longer in this plan
        <span className={`block text-xs ${muted}`}>
          It may be closed, or in a repository the board no longer shows.
        </span>
      </span>
    )
  }
  if (list !== "fresh") {
    return (
      <span
        ref={place}
        tabIndex={-1}
        className={`${plain} w-fit rounded-sm ${landed ? "animate-row-landed" : ""}`}
      >
        In {listName(sprints, listSprint(list))}
        {item.state === "closed" && <span className={muted}> · done</span>}
        <span className={`ml-2 tabular-nums ${muted}`}>
          {index + 1} of {count}
        </span>
      </span>
    )
  }
  const canPlan = viewerCanArrange && item.readOnlyReason === null
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-1.5 py-1">
      <span>
        New <span className={muted}>· not in the plan yet</span>
      </span>
      {canPlan && (
        <button
          ref={addButton}
          type="button"
          onClick={(event) => {
            setAdded({ key: item.key, focus: event.currentTarget === document.activeElement })
            onPlaceIn(item, null, "bottom")
          }}
          className={`${buttonClass.secondary} h-7 px-2 text-xs`}
        >
          <BacklogAddIcon className="size-3.5" />
          Add to backlog
        </button>
      )}
      {viewerCanArrange && item.readOnlyReason === "archived" && (
        <span className={`basis-full text-xs ${muted}`}>
          {item.repo} is archived, so this issue cannot be planned.
        </span>
      )}
    </span>
  )
}

/**
 * The Plan page's preview of an issue: its description and comments, a comment box, where the
 * plan has it and its estimate, and what the board shows about it, read-only.
 */
export const PlanPanel = ({
  preview,
  listed,
  failure,
  board,
  columns,
  viewerCanArrange,
  sprints,
  today,
  onPlaceIn,
  onPickSprint,
  onEstimate,
  estimating,
  estimateSaid,
  onEpic,
  choosingEpic,
  onCommented,
  close,
  restoreFocus,
}: PlanPanelProps) => {
  const { issue, item } = preview
  const column = columns.find((candidate) => candidate.key === item.column)
  // The board opens on the card only while it shows the issue's repository and column.
  const onBoardShows =
    listed &&
    !board.hidden.includes(item.column) &&
    board.repos.some((repo) => repo.toLowerCase() === item.repo.toLowerCase())
  const onBoard: CardLink | null = !onBoardShows
    ? null
    : {
        href: boardViewHref(
          "board",
          issue.owner,
          board.id,
          new URLSearchParams({ card: `${item.repo}#${item.number}` }),
        ),
        state: panelEntry(item.repoId),
      }
  return (
    <IssuePanel
      issue={issue}
      name={`${item.repo}#${item.number}`}
      reference={<RepoIssueRef repo={item.repo} number={item.number} />}
      placement="over"
      canComment={item.readOnlyReason === null}
      properties={
        <>
          <Property name="Plan">
            <PlanPlace
              preview={preview}
              listed={listed}
              failure={failure}
              viewerCanArrange={viewerCanArrange}
              sprints={sprints}
              onPlaceIn={onPlaceIn}
            />
          </Property>
          <PlanProperties
            // A picker belongs to one issue, by its identity, so nothing it holds or says reaches
            // another's preview, as one's that took its name while the picker was open.
            key={identityKey(issue.owner, item)}
            org={issue.owner}
            issue={item}
            points={item.plan?.points ?? null}
            fresh={item.plan === null}
            // A preview held on an issue the plan no longer lists shows its estimate as it was.
            editable={viewerCanArrange && item.readOnlyReason === null && listed}
            estimating={estimating}
            said={estimateSaid}
            onEstimate={onEstimate}
            sprint={{ _tag: "Board", id: listSprint(preview.list) }}
            sprints={sprints}
            sprintHints={sprintHints(sprints, today)}
            // A plan places open issues; a sprint's closed ones stay in it as done.
            movable={
              viewerCanArrange && item.readOnlyReason === null && listed && item.state === "open"
            }
            onSprint={onPickSprint}
            choosingEpic={choosingEpic}
            onEpic={onEpic}
          />
          <Property name="Status">
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1.5 py-1">
              <span className="flex items-center gap-1.5">
                {column !== undefined && <ColumnDot column={column} />}
                {column?.title ?? item.column}
              </span>
              {onBoard !== null && (
                <Link
                  href={onBoard.href}
                  state={onBoard.state}
                  className="rounded-sm text-xs font-medium text-indigo-700 hover:underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center dark:text-indigo-300"
                >
                  Open on board
                </Link>
              )}
            </span>
          </Property>
          <Property name="Assignees">
            {item.assignees.length === 0 ? (
              <span className={`${plain} ${muted}`}>Nobody</span>
            ) : (
              <span className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1.5 py-1">
                {item.assignees.map((person) => (
                  <span key={person.login} className="flex items-center gap-1.5">
                    <Avatar url={person.avatarUrl} name={person.login} size="xs" />
                    {person.login}
                  </span>
                ))}
              </span>
            )}
          </Property>
          <Property name="Labels">
            {item.labels.length === 0 ? (
              <span className={`${plain} ${muted}`}>None</span>
            ) : (
              <LabelList labels={item.labels} size="md" className="px-1.5 py-1" />
            )}
          </Property>
          {item.milestone !== null && (
            <Property name="Milestone">
              <span className={plain}>{item.milestone}</span>
            </Property>
          )}
          <Property name="Opened">
            <span className="flex flex-wrap items-center gap-1.5 px-1.5 py-1">
              <Avatar url={item.author.avatarUrl} name={item.author.login} size="xs" />
              {item.author.login}
              <span aria-hidden="true" className="text-zinc-400 dark:text-zinc-500">
                ·
              </span>
              <time
                dateTime={item.createdAt}
                title={absoluteTime(item.createdAt)}
                className={muted}
              >
                {relativeTime(item.createdAt)}
              </time>
            </span>
          </Property>
        </>
      }
      onCommented={onCommented}
      restoreFocus={restoreFocus}
      onClose={close}
    />
  )
}
