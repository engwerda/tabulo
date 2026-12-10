import { describe, expect, it } from "vitest"
import { RequestFailed } from "../src/client/api.ts"
import {
  type AfterCreateFailure,
  afterCreateFailure,
  askComposer,
  composerTitles,
  createFailedNotice,
  showingBoard,
  takeComposerRequest,
} from "../src/client/board/composer.ts"
import { madeCreate } from "../src/client/board/writes.ts"
import type { Board, BoardColumn } from "../src/shared/api.ts"

const TODO: BoardColumn = { _tag: "Todo", key: "todo", title: "Todo" }
const BLOCKED: BoardColumn = {
  _tag: "Status",
  key: "Status/Blocked",
  title: "Blocked",
  label: { id: 7, name: "Status/Blocked", color: "dc2626" },
}
const DONE: BoardColumn = { _tag: "Done", key: "done", title: "Done" }

/** A board of acme that shows `columns` of Todo, Blocked, and Done. */
const boardShowing = (columns: ReadonlyArray<BoardColumn>): Board => ({
  org: "acme",
  board: {
    id: "k3x9q2m7",
    name: "Design",
    repos: ["web"],
    unreadableRepos: 0,
    columns: ["todo", "Status/Blocked", "done"],
    hidden: [TODO, BLOCKED, DONE].filter((each) => !columns.includes(each)).map((each) => each.key),
    version: 4,
  },
  viewerCanArrange: true,
  columns: [...columns],
  allColumns: [TODO, BLOCKED, DONE],
  cards: [],
  failedRepos: [],
})

const failedCreate = madeCreate(
  { org: "acme", board: "k3x9q2m7" },
  { repo: "web", title: "Fix the login", column: "Status/Blocked" },
  "2026-11-09T12:00:00Z",
)

describe("the titles typed in composers", () => {
  it("belong to the board and column they were typed in", () => {
    // Round 16: drafts were kept by column only, so another board's composer showed the title.
    const design = { org: "acme", board: "k3x9q2m7", column: "todo" }
    composerTitles.edit(design, () => "Fix the login")

    expect(composerTitles.read(design)).toBe("Fix the login")
    expect(composerTitles.read({ ...design, board: "default" })).toBe("")
    expect(composerTitles.read({ ...design, column: "Status/Blocked" })).toBe("")
    expect(composerTitles.read({ ...design, org: "ACME" })).toBe("Fix the login")
  })

  it("make an edit once from the title as it is", () => {
    const at = { org: "acme", board: "default", column: "Status/Blocked" }
    composerTitles.edit(at, () => "Fix the login")
    const seen: Array<string> = []

    composerTitles.edit(at, (title) => {
      seen.push(title)
      return `${title} page`
    })

    expect(seen).toEqual(["Fix the login"])
    expect(composerTitles.read(at)).toBe("Fix the login page")
  })
})

describe("an Edit that asks for a composer", () => {
  it("opens it where a page shows the board, and otherwise waits for the board to show", () => {
    const at = { org: "acme", board: "k3x9q2m7", column: "Status/Blocked" }

    // On the Plan page or another board: the member goes to the board, which takes the request.
    expect(askComposer(at)).toBe(false)
    expect(takeComposerRequest({ org: "acme", board: "default" })).toBeNull()
    expect(takeComposerRequest({ org: "Acme", board: "k3x9q2m7" })).toEqual(at)
    expect(takeComposerRequest({ org: "acme", board: "k3x9q2m7" })).toBeNull()

    // On the board itself: the page opens it in place.
    const leave = showingBoard({ org: "acme", board: "k3x9q2m7" })
    expect(askComposer(at)).toBe(true)
    expect(takeComposerRequest({ org: "acme", board: "k3x9q2m7" })).toEqual(at)
    leave()
    expect(askComposer(at)).toBe(false)
    takeComposerRequest(at)
  })
})

describe("a failed new issue's notice", () => {
  const edit = () => {}

  it("offers Edit only where the board it was made on still shows its column, and says why not", () => {
    expect(afterCreateFailure(boardShowing([TODO, BLOCKED, DONE]), "Status/Blocked", edit)).toEqual(
      { _tag: "Edit", run: edit },
    )
    expect(afterCreateFailure(boardShowing([TODO, DONE]), "Status/Blocked", edit)).toEqual({
      _tag: "ColumnGone",
      column: "Blocked",
    })
    expect(afterCreateFailure(undefined, "Status/Blocked", edit)).toEqual({ _tag: "BoardGone" })

    const failed = new RequestFailed(
      "Forgejo did not respond; try again in a moment",
      502,
      undefined,
    )
    expect(
      createFailedNotice(failed, failedCreate, { _tag: "ColumnGone", column: "Blocked" }),
    ).toEqual({
      tone: "error",
      title: "Could not create the issue",
      detail:
        "Forgejo did not respond; try again in a moment. “Fix the login” was not created. The board no longer shows the Blocked column.",
    })
    expect(createFailedNotice(failed, failedCreate, { _tag: "BoardGone" })).toMatchObject({
      detail: expect.stringContaining("The board it was made on is gone."),
    })
  })

  it("never carries an action that creates, whatever failed", () => {
    // Round 15: the notice offered Retry beside the composer, and both created the issue.
    const errors = [
      new RequestFailed("Forgejo did not respond", 502, undefined),
      new RequestFailed("Tabulo could not read web to find the end", 503, "board_read_failed"),
      new RequestFailed("The board no longer shows web", 409, "off_board"),
      new RequestFailed("There is no such board", 404, "board_not_found"),
      new RequestFailed("The board changed since it was loaded", 409, "board_changed"),
      new Error("Failed to fetch"),
    ]
    const afters: ReadonlyArray<AfterCreateFailure> = [
      { _tag: "Edit", run: edit },
      { _tag: "ColumnGone", column: "Blocked" },
      { _tag: "BoardGone" },
    ]
    for (const error of errors) {
      for (const after of afters) {
        const { action } = createFailedNotice(error, failedCreate, after)
        if (action !== undefined) expect(action).toEqual({ label: "Edit", run: edit })
        if (after._tag !== "Edit") expect(action).toBeUndefined()
      }
    }
  })
})
