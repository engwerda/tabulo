import type { BoardCard, MoveCardRequest } from "../../shared/api.ts"
import { RequestFailed } from "../api.ts"
import { sentence } from "../format.ts"
import { IssueRef } from "../ui/IssueRef.tsx"
import type { ToastInput } from "../ui/toast.tsx"
import { MoveSkipped, type MoveWrite, NeighbourNotSaved, notSavedBeside } from "./writes.ts"

/** The toast key of a card: a newer toast about the card replaces an older one and its Undo. */
export const aboutCard = ({ repo, number }: { readonly repo: string; readonly number: number }) =>
  `card:${repo}#${number}`

type Action = { readonly label: string; readonly run: () => void }

/**
 * What the board says once the server answers a move with `card`: that its place was not saved,
 * or where it went with `undo` to offer. Null for a move within its column, which says nothing.
 * `columnTitle` names a column as the board shows it.
 */
export const movedNotice = (
  answer: {
    readonly card: BoardCard
    readonly orderSaved: boolean
    readonly request: MoveCardRequest
  },
  { cardMove, origin }: MoveWrite,
  columnTitle: (key: string) => string,
  undo: Action | null,
): ToastInput | null => {
  const { card, orderSaved, request } = answer
  const undoing = origin === "undo"
  if (!orderSaved) {
    return {
      tone: "warning",
      title: (
        <>
          Moved <IssueRef repo={card.repo} number={card.number} />, but its place in the column was
          not saved
        </>
      ),
      detail: "Others may see the card elsewhere in the column.",
      key: aboutCard(card),
    }
  }
  if (request.fromColumn === request.toColumn) return null
  return {
    tone: "success",
    title: (
      <>
        Moved <IssueRef repo={card.repo} number={card.number} /> {undoing ? "back to" : "to"}{" "}
        {columnTitle(request.toColumn)}
      </>
    ),
    // Undo of a card that had no plan leaves it in the plan, after the column's planned cards.
    detail:
      undoing && cardMove.target._tag === "End"
        ? "It stays in the plan, below the column's planned cards."
        : card.title,
    key: aboutCard(card),
    ...(undo === null ? {} : { action: undo }),
  }
}

/** Whether the server refused a write with `code`. */
const refusedWith = (error: Error, code: string) =>
  error instanceof RequestFailed && error.code === code

/**
 * What the board says about a move that ended without being saved, with `retry` to make it again
 * where that can work. A failed move leaves the queue, so the board shows the card where the
 * server has it.
 */
export const moveFailedNotice = (
  error: Error,
  write: MoveWrite,
  columnTitle: (key: string) => string,
  retry: Action,
): ToastInput => {
  const request = { repo: write.repo, number: write.number, toColumn: write.cardMove.toColumn }
  const couldNotMove = (
    <>
      Could not move <IssueRef repo={request.repo} number={request.number} />
    </>
  )
  const didNotMove = (
    <>
      <IssueRef repo={request.repo} number={request.number} /> did not move
    </>
  )
  // A move made on top of an earlier move of the card that was not saved. Retry goes from where
  // that move found the card, which a move applied in part may have changed already.
  if (error instanceof MoveSkipped) {
    const { reason } = error
    const partly = refusedWith(reason, "move_partly_applied")
    return {
      tone: "error",
      title: couldNotMove,
      detail: [
        `Its move to ${columnTitle(error.after.cardMove.toColumn)}`,
        `${partly ? "was only partly applied" : "failed"},`,
        `so its move to ${columnTitle(request.toColumn)} was not sent.`,
        sentence(reason.message),
        ...(partly ? ["The board shows the issue as it is now."] : []),
      ].join(" "),
      key: aboutCard(request),
      ...(partly ? {} : { action: retry }),
    }
  }
  // Dropped beside a card whose own write was not saved, the card would not land where the board
  // showed it, so it was not sent.
  if (error instanceof NeighbourNotSaved) {
    return {
      tone: "warning",
      title: didNotMove,
      detail: notSavedBeside(error),
      key: aboutCard(request),
    }
  }
  // A settings save took the card's repository or the column it goes to off the board after the
  // member made the move.
  if (refusedWith(error, "off_board") || refusedWith(error, "column_hidden")) {
    return {
      tone: "warning",
      title: didNotMove,
      detail: sentence(error.message),
      key: aboutCard(request),
    }
  }
  // Someone deleted the board after the member made the move.
  if (refusedWith(error, "board_not_found")) {
    return {
      tone: "warning",
      title: didNotMove,
      detail: "Someone deleted this board meanwhile.",
      key: aboutCard(request),
    }
  }
  // The move changed Forgejo in part. The boards were read again before the next write, so they
  // show the issue as it is now.
  if (refusedWith(error, "move_partly_applied")) {
    return {
      tone: "error",
      title: "The move was only partly applied",
      detail: `${sentence(error.message)} The board shows the issue as it is now.`,
      key: aboutCard(request),
    }
  }
  // Undo goes from the column the move put the card in, so the card moved or closed since.
  if (refusedWith(error, "board_changed") && write.origin === "undo") {
    return {
      tone: "warning",
      title: (
        <>
          <IssueRef repo={request.repo} number={request.number} /> did not move back
        </>
      ),
      detail: "It was moved or closed since the move it undoes. The board shows it as it is now.",
      key: aboutCard(request),
    }
  }
  // The cards around the drop moved before it was saved, by someone else or by the member's own
  // write that failed.
  if (refusedWith(error, "board_changed")) {
    return {
      tone: "warning",
      title: "The board changed before the move could be saved",
      detail: "The card did not move. The board has been reloaded; try again.",
      key: aboutCard(request),
    }
  }
  return {
    tone: "error",
    title: couldNotMove,
    detail: error.message,
    key: aboutCard(request),
    action: retry,
  }
}
