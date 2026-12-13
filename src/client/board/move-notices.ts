import type { MoveCardRequest } from "../../shared/api.ts"
import { failedRequestAs, RequestFailed } from "../api.ts"
import { sentence } from "../format.ts"
import type { ShownCard } from "./board-view.ts"
import {
  MoveSkipped,
  type MoveWrite,
  mayHaveSaved,
  NeighbourNotSaved,
  NeighbourUnknown,
  notSavedBeside,
} from "./writes.ts"

// What the board says about a move once the server answers it, or once it is not sent: whether it
// was saved, where the card went, and the Undo or Retry it offers.

/**
 * The toast key of a card, by its repository's Forgejo id: a newer toast about the issue replaces an
 * older one and its Undo, never one about another repository's issue under its name. A new issue on
 * its way has no id yet, so its repository's name stands in.
 */
export const aboutCard = ({
  repo,
  repoId,
  number,
}: {
  readonly repo: string
  readonly repoId: number | null
  readonly number: number
}) => `card:${repoId ?? repo}#${number}`

type Action = { readonly label: string; readonly run: () => void }

/** A notice's title: text, or text around a reference to the issue, which the toast links. */
export type NoticeTitle =
  | string
  | {
      readonly before: string
      readonly issue: { readonly repo: string; readonly number: number }
      readonly after: string
    }

/** A notice about a move, as the toast shows it. */
export type MoveNotice = {
  readonly tone: "success" | "warning" | "error"
  readonly title: NoticeTitle
  readonly detail: string
  readonly key: string
  readonly action?: Action
}

/**
 * What the board says once the server answers a move with `card`: that its place was not saved,
 * or where it went with `undo` to offer. Null for a move within its column, which says nothing.
 * `columnTitle` names a column as the board shows it.
 */
export const movedNotice = (
  answer: {
    readonly card: ShownCard
    readonly orderSaved: boolean
    readonly request: MoveCardRequest
  },
  { cardMove, origin }: MoveWrite,
  columnTitle: (key: string) => string,
  undo: Action | null,
): MoveNotice | null => {
  const { card, orderSaved, request } = answer
  const undoing = origin === "undo"
  if (!orderSaved) {
    return {
      tone: "warning",
      title: {
        before: "Moved ",
        issue: card,
        after: ", but its place in the column was not saved",
      },
      detail: "Others may see the card elsewhere in the column.",
      key: aboutCard(card),
    }
  }
  if (request.fromColumn === request.toColumn) return null
  return {
    tone: "success",
    title: {
      before: "Moved ",
      issue: card,
      after: ` ${undoing ? "back to" : "to"} ${columnTitle(request.toColumn)}`,
    },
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
 * What the board says about a move that failed, with `retry` to make it again where that can
 * work: only after the server refused it below 500 (`failedRequestAs`), or did not send it. One
 * that failed any other way may have been saved, and someone may have moved the card back since,
 * which a Retry would undo, so its notice says it could not be confirmed. A failed move leaves the
 * queue, so the board shows the card where the server has it once it reads the board again.
 */
export const moveFailedNotice = (
  error: Error,
  write: MoveWrite,
  columnTitle: (key: string) => string,
  retry: Action,
): MoveNotice => {
  const issue = { repo: write.repo, number: write.number }
  const key = aboutCard(write)
  const couldNotMove = { before: "Could not move ", issue, after: "" }
  const didNotMove = { before: "", issue, after: " did not move" }
  // A move made on top of an earlier move of the card that was not saved. Retry goes from where
  // that move found the card.
  if (error instanceof MoveSkipped) {
    const { reason } = error
    // The earlier move was dropped beside a card whose own write was not saved, so neither move
    // was sent, and neither offers Retry.
    if (reason instanceof NeighbourNotSaved) {
      return {
        tone: "error",
        title: couldNotMove,
        detail: [
          `Its move to ${columnTitle(error.after.cardMove.toColumn)} was not sent,`,
          `so its move to ${columnTitle(write.cardMove.toColumn)} was not sent either.`,
          notSavedBeside(reason),
        ].join(" "),
        key,
      }
    }
    // An earlier move that may have been saved, in part as `move_partly_applied` says or whole,
    // offers no Retry, and its answer is not quoted: a gateway can send any code and text.
    const unconfirmed = mayHaveSaved(reason)
    return {
      tone: "error",
      title: couldNotMove,
      detail: [
        `Its move to ${columnTitle(error.after.cardMove.toColumn)}`,
        `${unconfirmed ? "could not be confirmed" : "failed"},`,
        `so its move to ${columnTitle(write.cardMove.toColumn)} was not sent.`,
        unconfirmed ? "Check the card before moving it again." : sentence(reason.message),
      ].join(" "),
      key,
      ...(unconfirmed ? {} : { action: retry }),
    }
  }
  // Dropped beside a card whose own write was not saved, the card would not land where the board
  // showed it, so it was not sent.
  if (error instanceof NeighbourNotSaved) {
    return { tone: "warning", title: didNotMove, detail: notSavedBeside(error), key }
  }
  // A Retry dropped beside a new issue that was never created: no Retry lands it there.
  if (error instanceof NeighbourUnknown) {
    return { tone: "warning", title: didNotMove, detail: error.message, key }
  }
  // Offline, or an answer of 500 and above, whatever its code, Tabulo's own among them, as when a
  // gateway lost the answer or Forgejo applied the move in part (`move_partly_applied`): the move
  // may have been saved. A gateway can send any code and text, so the notice quotes none. The
  // boards were read again before the next write, unless that read failed too.
  if (failedRequestAs(error) === "unknown") {
    return {
      tone: "warning",
      title: { before: "Could not confirm the move of ", issue, after: "" },
      detail: "It may have been saved, so check the card before moving it again.",
      key,
    }
  }
  // A settings save took the card's repository or the column it goes to off the board after the
  // member made the move, or another repository took the name of the card's.
  if (
    refusedWith(error, "off_board") ||
    refusedWith(error, "column_hidden") ||
    refusedWith(error, "issue_replaced")
  ) {
    return { tone: "warning", title: didNotMove, detail: sentence(error.message), key }
  }
  // Someone deleted the board after the member made the move.
  if (refusedWith(error, "board_not_found")) {
    return {
      tone: "warning",
      title: didNotMove,
      detail: "Someone deleted this board meanwhile.",
      key,
    }
  }
  // The board reads itself again once no write is on its way, which may be after this notice.
  if (refusedWith(error, "board_changed")) {
    // Undo goes from the column the move put the card in, so the card moved or closed since.
    if (write.origin === "undo") {
      return {
        tone: "warning",
        title: { before: "", issue, after: " did not move back" },
        detail:
          "It was moved or closed since the move it undoes. The board reads it again to show it as it is now.",
        key,
      }
    }
    // The card left the column the move went from, or the cards around the drop moved, by someone
    // else or by the member's own write that failed. A Retry goes from where the failed move did.
    return {
      tone: "warning",
      title: "The board changed before the move could be saved",
      detail:
        "The card or the cards around it changed since, so it did not move. The board reads them again to show them as they are now.",
      key,
    }
  }
  return { tone: "error", title: couldNotMove, detail: error.message, key, action: retry }
}
