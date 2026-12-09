import { env } from "cloudflare:workers"
import { Schema } from "effect"
import { beforeEach, describe, expect, it } from "vitest"
import {
  type CardMove,
  cardLanding,
  columnCards,
  type MoveWrite,
  movePlace,
  sentMove,
  undoMove,
  withCard,
  withMoves,
} from "../src/client/board/board-view.ts"
import { Board, type MoveCardRequest, MoveCardResult } from "../src/shared/api.ts"
import { createFakeClock } from "./fake-clock.ts"
import { createFakeForgejo } from "./fake-forgejo.ts"
import { acme, boardIssue, boardRepo, grace, review } from "./fixtures.ts"
import { defaultBoardRepos, postJson, signIn, tabulo } from "./harness.ts"

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions"),
    env.DB.prepare("DELETE FROM oauth_states"),
    env.DB.prepare("DELETE FROM issue_plans"),
    env.DB.prepare("DELETE FROM boards"),
  ])
})

const decodeBoard = Schema.decodeUnknownSync(Board)
const decodeMoved = Schema.decodeUnknownSync(MoveCardResult)

/** A signed-in member of acme, whose repositories api, mobile, and web each hold Todo issues. */
const session = async () => {
  const forgejo = createFakeForgejo({
    orgs: [
      acme([
        boardRepo("api", {
          issues: [boardIssue("api", 71, { labels: [review] }), boardIssue("api", 85)],
        }),
        boardRepo("mobile", { issues: [boardIssue("mobile", 54)] }),
        boardRepo("web", { issues: [boardIssue("web", 58)] }),
      ]),
    ],
    otherUsers: [grace],
  })
  const call = tabulo(forgejo.fetch, { clock: createFakeClock().clock })
  const cookie = await signIn(call, forgejo)
  const board = async (id: string) =>
    decodeBoard(
      await (
        await call(`/api/board?${new URLSearchParams({ org: "acme", board: id })}`, {
          headers: { cookie },
        })
      ).json(),
    )
  const move = async (request: MoveCardRequest) => {
    const response = await postJson(call, cookie, "/api/board/move", request)
    expect(response.status).toBe(200)
    return decodeMoved(await response.json()).card
  }
  const post = async (path: string, body: unknown) => {
    const response = await postJson(call, cookie, path, body)
    expect(response.status).toBe(200)
    return (await response.json()) as { board: { id: string; version: number } }
  }
  return { cookie, call, board, move, post }
}

/** A move as the board page makes it when the member makes it on `board`. */
const madeOn = (board: Board, cardMove: CardMove): MoveWrite => {
  const card = board.cards.find((each) => each.key === cardMove.key)
  if (card === undefined) throw new Error(`${board.board.id} does not show ${cardMove.key}`)
  return {
    board: board.board.id,
    cardMove,
    madeAt: "2026-11-09T12:00:00Z",
    ahead: [],
    shown: {
      request: {
        org: board.org,
        repo: card.repo,
        number: card.number,
        fromColumn: card.column,
        toColumn: cardMove.toColumn,
        ...movePlace(board.cards, cardMove),
      },
      undo: undoMove(card),
    },
  }
}

const todo = (board: Board | undefined) =>
  columnCards(board?.cards ?? [], "todo").map((each) => each.key)

describe("a move on its way on another board", () => {
  it("shows where the server puts it, on a board over other repositories that hides the column it leaves", async () => {
    const { board, move, post, call, cookie } = await session()
    await defaultBoardRepos(call, "acme")(cookie, ["api", "mobile", "web"])
    const created = await post("/api/boards", {
      org: "acme",
      name: "Triage",
      repos: ["api", "mobile"],
    })
    await post("/api/boards/update", {
      org: "acme",
      board: created.board.id,
      version: created.board.version,
      name: "Triage",
      repos: ["api", "mobile"],
      columns: [],
      hidden: ["Status/Review"],
      dropUnreadable: false,
    })
    let afterKey: string | null = null
    for (const [repo, number] of [
      ["web", 58],
      ["api", 85],
      ["mobile", 54],
    ] as const) {
      await move({
        org: "acme",
        repo,
        number,
        fromColumn: "todo",
        toColumn: "todo",
        afterKey,
        beforeKey: null,
        rank: null,
      })
      afterKey = `acme/${repo}#${number}`
    }
    const everything = await board("default")
    const triage = await board(created.board.id)
    expect(todo(everything)).toEqual(["acme/web#58", "acme/api#85", "acme/mobile#54"])
    expect(todo(triage)).toEqual(["acme/api#85", "acme/mobile#54"])
    const boards = new Map([
      ["default", everything],
      [created.board.id, triage],
    ])

    // Offline, on the default board, the member moves api#71 from Review to the top of Todo.
    const toTodo = madeOn(everything, {
      key: "acme/api#71",
      toColumn: "todo",
      target: { _tag: "End", end: "top" },
    })
    const pending = withMoves(boards, [toTodo]).get(created.board.id)
    expect(todo(pending)).toEqual(["acme/api#71", "acme/api#85", "acme/mobile#54"])

    // On Triage, the member then drags mobile#54 to the top of Todo.
    const { move: drag } = cardLanding(pending?.cards ?? [], () => true, {
      key: "acme/mobile#54",
      toColumn: "todo",
      afterKey: null,
      beforeKey: "acme/api#71",
    })
    if (drag === null || pending === undefined) throw new Error("the drag makes no move")
    const dragged = madeOn(pending, drag)
    const seen = todo(withMoves(boards, [toTodo, dragged]).get(created.board.id))
    expect(seen).toEqual(["acme/mobile#54", "acme/api#71", "acme/api#85"])

    // Back online, each move goes when its turn comes, and its answer is stored on every board.
    const moved = await move(sentMove(everything, toTodo).request)
    expect(todo(await board(created.board.id))).toEqual(todo(pending))
    const sent = sentMove(withCard(triage, moved), dragged).request
    expect(sent.beforeKey).toBe("acme/api#71")
    await move(sent)

    expect(todo(await board(created.board.id))).toEqual(seen)
  })
})
