import { describe, expect, it } from "vitest"
import { clearSentDraft, commentDraftKey, drafts, onDraftSent } from "../src/client/board/drafts.ts"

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

describe("a comment draft once its comment is saved", () => {
  const withSession = (run: () => void) => {
    const items = new Map<string, string>()
    const global = globalThis as { sessionStorage?: unknown }
    global.sessionStorage = {
      get length() {
        return items.size
      },
      key: (index: number) => [...items.keys()][index] ?? null,
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => {
        items.set(key, value)
      },
      removeItem: (key: string) => {
        items.delete(key)
      },
    }
    try {
      run()
    } finally {
      delete global.sessionStorage
    }
  }
  const key = commentDraftKey({ repoId: 12, number: 9 })

  it("is let go of when it still holds the text sent", () => {
    withSession(() => {
      drafts.write(key, "Looks good")
      clearSentDraft(key, "Looks good")
      expect(drafts.read(key)).toBe("")
    })
  })

  it("tells each box of the issue open now the text sent, until it closes", () => {
    const told: Array<string> = []
    const close = onDraftSent(key, (sent) => told.push(sent))
    onDraftSent(commentDraftKey({ repoId: 13, number: 9 }), (sent) => told.push(`other: ${sent}`))

    clearSentDraft(key, "Looks good")
    close()
    clearSentDraft(key, "Ship it")

    expect(told).toEqual(["Looks good"])
  })

  it("stays when the member typed another since, as in a panel opened under the repository's new name", () => {
    withSession(() => {
      drafts.write(key, "Ship it on Monday")
      clearSentDraft(key, "Looks good")
      expect(drafts.read(key)).toBe("Ship it on Monday")
    })
  })
})
