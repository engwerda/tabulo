import { describe, expect, it } from "vitest"
import { commentDraftKey } from "../src/client/board/drafts.ts"

describe("the key a comment draft is kept under", () => {
  it("is one of its own per repository, which no draft kept by card key alone had", () => {
    // Before drafts named the repository's id, the draft of 12.acme/web#9 was kept here.
    const legacy = (cardKey: string) => `tabulo.board.comment.${cardKey}`

    expect(commentDraftKey(12, "acme/web#9")).not.toBe(legacy("12.acme/web#9"))
    expect(commentDraftKey(12, "acme/web#9").startsWith(legacy(""))).toBe(false)
    expect(commentDraftKey(12, "acme/web#9")).not.toBe(commentDraftKey(13, "acme/web#9"))
    expect(commentDraftKey(12, "ACME/Web#9")).toBe(commentDraftKey(12, "acme/web#9"))
  })
})
