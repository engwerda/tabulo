import {
  compareEpicTitles,
  type Epic,
  type EpicIssue,
  type EpicLink,
  type Epics,
} from "../../shared/api.ts"
import { everyBoardQueryKey, withCardParams } from "../board/board-view.ts"
import { type PanelIssue, panelIssue } from "../issue/panel-issue.ts"
import type { MissNotice } from "../issue/preview.ts"
import { indexedRepoIds } from "../issue/repo-ids.ts"
import { boardViewHref } from "../scope/views.ts"

/**
 * The Epics page's read (`GET /api/epics`), under the organization's board key so the writes' sync
 * stops it when a write starts and reads it again once the last one ends, as it does the boards
 * and plans. Its four parts keep it out of `everyBoardOnly`.
 */
export const epicsQueryKey = (org: string) =>
  [...everyBoardQueryKey(org), "epics", "shown"] as const

/** The open epics an epic picker offers (`GET /api/epics/open`), read again as the page's is. */
export const openEpicsQueryKey = (org: string) =>
  [...everyBoardQueryKey(org), "epics", "open"] as const

/** A repository of the page's organization by its bare name, as the epic and the board name it. */
export const shortRepo = (org: string, repo: string) =>
  repo.toLowerCase().startsWith(`${org.toLowerCase()}/`) ? repo.slice(org.length + 1) : repo

/** A board as far as a link needs it: its id and the repositories it shows. */
export type LinkedBoard = { readonly id: string; readonly repos: ReadonlyArray<string> }

/** A cached read of a board, from the board or from its plan, and when it was read. */
export type BoardRead = {
  readonly data: LinkedBoard | undefined
  readonly dataUpdatedAt: number
}

/** The board as its newest read has it, as a later read may show other repositories. */
export const newestBoard = (reads: ReadonlyArray<BoardRead>): LinkedBoard | undefined =>
  reads.reduce<BoardRead | undefined>(
    (newest, read) =>
      read.data !== undefined && (newest === undefined || read.dataUpdatedAt > newest.dataUpdatedAt)
        ? read
        : newest,
    undefined,
  )?.data

/**
 * The address that opens an open issue of the organization in `board`'s side panel, on that
 * repository's issue (`withCardParams`), when that board shows the issue's repository. A closed
 * issue may have left the Done column, so it has none. Without one the item links to Forgejo.
 */
export const boardCardHref = (
  org: string,
  board: LinkedBoard | undefined,
  issue: {
    readonly repo: string
    readonly repoId: number
    readonly number: number
    readonly state: "open" | "closed"
  },
): string | null => {
  const repo = shortRepo(org, issue.repo)
  if (issue.state !== "open" || repo.includes("/")) return null
  if (!board?.repos.some((shown) => shown.toLowerCase() === repo.toLowerCase())) return null
  return boardViewHref("board", org, board.id, withCardParams(undefined, { ...issue, repo }))
}

export const completion = ({ total, done }: Pick<Epic["progress"], "total" | "done">) =>
  total === 0 ? 0 : Math.round((done / total) * 100)

/** An issue of an epic that the user reads. */
export type ReadEpicIssue = Extract<EpicIssue, { readonly _tag: "Issue" }>

/** The issue that describes an epic, as the user reads it. */
export type ReadEpicLink = Extract<EpicLink, { readonly _tag: "Issue" }>

export type EpicSort = "updated" | "progress" | "issues"

export const readEpicFilters = (params: URLSearchParams) => {
  const state = params.get("state")
  const sort = params.get("sort")
  return {
    text: params.get("q") ?? "",
    state: state === "open" || state === "closed" ? state : "",
    sort: (sort === "progress" || sort === "issues" ? sort : "updated") satisfies EpicSort,
  } as const
}

/** The section of the page an epic is, by its id. */
export const epicSection = (epic: Pick<Epic, "id">) => `epic:${epic.id}`

/** The epics whose issues show, by id, kept in the address so Back brings them back. */
export const readOpenEpics = (params: URLSearchParams): ReadonlySet<string> =>
  new Set((params.get("open") ?? "").split(",").filter((id) => id !== ""))

export const withEpicOpen = (params: URLSearchParams, id: number, open: boolean) => {
  const ids = new Set(readOpenEpics(params))
  if (open) ids.add(String(id))
  else ids.delete(String(id))
  const next = new URLSearchParams(params)
  if (ids.size === 0) next.delete("open")
  else next.set("open", [...ids].join(","))
  return next
}

const share = ({ total, done }: Epic["progress"]) => (total === 0 ? 0 : done / total)

/**
 * The epics the filters show, in the order the sort gives, the epic changed last first among
 * equals. Search matches the title, and the reference of the issue that describes an epic, without
 * regard to case.
 */
export const visibleEpics = (epics: ReadonlyArray<Epic>, params: URLSearchParams) => {
  const filters = readEpicFilters(params)
  const text = filters.text.trim().toLowerCase()
  const matches = (epic: Epic) =>
    text === "" ||
    epic.title.toLowerCase().includes(text) ||
    (epic.issue?._tag === "Issue" && epic.issue.key.includes(text))
  return epics
    .filter((epic) => (filters.state === "" || epic.state === filters.state) && matches(epic))
    .toSorted((a, b) => {
      const difference =
        filters.sort === "progress"
          ? share(b.progress) - share(a.progress)
          : filters.sort === "issues"
            ? b.progress.total - a.progress.total
            : 0
      return difference || b.updatedAt.localeCompare(a.updatedAt) || b.id - a.id
    })
}

/**
 * What the summary says of `epics`: their issues, how many are done, and the open epics at risk,
 * those with issues of which none is done.
 */
export const epicSummary = (epics: ReadonlyArray<Epic>) => {
  const total = epics.reduce((sum, epic) => sum + epic.progress.total, 0)
  const done = epics.reduce((sum, epic) => sum + epic.progress.done, 0)
  return {
    total,
    done,
    percent: completion({ total, done }),
    atRisk: epics.filter(isAtRisk).length,
  }
}

/** An open epic with issues of which none is done. */
export const isAtRisk = (epic: Epic) =>
  epic.state === "open" && epic.progress.total > 0 && epic.progress.done === 0

/**
 * What Tabulo did not read, as sentences; empty when it read every issue. The answer counts
 * issues past its limits and those whose read failed alike, so it names neither cause.
 */
export const incompleteNotice = ({ children }: Epics["incomplete"]) =>
  children === 0
    ? ""
    : `Tabulo could not read ${
        children === 1 ? "1 issue; it shows" : `${children} issues; they show`
      } as unavailable. Refresh to try again.`

/** Which closed epics the page lists, as a sentence, by the Done window's length `data` names. */
const listedEpics = ({ closedDays: days }: Epics) =>
  `The page lists open epics and those closed in the last ${days === 1 ? "day" : `${days} days`}.`

/** The epic an issue is in, and that epic as the page lists it, when it lists it. */
export type PreviewEpic = {
  readonly id: number
  readonly title: string
  readonly listed: Epic | undefined
}

/**
 * What the Epics page's preview shows: an issue, the epic it is in and its estimate, by its own
 * plan, and the epic it describes.
 */
export type EpicPreview = {
  readonly issue: PanelIssue
  /** The issue as the epics read it. */
  readonly read: ReadEpicIssue | ReadEpicLink
  /** The epic it is in, null for none. */
  readonly epic: PreviewEpic | null
  /** Its estimate, null for none. */
  readonly points: number | null
  /** The epic it describes, if any. */
  readonly describes: Epic | undefined
}

const named = (ref: string) => (issue: { readonly key: string }) => issue.key === ref.toLowerCase()

/**
 * The first epic that holds the issue `ref`, of the repository `repoId` when given, and the first
 * epic that issue describes. With `repoId`, when the answer has neither under `ref`'s name, they are
 * of that repository's issue of `ref`'s number under any name, as after its repository was renamed.
 */
const epicRelations = (data: Epics, ref: string, repoId: number | undefined) => {
  const byName = relationsOf(
    data,
    (issue) => named(ref)(issue) && (repoId === undefined || issue.repoId === repoId),
  )
  if (byName.member !== undefined || byName.link !== undefined || repoId === undefined) {
    return byName
  }
  const number = Number(ref.slice(ref.lastIndexOf("#") + 1))
  return relationsOf(data, (issue) => issue.repoId === repoId && issue.number === number)
}

/** The first epic that holds an issue `isRef` takes, and the first epic that issue describes. */
const relationsOf = (data: Epics, isRef: (issue: ReadEpicIssue | ReadEpicLink) => boolean) => {
  let member: { readonly read: ReadEpicIssue; readonly epic: Epic } | undefined
  let link: { readonly read: ReadEpicLink; readonly describes: Epic } | undefined
  for (const candidate of data.epics) {
    const found = candidate.issues.find(
      (issue): issue is ReadEpicIssue => issue._tag === "Issue" && isRef(issue),
    )
    if (found !== undefined) member ??= { read: found, epic: candidate }
    if (candidate.issue?._tag === "Issue" && isRef(candidate.issue)) {
      link ??= { read: candidate.issue, describes: candidate }
    }
  }
  return { member, link }
}

/**
 * The ids of the repositories whose issues every epic of the answer lists or is described by under
 * `repo`, an `owner/name`, whatever the case (`indexedRepoIds`).
 */
export const epicRepoIds = indexedRepoIds((data: Epics) =>
  data.epics.flatMap((epic) =>
    [...epic.issues, ...(epic.issue === null ? [] : [epic.issue])].flatMap((issue) =>
      issue._tag === "Issue" ? [issue] : [],
    ),
  ),
)

/**
 * The preview of `ref`, an issue's `owner/repo#number`, among every epic of the answer, whatever
 * the filters show, matching without regard to case: an issue of an epic, or the issue that
 * describes one, whose own plan the answer carries, so the preview names its epic and estimate
 * even when the page does not list that epic. An issue shows under its repository's current name
 * only. A preview a row opened is of that row's repository, `repoId`: a read after another
 * repository took the name lists another issue under `ref`.
 */
export const findEpicPreview = (
  data: Epics,
  ref: string,
  repoId?: number,
): EpicPreview | undefined => {
  const found = epicRelations(data, ref, repoId)
  const first = found.member?.read ?? found.link?.read
  if (first === undefined) return undefined
  // Without the row's repository, the first issue found names it, so the preview never joins one
  // repository's issue to the epic another's issue under the same name describes.
  const { member, link } = repoId === undefined ? epicRelations(data, ref, first.repoId) : found
  const read = member?.read ?? link?.read ?? first
  const ownEpic = member?.epic ?? link?.read.epic ?? null
  return {
    issue: panelIssue(read.repo, read.repoId, read.number, {
      kind: "issue",
      title: read.title,
      url: read.url,
      closed: read.state === "closed",
    }),
    read,
    epic:
      ownEpic === null
        ? null
        : {
            id: ownEpic.id,
            title: ownEpic.title,
            listed: data.epics.find(({ id }) => id === ownEpic.id),
          },
    points: read.points,
    describes: link?.describes,
  }
}

/**
 * The notice that closes a preview of `ref`, which these epics do not list: that the page cannot
 * show it, which epics the page lists, and that it may be an issue Tabulo could not read, or else
 * one an epic holds that is not available to the member, when there are such; null while a
 * repository failed to load, as the next read may list it. The answer cannot say whether the issue
 * is in an epic the page does not list, under its repository's new name, or whether the member can
 * read it, so the notice says none of these. An unread issue is `Unavailable` too, so an
 * incomplete read says only that Tabulo could not read every issue.
 */
export const epicPreviewMiss = (data: Epics, ref: string): MissNotice | null => {
  if (data.failedRepos.length > 0) return null
  const unavailable = data.epics.some(
    (epic) =>
      epic.issue?._tag === "Unavailable" ||
      epic.issues.some((issue) => issue._tag === "Unavailable"),
  )
  const unseen =
    data.incomplete.children > 0
      ? "Tabulo could not read every issue of these epics, so it may be one of them. "
      : unavailable
        ? "Some issues of these epics are not available to you, so it may be one of them. "
        : ""
  return { title: `This page cannot show ${ref}`, detail: `${unseen}${listedEpics(data)}` }
}

/**
 * The epic a preview belongs to when no row opened it, among the epics the page shows: the epic
 * its issue is in, else the one it describes; null when neither shows.
 */
export const epicPreviewHome = (preview: EpicPreview, shown: ReadonlyArray<Epic>) => {
  const home = [preview.epic?.listed, preview.describes].find(
    (epic) => epic !== undefined && shown.some(({ id }) => id === epic.id),
  )
  return home === undefined ? null : epicSection(home)
}

type TitledEpic = { readonly id: number; readonly title: string }

/**
 * The ids of the epics whose title another of them has too, as the server orders titles, case and
 * accents aside (`compareEpicTitles`), which the pages show by id as well.
 */
export const sharedTitles = (epics: ReadonlyArray<TitledEpic>): ReadonlySet<number> =>
  new Set(
    epics.flatMap(({ id, title }) =>
      epics.some((other) => other.id !== id && compareEpicTitles(other.title, title) === 0)
        ? [id]
        : [],
    ),
  )

/**
 * The ids of the epics whose chips a page tells apart by id: among `epics`, those on its cards or
 * rows and the open epics it read for a picker, each counted once, those whose title another has
 * (`sharedTitles`).
 */
export const knownTwins = (epics: Iterable<TitledEpic | null | undefined>): ReadonlySet<number> => {
  const byId = new Map<number, TitledEpic>()
  for (const epic of epics) {
    if (epic != null && !byId.has(epic.id)) byId.set(epic.id, epic)
  }
  return sharedTitles([...byId.values()])
}

/** The open epics a picker read, and when that read's answer came (`dataUpdatedAt`). */
export type PickedEpics = {
  readonly epics: ReadonlyArray<TitledEpic>
  readonly readAt: number
}

/**
 * The ids of the epics whose chips a page tells apart by id (`knownTwins`): among those on its
 * cards or rows, `shown`, and the open epics a picker read, `picked`, while that read's answer came
 * no earlier than the page's own, at `readAt`. An older one may hold a title from before a rename,
 * and neither read names a version to tell which title is newer.
 */
export const chipTwins = (
  shown: ReadonlyArray<TitledEpic | null | undefined>,
  picked: PickedEpics | undefined,
  readAt: number,
): ReadonlySet<number> =>
  knownTwins([...shown, ...(picked !== undefined && picked.readAt >= readAt ? picked.epics : [])])

/** What an epic's chip says on hover and to a screen reader: its title, and a twin's id too. */
export const epicChipText = ({ id, title }: TitledEpic, twin: boolean) => ({
  tooltip: twin ? `Epic: ${title} (#${id})` : `Epic: ${title}`,
  label: twin ? `Epic: ${title}, epic ${id}` : `Epic: ${title}`,
})

/**
 * What an epic picker lists: the open epics whose title has the search, each marked `twin` when
 * another open epic has its title, and the issue's own epic when the open epics leave it out,
 * which the picker shows as its value only. The page knows only that the open epics leave it out,
 * not why, so it says that.
 */
export const epicChoices = (
  listed: ReadonlyArray<TitledEpic>,
  epic: TitledEpic | null,
  search: string,
) => {
  const text = search.trim().toLowerCase()
  const twins = sharedTitles(listed)
  return {
    unlisted:
      epic === null || listed.some(({ id }) => id === epic.id)
        ? null
        : { ...epic, said: "Not among the open epics" },
    shown: listed
      .filter(({ title }) => title.toLowerCase().includes(text))
      .map((each) => ({ ...each, twin: twins.has(each.id) })),
  }
}
