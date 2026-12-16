import type { BoardColumn, ColumnLabel } from "../../shared/api.ts"
import { type IssueStatus, statusColumn } from "../../shared/move-writes.ts"

/**
 * What the page knows of the organization's labels, by Forgejo id, dated on the clock that dates
 * reads: the one model every check of a column, a move's target, and a removal by name takes.
 *
 * - A board's or plan's read lays its columns out from every status label of the organization
 *   (`boardLayout`, hidden ones included), so its layout is complete (`LayoutSeen`): each label it
 *   lists is a column under that name then, and each organization label it leaves out is none then,
 *   as once renamed out of the status scope, archived, or deleted.
 * - A status a read or answer had an issue at (`OrgReads.states`) shows only that issue's column
 *   labels: each was a column label under that name then, whatever it was otherwise.
 * - A label a layout listed is the organization's for good, whatever later reads show: Forgejo
 *   keeps a label's owner and id, and renames it in place.
 *
 * At a moment, the newest fact of a label at or before it decides its name and whether it is a
 * column; a later read overrides an earlier one, a layout's absence among them. The newest facts
 * (no moment) answer a write not sent yet or on its way, which comes after every read the views
 * have; a lost write takes each moment since it was sent.
 */

/** A board's or plan's layout: each status column's label id and name (its key), as read at `at`. */
export type LayoutSeen = { readonly at: number; readonly columns: ReadonlyMap<number, string> }

/**
 * The layouts the session's board and plan reads had, by when each was sent, the oldest first. Of
 * each run of equal layouts in that order only the first and last stay, which tell every moment
 * between alike.
 */
export type LayoutsSeen = ReadonlyArray<LayoutSeen>

/** The layout of `columns`, a board's `allColumns` or a plan's `columns`, read at `at`. */
export const layoutOf = (columns: ReadonlyArray<BoardColumn>, at: number): LayoutSeen => ({
  at,
  columns: new Map(
    columns.flatMap((column) =>
      column._tag === "Status" ? [[column.label.id, column.key] as const] : [],
    ),
  ),
})

const sameLayout = (one: LayoutSeen, other: LayoutSeen | undefined) =>
  other !== undefined &&
  one.columns.size === other.columns.size &&
  [...one.columns].every(([id, name]) => other.columns.get(id) === name)

/** `layouts` with `seen` among them: the same array when it adds nothing. */
export const withLayoutSeen = (layouts: LayoutsSeen, seen: LayoutSeen): LayoutsSeen => {
  if (layouts.some((each) => each.at === seen.at && sameLayout(each, seen))) return layouts
  const at = layouts.findIndex((each) => each.at > seen.at)
  const all = at === -1 ? [...layouts, seen] : layouts.toSpliced(at, 0, seen)
  return all.filter(
    (each, index) => !(sameLayout(each, all[index - 1]) && sameLayout(each, all[index + 1])),
  )
}

/** One fact of a label at `at`: its name as a status column's label, or none (`null`). */
type LabelFact = { readonly at: number; readonly name: string | null }

export type LabelFacts = {
  /** Each label's facts by its id, the newest first. */
  readonly byId: ReadonlyMap<number, ReadonlyArray<LabelFact>>
  /** The organization's labels: each a layout listed this session. */
  readonly org: ReadonlySet<number>
  /** The newest layout. */
  readonly layout: LayoutSeen | undefined
  /** When a status last had a column label of each name. */
  readonly keyed: ReadonlyMap<string, number>
}

/**
 * The facts of `layouts` and of `statuses`, each status a read or answer had an issue at, with when
 * that read was sent or answer came (`OrgReads.states`).
 */
export const labelFactsOf = (
  layouts: LayoutsSeen,
  statuses: Iterable<{ readonly columnLabels: ReadonlyArray<ColumnLabel>; readonly at: number }>,
): LabelFacts => {
  const org = new Set(layouts.flatMap(({ columns }) => [...columns.keys()]))
  const byId = new Map<number, Array<LabelFact>>([...org].map((id) => [id, []]))
  for (const { at, columns } of layouts) {
    for (const id of org) byId.get(id)?.push({ at, name: columns.get(id) ?? null })
  }
  const keyed = new Map<string, number>()
  for (const { columnLabels, at } of statuses) {
    for (const { id, name } of columnLabels) {
      const each = byId.get(id) ?? []
      each.push({ at, name })
      byId.set(id, each)
      keyed.set(name, Math.max(keyed.get(name) ?? Number.NEGATIVE_INFINITY, at))
    }
  }
  // Of two facts at one moment, a column's name comes first: one read lists no label both ways.
  for (const each of byId.values()) {
    each.sort(
      (one, other) => other.at - one.at || Number(one.name === null) - Number(other.name === null),
    )
  }
  return { byId, org, layout: layouts.at(-1), keyed }
}

/** The newest fact of the label `id` at or before `until`, or of all when undefined. */
const factAt = (facts: LabelFacts, id: number, until: number | undefined) =>
  facts.byId.get(id)?.find(({ at }) => until === undefined || at <= until)

/** Whether the label `id` is the organization's: a layout listed it this session. */
export const isOrgLabel = (facts: LabelFacts, id: number) => facts.org.has(id)

/**
 * The organization's label that had `name` as the page knew the labels at `until`, or as it knows
 * them now when undefined: of those whose newest fact by then names it, the one named so last.
 */
const holderAt = (facts: LabelFacts, name: string, until: number | undefined) => {
  let holder: { readonly id: number; readonly at: number } | undefined
  for (const id of facts.org) {
    const then = factAt(facts, id, until)
    if (then?.name !== name) continue
    if (holder === undefined || then.at > holder.at) holder = { id, at: then.at }
  }
  return holder?.id
}

/**
 * Whether `name` keys a status column now: as the newest layout has it, unless a status since had
 * a column label of the name. Unknown with neither.
 */
const keysColumn = (facts: LabelFacts, name: string) => {
  const { layout } = facts
  const keyed = facts.keyed.get(name)
  if (keyed !== undefined && (layout === undefined || keyed > layout.at)) return true
  return layout === undefined ? undefined : [...layout.columns.values()].includes(name)
}

/**
 * `label` as it is now, by its newest fact: under its newest name while it is a column label, none
 * once it is not, and as it is when the page knows nothing of it. An organization's label is one
 * while its newest fact names it; a repository's, which a layout never lists, while its name keys
 * a column (`boardLayout`'s `isColumnLabel`).
 */
const labelNow = (facts: LabelFacts, label: ColumnLabel): ColumnLabel | undefined => {
  const name = factAt(facts, label.id, undefined)?.name
  if (name === undefined) return label
  if (name === null) return undefined
  if (!isOrgLabel(facts, label.id) && keysColumn(facts, name) === false) return undefined
  return name === label.name ? label : { ...label, name }
}

/**
 * `status` with each label as it is now (`labelNow`), so in the column the worker reads it in now
 * (`statusColumn`), as a move's check of its column, or its writes, find it.
 */
export const namedNow = (status: IssueStatus, facts: LabelFacts): IssueStatus => {
  const columnLabels = status.columnLabels.flatMap((label) => labelNow(facts, label) ?? [])
  return columnLabels.length === status.columnLabels.length &&
    columnLabels.every((label, at) => label === status.columnLabels[at])
    ? status
    : { state: status.state, columnLabels }
}

/**
 * The column the worker finds `card`'s issue in now: the one its read had, unless the newest facts
 * change its labels (`namedNow`), and then the one they put it in (`statusColumn`).
 */
export const columnNow = (card: IssueStatus & { readonly column: string }, facts: LabelFacts) => {
  const now = namedNow(card, facts)
  return now === card ? card.column : statusColumn(now)
}

/** The names of the label `id` the page has seen since `sentAt`, or all when undefined. */
const namedSince = (facts: LabelFacts, id: number, sentAt: number | undefined) =>
  (facts.byId.get(id) ?? []).flatMap(({ at, name }) =>
    name !== null && (sentAt === undefined || at > sentAt) ? [name] : [],
  )

/** The newest name of the label `id` as a column's, whether or not it is one now. */
export const newestName = (facts: LabelFacts, id: number) => namedSince(facts, id, undefined)[0]

/**
 * `label` under each name the page has seen it at as a column's since `sentAt`, its newest such
 * first, and under its own, which a request sent before a rename may still have taken it by.
 */
export const namesSince = (
  label: ColumnLabel,
  facts: LabelFacts,
  sentAt: number | undefined,
): ReadonlyArray<ColumnLabel> => {
  const newest = newestName(facts, label.id)
  const all = [...(newest === undefined ? [] : [newest]), ...namedSince(facts, label.id, sentAt)]
  return [...new Set([...all, label.name])].map((name) => ({ ...label, name }))
}

/**
 * The organization's labels `name` may stand for to the server, which takes a status column's key
 * when the worker reads the board's layout (`moveCard`, `createCard`), and an organization label's
 * removal by the name the worker read it under, when Forgejo comes to it (`labelIdentifier`):
 * names change hands as labels are renamed in place, keeping their ids. A write not sent yet or on
 * its way (`sentAt` undefined) comes after every read the views have, so it takes the label that
 * has the name now (`holderAt`), none when the newest facts give it to none; one sent at `sentAt`
 * whose answer was lost may come at any moment since, so it takes that one, the one that had it
 * then, and each one a read or answer since had under it.
 */
export const labelsNamed = (
  name: string,
  facts: LabelFacts,
  sentAt?: number,
): ReadonlyArray<ColumnLabel> => {
  const ids = [holderAt(facts, name, undefined)]
  if (sentAt !== undefined) {
    ids.push(holderAt(facts, name, sentAt))
    for (const id of facts.org) {
      if (namedSince(facts, id, sentAt).includes(name)) ids.push(id)
    }
  }
  return [...new Set(ids)].flatMap((id) =>
    id === undefined ? [] : [{ id, name, exclusive: true }],
  )
}
