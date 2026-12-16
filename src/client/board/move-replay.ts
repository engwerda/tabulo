import type { CardLabel } from "../../shared/api.ts"
import {
  columnLabelsOf,
  type IssueStatus,
  leftoversAfterAdd,
  type MoveStep,
  type MoveTarget,
  misdirectedRemoval,
  moveSteps,
  sameLabel,
  withLabelAdded,
} from "../../shared/move-writes.ts"
import {
  knownLabels,
  type LabelFacts,
  labelsNamed,
  namedNow,
  namesSince,
  newestName,
  UNREAD_LABEL,
  unreadLabel,
} from "./label-facts.ts"

/**
 * A move's Forgejo writes (`moveSteps`, `leftoversAfterAdd`) applied to an issue's status
 * (`IssueStatus`) as Forgejo makes them: where a move on its way puts the issue (`movedStatus`),
 * and where one whose answer was lost may leave it (`lostMoveStatuses`).
 */

/**
 * The labels Forgejo may remove for a move's removal of `label`: a repository's by its id; an
 * organization's by the name the worker read it under, its newest for a move not sent yet or on its
 * way, else any it had since `sentAt` (`namesSince`), whichever label has that name as the removal
 * comes (`labelsNamed`), `label` itself among them while it had it, and in place of one the page
 * knows not (`unreadLabel`) for a move on its way. Never another label the identifier finds first,
 * as a repository's label of that name, which the worker refuses before any write once its read of
 * the repository's labels shows one (`misdirectedRemoval`), or after an addition removes none for;
 * a lost move replays no read nor removal the page knows the worker refused so
 * (`lostMoveStatuses`), and every other one's writes, so it may rest a
 * drop on a status the server never left, never miss one, but for a label made between that read
 * and the removal.
 */
const removedBy = (
  label: CardLabel,
  facts: LabelFacts,
  sentAt: number | undefined,
): ReadonlyArray<CardLabel> => {
  if (!label.org) return [label]
  if (sentAt === undefined) {
    const now = labelsNamed(newestName(facts, label.id) ?? label.name, facts)
    return now.length === 0 ? [label] : now.map((each) => (each.id === UNREAD_LABEL ? label : each))
  }
  const named = namesSince(label, facts, sentAt).flatMap(({ name }) =>
    labelsNamed(name, facts, sentAt),
  )
  return [label, ...named].filter(
    (each, at, all) => all.findIndex((one) => sameLabel(one, each)) === at,
  )
}

/**
 * Whether two labels are one as a status has them: the same label, name, and scope, and a column's
 * label alike.
 */
const sameStatusLabel = (one: CardLabel, other: CardLabel) =>
  one.id === other.id &&
  one.name === other.name &&
  one.exclusive === other.exclusive &&
  one.column === other.column

/** Whether two statuses are one: the same state, and the same labels in the same order. */
export const sameStatus = (one: IssueStatus, other: IssueStatus) =>
  one.state === other.state &&
  one.labels.length === other.labels.length &&
  one.labels.every((label, at) => {
    const theirs = other.labels[at]
    return theirs !== undefined && sameStatusLabel(label, theirs)
  })

type Step = MoveStep<CardLabel, CardLabel>

/**
 * `status` once Forgejo makes `step`. A removal takes the label of its id where the issue has it,
 * and keeps the others in their order.
 */
const applied = ({ state, labels }: IssueStatus, step: Step): IssueStatus => {
  switch (step._tag) {
    case "Close":
      return { state: "closed", labels }
    case "Reopen":
      return { state: "open", labels }
    case "Add":
      return { state, labels: withLabelAdded(labels, step.label, sameLabel) }
    case "Remove": {
      const at = labels.findIndex((present) => sameLabel(present, step.label))
      return { state, labels: at === -1 ? labels : labels.toSpliced(at, 1) }
    }
  }
}

/**
 * The organization's labels the status column `key` of a move sent at `sentAt` whose answer was
 * lost may have: each `labelsNamed` gives; where it gives none or one the page knows not, also
 * each exclusive label of its name one of `statuses` has, and one the page knows not
 * (`unreadLabel`), so a move is replayed with each.
 */
export const columnLabelsMaybe = (
  key: string,
  facts: LabelFacts,
  sentAt: number | undefined,
  statuses: ReadonlyArray<IssueStatus>,
): ReadonlyArray<CardLabel> => {
  const read = labelsNamed(key, facts, sentAt)
  if (read.length > 0 && read.every((label) => label.id !== UNREAD_LABEL)) return read
  const had = statuses.flatMap((status) =>
    columnLabelsOf(status).filter((label) => label.exclusive && label.name === key),
  )
  const all = [...read, ...had, unreadLabel(key)]
  return all.filter((label, at) => all.findIndex((each) => sameLabel(each, label)) === at)
}

/**
 * The target of a move not sent yet or on its way into the column `key`, with the label that has
 * the name now (`labelsNamed`); none for a status column no label has, which the server has not.
 */
export const columnTarget = (key: string, facts: LabelFacts): MoveTarget<CardLabel> | undefined =>
  moveTargets(key, labelsNamed(key, facts))[0]

/**
 * The status the server creates a new issue in the column `key` at, which no read has yet: open,
 * with the label that has the name now alone (`labelsNamed`), which it asks Forgejo for
 * (`createCard`), taking it that Forgejo gives the issue that label and no other.
 */
export const createdStatus = (key: string, facts: LabelFacts): IssueStatus => ({
  state: "open",
  labels: key === "todo" || key === "done" ? [] : labelsNamed(key, facts).slice(0, 1),
})

/**
 * The targets of a move into the column `key`, which the worker's layout names by `key` whatever
 * the label it takes for it: a status column's with each of `labels`.
 */
export const moveTargets = (
  key: string,
  labels: ReadonlyArray<CardLabel>,
): ReadonlyArray<MoveTarget<CardLabel>> =>
  key === "todo"
    ? [{ _tag: "Todo" }]
    : key === "done"
      ? [{ _tag: "Done" }]
      : labels.map((label) => ({ _tag: "Status", key, label }))

/**
 * The labels a move removes after it adds `label`, should Forgejo answer the addition with the
 * issue at `answer` and read it back at `after`: `leftoversAfterAdd`, by id and name as the worker
 * compares them.
 */
const removalsAfter = (
  label: CardLabel,
  answer: IssueStatus,
  after: IssueStatus,
): ReadonlyArray<CardLabel> =>
  leftoversAfterAdd(label, columnLabelsOf(answer), columnLabelsOf(after), sameLabel)

/**
 * Each status Forgejo may leave `status` at once it makes `step`: a removal takes one of the labels
 * it may stand for (`removedBy`), each the issue has by its id, of a move sent at `sentAt`.
 */
const appliedEach = (
  status: IssueStatus,
  step: Step,
  facts: LabelFacts,
  sentAt: number | undefined,
): ReadonlyArray<IssueStatus> =>
  step._tag === "Remove"
    ? removedBy(step.label, facts, sentAt).map((label) =>
        applied(status, { _tag: "Remove", label }),
      )
    : [applied(status, step)]

/**
 * `status` once a move not sent yet or on its way into `target` that read the issue at it makes
 * every write, and nobody else writes between them: `moveSteps`, and after an addition the removals
 * of its answer (`removalsAfter`), each applied as Forgejo makes it, a removal by the name the label
 * has now (`removedBy`). A move within its column writes no label, so the issue keeps every one.
 */
export const movedStatus = (
  status: IssueStatus,
  target: MoveTarget<CardLabel>,
  facts: LabelFacts,
): IssueStatus => {
  const apply = (now: IssueStatus, step: Step) => appliedEach(now, step, facts, undefined)[0] ?? now
  return moveSteps(status, target).reduce((now, step) => {
    const after = apply(now, step)
    if (step._tag !== "Add") return after
    return removalsAfter(step.label, after, after)
      .map((label): Step => ({ _tag: "Remove", label }))
      .reduce(apply, after)
  }, status)
}

/**
 * The labels a move that adds `add` may remove after it, should the worker take them from its answer
 * and the issue read back (`removalsAfter`), each of which may have had the issue at a moment the
 * page never saw: every one either takes at any of `moments` with the label added, as any label it
 * may stand for since `sentAt` (`removedBy`).
 */
const removableAfter = (
  add: CardLabel,
  moments: ReadonlyArray<IssueStatus>,
  facts: LabelFacts,
  sentAt: number | undefined,
): ReadonlyArray<CardLabel> => {
  const removable: Array<CardLabel> = []
  for (const moment of moments) {
    const back = applied(moment, { _tag: "Add", label: add })
    for (const label of removalsAfter(add, back, back).flatMap((each) =>
      removedBy(each, facts, sentAt),
    )) {
      if (!removable.some((each) => sameLabel(each, label))) removable.push(label)
    }
  }
  return removable
}

/** `status` without each label `gone` takes. */
const without = (status: IssueStatus, gone: (label: CardLabel) => boolean): IssueStatus => ({
  state: status.state,
  labels: status.labels.filter((label) => !gone(label)),
})

/**
 * The statuses a move that adds `add` and then removes any set of `removable`, one write each, and
 * reopens the issue where `reopens`, may leave it at from `now`, stopping anywhere: `now` or `now`
 * with the label added, without any set of `removable`, reopened or not. A status's column is its
 * first column label (`statusColumn`), so of the sets, exponentially many, it takes for each column
 * one may leave first the status without the fewest and without the most of them.
 */
const afterAddition = (
  now: IssueStatus,
  add: CardLabel,
  removable: ReadonlyArray<CardLabel>,
  reopens: boolean,
): ReadonlyArray<IssueStatus> => {
  const takes = (label: CardLabel) => removable.some((each) => sameLabel(each, label))
  const statuses = [now, applied(now, { _tag: "Add", label: add })].flatMap((base) => {
    const columns = columnLabelsOf(base)
    const among = (labels: ReadonlyArray<CardLabel>) => (label: CardLabel) =>
      labels.some((each) => sameLabel(each, label))
    const each: Array<IssueStatus> = [base, without(base, takes)]
    for (const [at, column] of columns.entries()) {
      const before = columns.slice(0, at)
      if (!before.every(takes)) return each
      each.push(without(base, among(before)))
      each.push(without(base, (label) => takes(label) && !sameLabel(label, column)))
    }
    if (columns.every(takes)) each.push(without(base, among(columns)))
    return each
  })
  return reopens
    ? statuses.flatMap((status) => [status, { state: "open" as const, labels: status.labels }])
    : statuses
}

/**
 * The statuses other than `now` that a move into one of `targets` whose answer was lost may leave
 * an issue at, which the views have at `now`. Should the move have read the issue at any of
 * `reads` where the worker does not refuse it before any write, as Forgejo would remove another
 * label for one it removes by the labels the page knows of the repository `repoId` and the
 * organization (`misdirectedRemoval` of `knownLabels`; 403, `moveCard`), it makes the writes
 * `moveSteps` gives, one at a time, and the page cannot tell how far it got, nor where it stops,
 * as a write fails, stalls, or finds the repository renamed: so from `now`, any contiguous run of
 * them, each write applied to the issue as it is then, a removal by each label it may stand for
 * since the move was sent at `sentAt` (`appliedEach`). After an addition it removes any set of the
 * labels `removableAfter` gives of `moments`, the statuses the issue had since the move went, in
 * any order, the worker stopping before one Forgejo would remove another label for
 * (`removedInstead` in `columnWrites`), and `afterAddition` gives where those leave it. A drop may
 * so rest on a status the worker never leaves the issue at, and never misses a column it may from
 * the labels the page has seen. Each status is named now (`namedNow`), since Forgejo adds a label by
 * its id, whatever name it had when the worker took it.
 */
export const lostMoveStatuses = (
  reads: ReadonlyArray<IssueStatus>,
  targets: ReadonlyArray<MoveTarget<CardLabel>>,
  now: IssueStatus,
  moments: ReadonlyArray<IssueStatus>,
  facts: LabelFacts,
  sentAt: number | undefined,
  repoId: number,
): Array<IssueStatus> => {
  const left: Array<IssueStatus> = [namedNow(now, facts)]
  const leave = (status: IssueStatus) => {
    const named = namedNow(status, facts)
    if (!left.some((each) => sameStatus(each, named))) left.push(named)
  }
  const writesAt = (read: IssueStatus, target: MoveTarget<CardLabel>) =>
    misdirectedRemoval(read, target, knownLabels(read, repoId, facts)) === undefined
  for (const target of targets) {
    for (const read of reads.filter((each) => writesAt(each, target))) {
      const writes = moveSteps(read, target)
      const add = writes.find((step) => step._tag === "Add")
      if (add?._tag === "Add") {
        const removable = removableAfter(add.label, [read, ...moments, now], facts, sentAt)
        const reopens = writes.some((step) => step._tag === "Reopen")
        afterAddition(now, add.label, removable, reopens).forEach(leave)
        continue
      }
      for (const start of writes.keys()) {
        let statuses: ReadonlyArray<IssueStatus> = [now]
        for (const step of writes.slice(start)) {
          const after = statuses.flatMap((status) => appliedEach(status, step, facts, sentAt))
          statuses = after.filter(
            (one, at) => after.findIndex((other) => sameStatus(other, one)) === at,
          )
          statuses.forEach(leave)
        }
      }
    }
  }
  return left.slice(1)
}
