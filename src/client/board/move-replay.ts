import type { BoardColumn, ColumnLabel } from "../../shared/api.ts"
import {
  type IssueStatus,
  leftoversAfterAdd,
  type MoveStep,
  type MoveTarget,
  moveSteps,
} from "../../shared/move-writes.ts"

/**
 * A move's Forgejo writes (`moveSteps`, `leftoversAfterAdd`) applied to an issue's status
 * (`IssueStatus`) as Forgejo makes them: where a move on its way puts the issue (`movedStatus`),
 * and where one whose answer was lost may leave it (`lostMoveStatuses`).
 */

/**
 * The id of an organization's status label that no read the page holds has, which the page takes
 * as a label other than every one it knows (`sameId`): Forgejo answers no negative id.
 */
const UNREAD_LABEL = -1

/** Whether two labels are one to Forgejo, which adds and removes a label by its id. */
const sameId = (one: ColumnLabel, other: ColumnLabel) =>
  one.id === other.id && one.id !== UNREAD_LABEL

/** Whether two column labels are one as a status has them: the same label, name, and scope. */
const sameLabel = (one: ColumnLabel, other: ColumnLabel) =>
  one.id === other.id && one.name === other.name && one.exclusive === other.exclusive

/** Whether two statuses are one: the same state, and the same column labels in the same order. */
export const sameStatus = (one: IssueStatus, other: IssueStatus) =>
  one.state === other.state &&
  one.columnLabels.length === other.columnLabels.length &&
  one.columnLabels.every((label, at) => {
    const theirs = other.columnLabels[at]
    return theirs !== undefined && sameLabel(label, theirs)
  })

/** Forgejo's Label.ExclusiveScope: the name up to its last `/`, of an exclusive label only. */
const exclusiveScope = ({ name, exclusive }: ColumnLabel) => {
  const slash = name.lastIndexOf("/")
  return exclusive && slash > 0 && slash < name.length - 1 ? name.slice(0, slash) : ""
}

/**
 * `labels` once Forgejo adds `label`, as the fake Forgejo of the tests does: as they are when one
 * of them is the label by its id, whatever its name; else without the others of its exclusive
 * scope, organization's and repository's alike, the rest in their order, and the label last.
 */
const withLabelAdded = (labels: ReadonlyArray<ColumnLabel>, label: ColumnLabel) => {
  if (labels.some((present) => sameId(present, label))) return labels
  const scope = exclusiveScope(label)
  return [...labels.filter((present) => scope === "" || exclusiveScope(present) !== scope), label]
}

type Step = MoveStep<ColumnLabel, ColumnLabel>

/**
 * `status` once Forgejo makes `step`. A removal takes the label of its id where the issue has it,
 * and keeps the others in their order.
 */
const applied = ({ state, columnLabels }: IssueStatus, step: Step): IssueStatus => {
  switch (step._tag) {
    case "Close":
      return { state: "closed", columnLabels }
    case "Reopen":
      return { state: "open", columnLabels }
    case "Add":
      return { state, columnLabels: withLabelAdded(columnLabels, step.label) }
    case "Remove": {
      const at = columnLabels.findIndex((present) => sameId(present, step.label))
      return { state, columnLabels: at === -1 ? columnLabels : columnLabels.toSpliced(at, 1) }
    }
  }
}

/**
 * The organization's label of the status column `column`, as `boardLayout` takes it: exclusive,
 * with the column's key for its name.
 */
const orgLabelOf = (column: Extract<BoardColumn, { _tag: "Status" }>): ColumnLabel => ({
  id: column.label.id,
  name: column.key,
  exclusive: true,
})

/**
 * The organization's labels the status column `key` may have, the label of `column`, a read's of
 * it; where no read has the column, each exclusive label of its name one of `statuses` has, and
 * another (`UNREAD_LABEL`), so a move is replayed with each.
 */
export const columnLabelsMaybe = (
  key: string,
  column: BoardColumn | undefined,
  statuses: ReadonlyArray<IssueStatus>,
): ReadonlyArray<ColumnLabel> => {
  if (column?._tag === "Status") return [orgLabelOf(column)]
  const had = statuses.flatMap(({ columnLabels }) =>
    columnLabels.filter((label) => label.exclusive && label.name === key),
  )
  const unread: ColumnLabel = { id: UNREAD_LABEL, name: key, exclusive: true }
  return [...had.filter((label, at) => had.findIndex((each) => sameId(each, label)) === at), unread]
}

/** The target of a move into `column`, with a status column's label (`orgLabelOf`). */
export const columnTarget = (column: BoardColumn): MoveTarget<ColumnLabel> =>
  column._tag === "Status"
    ? { _tag: "Status", key: column.key, label: orgLabelOf(column) }
    : { _tag: column._tag }

/**
 * The status the server creates a new issue in `column` at, which no read has yet: open, with the
 * column's label alone, which it asks Forgejo for (`createCard`), taking it that Forgejo gives the
 * issue that label and no other.
 */
export const createdStatus = (column: BoardColumn): IssueStatus => ({
  state: "open",
  columnLabels: column._tag === "Status" ? [orgLabelOf(column)] : [],
})

/** The targets of a move into the column `key`, each label `columnLabelsMaybe` gives it. */
export const moveTargets = (
  key: string,
  column: BoardColumn | undefined,
  statuses: ReadonlyArray<IssueStatus>,
): ReadonlyArray<MoveTarget<ColumnLabel>> =>
  key === "todo"
    ? [{ _tag: "Todo" }]
    : key === "done"
      ? [{ _tag: "Done" }]
      : columnLabelsMaybe(key, column, statuses).map((label) => ({ _tag: "Status", key, label }))

/**
 * The removals a move makes after it adds `label`, should both Forgejo's answer and the issue read
 * back have it at `answer`: `leftoversAfterAdd`, by id and name as the worker compares them.
 */
const removalsAfter = (label: ColumnLabel, answer: IssueStatus): ReadonlyArray<Step> =>
  leftoversAfterAdd(label, answer.columnLabels, answer.columnLabels, sameId).map(
    (left): Step => ({ _tag: "Remove", label: left }),
  )

/**
 * `status` once a move into `target` that read the issue at it makes every write, and nobody else
 * writes between them: `moveSteps`, and after an addition the removals of its answer
 * (`removalsAfter`), each applied as Forgejo makes it. A move within its column writes no label,
 * so the issue keeps every one.
 */
export const movedStatus = (status: IssueStatus, target: MoveTarget<ColumnLabel>): IssueStatus =>
  moveSteps(status, target).reduce((now, step) => {
    const after = applied(now, step)
    return step._tag === "Add" ? removalsAfter(step.label, after).reduce(applied, after) : after
  }, status)

/**
 * Each sequence of writes a move to `target` that read the issue at `read` may make: `moveSteps`,
 * and after an addition either no removal, as when the issue read back lacks the label, or the
 * removals `removalsAfter` takes from the answers, which have the issue as it was at any of
 * `moments` with the label added.
 */
const writeSequences = (
  read: IssueStatus,
  target: MoveTarget<ColumnLabel>,
  moments: ReadonlyArray<IssueStatus>,
): Array<ReadonlyArray<Step>> => {
  const steps = moveSteps(read, target)
  const at = steps.findIndex((step) => step._tag === "Add")
  const add = steps[at]
  if (add?._tag !== "Add") return [steps]
  const removals = moments.map((moment) => removalsAfter(add.label, applied(moment, add)))
  return [[], ...removals].map((removed) => steps.toSpliced(at + 1, 0, ...removed))
}

/**
 * The statuses other than `now` that a move into one of `targets` whose answer was lost may leave
 * an issue at, which the views have at `now`. Should the move have read the issue at any of
 * `reads`, it makes the writes `writeSequences` gives, one at a time, and the page cannot tell how far it
 * got, nor where it stops, as a write fails, stalls, or finds the repository renamed: so from
 * `now`, any contiguous run of them, each write applied to the issue as it is then (`applied`).
 * `moments` are statuses the issue had since the move went, at which an addition may find it.
 */
export const lostMoveStatuses = (
  reads: ReadonlyArray<IssueStatus>,
  targets: ReadonlyArray<MoveTarget<ColumnLabel>>,
  now: IssueStatus,
  moments: ReadonlyArray<IssueStatus>,
): Array<IssueStatus> => {
  const left: Array<IssueStatus> = [now]
  for (const target of targets) {
    for (const read of reads) {
      for (const writes of writeSequences(read, target, [read, ...moments, now])) {
        for (const start of writes.keys()) {
          let status = now
          for (const step of writes.slice(start)) {
            status = applied(status, step)
            if (!left.some((each) => sameStatus(each, status))) left.push(status)
          }
        }
      }
    }
  }
  return left.slice(1)
}
