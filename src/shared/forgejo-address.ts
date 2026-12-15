// The one reading of a Forgejo address: every repository or number taken out of one goes through
// it, on the server and the client. It reads the address's path alone, never its query or
// fragment, which may hold any path.

import type { IssuePage } from "./api.ts"

/**
 * Forgejo's own address, which the address of each of its pages starts with: its origin, and the
 * path it is served under, segment by segment, decoded and lowercased (`forgejoBase`).
 */
export type ForgejoBase = { readonly origin: string; readonly path: ReadonlyArray<string> }

/** What a Forgejo address opens, by its path after Forgejo's own (`forgejoAddress`). */
export type ForgejoAddress = {
  /** The repository's `owner/name`, decoded and lowercased; null for a path that does not decode. */
  readonly repo: string | null
  /** The page of an issue or pull request it opens; null for another page of the repository. */
  readonly issue: IssuePage | null
}

/** A URL's path, segment by segment, decoded and lowercased; null for a malformed escape. */
const pathSegments = (url: URL): ReadonlyArray<string> | null => {
  try {
    return url.pathname
      .split("/")
      .filter((segment) => segment !== "")
      .map((segment) => decodeURIComponent(segment).toLowerCase())
  } catch {
    return null
  }
}

/**
 * Forgejo's own address, from `address`, the address Forgejo gave of a page whose path past
 * Forgejo's own is `page`: Forgejo builds each address as its own followed by the page's path, a
 * repository's by its owner and name, and an issue's by those, `issues` or `pulls`, and its number.
 * So its own is what comes before that path, whatever the path Forgejo is served under names.
 * Null for an address that does not parse, whose path does not decode, or that does not end in
 * `page`, whatever the case or percent-encoding.
 */
export const forgejoBase = (address: string, page: ReadonlyArray<string>): ForgejoBase | null => {
  if (!URL.canParse(address)) return null
  const url = new URL(address)
  const path = pathSegments(url)
  if (path === null) return null
  const at = path.length - page.length
  if (at < 0 || page.some((segment, index) => path[at + index] !== segment.toLowerCase())) {
    return null
  }
  return { origin: url.origin, path: path.slice(0, at) }
}

// Forgejo reads the number with Go's `strconv.ParseInt`, which takes a `+`, and serves a pull
// request's diff and patch at `/pulls/12.diff` and `/pulls/12.patch`.
const ISSUE_INDEX = /^\+?(\d+)(\.(?:diff|patch))?$/

/**
 * Forgejo's own address, from `address`, the address Forgejo gave of the own page of the issue or
 * pull request (`page`) `number` of the repository `owner/name` (`forgejoBase`), its number read as
 * `forgejoAddress` reads one, as `+10` or `010` for 10. Null for an address of another page.
 */
export const issuePageBase = (
  address: string,
  owner: string,
  name: string,
  page: "issues" | "pulls",
  number: number,
): ForgejoBase | null => {
  const index = URL.canParse(address) ? pathSegments(new URL(address))?.at(-1) : undefined
  const read = index === undefined ? null : ISSUE_INDEX.exec(index)
  if (read?.[1] === undefined || read[2] !== undefined || Number(read[1]) !== number) return null
  return forgejoBase(address, [owner, name, page, read[0]])
}

/**
 * What `url` opens on the Forgejo `base`, by its path after `base`'s: a repository's `owner/name`,
 * then its page. Null for an address on another host, outside `base`'s path, or of no repository.
 * A path on that host that does not decode opens a page of a repository it cannot tell.
 */
export const forgejoAddress = (url: URL, base: ForgejoBase): ForgejoAddress | null => {
  if (url.origin !== base.origin) return null
  const path = pathSegments(url)
  if (path === null) return { repo: null, issue: null }
  if (!base.path.every((segment, index) => path[index] === segment)) return null
  const [owner, name, page, index = "", ...under] = path.slice(base.path.length)
  if (owner === undefined || name === undefined) return null
  const number = ISSUE_INDEX.exec(index)
  const issue =
    (page === "issues" || page === "pulls") && number?.[1] !== undefined
      ? { number: Number(number[1]), own: number[2] === undefined && under.length === 0 }
      : null
  return { repo: `${owner}/${name}`, issue }
}
