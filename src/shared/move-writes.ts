/**
 * An issue's status and the Forgejo writes a move of its card makes from its one read of it: the
 * worker writes by them (`columnWrites` in `src/worker/board-write.ts`), and the client applies
 * them to the status it has of the issue to show where a move puts it
 * (`src/client/board/move-replay.ts`).
 */
import type { CardLabel, ColumnLabel } from "./api.ts"

/**
 * A label as a status has it: its name, and whether it names a status column (`CardLabel.column`).
 */
export type StatusLabel = Pick<CardLabel, "name" | "column">

/**
 * An issue's status, all a move reads of it and all its writes change: its state, and every label
 * of it in the order Forgejo answers them, each with whether it names a status column. The worker
 * reads it with Forgejo's labels (`statusOf` in `src/worker/board.ts`), the client with the labels
 * of a card (`BoardCard.labels`), each with the id Forgejo adds and removes it by, its name, and
 * whether it is exclusive (`CardLabel`).
 */
export type IssueStatus<L extends StatusLabel = CardLabel> = {
  readonly state: "open" | "closed"
  readonly labels: ReadonlyArray<L>
}

/** The labels of `status` that name a status column, in their order. */
export const columnLabelsOf = <L extends StatusLabel>({ labels }: IssueStatus<L>) =>
  labels.filter((label) => label.column)

const TODO_KEY = "todo"
const DONE_KEY = "done"

/**
 * The column an issue at `status` is in, the one rule `boardLayout`'s `columnOf` and the client
 * share: Done when closed, else the column its first column label names, else Todo.
 */
export const statusColumn = (status: IssueStatus<StatusLabel>) =>
  status.state === "closed" ? DONE_KEY : (columnLabelsOf(status)[0]?.name ?? TODO_KEY)

/** The column a move goes to, with a status column's label. */
export type MoveTarget<A> =
  | { readonly _tag: "Todo" }
  | { readonly _tag: "Done" }
  | { readonly _tag: "Status"; readonly key: string; readonly label: A }

/**
 * One Forgejo write of a move. After an `Add`, the move removes the column labels the answers to
 * it leave beside the one added (`leftoversAfterAdd`), one write each.
 */
export type MoveStep<L, A> =
  | { readonly _tag: "Close" }
  | { readonly _tag: "Reopen" }
  | { readonly _tag: "Remove"; readonly label: L }
  | { readonly _tag: "Add"; readonly label: A }

/**
 * The writes, in order, that put an issue read at `read` in `target`: none when the read has it
 * there (`statusColumn`), as a move within its column writes only its plan; into Done, a close;
 * else no label write when the read's first column label already names the target, or none names
 * Todo, the removal of each column label the read had, in its order, into Todo, and the addition
 * of its label into a status column; and then, when the read had the issue closed, a reopen.
 */
export const moveSteps = <L extends StatusLabel, A>(
  read: IssueStatus<L>,
  target: MoveTarget<A>,
): ReadonlyArray<MoveStep<L, A>> => {
  const key = target._tag === "Status" ? target.key : target._tag === "Todo" ? TODO_KEY : DONE_KEY
  if (statusColumn(read) === key) return []
  if (target._tag === "Done") return [{ _tag: "Close" }]
  const columnLabels = columnLabelsOf(read)
  const labelColumn = columnLabels[0]?.name ?? TODO_KEY
  const labels: ReadonlyArray<MoveStep<L, A>> =
    labelColumn === (target._tag === "Todo" ? TODO_KEY : target.key)
      ? []
      : target._tag === "Status"
        ? [{ _tag: "Add", label: target.label }]
        : columnLabels.map((label) => ({ _tag: "Remove", label }))
  return read.state === "closed" ? [...labels, { _tag: "Reopen" }] : labels
}

/**
 * The column labels a move removes after it adds `label`, one write each: those of Forgejo's
 * answer to the addition (`added`) with another name than the label's that the issue read back
 * right after still has (`after`, by `same`); none once the read back lacks the label, so a change
 * someone made between the two stays. One array as both has every label it has.
 */
export const leftoversAfterAdd = <L extends { readonly name: string }>(
  label: L,
  added: ReadonlyArray<L>,
  after: ReadonlyArray<L>,
  same: (one: L, other: L) => boolean,
): ReadonlyArray<L> => {
  const has = (one: L) => after.some((other) => same(one, other))
  if (!has(label)) return []
  return added.filter((other) => other.name !== label.name && (added === after || has(other)))
}

/** Forgejo's Label.ExclusiveScope: the name up to its last `/`, of an exclusive label only. */
const exclusiveScope = ({ name, exclusive }: Pick<CardLabel, "name" | "exclusive">) => {
  const slash = name.lastIndexOf("/")
  return exclusive && slash > 0 && slash < name.length - 1 ? name.slice(0, slash) : ""
}

/**
 * `labels` once Forgejo adds `label`, as the fake Forgejo of the tests does: as they are when one
 * of them is the label (`same`), whatever its name; else without the others of its exclusive
 * scope, organization's and repository's alike, the rest in their order, and the label last.
 */
export const withLabelAdded = <L extends Pick<CardLabel, "name" | "exclusive">>(
  labels: ReadonlyArray<L>,
  label: L,
  same: (one: L, other: L) => boolean,
): ReadonlyArray<L> => {
  if (labels.some((present) => same(present, label))) return labels
  const scope = exclusiveScope(label)
  return [...labels.filter((present) => scope === "" || exclusiveScope(present) !== scope), label]
}

/**
 * Whether two labels are one to Forgejo, which adds and removes a label by its id: those of one
 * id, and of a negative id, which Forgejo never answers and the page gives a label it knows only by
 * its name (`UNREAD_LABEL` in `src/client/board/label-facts.ts`), those of one name too, as the
 * worker takes a column's label by its name.
 */
export const sameLabel = (
  one: Pick<CardLabel, "id" | "name">,
  other: Pick<CardLabel, "id" | "name">,
) => one.id === other.id && (one.id >= 0 || one.name === other.name)

/**
 * The organization's or the repository's label a removal names: its id, its name, and whether it
 * is the organization's.
 */
export type RemovableLabel = Pick<CardLabel, "id" | "name" | "org">

/**
 * The identifier the worker removes `label` from an issue by (`removeIssueLabel`): an
 * organization label's name, a repository label's id.
 */
export const removalIdentifier = (label: RemovableLabel) =>
  label.org ? label.name : String(label.id)

/** The labels of an issue's repository and of its organization, by id and name. */
export type LabelsOf = {
  readonly repo: ReadonlyArray<Pick<CardLabel, "id" | "name">>
  readonly org: ReadonlyArray<Pick<CardLabel, "id" | "name">>
}

/**
 * The label Forgejo 15+ removes in `label`'s place for its identifier (`removalIdentifier`), of
 * `labels`, or none when it removes `label` itself: DeleteIssueLabel takes the identifier as the
 * name of one of the repository's labels, then of the organization's, and only then as a
 * repository label's id. So a repository label of an organization label's name, or a label of
 * either named a repository label's id, takes the removal.
 */
export const removedInstead = (
  label: RemovableLabel,
  labels: LabelsOf,
): RemovableLabel | undefined => removedInsteadBy(label, byName(labels))

/** The first label of each name, of the repository and of the organization (`LabelsOf`). */
type LabelsByName = {
  readonly repo: ReadonlyMap<string, LabelsOf["repo"][number]>
  readonly org: ReadonlyMap<string, LabelsOf["org"][number]>
}

const byName = (labels: LabelsOf): LabelsByName => {
  const first = (among: LabelsOf["repo"]) => {
    const each = new Map<string, LabelsOf["repo"][number]>()
    for (const label of among) if (!each.has(label.name)) each.set(label.name, label)
    return each
  }
  return { repo: first(labels.repo), org: first(labels.org) }
}

/** `removedInstead`, of labels found by name (`byName`). */
const removedInsteadBy = (
  label: RemovableLabel,
  labels: LabelsByName,
): RemovableLabel | undefined => {
  const identifier = removalIdentifier(label)
  const named = (among: LabelsByName["repo"], org: boolean) => {
    const found = among.get(identifier)
    return found === undefined || (found.id === label.id && org === label.org)
      ? undefined
      : { id: found.id, name: found.name, org }
  }
  if (label.org) return named(labels.repo, false)
  if (label.name === identifier) return undefined
  return named(labels.repo, false) ?? named(labels.org, true)
}

/**
 * The labels of an issue read at `read` that a move to `target` removes, each by its identifier
 * (`removalIdentifier`), should nobody write the issue meanwhile: into Todo, each `moveSteps`
 * removes; into a status column, each Forgejo's answer to the addition of the column's label
 * (`withLabelAdded`), the organization's and as exclusive as the target has it, leaves beside it
 * under another name (`leftoversAfterAdd`).
 */
export const moveRemovals = (
  read: IssueStatus,
  target: MoveTarget<ColumnLabel>,
): ReadonlyArray<CardLabel> =>
  moveSteps(read, target).flatMap((step) => {
    if (step._tag === "Remove") return [step.label]
    if (step._tag !== "Add") return []
    const label: CardLabel = { ...step.label, org: true, column: true }
    const answer = withLabelAdded(columnLabelsOf(read), label, sameLabel)
    return leftoversAfterAdd(label, answer, answer, sameLabel)
  })

/**
 * The first label a move to `target` of an issue read at `read` removes (`moveRemovals`) that
 * Forgejo would not remove, removing the label of `labels` its identifier finds first in its place
 * (`removedInstead`), or nothing. The worker refuses such a move before any write (403,
 * `moveCard`), the page its projection (`removalRefuses`), and a lost move's replay the read
 * (`lostMoveStatuses`).
 */
export const misdirectedRemoval = (
  read: IssueStatus,
  target: MoveTarget<ColumnLabel>,
  labels: LabelsOf,
) => {
  const named = byName(labels)
  for (const label of moveRemovals(read, target)) {
    const instead = removedInsteadBy(label, named)
    if (instead !== undefined) return { label, instead }
  }
  return undefined
}
