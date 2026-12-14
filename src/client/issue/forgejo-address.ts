// The one reading of a Forgejo address: every decision whether to link one (`forgejoUrl`), and
// every repository or number taken out of one, goes through it. It reads the address's path alone,
// never its query or fragment, which may hold any path.

/**
 * Forgejo's own address, which the address of each of its pages starts with: its origin, and the
 * path it is served under, segment by segment, decoded and lowercased (`forgejoBase`).
 */
export type ForgejoBase = { readonly origin: string; readonly path: ReadonlyArray<string> }

/**
 * The page of an issue or pull request that a Forgejo address opens, by its number: its own
 * (`/issues/12`, `/pulls/12`), or one under it (`/pulls/12/files`, `/pulls/12.diff`), which `own`
 * tells apart.
 */
export type IssuePage = { readonly number: number; readonly own: boolean }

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
 * The Forgejo that `address`, the address of a page of the repository `fullName` (its
 * `owner/name`), is on: its origin, and the path before the first place its path names that
 * repository, whatever the case or percent-encoding. Null for an address that does not parse,
 * whose path does not decode, or that does not name the repository.
 */
export const forgejoBase = (address: string, fullName: string): ForgejoBase | null => {
  const slash = fullName.indexOf("/")
  if (slash === -1 || !URL.canParse(address)) return null
  const url = new URL(address)
  const path = pathSegments(url)
  if (path === null) return null
  const owner = fullName.slice(0, slash).toLowerCase()
  const name = fullName.slice(slash + 1).toLowerCase()
  const at = path.findIndex((segment, index) => segment === owner && path[index + 1] === name)
  return at === -1 ? null : { origin: url.origin, path: path.slice(0, at) }
}

// Forgejo reads the number with Go's `strconv.ParseInt`, which takes a `+`, and serves a pull
// request's diff and patch at `/pulls/12.diff` and `/pulls/12.patch`.
const ISSUE_INDEX = /^\+?(\d+)(\.(?:diff|patch))?$/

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

/**
 * What `address`, the address Forgejo gave of a page of the repository `fullName`, opens there
 * (`forgejoBase`, `forgejoAddress`); null when its path does not name that repository.
 */
export const repoAddress = (address: string, fullName: string): ForgejoAddress | null => {
  const base = forgejoBase(address, fullName)
  return base === null ? null : forgejoAddress(new URL(address), base)
}

/**
 * The number of the issue or pull request whose page, or a page under it, `address`, the address
 * Forgejo gave of a page of the repository `fullName`, opens (`repoAddress`); null for another
 * page. A link to any of them is decided by the number (`forgejoUrl`): by the repository's name,
 * each opens that issue's or pull request's pages of whichever repository has the name.
 */
export const issueNumberIn = (address: string, fullName: string) =>
  repoAddress(address, fullName)?.issue?.number ?? null
