import { Link } from "wouter"
import type { BoardColumn, Epic } from "../../shared/api.ts"
import { Avatar } from "../Avatar.tsx"
import { IssuePanel, Property } from "../issue/IssuePanel.tsx"
import type { PreviewControls } from "../issue/use-issue-preview.tsx"
import { pointsLabel } from "../plan/plan-view.ts"
import { IssueRef } from "../ui/IssueRef.tsx"
import { LabelList } from "../ui/LabelChip.tsx"
import { ColumnChip } from "./EpicCard.tsx"
import {
  boardCardLink,
  completion,
  type EpicPreview,
  type LinkedBoard,
  shortRepo,
} from "./epics-view.ts"

const plain = "block px-1.5 py-1"
const muted = "text-zinc-500 dark:text-zinc-400"

type EpicPanelProps = PreviewControls & {
  readonly org: string
  readonly preview: EpicPreview
  readonly columns: ReadonlyArray<BoardColumn>
  /** The organization's last board, for a link to the issue's card there. */
  readonly board: LinkedBoard | undefined
}

/**
 * An epic by its title, and its progress when the page lists it, as a property of the issue that
 * is in it or describes it.
 */
const EpicValue = ({ title, epic }: { title: string; epic: Epic | undefined }) => (
  <span className={`${plain} min-w-0`}>
    <span className="block font-medium wrap-anywhere text-zinc-900 dark:text-zinc-50">{title}</span>
    {epic !== undefined && (
      <span className={`block text-xs tabular-nums ${muted}`}>
        {epic.state === "closed" ? "Closed · " : ""}
        {epic.progress.total === 0
          ? "No issues"
          : `${epic.progress.done} of ${epic.progress.total} done · ${completion(epic.progress)}%`}
      </span>
    )}
  </span>
)

/**
 * The Epics page's preview of an issue of an epic, or of the issue that describes one: its
 * description and comments, a comment box, and what the page knows about it, read-only. The board
 * is where its status, assignees, and labels change, so the status links to its card when the
 * last board shows it.
 */
export const EpicPanel = ({
  org,
  preview,
  columns,
  board,
  close,
  restoreFocus,
}: EpicPanelProps) => {
  const { issue, read, epic, points, describes } = preview
  const repo = shortRepo(org, `${issue.owner}/${issue.repo}`)
  const onBoard = boardCardLink(org, board, read)
  return (
    <IssuePanel
      issue={issue}
      name={`${repo}#${issue.number}`}
      reference={<IssueRef repo={repo} number={issue.number} className="min-w-0 truncate" />}
      placement="over"
      canComment
      properties={
        <>
          <Property name="Status">
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1.5 py-1">
              <ColumnChip column={read.column} columns={columns} />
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
          <Property name="Epic">
            {epic === null ? (
              <span className={`${plain} ${muted}`}>None</span>
            ) : (
              <EpicValue title={epic.title} epic={epic.listed} />
            )}
          </Property>
          {describes !== undefined && (
            <Property name="Describes">
              <EpicValue title={describes.title} epic={describes} />
            </Property>
          )}
          <Property name="Points">
            <span className={`${plain} tabular-nums ${points === null ? muted : ""}`}>
              {points === null ? "None" : pointsLabel(points)}
            </span>
          </Property>
          <Property name="Assignees">
            {read.assignees.length === 0 ? (
              <span className={`${plain} ${muted}`}>Nobody</span>
            ) : (
              <span className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1.5 py-1">
                {read.assignees.map((person) => (
                  <span key={person.login} className="flex items-center gap-1.5">
                    <Avatar url={person.avatarUrl} name={person.login} size="xs" />
                    {person.login}
                  </span>
                ))}
              </span>
            )}
          </Property>
          <Property name="Labels">
            {read.labels.length === 0 ? (
              <span className={`${plain} ${muted}`}>None</span>
            ) : (
              <LabelList labels={read.labels} size="md" className="px-1.5 py-1" />
            )}
          </Property>
        </>
      }
      // The Epics page shows no comment counts, so a comment changes nothing on it.
      onCommented={() => {}}
      restoreFocus={restoreFocus}
      onClose={close}
    />
  )
}
