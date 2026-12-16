import { describe, expect, it } from "vitest"
import { mayHaveSaved, RequestFailed } from "../src/client/api.ts"
import { withColumnOrder } from "../src/client/board/board-settings.ts"
import {
  type CardMove,
  cardLanding,
  columnCards,
  isAnswered,
  pickCard,
  replaceCard,
  type ShownBoard,
  type ShownCard,
  withCard,
} from "../src/client/board/board-view.ts"
import { NO_NAME_CLAIMS, project } from "../src/client/board/projection.ts"
import {
  boardMove,
  type MoveOrigin,
  MoveSkipped,
  type MoveWrite,
  madeCreate,
  madeMove,
  movedAgain,
  NeighbourUnknown,
  NOTHING_AHEAD,
  type OrgWrite,
  refusal,
  retryMove,
  seenFrom,
  sentCreate,
  sentMove,
  undoMove,
} from "../src/client/board/writes.ts"
import { withBoardCard } from "../src/client/plan/plan-view.ts"
import type { Board, BoardCard, BoardColumn, Plan } from "../src/shared/api.ts"
import { testReadRepos, testRepoId } from "./fixtures.ts"
import { NO_WRITES } from "./org-queue.ts"

const TODO: BoardColumn = { _tag: "Todo", key: "todo", title: "Todo" }
const REVIEW: BoardColumn = {
  _tag: "Status",
  key: "Status/Review",
  title: "Review",
  label: { id: 2, name: "Status/Review", color: "8b5cf6", exclusive: true },
}
const DONE: BoardColumn = { _tag: "Done", key: "done", title: "Done" }
const NOW = "2026-11-09T12:00:00Z"

const card = (number: number, column: string, rank: string): BoardCard => ({
  key: `acme/api#${number}`,
  repo: "api",
  repoId: testRepoId("api"),
  number,
  title: `Issue ${number}`,
  url: `https://forgejo.example/acme/api/issues/${number}`,
  state: column === "done" ? "closed" : "open",
  labels:
    column === "todo" || column === "done"
      ? []
      : [{ id: 2, name: column, color: "#5319e7", exclusive: true, org: true, column: true }],
  assignees: [],
  milestone: null,
  author: { login: "ada", avatarUrl: "" },
  comments: 0,
  createdAt: "2026-10-01T00:00:00Z",
  updatedAt: "2026-11-01T00:00:00Z",
  closedAt: column === "done" ? "2026-11-08T00:00:00Z" : null,
  column,
  plan: { rank, sprint: null, points: null, epic: null, listChanges: 0, revision: 1 },
  readOnlyReason: null,
})

const planned = (rank: string) => ({
  rank,
  sprint: null,
  points: null,
  epic: null,
  listChanges: 0,
  revision: 1,
})

const loaded: Board = {
  org: "acme",
  board: {
    id: "k3x9q2m7",
    name: "Design",
    repos: ["api"],
    unreadableRepos: 0,
    columns: ["todo", "Status/Review", "done"],
    hidden: [],
    version: 4,
  },
  viewerCanArrange: true,
  columns: [TODO, REVIEW, DONE],
  allColumns: [TODO, REVIEW, DONE],
  cards: [
    card(1, "todo", "a0"),
    card(2, "todo", "a1"),
    card(3, "Status/Review", "a2"),
    card(4, "done", "a3"),
  ],
  failedRepos: [],
  readRepos: testReadRepos(["api"]),
  closedSince: "2026-10-24T09:00:00.000Z",
  sprint: null,
  sprintSince: null,
  sprintLimit: "2026-08-09T09:00:00.000Z",
}

const find = (board: ShownBoard | undefined, number: number) => {
  const found = board?.cards.find((each) => each.number === number)
  if (found === undefined) throw new Error(`no card ${number}`)
  return found
}
const rankOf = (board: ShownBoard | undefined, number: number) =>
  find(board, number).plan?.rank ?? ""

/** Whether `board` shows no new issue on its way, as a read shows none. */
const isRead = (board: ShownBoard): board is Board => board.cards.every(isAnswered)

/** `board` as read: `board` itself when it shows no new issue on its way. */
const asRead = (board: ShownBoard): Board =>
  isRead(board) ? board : { ...board, cards: board.cards.filter(isAnswered) }

/** `board`, and what puts each card where it shows it, with `writes`, made on it, on their way. */
const viewsWith = (board: ShownBoard, writes: ReadonlyArray<OrgWrite>) =>
  project(
    {
      boards: new Map([[board.board.id, { data: asRead(board), readAt: 1 }]]),
      plans: new Map(),
      saved: new Map(),
      known: new Map(),
      history: new Map(),
      batches: [],
      sprintsSeen: [],
      seen: new Map(),
      dead: new Map(),
      archived: new Map(),
      states: new Map(),
      owners: NO_NAME_CLAIMS,
      knownSprints: new Map(),
      listed: new Map(),
      replaced: new Map(),
    },
    { ...NO_WRITES, pending: writes },
  )

/** `board` as it shows with `writes`, made on it, on their way. */
const shownWith = (board: ShownBoard, writes: ReadonlyArray<OrgWrite>) =>
  viewsWith(board, writes).boards.get(board.board.id)

/** A move as the board makes it when the member makes it on `board`, which shows `ahead`. */
const writeOn = (
  board: ShownBoard,
  cardMove: CardMove,
  made: { readonly ahead?: ReadonlyArray<OrgWrite>; readonly origin?: MoveOrigin } = {},
): MoveWrite => {
  const move = boardMove(board, cardMove)
  if (move === undefined) throw new Error(`${board.board.id} does not show ${cardMove.key}`)
  const writes = made.ahead ?? []
  return madeMove(move, {
    ahead: { ...NOTHING_AHEAD, writes, placedBy: viewsWith(board, writes).placedBy },
    origin: made.origin ?? "board",
    madeAt: NOW,
  })
}

const between = (number: number, toColumn: string, after: number | null, before: number | null) =>
  writeOn(loaded, {
    key: `acme/api#${number}`,
    toColumn,
    target: {
      _tag: "Between",
      afterKey: after === null ? null : `acme/api#${after}`,
      beforeKey: before === null ? null : `acme/api#${before}`,
    },
  })

describe("a move on its way ranks the card as the server will", () => {
  it("ranks it after the card above and before the next rank of the organization", () => {
    const moved = shownWith(loaded, [between(4, "todo", 1, 2)])
    expect(rankOf(moved, 4) > "a0" && rankOf(moved, 4) < "a1").toBe(true)
    expect(find(moved, 4)).toMatchObject({ column: "todo", state: "open", closedAt: null })
  })

  it("ranks it at the top of a column before the card below and after the next rank below", () => {
    const moved = shownWith(loaded, [between(2, "Status/Review", null, 3)])
    expect(rankOf(moved, 2) > "a0" && rankOf(moved, 2) < "a2").toBe(true)
  })

  it("gives a card without a plan a plan after every other rank, and keeps a planned card's", () => {
    const fresh = replaceCard(loaded, "acme/api#2", (each) => ({ ...each, plan: null }))
    const moved = shownWith(fresh, [
      writeOn(fresh, {
        key: "acme/api#2",
        toColumn: "Status/Review",
        target: { _tag: "Between", afterKey: null, beforeKey: null },
      }),
    ])
    expect(find(moved, 2).plan).toEqual({
      rank: expect.any(String),
      sprint: null,
      points: null,
      epic: null,
      listChanges: 0,
      revision: 1,
    })
    expect(rankOf(moved, 2) > "a3").toBe(true)
    expect(rankOf(shownWith(loaded, [between(1, "Status/Review", null, null)]), 1)).toBe("a0")
  })

  it("leaves the board as it is when the server will refuse the move", () => {
    const fresh = replaceCard(loaded, "acme/api#2", (each) => ({ ...each, plan: null }))
    const into = (board: Board, after: number | null, before: number | null) =>
      shownWith(board, [
        writeOn(board, {
          key: "acme/api#4",
          toColumn: "todo",
          target: {
            _tag: "Between",
            afterKey: after === null ? null : `acme/api#${after}`,
            beforeKey: before === null ? null : `acme/api#${before}`,
          },
        }),
      ])
    expect(into(fresh, 2, null)).toBe(fresh)
    expect(into(loaded, 3, null)).toBe(loaded)
    expect(into(loaded, 2, 1)).toBe(loaded)
    // api#3 shares api#1's rank, which leaves no rank directly after api#1.
    const tied = replaceCard(loaded, "acme/api#3", (each) => ({ ...each, plan: planned("a0") }))
    expect(into(tied, 1, 2)).toBe(tied)
  })
})

describe("Undo after a move", () => {
  it("puts a planned card back at its place in the order, not only in its column", () => {
    // #3 is Review's only card and third in the plan; a move takes it to the top of Todo.
    const top = shownWith(loaded, [between(3, "todo", null, 1)])
    if (top === undefined) throw new Error("no board")
    expect(rankOf(top, 3) < rankOf(top, 1)).toBe(true)
    // The move's answer says #3 was in Review at its rank, which Undo puts it back to.
    const was = { column: "Status/Review", rank: rankOf(loaded, 3) }
    const undone = shownWith(top, [writeOn(top, undoMove("acme/api#3", was), { origin: "undo" })])
    expect(find(undone, 3)).toMatchObject({ column: "Status/Review" })
    expect(
      [...(undone?.cards ?? [])]
        .sort((a, b) => (rankOf(undone, a.number) < rankOf(undone, b.number) ? -1 : 1))
        .map((each) => each.number),
    ).toEqual([1, 2, 3, 4])
  })

  it("is refused alike when another plan holds the rank it names", () => {
    // The server ranks Undo between the plans at or below and at or above the rank, and answers
    // 409 when one holds the rank itself: no rank is left between them.
    const tied = replaceCard(loaded, "acme/api#1", (each) => ({ ...each, plan: planned("a2") }))
    const was = { column: "Status/Review", rank: rankOf(loaded, 3) }
    const undo = writeOn(tied, undoMove("acme/api#3", was), { origin: "undo" })
    expect(shownWith(tied, [undo])).toBe(tied)
  })
})

const toTop = (number: number, toColumn: string): CardMove => ({
  key: `acme/api#${number}`,
  toColumn,
  target: { _tag: "End", end: "top" },
})

const newIssue = { repo: "api", repoId: testRepoId("api"), title: "New", column: "todo" }

describe("what a queued move or new issue sends", () => {
  it("names the issue the board as the member sees it shows, once another took its name", () => {
    // A hold keeps api#3 as the member saw it; meanwhile another repository took api's name.
    const replaced = replaceCard(loaded, "acme/api#3", (each) => ({
      ...each,
      repoId: testRepoId("api") + 1,
    }))
    const move = boardMove(replaced, toTop(3, "todo"))
    if (move === undefined) throw new Error("the board does not show api#3")

    expect(seenFrom(move, loaded)).toMatchObject({
      repoId: testRepoId("api"),
      fromColumn: "Status/Review",
    })
  })

  it("names the issue a drag picked up at the press, and its column, once a read put another under its key", () => {
    const other = testRepoId("api") + 1
    // The issue the read put under the key is in Todo; the one the member pressed was in Review.
    const replaced = replaceCard(loaded, "acme/api#3", (each) => ({
      ...each,
      repoId: other,
      column: "todo",
    }))
    const move = boardMove(replaced, toTop(3, "todo"))
    if (move === undefined) throw new Error("the board does not show api#3")
    // The member presses api#3; a read replaces it before the pointer moves far enough to start
    // the drag, and again during it; then the member drops it.
    const pressed = pickCard(null, "acme/api#3", loaded.cards)
    const started = pickCard(pressed, "acme/api#3", replaced.cards)
    const dropped = pickCard(started, "acme/api#3", replaced.cards)

    expect(seenFrom(move, replaced, dropped.card)).toMatchObject({
      repoId: testRepoId("api"),
      fromColumn: "Status/Review",
    })
    // The drag shows and names the card as the board showed it at the press.
    expect(dropped.card).toBe(loaded.cards.find((each) => each.key === "acme/api#3"))
    // A press that started no drag let its pick go, so the next press picks up the card shown now,
    // as does a press of another card.
    expect(pickCard(null, "acme/api#3", replaced.cards).card?.repoId).toBe(other)
    expect(pickCard(pressed, "acme/api#2", replaced.cards)).toMatchObject({
      key: "acme/api#2",
      card: { repoId: testRepoId("api") },
    })
  })

  it("is what the member made, with an end of a column as an end, and no cache to read", () => {
    // Made offline: #3 to the top of Todo, and a new issue at the top of Todo.
    const write = writeOn(loaded, toTop(3, "todo"))
    const created = madeCreate({ org: "acme", board: loaded.board.id }, newIssue, NOW)

    expect(sentMove(write, new Map())).toEqual({
      org: "acme",
      board: "k3x9q2m7",
      repo: "api",
      repoId: testRepoId("api"),
      number: 3,
      fromColumn: "Status/Review",
      toColumn: "todo",
      place: { _tag: "End", end: "top" },
    })
    expect(sentCreate(created)).toEqual({
      org: "acme",
      board: "k3x9q2m7",
      repo: "api",
      repoId: testRepoId("api"),
      title: "New",
      column: "todo",
    })
  })

  it("names the number a new issue got, where a drop named it before it had one", () => {
    const created = madeCreate({ org: "acme", board: loaded.board.id }, newIssue, NOW)
    const write = writeOn(loaded, {
      key: "acme/api#3",
      toColumn: "todo",
      target: {
        _tag: "Between",
        afterKey: created.key,
        beforeKey: "acme/api#1",
        beforeRepoId: testRepoId("api"),
      },
    })

    const saved = { key: "acme/api#7", repoId: testRepoId("api") }

    expect(sentMove(write, new Map([[created.key, saved]])).place).toEqual({
      _tag: "Between",
      afterKey: "acme/api#7",
      afterRepoId: testRepoId("api"),
      beforeKey: "acme/api#1",
      beforeRepoId: testRepoId("api"),
    })
  })

  it("makes a Retry beside a new issue whose creation failed, which fails unsent since it knows no repository of it", () => {
    // Made on top of an earlier move of #3 the server refused, beside a new issue whose creation
    // failed too: the earlier move's failure decides first, and its notice offers Retry.
    const created = madeCreate({ org: "acme", board: loaded.board.id }, newIssue, NOW)
    const write = writeOn(loaded, {
      key: "acme/api#3",
      toColumn: "todo",
      target: { _tag: "Between", afterKey: created.key, beforeKey: null },
    })
    const retry = madeMove(
      retryMove(write, new RequestFailed("The board changed", 409, "board_changed"), new Map()),
      { ahead: NOTHING_AHEAD, origin: "retry", madeAt: NOW },
    )

    expect(retry.fromColumn).toBe("Status/Review")
    expect(() => sentMove(retry, new Map())).toThrow(NeighbourUnknown)
    expect(mayHaveSaved(new NeighbourUnknown(created.key))).toBe(false)
    // Once the server answered the new issue, the Retry goes beside it.
    const saved = { key: "acme/api#7", repoId: testRepoId("api") }
    expect(sentMove(retry, new Map([[created.key, saved]])).place).toEqual({
      _tag: "Between",
      afterKey: "acme/api#7",
      afterRepoId: testRepoId("api"),
      beforeKey: null,
    })
  })

  it("names the repository each issue it was dropped beside showed with on the board the member saw, as Retry does", () => {
    // The member's held board shows api#1 of the repository renamed away; the newest read, which
    // the board shows once the hold ends, has another repository's api#1 under the key.
    const renamedAway = { ...card(1, "todo", "a0"), repoId: testRepoId("api") + 1 }
    const held = replaceCard(loaded, "acme/api#1", () => renamedAway)
    const cardMove: CardMove = {
      key: "acme/api#4",
      toColumn: "todo",
      target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#2" },
    }
    const move = boardMove(loaded, cardMove)
    if (move === undefined) throw new Error("the board does not show api#4")
    const read = new Map(loaded.cards.map((data) => [data.key, { data, readAt: 1 }]))
    const write = madeMove(seenFrom(move, held), {
      ahead: { ...NOTHING_AHEAD, read },
      origin: "board",
      madeAt: NOW,
    })
    const named = {
      _tag: "Between",
      afterKey: "acme/api#1",
      afterRepoId: testRepoId("api") + 1,
      beforeKey: "acme/api#2",
      beforeRepoId: testRepoId("api"),
    }

    expect(sentMove(write, new Map()).place).toEqual(named)
    const refused = new RequestFailed("The board changed", 409, "board_changed")
    const retry = madeMove(retryMove(write, refused, new Map()), {
      ahead: NOTHING_AHEAD,
      origin: "retry",
      madeAt: NOW,
    })
    expect(sentMove(retry, new Map()).place).toEqual(named)
  })

  it("shows a drop nowhere beside an issue of another repository than the one the member saw", () => {
    const beside = (afterRepoId: number) =>
      writeOn(loaded, {
        key: "acme/api#4",
        toColumn: "todo",
        target: { _tag: "Between", afterKey: "acme/api#1", beforeKey: "acme/api#2", afterRepoId },
      })

    expect(find(shownWith(loaded, [beside(testRepoId("api") + 1)]), 4)).toEqual(find(loaded, 4))
    expect(find(shownWith(loaded, [beside(testRepoId("api"))]), 4)).toMatchObject({
      column: "todo",
    })
  })
})

describe("a drop above the column's first planned card", () => {
  const drop = (cards: ReadonlyArray<BoardCard>, visible: (card: ShownCard) => boolean) =>
    cardLanding(cards, visible, {
      key: "acme/api#3",
      toColumn: "todo",
      afterKey: null,
      beforeKey: "acme/api#2",
    }).move

  it("goes to the top of the column, which the server finds when the move comes", () => {
    // Nothing that the filters hide is above api#2 once api#1 leaves Todo.
    const cards = loaded.cards.map((each) =>
      each.number === 1 ? { ...each, column: "done" } : each,
    )
    expect(drop(cards, () => true)?.target).toEqual({ _tag: "End", end: "top" })
  })

  it("stays a drop before that card when a card the filters hide is above it", () => {
    expect(drop(loaded.cards, (each) => each.number !== 1)?.target).toEqual({
      _tag: "Between",
      afterKey: null,
      beforeKey: "acme/api#2",
    })
  })
})

describe("the column a queued move says the card is in", () => {
  it("is the one the member's last earlier move of the card puts it in", () => {
    const earlier = writeOn(loaded, toTop(1, "Status/Review"))
    const write = writeOn(loaded, toTop(1, "done"), { ahead: [earlier] })

    expect(sentMove(write, new Map()).fromColumn).toBe("Status/Review")
  })

  it("stays the one the board showed when other writes went before it", () => {
    // The board held #1 in Todo while the member used it, whatever the server has.
    const other = writeOn(loaded, toTop(2, "done"))
    const write = writeOn(loaded, toTop(1, "done"), { ahead: [other] })

    expect(sentMove(write, new Map()).fromColumn).toBe("todo")
  })
})

describe("a move made on top of the member's earlier moves of the card", () => {
  // Offline, #1 goes to Review, then Done, then back to Todo; #2 goes to Done meanwhile.
  const toReview = writeOn(loaded, toTop(1, "Status/Review"))
  const other = writeOn(loaded, toTop(2, "done"), { ahead: [toReview] })
  const toDone = writeOn(shownWith(loaded, [toReview]) ?? loaded, toTop(1, "done"), {
    ahead: [toReview, other],
  })
  const back = writeOn(loaded, toTop(1, "todo"), { ahead: [toReview, other, toDone] })

  it("is not sent after the first of them that the server did not save", () => {
    const failing = (...writes: ReadonlyArray<OrgWrite>) => ({
      ...NO_WRITES,
      failed: new Map(writes.map((write) => [write, new Error("Forgejo answered 500")] as const)),
    })
    const skippedAfter = (write: MoveWrite, failed: ReadonlyArray<OrgWrite>) =>
      (refusal(write, failing(...failed)) as MoveSkipped | undefined)?.after
    expect(skippedAfter(toDone, [other, toReview])).toBe(toReview)
    expect(skippedAfter(back, [toDone, toReview])).toBe(toReview)
    expect(refusal(back, failing(other))).toBeUndefined()
    expect(refusal(other, failing(toReview))).toBeUndefined()
  })

  it("names an earlier move that may have been saved before one the server refused", () => {
    // #1's move to Review is refused; its move to Done, made on top, may have been saved behind a
    // gateway's 502. The move back to Todo is not sent, and names the second, so its notice offers
    // no Retry that could undo it.
    const refused = new RequestFailed("The board changed", 409, "board_changed")
    const lost = new RequestFailed("Upstream response lost", 502, undefined)
    const failed = new Map<OrgWrite, Error>([
      [toReview, refused],
      [toDone, lost],
    ])

    expect(refusal(back, { ...NO_WRITES, failed })).toMatchObject({ after: toDone, reason: lost })
    // Also when the move that may have been saved is named only through the move skipped behind
    // it, as when it ended before the member made the move back.
    const skippedBehind = new Map<OrgWrite, Error>([
      [toReview, refused],
      [toDone, new MoveSkipped(other as MoveWrite, lost)],
    ])
    expect(refusal(back, { ...NO_WRITES, failed: skippedBehind })).toMatchObject({
      after: other,
      reason: lost,
    })
  })

  it("tells how an earlier move went in place of that move's own notice", () => {
    expect(movedAgain(toReview, [toReview, other, toDone, back])).toBe(true)
    expect(movedAgain(toDone, [toDone, back])).toBe(true)
    expect(movedAgain(toDone, [toDone, other])).toBe(false)
    expect(movedAgain(back, [toReview, toDone, back])).toBe(false)
  })
})

describe("a move of an issue that another repository's issue replaced under its key", () => {
  // The member moved api#1 to Review; then a read showed, under api#1 in Todo, the issue of another
  // repository that took api's name.
  const toReview = writeOn(loaded, toTop(1, "Status/Review"))
  const other = testRepoId("api") + 1
  const replaced = replaceCard(loaded, "acme/api#1", (each) => ({ ...each, repoId: other }))

  it("does not show an earlier move of the first issue on it", () => {
    const shown = shownWith(replaced, [toReview])?.cards.find((each) => each.key === "acme/api#1")

    expect(shown).toMatchObject({ repoId: other, column: "todo" })
  })

  it("rests on no move of the first issue", () => {
    const toDone = writeOn(replaced, toTop(1, "done"), { ahead: [toReview] })
    const failed = new Map([[toReview as OrgWrite, new Error("Forgejo answered 500")]])

    expect(toDone.repoId).toBe(other)
    expect(sentMove(toDone, new Map()).fromColumn).toBe("todo")
    expect(refusal(toDone, { ...NO_WRITES, failed })).toBeUndefined()
    expect(movedAgain(toReview, [toReview, toDone])).toBe(false)
  })
})

describe("a move of an issue whose repository was renamed since the member's earlier move of it", () => {
  // The member moved api#1 to Review; then api was renamed core, and a read showed the issue as
  // core#1, still in Todo, where the member moved it to Done.
  const toReview = writeOn(loaded, toTop(1, "Status/Review"))
  const renamed = replaceCard(loaded, "acme/api#1", (each) => ({
    ...each,
    key: "acme/core#1",
    repo: "core",
  }))
  const toDone = writeOn(
    renamed,
    { key: "acme/core#1", toColumn: "done", target: { _tag: "End", end: "top" } },
    { ahead: [toReview] },
  )

  it("rests on that move, by the issue's repository id and number", () => {
    const failed = new Map([[toReview as OrgWrite, new Error("Forgejo answered 500")]])

    expect(sentMove(toDone, new Map()).fromColumn).toBe("Status/Review")
    expect((refusal(toDone, { ...NO_WRITES, failed }) as MoveSkipped | undefined)?.after).toBe(
      toReview,
    )
    expect(movedAgain(toReview, [toReview, toDone])).toBe(true)
  })
})

describe("Undo and Retry made while a move of their card waits", () => {
  // Round 17: Retry of a failed Todo -> Blocked went from Done, where a reorder made after someone
  // closed the issue was taking it, and reopened the issue.
  const reorder = writeOn(loaded, toTop(1, "Status/Review"))

  it.each(["undo", "retry"] as const)("%s goes from the column its notice names", (origin) => {
    const again = writeOn(loaded, toTop(1, "done"), { ahead: [reorder], origin })

    expect(sentMove(again, new Map()).fromColumn).toBe("todo")
    expect(
      sentMove(writeOn(loaded, toTop(1, "done"), { ahead: [reorder] }), new Map()),
    ).toMatchObject({ fromColumn: "Status/Review" })
  })

  it.each(["undo", "retry"] as const)(
    "%s goes, with a notice of its own, when that move fails",
    (origin) => {
      const again = writeOn(loaded, toTop(1, "done"), { ahead: [reorder], origin })
      const failed = new Map([[reorder as OrgWrite, new Error("Forgejo answered 500")]])

      expect(refusal(again, { ...NO_WRITES, failed })).toBeUndefined()
      expect(movedAgain(reorder, [reorder, again])).toBe(false)
    },
  )
})

describe("Undo and Retry the server will refuse", () => {
  // Round 18: someone closed #1 after a move of it from Todo failed. While the member was offline,
  // Retry of that move showed the closed issue open in Review; the server refuses it, since
  // Forgejo has it in Done, not in Todo.
  const closed = replaceCard(loaded, "acme/api#1", (each) => ({
    ...each,
    column: "done",
    state: "closed",
    closedAt: NOW,
  }))

  it.each(["undo", "retry"] as const)(
    "%s shows nowhere while the card is in another column than the one it goes from",
    (origin) => {
      const again = writeOn(loaded, toTop(1, "Status/Review"), { origin })
      const reorder = writeOn(closed, toTop(1, "done"))

      expect(again.fromColumn).toBe("todo")
      expect(shownWith(closed, [again])).toBe(closed)
      expect(find(shownWith(closed, [reorder, again]), 1)).toMatchObject({
        column: "done",
        state: "closed",
      })
    },
  )
})

describe("the board with its moves on their way", () => {
  it("shows each over what the server stored since it was made", () => {
    const write = writeOn(loaded, toTop(1, "Status/Review"))
    // A read since, of settings that renamed the board and moved Done first.
    const saved = withColumnOrder(
      {
        ...loaded,
        board: {
          ...loaded.board,
          name: "Product",
          columns: ["done", "todo", "Status/Review"],
          version: 5,
        },
      },
      ["done", "todo", "Status/Review"],
    )
    const stored = replaceCard(saved, "acme/api#1", (each) => ({
      ...each,
      assignees: [{ login: "grace", avatarUrl: "" }],
    }))

    const shown = shownWith(stored, [write])

    expect(shown?.board).toEqual(stored.board)
    expect(shown?.allColumns).toEqual([DONE, TODO, REVIEW])
    expect(find(shown, 1)).toMatchObject({
      column: "Status/Review",
      assignees: [{ login: "grace", avatarUrl: "" }],
    })
  })

  it("leaves a card where it was while the board its move was made on is not at hand", () => {
    const elsewhere = { ...writeOn(loaded, toTop(1, "Status/Review")), board: "default" }
    expect(shownWith(loaded, [elsewhere])).toBe(loaded)
  })

  it("shows a card moved twice where the later move puts it, and the board itself without moves", () => {
    const first = writeOn(loaded, toTop(4, "todo"))
    const shown = shownWith(loaded, [
      first,
      writeOn(shownWith(loaded, [first]) ?? loaded, toTop(4, "Status/Review"), { ahead: [first] }),
    ])

    expect(find(shown, 4)).toMatchObject({ column: "Status/Review", state: "open", closedAt: null })
    expect(shownWith(loaded, [])).toBe(loaded)
  })
})

describe("a card the server answers, or a move on its way places", () => {
  const web = { ...card(57, "todo", "a5"), key: "acme/web#57", repo: "web" }
  const both = { ...loaded, board: { ...loaded.board, repos: ["api", "web"] } }

  it("joins a board that shows its repository and column", () => {
    expect(withCard(both, web).cards).toContain(web)
  })

  it("does not join a board whose read of its repository failed", () => {
    const failed = { ...both, failedRepos: [{ repo: "web", message: "Forgejo answered 500" }] }
    expect(withCard(failed, web)).toBe(failed)
    const plan: Plan = {
      org: "acme",
      board: both.board,
      viewerCanArrange: true,
      columns: both.allColumns,
      sprints: [],
      items: [],
      unlisted: {},
      otherSprints: [],
      failedRepos: failed.failedRepos,
      readRepos: testReadRepos(["api"]),
      closedSince: "2026-10-24T09:00:00.000Z",
      doneSince: "2026-10-24T09:00:00.000Z",
      sprintLimit: "2026-08-09T09:00:00.000Z",
    }
    expect(withBoardCard(plan, web)).toBe(plan)
    expect(withBoardCard({ ...plan, failedRepos: [] }, web).items).toEqual([web])
  })
})

describe("two reads that disagree on a card's plan", () => {
  it("show the plan of the higher revision on every board and plan, whichever read was sent first", () => {
    // The plan's read has api#1 below api#2, written after the plan the board's read has.
    const later = replaceCard(loaded, "acme/api#1", (each) => ({
      ...each,
      plan: { ...planned("a15"), revision: 2 },
    }))
    const plan: Plan = {
      org: "acme",
      board: { ...loaded.board, id: "default" },
      viewerCanArrange: true,
      columns: loaded.allColumns,
      sprints: [],
      items: later.cards.filter((each) => each.state === "open"),
      unlisted: {},
      otherSprints: [],
      failedRepos: [],
      readRepos: testReadRepos(["api"]),
      closedSince: "2026-10-24T09:00:00.000Z",
      doneSince: "2026-10-24T09:00:00.000Z",
      sprintLimit: "2026-08-09T09:00:00.000Z",
    }
    const reads = (board: Board, boardReadAt: number) => ({
      boards: new Map([[loaded.board.id, { data: board, readAt: boardReadAt }]]),
      plans: new Map([["default", { data: plan, readAt: 2 }]]),
      saved: new Map(),
      known: new Map(),
      history: new Map(),
      batches: [],
      sprintsSeen: [],
      seen: new Map(),
      dead: new Map(),
      archived: new Map(),
      states: new Map(),
      owners: NO_NAME_CLAIMS,
      knownSprints: new Map(),
      listed: new Map(),
      replaced: new Map(),
    })
    const todo = (views: ReturnType<typeof project>) =>
      columnCards(views.boards.get(loaded.board.id)?.cards ?? [], "todo").map((each) => each.number)

    // The board's read was sent first, or sent last and reached the server first.
    for (const boardReadAt of [1, 3]) {
      const views = project(reads(loaded, boardReadAt), NO_WRITES)
      expect(todo(views)).toEqual([2, 1])
      expect(rankOf(views.boards.get(loaded.board.id), 1)).toBe("a15")
    }
    // A read of a plan written after that one shows it.
    const again = replaceCard(loaded, "acme/api#1", (each) => ({
      ...each,
      plan: each.plan && { ...each.plan, revision: 3 },
    }))
    expect(todo(project(reads(again, 3), NO_WRITES))).toEqual([1, 2])
    expect(project(reads(again, 3), NO_WRITES).boards.get(loaded.board.id)).toBe(again)
  })

  it("show a move on its way with the card as the newer read has it", () => {
    // The plan was read after someone retitled api#1 and labelled it; the board was read before.
    const later = replaceCard(loaded, "acme/api#1", (each) => ({
      ...each,
      title: "Retitled",
      labels: [
        { id: 3, name: "Kind/Bug", color: "#ee0701", exclusive: false, org: true, column: false },
      ],
    }))
    const plan: Plan = {
      org: "acme",
      board: { ...loaded.board, id: "default" },
      viewerCanArrange: true,
      columns: loaded.allColumns,
      sprints: [],
      items: later.cards.filter((each) => each.state === "open"),
      unlisted: {},
      otherSprints: [],
      failedRepos: [],
      readRepos: testReadRepos(["api"]),
      closedSince: "2026-10-24T09:00:00.000Z",
      doneSince: "2026-10-24T09:00:00.000Z",
      sprintLimit: "2026-08-09T09:00:00.000Z",
    }
    const reads = {
      boards: new Map([[loaded.board.id, { data: loaded, readAt: 1 }]]),
      plans: new Map([["default", { data: plan, readAt: 2 }]]),
      saved: new Map(),
      known: new Map(),
      history: new Map(),
      batches: [],
      sprintsSeen: [],
      seen: new Map(),
      dead: new Map(),
      archived: new Map(),
      states: new Map(),
      owners: NO_NAME_CLAIMS,
      knownSprints: new Map(),
      listed: new Map(),
      replaced: new Map(),
    }
    const write = writeOn(loaded, {
      key: "acme/api#1",
      toColumn: "Status/Review",
      target: { _tag: "End", end: "top" },
    })

    const views = project(reads, { ...NO_WRITES, pending: [write] })
    const moved = [
      find(views.boards.get(loaded.board.id), 1),
      views.plans.get("default")?.items.find((each) => each.number === 1),
    ]
    for (const each of moved) {
      expect(each).toMatchObject({
        title: "Retitled",
        labels: [
          { name: "Kind/Bug", column: false },
          { name: "Status/Review", column: true },
        ],
        column: "Status/Review",
      })
    }
  })
})
