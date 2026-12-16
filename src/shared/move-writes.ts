/**
 * An issue's status and the Forgejo writes a move of its card makes from its one read of it: the
 * worker writes by them (`columnWrites` in `src/worker/board-write.ts`), and the client applies
 * them to the status it has of the issue to show where a move puts it
 * (`src/client/board/move-replay.ts`).
 */
import type { ColumnLabel } from "./api.ts"

/**
 * An issue's status, all a move reads of it and all its writes change: its state, and its labels
 * that name a status column in the order Forgejo answers them, each with the id Forgejo adds and
 * removes it by, its name, and whether it is exclusive (`ColumnLabel`). The worker reads it with
 * Forgejo's labels, the client with the `ColumnLabel`s of a card (`BoardCard.columnLabels`).
 */
export type IssueStatus<L extends Pick<ColumnLabel, "name"> = ColumnLabel> = {
  readonly state: "open" | "closed"
  readonly columnLabels: ReadonlyArray<L>
}

const TODO_KEY = "todo"
const DONE_KEY = "done"

/**
 * The column an issue at `status` is in, the one rule `boardLayout`'s `columnOf` and the client
 * share: Done when closed, else the column its first column label names, else Todo.
 */
export const statusColumn = ({ state, columnLabels }: IssueStatus<Pick<ColumnLabel, "name">>) =>
  state === "closed" ? DONE_KEY : (columnLabels[0]?.name ?? TODO_KEY)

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
export const moveSteps = <L extends Pick<ColumnLabel, "name">, A>(
  read: IssueStatus<L>,
  target: MoveTarget<A>,
): ReadonlyArray<MoveStep<L, A>> => {
  const key = target._tag === "Status" ? target.key : target._tag === "Todo" ? TODO_KEY : DONE_KEY
  if (statusColumn(read) === key) return []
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
