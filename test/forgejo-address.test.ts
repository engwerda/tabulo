import { describe, expect, it } from "vitest"
import { forgejoAddress, forgejoBase } from "../src/shared/forgejo-address.ts"

const FORGEJO = "https://forgejo.example"

describe("forgejoBase", () => {
  it.each([
    ["a repository's address", `${FORGEJO}/acme/web`, ["acme", "web"], []],
    [
      "a repository's address under a path",
      "https://example.com/forgejo/acme/web",
      ["acme", "web"],
      ["forgejo"],
    ],
    [
      "a repository's address under a path that names it and another issue",
      `${FORGEJO}/acme/web/issues/42/acme/web`,
      ["acme", "web"],
      ["acme", "web", "issues", "42"],
    ],
    ["an issue's address", `${FORGEJO}/acme/web/issues/9`, ["acme", "web", "issues", "9"], []],
    [
      "an issue's address under a path that names its repository and another issue",
      `${FORGEJO}/acme/web/issues/42/acme/web/issues/9`,
      ["acme", "web", "issues", "9"],
      ["acme", "web", "issues", "42"],
    ],
    ["the name in another case and escaped", `${FORGEJO}/Acme/%77EB`, ["acme", "WEB"], []],
    ["an address with a slash after it", `${FORGEJO}/acme/web/`, ["acme", "web"], []],
    [
      "an address whose query and fragment name another repository",
      `${FORGEJO}/acme/web?to=/x/acme/api#/y/acme/api`,
      ["acme", "web"],
      [],
    ],
  ])("is what precedes the page's path in %s", (_, address, page, path) => {
    expect(forgejoBase(address, page)).toEqual({ origin: new URL(address).origin, path })
  })

  it.each([
    ["ends in another repository's path", `${FORGEJO}/acme/api`],
    ["names the repository before another page", `${FORGEJO}/acme/web/issues/9`],
    ["names the repository only in its query", `${FORGEJO}/explore?to=/acme/web`],
    ["names the repository only in its fragment", `${FORGEJO}/explore#/acme/web`],
    ["is shorter than the page's path", `${FORGEJO}/web`],
    ["does not decode", `${FORGEJO}/%E0%A4%A/acme/web`],
    ["does not parse", "/acme/web"],
    ["is empty", ""],
  ])("is none for an address that %s", (_, address) => {
    expect(forgejoBase(address, ["acme", "web"])).toBeNull()
  })
})

describe("forgejoAddress", () => {
  const issue = (number: number, own: boolean) => ({ repo: "acme/web", issue: { number, own } })
  const page = { repo: "acme/web", issue: null }

  it.each([
    ["an issue", "/acme/web/issues/9", issue(9, true)],
    ["a pull request", "/acme/web/pulls/9", issue(9, true)],
    ["an issue, with a slash after it", "/acme/web/issues/9/", issue(9, true)],
    ["an issue's comment", "/acme/web/issues/9#issuecomment-2", issue(9, true)],
    [
      "an issue, whose query holds another's path",
      "/acme/web/issues/9?next=/issues/8",
      issue(9, true),
    ],
    [
      "an issue, whose fragment holds another's path",
      "/acme/web/issues/9#/pulls/8/files",
      issue(9, true),
    ],
    ["an issue, by a number with a plus", "/acme/web/issues/+9", issue(9, true)],
    ["an issue, by an escaped number", "/acme/web/issues/%39", issue(9, true)],
    ["an issue, in another case", "/Acme/WEB/issues/9", issue(9, true)],
    ["a pull request's files", "/acme/web/pulls/9/files", issue(9, false)],
    ["a pull request's commits", "/acme/web/pulls/9/commits", issue(9, false)],
    ["a pull request's diff", "/acme/web/pulls/9.diff", issue(9, false)],
    ["a pull request's patch", "/acme/web/pulls/9.patch", issue(9, false)],
    ["the repository", "/acme/web", page],
    ["its issue list", "/acme/web/issues?state=closed", page],
    ["a new issue", "/acme/web/issues/new", page],
    ["a commit, whose query holds an issue's path", "/acme/web/commit/a1?to=/issues/8", page],
    ["a commit, whose fragment holds an issue's path", "/acme/web/commit/a1#/pulls/8", page],
    ["a workflow run", "/acme/web/actions/runs/9", page],
    ["a milestone", "/acme/web/milestone/3", page],
    ["a file named like an issue", "/acme/web/src/branch/main/issues/9", page],
  ])("reads %s by its path alone", (_, path, opened) => {
    expect(forgejoAddress(new URL(`${FORGEJO}${path}`), { origin: FORGEJO, path: [] })).toEqual(
      opened,
    )
  })

  describe("on a Forgejo under a path that names a repository and its issue", () => {
    // Forgejo is served under /acme/web/issues/42, so every address of acme/web's starts with
    // what #42's address is on a Forgejo served at the root.
    const base = { origin: FORGEJO, path: ["acme", "web", "issues", "42"] }
    const read = (path: string) => forgejoAddress(new URL(`${FORGEJO}${path}`), base)

    it("reads an issue's page past Forgejo's own path", () => {
      expect(read("/acme/web/issues/42/acme/web/issues/9")).toEqual(issue(9, true))
      expect(read("/acme/web/issues/42/acme/web/pulls/9/files")).toEqual(issue(9, false))
      expect(read("/acme/web/issues/42/acme/web")).toEqual(page)
    })

    it.each([
      ["Forgejo's own page", "/acme/web/issues/42"],
      ["a path outside Forgejo's", "/acme/web/issues/9"],
    ])("reads nothing of %s", (_, path) => {
      expect(read(path)).toBeNull()
    })
  })

  describe("on a Forgejo under another path", () => {
    const base = { origin: "https://example.com", path: ["forgejo"] }
    const read = (url: string) => forgejoAddress(new URL(url), base)

    it("reads the repository and page of an address under the Forgejo's path", () => {
      expect(read("https://example.com/forgejo/Acme/API/pulls/3/files?to=/issues/9")).toEqual({
        repo: "acme/api",
        issue: { number: 3, own: false },
      })
      expect(read("https://example.com/forgejo/acme/api/wiki")).toEqual({
        repo: "acme/api",
        issue: null,
      })
    })

    it.each([
      ["another host", "https://forgejo.example/forgejo/acme/api/issues/9"],
      ["a path outside the Forgejo's", "https://example.com/acme/api/issues/9"],
      [
        "a path outside it, whose query holds the Forgejo's",
        "https://example.com/acme/api?to=/forgejo/acme/api",
      ],
      ["no repository", "https://example.com/forgejo/acme"],
    ])("reads nothing of an address on %s", (_, url) => {
      expect(read(url)).toBeNull()
    })

    it("reads a path on the Forgejo's host that does not decode as a page of no repository it can tell", () => {
      expect(read("https://example.com/forgejo/acme/%E0%A4%A")).toEqual({
        repo: null,
        issue: null,
      })
    })
  })
})
