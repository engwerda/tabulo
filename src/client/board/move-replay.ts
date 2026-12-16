import type { ColumnLabel } from "../../shared/api.ts"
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

/**
 * A name a read or answer had a label at, and when, on the clock that dates reads, and whether a
 * board's or plan's read had it as a status column (`column`), so as the organization's.
 */
export type LabelName = { readonly name: string; readonly at: number; readonly column: boolean }

/**
 * Each name the page has seen each label at, by its Forgejo id, the newest first: Forgejo renames a
 * label in place, keeping its id, and a status column's key is its label's name, so the same label
 * puts a card in another column once renamed.
 */
export type LabelNames = ReadonlyMap<number, ReadonlyArray<LabelName>>

/** `LabelNames` of the labels `seen`, each with when a read or answer had it so. */
export const labelNamesOf = (
  seen: Iterable<{
    readonly label: Pick<ColumnLabel, "id" | "name">
    readonly at: number
    readonly column: boolean
  }>,
): LabelNames => {
  const names = new Map<number, Array<LabelName>>()
  for (const { label, at, column } of seen) {
    const each = names.get(label.id) ?? []
    each.push({ name: label.name, at, column })
    names.set(label.id, each)
  }
  for (const each of names.values()) each.sort((one, other) => other.at - one.at)
  return names
}

/**
 * `status` with each label under the newest name the page has seen it at (`LabelNames`), so in the
 * column that name keys now (`statusColumn`).
 */
export const namedNow = (status: IssueStatus, names: LabelNames): IssueStatus => ({
  state: status.state,
  columnLabels: status.columnLabels.map((label) => {
    const name = names.get(label.id)?.[0]?.name
    return name === undefined || name === label.name ? label : { ...label, name }
  }),
})

/**
 * `label` under each name the page has seen it at since `sentAt` (`LabelNames`), the newest first,
 * and under its own, which a request sent before a rename may still have taken it by.
 */
export const namesSince = (
  label: ColumnLabel,
  names: LabelNames,
  sentAt: number | undefined,
): ReadonlyArray<ColumnLabel> => {
  const seen = names.get(label.id) ?? []
  const since = seen.filter(({ at }) => sentAt === undefined || at > sentAt)
  const all = [...(seen[0] === undefined ? [] : [seen[0].name]), ...since.map(({ name }) => name)]
  return [...new Set([...all, label.name])].map((name) => ({ ...label, name }))
}

/** Whether a board's or plan's read had the label `id` as a status column, so as the organization's. */
const isOrgLabel = (id: number, names: LabelNames) =>
  names.get(id)?.some(({ column }) => column) === true

/**
 * The organization's label that had `name` as the page knew the labels at `until`, or as it knows
 * them now when undefined: of those whose newest name by then is `name`, the one named so last.
 */
const holderAt = (name: string, names: LabelNames, until: number | undefined) => {
  let holder: { readonly id: number; readonly at: number } | undefined
  for (const [id, seen] of names) {
    const then = seen.find(({ at }) => until === undefined || at <= until)
    if (then?.name !== name || !isOrgLabel(id, names)) continue
    if (holder === undefined || then.at > holder.at) holder = { id, at: then.at }
  }
  return holder?.id
}

/**
 * The organization's labels `name` may stand for to the server, which takes a status column's key
 * when the worker reads the board's layout (`moveCard`, `createCard`), and an organization label's
 * removal by the name the worker read it under, when Forgejo comes to it (`labelIdentifier`):
 * names change hands as labels are renamed in place, keeping their ids. A write not sent yet or on
 * its way (`sentAt` undefined) comes after every read the views have, so it takes the label that
 * has the name now (`holderAt`); one sent at `sentAt` whose answer was lost may come at any moment
 * since, so it takes that one, the one that had it then, and each one a read or answer since had
 * under it.
 */
export const labelsNamed = (
  name: string,
  names: LabelNames,
  sentAt?: number,
): ReadonlyArray<ColumnLabel> => {
  const ids = [holderAt(name, names, undefined)]
  if (sentAt !== undefined) {
    ids.push(holderAt(name, names, sentAt))
    for (const [id, seen] of names) {
      if (isOrgLabel(id, names) && seen.some((each) => each.name === name && each.at > sentAt)) {
        ids.push(id)
      }
    }
  }
  return [...new Set(ids)].flatMap((id) =>
    id === undefined ? [] : [{ id, name, exclusive: true }],
  )
}

/**
 * The labels Forgejo may remove for a move's removal of `label`: a repository's by its id; an
 * organization's by the name the worker read it under, its newest for a move not sent yet or on its
 * way, else any it had since `sentAt` (`namesSince`), whichever label has that name as the removal
 * comes (`labelsNamed`), `label` itself among them while it had it.
 */
const removedBy = (
  label: ColumnLabel,
  names: LabelNames,
  sentAt: number | undefined,
): ReadonlyArray<ColumnLabel> => {
  if (!isOrgLabel(label.id, names)) return [label]
  if (sentAt === undefined) {
    const now = labelsNamed(names.get(label.id)?.[0]?.name ?? label.name, names)
    return now.length === 0 ? [label] : now
  }
  const named = namesSince(label, names, sentAt).flatMap(({ name }) =>
    labelsNamed(name, names, sentAt),
  )
  return [label, ...named].filter(
    (each, at, all) => all.findIndex((one) => one.id === each.id) === at,
  )
}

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
 * The organization's labels the status column `key` of a move sent at `sentAt` whose answer was
 * lost may have: each `labelsNamed` gives; where the page knows none, each exclusive label of its
 * name one of `statuses` has, and another (`UNREAD_LABEL`), so a move is replayed with each.
 */
export const columnLabelsMaybe = (
  key: string,
  names: LabelNames,
  sentAt: number | undefined,
  statuses: ReadonlyArray<IssueStatus>,
): ReadonlyArray<ColumnLabel> => {
  const read = labelsNamed(key, names, sentAt)
  if (read.length > 0) return read
  const had = statuses.flatMap(({ columnLabels }) =>
    columnLabels.filter((label) => label.exclusive && label.name === key),
  )
  const unread: ColumnLabel = { id: UNREAD_LABEL, name: key, exclusive: true }
  return [...had.filter((label, at) => had.findIndex((each) => sameId(each, label)) === at), unread]
}

/**
 * The target of a move not sent yet or on its way into the column `key`, with the label that has
 * the name now (`labelsNamed`); none for a status column no label has, which the server has not.
 */
export const columnTarget = (key: string, names: LabelNames): MoveTarget<ColumnLabel> | undefined =>
  moveTargets(key, labelsNamed(key, names))[0]

/**
 * The status the server creates a new issue in the column `key` at, which no read has yet: open,
 * with the label that has the name now alone (`labelsNamed`), which it asks Forgejo for
 * (`createCard`), taking it that Forgejo gives the issue that label and no other.
 */
export const createdStatus = (key: string, names: LabelNames): IssueStatus => ({
  state: "open",
  columnLabels: key === "todo" || key === "done" ? [] : labelsNamed(key, names).slice(0, 1),
})

/**
 * The targets of a move into the column `key`, which the worker's layout names by `key` whatever
 * the label it takes for it: a status column's with each of `labels`.
 */
export const moveTargets = (
  key: string,
  labels: ReadonlyArray<ColumnLabel>,
): ReadonlyArray<MoveTarget<ColumnLabel>> =>
  key === "todo"
    ? [{ _tag: "Todo" }]
    : key === "done"
      ? [{ _tag: "Done" }]
      : labels.map((label) => ({ _tag: "Status", key, label }))

/**
 * The removals a move makes after it adds `label`, should both Forgejo's answer and the issue read
 * back have it at `answer`: `leftoversAfterAdd`, by id and name as the worker compares them.
 */
const removalsAfter = (label: ColumnLabel, answer: IssueStatus): ReadonlyArray<Step> =>
  leftoversAfterAdd(label, answer.columnLabels, answer.columnLabels, sameId).map(
    (left): Step => ({ _tag: "Remove", label: left }),
  )

/**
 * Each status Forgejo may leave `status` at once it makes `step`: a removal takes one of the labels
 * it may stand for (`removedBy`), each the issue has by its id, of a move sent at `sentAt`.
 */
const appliedEach = (
  status: IssueStatus,
  step: Step,
  names: LabelNames,
  sentAt: number | undefined,
): ReadonlyArray<IssueStatus> =>
  step._tag === "Remove"
    ? removedBy(step.label, names, sentAt).map((label) =>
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
  target: MoveTarget<ColumnLabel>,
  names: LabelNames,
): IssueStatus => {
  const apply = (now: IssueStatus, step: Step) => appliedEach(now, step, names, undefined)[0] ?? now
  return moveSteps(status, target).reduce((now, step) => {
    const after = apply(now, step)
    return step._tag === "Add" ? removalsAfter(step.label, after).reduce(apply, after) : after
  }, status)
}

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
 * `now`, any contiguous run of them, each write applied to the issue as it is then, a removal by
 * each label it may stand for since the move was sent at `sentAt` (`appliedEach`). `moments` are
 * statuses the issue had since the move went, at which an addition may find it. Each status is
 * named now (`namedNow`), since Forgejo adds a label by its id, whatever name it had when the
 * worker took it.
 */
export const lostMoveStatuses = (
  reads: ReadonlyArray<IssueStatus>,
  targets: ReadonlyArray<MoveTarget<ColumnLabel>>,
  now: IssueStatus,
  moments: ReadonlyArray<IssueStatus>,
  names: LabelNames,
  sentAt: number | undefined,
): Array<IssueStatus> => {
  const left: Array<IssueStatus> = [namedNow(now, names)]
  for (const target of targets) {
    for (const read of reads) {
      for (const writes of writeSequences(read, target, [read, ...moments, now])) {
        for (const start of writes.keys()) {
          let statuses: ReadonlyArray<IssueStatus> = [now]
          for (const step of writes.slice(start)) {
            const after = statuses.flatMap((status) => appliedEach(status, step, names, sentAt))
            statuses = after.filter(
              (one, at) => after.findIndex((other) => sameStatus(other, one)) === at,
            )
            for (const status of statuses) {
              const named = namedNow(status, names)
              if (!left.some((each) => sameStatus(each, named))) left.push(named)
            }
          }
        }
      }
    }
  }
  return left.slice(1)
}
