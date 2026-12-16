import { describe, expect, it } from "vitest"
import { RequestFailed } from "../src/client/api.ts"
import { movedNotice, moveFailedNotice } from "../src/client/board/move-notices.ts"
import {
  issueMove,
  type MoveOrigin,
  MoveSkipped,
  madeMove,
  NeighbourNotSaved,
  NeighbourUnknown,
  NOTHING_AHEAD,
} from "../src/client/board/writes.ts"
import type { BoardCard } from "../src/shared/api.ts"
import { testRepoId } from "./fixtures.ts"

const TITLES: Record<string, string> = {
  todo: "Todo",
  "Status/Review": "Review",
  "Status/Blocked": "Blocked",
  done: "Done",
}
const columnTitle = (key: string) => TITLES[key] ?? key
const retry = { label: "Retry", run: () => {} }
const issue = { repo: "web", number: 68 }
/** The notices' key: web#68 by its repository's id, so one about another repository's web#68 differs. */
const WEB_68 = `card:${testRepoId("web")}#68`

/** A move of web#68 from `from` to the top of `to`, made by `origin`. */
const moveOf = (from: string, to: string, origin: MoveOrigin = "board") =>
  madeMove(
    issueMove(
      { org: "acme", board: "default" },
      { ...issue, repoId: testRepoId("web"), column: from },
      {
        key: "acme/web#68",
        toColumn: to,
        target: { _tag: "End", end: "top" },
      },
    ),
    { ahead: NOTHING_AHEAD, origin, madeAt: "2026-11-09T12:00:00Z" },
  )

const refused = (code: string, message: string, status = 409) =>
  new RequestFailed(message, status, code)

describe("a move the server refused", () => {
  it("says an Undo did not go back because the card moved or closed since, and offers nothing", () => {
    const notice = moveFailedNotice(
      refused("board_changed", "The board changed since it was loaded"),
      moveOf("Status/Blocked", "todo", "undo"),
      columnTitle,
      retry,
    )

    expect(notice).toEqual({
      tone: "warning",
      title: { before: "", issue, after: " did not move back" },
      detail:
        "It was moved or closed since the move it undoes. The board reads it again to show it as it is now.",
      key: WEB_68,
    })
  })

  it.each(["board", "retry"] as const)(
    "says a %s move did not go because the card or the cards around it changed, and offers nothing",
    (origin) => {
      // Round 18: the notice said the board had been reloaded, which it does only once no write
      // is on its way, and asked the member to try again.
      const notice = moveFailedNotice(
        refused("board_changed", "The board changed since it was loaded"),
        moveOf("todo", "Status/Blocked", origin),
        columnTitle,
        retry,
      )

      expect(notice).toEqual({
        tone: "warning",
        title: "The board changed before the move could be saved",
        detail:
          "The card or the cards around it changed since, so it did not move. The board reads them again to show them as they are now.",
        key: WEB_68,
      })
    },
  )

  it("says the same of a column the board hides since, a repository it no longer reads, and a name another repository took", () => {
    const write = moveOf("todo", "Status/Blocked")
    const notices = [
      refused("off_board", "The board no longer shows web"),
      refused("column_hidden", "The board no longer shows the Blocked column"),
      refused(
        "issue_replaced",
        "acme/web#68 is now another issue: its repository was renamed or replaced meanwhile",
      ),
    ].map((error) => moveFailedNotice(error, write, columnTitle, retry))

    expect(notices).toEqual([
      {
        tone: "warning",
        title: { before: "", issue, after: " did not move" },
        detail: "The board no longer shows web.",
        key: WEB_68,
      },
      {
        tone: "warning",
        title: { before: "", issue, after: " did not move" },
        detail: "The board no longer shows the Blocked column.",
        key: WEB_68,
      },
      {
        tone: "warning",
        title: { before: "", issue, after: " did not move" },
        detail:
          "acme/web#68 is now another issue: its repository was renamed or replaced meanwhile.",
        key: WEB_68,
      },
    ])
  })
})

const boardReadFailed =
  "Tabulo could not read web to find the end of the list. Forgejo had a problem (HTTP 500); try again in a moment"

describe("a move that may have been saved", () => {
  it.each([
    ["a gateway lost the answer", new RequestFailed("Upstream response lost", 502, undefined)],
    ["Tabulo answered with its own code", refused("forgejo", "Forgejo answered 500", 502)],
    // The Worker's own message for this code, as test/board-ends.test.ts pins it.
    ["a repository failed to list", refused("board_read_failed", boardReadFailed, 503)],
    [
      "a gateway answered that Forgejo applied it in part, and that nothing changed",
      refused("move_partly_applied", "Nothing changed. Try again.", 502),
    ],
    [
      "a gateway answered with a refusal's code",
      refused("board_changed", "The board changed before the move could be saved", 502),
    ],
    ["the network failed", new TypeError("Failed to fetch")],
  ])("says it could not be confirmed, without Retry, when %s", (_, error) => {
    expect(moveFailedNotice(error, moveOf("todo", "Status/Review"), columnTitle, retry)).toEqual({
      tone: "warning",
      title: { before: "Could not confirm the move of ", issue, after: "" },
      // A gateway can send any text, so the notice quotes none.
      detail: "It may have been saved, so check the card before moving it again.",
      key: WEB_68,
    })
  })

  it("offers Retry once the server refused it below 500", () => {
    const refusal = refused("forbidden", "Forgejo did not let you change this issue", 403)

    expect(moveFailedNotice(refusal, moveOf("todo", "Status/Review"), columnTitle, retry)).toEqual({
      tone: "error",
      title: { before: "Could not move ", issue, after: "" },
      detail: "Forgejo did not let you change this issue",
      key: WEB_68,
      action: retry,
    })
  })
})

describe("a move that was not sent after an earlier move of its card", () => {
  const earlier = moveOf("todo", "Status/Review")
  const later = moveOf("Status/Review", "done")

  it("offers Retry after the server refused the earlier move", () => {
    const failed = new MoveSkipped(
      earlier,
      refused("forbidden", "Forgejo did not let you change this issue", 403),
    )

    expect(moveFailedNotice(failed, later, columnTitle, retry)).toEqual({
      tone: "error",
      title: { before: "Could not move ", issue, after: "" },
      detail:
        "Its move to Review failed, so its move to Done was not sent. Forgejo did not let you change this issue.",
      key: WEB_68,
      action: retry,
    })
  })

  it("offers no Retry after the earlier move may have been saved", () => {
    const lost = new MoveSkipped(earlier, refused("forgejo", "Forgejo answered 500", 502))

    expect(moveFailedNotice(lost, later, columnTitle, retry)).toEqual({
      tone: "error",
      title: { before: "Could not move ", issue, after: "" },
      detail:
        "Its move to Review could not be confirmed, so its move to Done was not sent. Check the card before moving it again.",
      key: WEB_68,
    })
  })

  it("says the earlier move could not be confirmed when a repository failed to list", () => {
    const lost = new MoveSkipped(earlier, refused("board_read_failed", boardReadFailed, 503))

    expect(moveFailedNotice(lost, later, columnTitle, retry)).toEqual({
      tone: "error",
      title: { before: "Could not move ", issue, after: "" },
      detail:
        "Its move to Review could not be confirmed, so its move to Done was not sent. Check the card before moving it again.",
      key: WEB_68,
    })
  })

  it("says the earlier move could not be confirmed, quoting no answer, when it may have been applied in part", () => {
    // A gateway can send this code, with any text, after the move was saved whole.
    const partly = new MoveSkipped(
      earlier,
      refused("move_partly_applied", "Nothing changed. Try again.", 502),
    )

    expect(moveFailedNotice(partly, later, columnTitle, retry)).toEqual({
      tone: "error",
      title: { before: "Could not move ", issue, after: "" },
      detail:
        "Its move to Review could not be confirmed, so its move to Done was not sent. Check the card before moving it again.",
      key: WEB_68,
    })
  })

  it("says neither was sent, without Retry, when the earlier one was dropped beside an issue whose write failed", () => {
    const neighbour = madeMove(
      issueMove(
        { org: "acme", board: "default" },
        { repo: "web", repoId: testRepoId("web"), number: 70, column: "todo" },
        { key: "acme/web#70", toColumn: "Status/Review", target: { _tag: "End", end: "top" } },
      ),
      { ahead: NOTHING_AHEAD, origin: "board", madeAt: "2026-11-09T12:00:00Z" },
    )
    const skipped = new MoveSkipped(earlier, new NeighbourNotSaved(neighbour, "failed"))

    expect(moveFailedNotice(skipped, later, columnTitle, retry)).toEqual({
      tone: "error",
      title: { before: "Could not move ", issue, after: "" },
      detail:
        "Its move to Review was not sent, so its move to Done was not sent either. It was placed next to web#70, which could not be saved.",
      key: WEB_68,
    })
  })

  it("says the move beside it could not be confirmed when that move's answer was lost", () => {
    const skipped = new MoveSkipped(earlier, new NeighbourNotSaved(earlier, "unconfirmed"))

    expect(moveFailedNotice(skipped, later, columnTitle, retry).detail).toBe(
      "Its move to Review was not sent, so its move to Done was not sent either. It was placed next to web#68, whose move could not be confirmed.",
    )
  })

  it("offers nothing when it was dropped beside an issue whose own write failed", () => {
    const beside = new NeighbourNotSaved(earlier, "failed")

    expect(moveFailedNotice(beside, later, columnTitle, retry)).toEqual({
      tone: "warning",
      title: { before: "", issue, after: " did not move" },
      detail: "It was placed next to web#68, which could not be saved.",
      key: WEB_68,
    })
  })

  it("offers nothing when a Retry was dropped beside a new issue that was never created", () => {
    const beside = new NeighbourUnknown("new:00000000-0000-4000-8000-000000000001")

    expect(moveFailedNotice(beside, later, columnTitle, retry)).toEqual({
      tone: "warning",
      title: { before: "", issue, after: " did not move" },
      detail: "It was placed next to a new issue that was not created.",
      key: WEB_68,
    })
  })
})

describe("a saved move's notice", () => {
  const card: BoardCard = {
    key: "acme/web#68",
    repo: "web",
    repoId: testRepoId("web"),
    number: 68,
    title: "Fix the login",
    url: "https://forgejo.example/acme/web/issues/68",
    state: "open",
    labels: [],
    assignees: [],
    milestone: null,
    author: { login: "ada", avatarUrl: "" },
    comments: 0,
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-11-09T12:00:00Z",
    closedAt: null,
    column: "todo",
    columnLabels: [],
    plan: { rank: "a0", sprint: null, points: null, epic: null, listChanges: 0, revision: 1 },
    readOnlyReason: null,
  }
  const request = (fromColumn: string, toColumn: string) => ({
    org: "acme",
    board: "default",
    repo: "web",
    repoId: testRepoId("web"),
    number: 68,
    fromColumn,
    toColumn,
    place: { _tag: "End", end: "bottom" } as const,
  })
  const undo = { label: "Undo", run: () => {} }

  it("names where the card went and offers Undo, but says nothing of a move within its column", () => {
    const answer = { card, orderSaved: true, request: request("Status/Review", "todo") }

    expect(movedNotice(answer, moveOf("Status/Review", "todo"), columnTitle, undo)).toEqual({
      tone: "success",
      title: { before: "Moved ", issue: card, after: " to Todo" },
      detail: "Fix the login",
      key: WEB_68,
      action: undo,
    })
    expect(
      movedNotice(
        { ...answer, request: request("todo", "todo") },
        moveOf("todo", "todo"),
        columnTitle,
        undo,
      ),
    ).toBeNull()
  })

  it("says an Undo to the bottom leaves the card in the plan", () => {
    const answer = { card, orderSaved: true, request: request("Status/Review", "todo") }
    const undone = {
      ...moveOf("Status/Review", "todo", "undo"),
      cardMove: {
        key: "acme/web#68",
        toColumn: "todo",
        target: { _tag: "End", end: "bottom" } as const,
      },
    }

    expect(movedNotice(answer, undone, columnTitle, null)).toEqual({
      tone: "success",
      title: { before: "Moved ", issue: card, after: " back to Todo" },
      detail: "It stays in the plan, below the column's planned cards.",
      key: WEB_68,
    })
  })

  it("warns that a move saved without its place may show elsewhere to others", () => {
    const answer = { card, orderSaved: false, request: request("Status/Review", "todo") }

    expect(movedNotice(answer, moveOf("Status/Review", "todo"), columnTitle, undo)).toEqual({
      tone: "warning",
      title: {
        before: "Moved ",
        issue: card,
        after: ", but its place in the column was not saved",
      },
      detail: "Others may see the card elsewhere in the column.",
      key: WEB_68,
    })
  })
})
