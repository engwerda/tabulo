/**
 * The Forgejo writes a move of a card into another column makes from its one read of the issue:
 * the worker writes by them (`columnWrites` in `src/worker/board-write.ts`), and the client replays
 * them to tell where a move whose answer was lost may leave the issue
 * (`lostMoveStatuses` in `src/client/board/move-replay.ts`).
 */

/** The issue as a move reads it: its state and its labels that name a status column, in order. */
export type MoveRead<L> = {
  readonly state: "open" | "closed"
  readonly columnLabels: ReadonlyArray<L>
}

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

const TODO_KEY = "todo"

/**
 * The writes, in order, that put an issue read at `read` in `target`: into Done, a close; else no
 * label write when the read's first column label already names the target, or none names Todo,
 * the removal of each column label the read had, in its order, into Todo, and the addition of its
 * label into a status column; and then, when the read had the issue closed, a reopen.
 */
export const moveSteps = <L extends { readonly name: string }, A>(
  read: MoveRead<L>,
  target: MoveTarget<A>,
): ReadonlyArray<MoveStep<L, A>> => {
  if (target._tag === "Done") return [{ _tag: "Close" }]
  const labelColumn = read.columnLabels[0]?.name ?? TODO_KEY
  const labels: ReadonlyArray<MoveStep<L, A>> =
    labelColumn === (target._tag === "Todo" ? TODO_KEY : target.key)
      ? []
      : target._tag === "Status"
        ? [{ _tag: "Add", label: target.label }]
        : read.columnLabels.map((label) => ({ _tag: "Remove", label }))
  return read.state === "closed" ? [...labels, { _tag: "Reopen" }] : labels
}

/**
 * The column labels a move removes after it adds `label`, one write each: those of Forgejo's
 * answer to the addition (`added`) with another name than the label's that the issue read back
 * right after still has (`after`, by `same`); none once the read back lacks the label, so a change
 * someone made between the two stays.
 */
export const leftoversAfterAdd = <L extends { readonly name: string }>(
  label: L,
  added: ReadonlyArray<L>,
  after: ReadonlyArray<L>,
  same: (one: L, other: L) => boolean,
): ReadonlyArray<L> => {
  const has = (one: L) => after.some((other) => same(one, other))
  return has(label) ? added.filter((other) => other.name !== label.name && has(other)) : []
}
