import { describe, expect, it } from "vitest"
import {
  forgejoAddress,
  forgejoBase,
  issueNumberIn,
  repoAddress,
} from "../src/client/issue/forgejo-address.ts"

const FORGEJO = "https://forgejo.example"

describe("forgejoBase", () => {
  it.each([
    ["an issue's address", `${FORGEJO}/acme/web/issues/9`, []],
    ["the repository's address", `${FORGEJO}/acme/web`, []],
    ["an address under a path", "https://example.com/forgejo/acme/web/pulls/3/files", ["forgejo"]],
    [
      "a path that looks like an issue's",
      `${FORGEJO}/issues/41/acme/web/issues/9`,
      ["issues", "41"],
    ],
    ["the name in another case and escaped", `${FORGEJO}/Acme/%77EB/issues/9`, []],
    ["the name in a file's path too", `${FORGEJO}/acme/web/src/branch/main/acme/web`, []],
    [
      "a query and a fragment that name it under a path",
      `${FORGEJO}/acme/web?to=/x/acme/web#/y/acme/web`,
      [],
    ],
  ])("is where %s first names the repository", (_, address, path) => {
    expect(forgejoBase(address, "acme/web")).toEqual({ origin: new URL(address).origin, path })
  })

  it.each([
    ["names another repository", `${FORGEJO}/acme/api/issues/9`],
    ["names the repository only in its query", `${FORGEJO}/explore?to=/acme/web/issues/9`],
    ["names the repository only in its fragment", `${FORGEJO}/explore#/acme/web/issues/9`],
    ["names only its owner", `${FORGEJO}/acme`],
    ["does not decode", `${FORGEJO}/acme/web/%E0%A4%A`],
    ["does not parse", "/acme/web/issues/9"],
    ["is empty", ""],
  ])("is none for an address that %s", (_, address) => {
    expect(forgejoBase(address, "acme/web")).toBeNull()
  })
})

describe("repoAddress", () => {
  const issue = (number: number, own: boolean) => ({ repo: "acme/web", issue: { number, own } })
  const page = { repo: "acme/web", issue: null }

  it.each([
    ["an issue", `${FORGEJO}/acme/web/issues/9`, issue(9, true)],
    ["a pull request", `${FORGEJO}/acme/web/pulls/9`, issue(9, true)],
    ["an issue, with a slash after it", `${FORGEJO}/acme/web/issues/9/`, issue(9, true)],
    ["an issue's comment", `${FORGEJO}/acme/web/issues/9#issuecomment-2`, issue(9, true)],
    [
      "an issue, whose query holds another's path",
      `${FORGEJO}/acme/web/issues/9?next=/issues/8`,
      issue(9, true),
    ],
    [
      "an issue, whose fragment holds another's path",
      `${FORGEJO}/acme/web/issues/9#/pulls/8/files`,
      issue(9, true),
    ],
    ["an issue, by a number with a plus", `${FORGEJO}/acme/web/issues/+9`, issue(9, true)],
    ["an issue, by an escaped number", `${FORGEJO}/acme/web/issues/%39`, issue(9, true)],
    ["a pull request's files", `${FORGEJO}/acme/web/pulls/9/files`, issue(9, false)],
    ["a pull request's commits", `${FORGEJO}/acme/web/pulls/9/commits`, issue(9, false)],
    ["a pull request's diff", `${FORGEJO}/acme/web/pulls/9.diff`, issue(9, false)],
    ["a pull request's patch", `${FORGEJO}/acme/web/pulls/9.patch`, issue(9, false)],
    [
      "a pull request's files under a path",
      "https://example.com/forgejo/acme/web/pulls/9/files",
      issue(9, false),
    ],
    [
      "an issue under a path like an issue's",
      `${FORGEJO}/issues/41/acme/web/issues/9`,
      issue(9, true),
    ],
    ["the repository", `${FORGEJO}/acme/web`, page],
    ["its issue list", `${FORGEJO}/acme/web/issues?state=closed`, page],
    ["a new issue", `${FORGEJO}/acme/web/issues/new`, page],
    [
      "a commit, whose query holds an issue's path",
      `${FORGEJO}/acme/web/commit/a1?to=/issues/8`,
      page,
    ],
    [
      "a commit, whose fragment holds an issue's path",
      `${FORGEJO}/acme/web/commit/a1#/pulls/8`,
      page,
    ],
    ["a workflow run", `${FORGEJO}/acme/web/actions/runs/9`, page],
    ["a milestone", `${FORGEJO}/acme/web/milestone/3`, page],
    ["a file named like an issue", `${FORGEJO}/acme/web/src/branch/main/issues/9`, page],
  ])("reads %s by its path alone", (_, address, opened) => {
    expect(repoAddress(address, "acme/web")).toEqual(opened)
    expect(issueNumberIn(address, "acme/web")).toBe(opened.issue?.number ?? null)
  })

  it("reads nothing of an address that does not name the repository", () => {
    expect(repoAddress(`${FORGEJO}/acme/api/issues/9`, "acme/web")).toBeNull()
    expect(issueNumberIn(`${FORGEJO}/acme/api/issues/9`, "acme/web")).toBeNull()
  })
})

describe("forgejoAddress", () => {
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
    expect(read("https://example.com/forgejo/acme/%E0%A4%A")).toEqual({ repo: null, issue: null })
  })
})
