import { describe, expect, it } from "vitest"
import { commentDraftKey } from "../src/client/board/drafts.ts"

describe("the key a comment draft is kept under", () => {
  it("is one of its own per issue, by its repository's id and number, which no draft kept by card key had", () => {
    // Before drafts named the repository's id, the draft of acme/web#9 was kept here.
    const legacy = (cardKey: string) => `tabulo.board.comment.${cardKey}`

    expect(commentDraftKey({ repoId: 12, number: 9 }).startsWith(legacy(""))).toBe(false)
    expect(commentDraftKey({ repoId: 12, number: 9 })).not.toBe(
      commentDraftKey({ repoId: 13, number: 9 }),
    )
    expect(commentDraftKey({ repoId: 12, number: 9 })).not.toBe(
      commentDraftKey({ repoId: 12, number: 10 }),
    )
  })
})
