import type { BoardCard, ColumnLabel } from "../../shared/api.ts"
import {
  leftoversAfterAdd,
  type MoveStep,
  type MoveTarget,
  moveSteps,
} from "../../shared/move-writes.ts"

/**
 * An issue's state and its labels that name a status column, in Forgejo's order
 * (`BoardCard.columnLabels`): what a move reads of it and writes from (`lostMoveStatuses`).
 */
export type IssueStatus = Pick<BoardCard, "state" | "columnLabels">

const sameLabel = (one: ColumnLabel, other: ColumnLabel) =>
  one.name === other.name && one.exclusive === other.exclusive

/** Whether two statuses are one: the same state, and the same column labels in the same order. */
export const sameStatus = (one: IssueStatus, other: IssueStatus) =>
  one.state === other.state &&
  one.columnLabels.length === other.columnLabels.length &&
  one.columnLabels.every((label, at) => {
    const theirs = other.columnLabels[at]
    return theirs !== undefined && sameLabel(label, theirs)
  })

/** The column an issue at `status` is in, as `boardLayout`'s `columnOf` puts it. */
export const statusColumn = ({ state, columnLabels }: IssueStatus) =>
  state === "closed" ? "done" : (columnLabels[0]?.name ?? "todo")

/** Forgejo's Label.ExclusiveScope: the name up to its last `/`, of an exclusive label only. */
const exclusiveScope = ({ name, exclusive }: ColumnLabel) => {
  const slash = name.lastIndexOf("/")
  return exclusive && slash > 0 && slash < name.length - 1 ? name.slice(0, slash) : ""
}

/**
 * `labels` once Forgejo adds `label`: as they are when they have it, else without the others of
 * its exclusive scope, and the label last.
 */
const withLabelAdded = (labels: ReadonlyArray<ColumnLabel>, label: ColumnLabel) => {
  if (labels.some((present) => sameLabel(present, label))) return labels
  const scope = exclusiveScope(label)
  return [...labels.filter((present) => scope === "" || exclusiveScope(present) !== scope), label]
}

type Step = MoveStep<ColumnLabel, ColumnLabel>

/** `status` once Forgejo makes `step`, which removes a label only where the issue has it. */
const applied = ({ state, columnLabels }: IssueStatus, step: Step): IssueStatus => {
  switch (step._tag) {
    case "Close":
      return { state: "closed", columnLabels }
    case "Reopen":
      return { state: "open", columnLabels }
    case "Add":
      return { state, columnLabels: withLabelAdded(columnLabels, step.label) }
    case "Remove": {
      const at = columnLabels.findIndex((present) => sameLabel(present, step.label))
      return { state, columnLabels: at === -1 ? columnLabels : columnLabels.toSpliced(at, 1) }
    }
  }
}

/** A move into the column `toColumn`, whose label, a status column's, is the organization's. */
const targetOf = (toColumn: string): MoveTarget<ColumnLabel> =>
  toColumn === "done"
    ? { _tag: "Done" }
    : toColumn === "todo"
      ? { _tag: "Todo" }
      : { _tag: "Status", key: toColumn, label: { name: toColumn, exclusive: true } }

/**
 * Each sequence of writes a move to `target` that read the issue at `read` may make: `moveSteps`,
 * and after an addition either no removal, as when the issue read back lacks the label, or the
 * removals `leftoversAfterAdd` takes from the answers, which have the issue as it was at any of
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
  const removals = moments.map((moment) => {
    const answer = withLabelAdded(moment.columnLabels, add.label)
    return leftoversAfterAdd(add.label, answer, answer, sameLabel).map(
      (label): Step => ({ _tag: "Remove", label }),
    )
  })
  return [[], ...removals].map((removed) => steps.toSpliced(at + 1, 0, ...removed))
}

/**
 * The statuses other than `now` that a move into `toColumn` whose answer was lost may leave an
 * issue at, which the views have at `now`. Should the move have read the issue at any of `reads`,
 * it makes the writes `writeSequences` gives, one at a time, and the page cannot tell how far it
 * got, nor where it stops, as a write fails, stalls, or finds the repository renamed: so from
 * `now`, any contiguous run of them, each write applied to the issue as it is then (`applied`).
 * `moments` are statuses the issue had since the move went, at which an addition may find it.
 */
export const lostMoveStatuses = (
  reads: ReadonlyArray<IssueStatus>,
  toColumn: string,
  now: IssueStatus,
  moments: ReadonlyArray<IssueStatus>,
): Array<IssueStatus> => {
  const target = targetOf(toColumn)
  const left: Array<IssueStatus> = [now]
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
  return left.slice(1)
}
