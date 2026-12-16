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
): ReadonlyArray<CardLabel> => {
  const added = columnLabelsOf(answer)
  return leftoversAfterAdd(
    label,
    added,
    answer === after ? added : columnLabelsOf(after),
    sameLabel,
  )
}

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

/** A key that tells labels apart as `sameLabel` does. */
const labelKey = ({ id, name }: Pick<CardLabel, "id" | "name">) =>
  id >= 0 ? `${id}` : `${id}:${name}`

/** A key that tells statuses apart as `sameStatus` does. */
const statusKey = ({ state, labels }: IssueStatus) =>
  JSON.stringify([
    state,
    labels.map(({ id, name, exclusive, column }) => [id, name, exclusive, column]),
  ])

/**
 * The keys (`labelKey`) of the labels a move that adds `add` may remove after it, should the worker
 * take them from its answer and the issue read back (`removalsAfter`), each of which may have had
 * the issue at a moment the page never saw: each column label of another name than the label's at
 * any of `moments` with the label added, which `leftoversAfterAdd` takes of a status against
 * itself, as the keys of any label it may stand for (`removed`).
 */
const removableAfter = (
  add: CardLabel,
  moments: ReadonlyArray<IssueStatus>,
  removed: (label: CardLabel) => ReadonlyArray<string>,
): Set<string> => {
  const keys = new Set<string>()
  for (const moment of moments) {
    const back = applied(moment, { _tag: "Add", label: add })
    for (const label of columnLabelsOf(back)) {
      if (label.name === add.name) continue
      for (const key of removed(label)) keys.add(key)
    }
  }
  return keys
}

/** `status` without each label `gone` takes. */
const without = (status: IssueStatus, gone: (label: CardLabel) => boolean): IssueStatus => ({
  state: status.state,
  labels: status.labels.filter((label) => !gone(label)),
})

/** What a lost move's writes may do from any read: `Writes` of every read and target together. */
type Writes = {
  /** Each label an addition adds. */
  readonly adds: Map<string, CardLabel>
  /** The keys (`labelKey`) of each label a removal may take. */
  readonly removable: Set<string>
  /** Each state a close or reopen leaves the issue in. */
  readonly states: Set<IssueStatus["state"]>
}

/**
 * The statuses a lost move's `writes` may leave the issue at from `now`, stopping anywhere, its
 * removals in any order: `now`, or `now` with a label added, without any set of the labels a
 * removal may take, and closed or reopened. A status's column is its first column label
 * (`statusColumn`), so of those sets, exponentially many, it takes for each column one may leave
 * first the status without the fewest of them: linear in the labels, each status a copy of them.
 */
const reachable = (
  now: IssueStatus,
  { adds, removable, states }: Writes,
): ReadonlyArray<IssueStatus> => {
  const bases = [now, ...[...adds.values()].map((label) => applied(now, { _tag: "Add", label }))]
  const statuses = bases.flatMap((base) => {
    const each: Array<IssueStatus> = [base]
    const before = new Set<string>()
    for (const column of columnLabelsOf(base)) {
      const key = labelKey(column)
      if (!removable.has(key)) return each
      before.add(key)
      each.push(without(base, (label) => before.has(labelKey(label))))
    }
    return each
  })
  return statuses.flatMap((status) => [
    status,
    ...[...states].map((state) => ({ state, labels: status.labels })),
  ])
}

/**
 * The statuses other than `now` that a move into one of `targets` whose answer was lost may leave
 * an issue at, which the views have at `now`. Should the move have read the issue at any of
 * `reads` where the worker does not refuse it before any write, as Forgejo would remove another
 * label for one it removes by the labels the page knows of the repository `repoId` and the
 * organization (`misdirectedRemoval` of `knownLabels`; 403, `moveCard`), it makes the writes
 * `moveSteps` gives, one at a time, and the page cannot tell how far it got, nor where it stops,
 * as a write fails, stalls, or finds the repository renamed: each write applied to the issue as it
 * is then, from `now`, a removal by each label it may stand for since the move was sent at `sentAt`
 * (`removedBy`). After an addition it removes any of the labels `removableAfter` gives of
 * `moments`, the statuses the issue had since the move went, in any order, the worker stopping
 * before one Forgejo would remove another label for (`removedInstead` in `columnWrites`), and
 * `reachable` gives where those writes leave it. A drop may so rest on a status the worker never
 * leaves the issue at, and never misses a column it may from the labels the page has seen. Each
 * status is named now (`namedNow`), since Forgejo adds a label by its id, whatever name it had when
 * the worker took it. Each label's `removedBy` and each addition's labels of `moments` are taken
 * once, and the writes of every read and target together (`Writes`), however many there are: so a
 * status one read's writes may reach with another's, which none of them reaches alone, rests a drop
 * too.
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
  const named = namedNow(now, facts)
  const left = new Map([[statusKey(named), named]])
  const writesAt = (read: IssueStatus, target: MoveTarget<CardLabel>) =>
    misdirectedRemoval(read, target, knownLabels(read, repoId, facts)) === undefined
  const removedOnce = new Map<string, ReadonlyArray<string>>()
  const removed = (label: CardLabel) => {
    const key = `${label.org} ${labelKey(label)} ${label.name}`
    const known = removedOnce.get(key)
    if (known !== undefined) return known
    const keys = removedBy(label, facts, sentAt).map(labelKey)
    removedOnce.set(key, keys)
    return keys
  }
  const addedOnce = new Map<string, ReadonlySet<string>>()
  const afterAdding = (label: CardLabel) => {
    const key = `${labelKey(label)} ${label.exclusive} ${label.name}`
    const known = addedOnce.get(key)
    if (known !== undefined) return known
    const keys = removableAfter(label, [...moments, now], removed)
    addedOnce.set(key, keys)
    return keys
  }
  const writes: Writes = { adds: new Map(), removable: new Set(), states: new Set() }
  for (const target of targets) {
    for (const read of reads.filter((each) => writesAt(each, target))) {
      for (const step of moveSteps(read, target)) {
        if (step._tag === "Close") writes.states.add("closed")
        if (step._tag === "Reopen") writes.states.add("open")
        if (step._tag === "Remove") for (const key of removed(step.label)) writes.removable.add(key)
        if (step._tag !== "Add") continue
        writes.adds.set(
          `${labelKey(step.label)} ${step.label.exclusive} ${step.label.name}`,
          step.label,
        )
        for (const key of afterAdding(step.label)) writes.removable.add(key)
        for (const key of removableAfter(step.label, [read], removed)) writes.removable.add(key)
      }
    }
  }
  for (const status of reachable(now, writes)) {
    const each = namedNow(status, facts)
    const key = statusKey(each)
    if (!left.has(key)) left.set(key, each)
  }
  return [...left.values()].slice(1)
}
