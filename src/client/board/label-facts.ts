import type { BoardColumn, BoardLabel, CardLabel } from "../../shared/api.ts"
import { columnLabelsOf, type IssueStatus, statusColumn } from "../../shared/move-writes.ts"

/**
 * What the page knows of the organization's labels and its repositories', by Forgejo id, dated on
 * the clock that dates reads: the one model every check of a column, a move's target, a removal
 * by name, and a repository label's shadow takes.
 *
 * - A board's or plan's read lays its columns out from every status label of the organization
 *   (`boardLayout`, hidden ones included), so its layout is complete (`LayoutSeen`): each label it
 *   lists is a column under that name then, each name it does not list keys no column then, and
 *   each organization label it leaves out is none then, as once renamed out of the status scope,
 *   archived, or deleted.
 * - Each card a read or answer had (`OrgReads.states`) has every label of its issue as the worker
 *   read it (`CardLabel`): its name then, whether that name keyed a status column then, and
 *   whether it is the organization's or the issue's repository's, which stays for its id: Forgejo
 *   keeps a label's owner and id, and renames it in place.
 *
 * A label is a column's while its name keys a column, whoever's it is (`boardLayout`'s
 * `isColumnLabel`). At a moment, the newest fact at or before it decides a label's name and
 * whether a name keys a column; a later read overrides an earlier one, a layout's absence among
 * them. The newest facts (no moment) answer a write not sent yet or on its way, which comes after
 * every read the views have; a lost write takes each moment since it was sent.
 */

/** A board's or plan's layout: each status column's label by its id, as read at `at`. */
export type LayoutSeen = { readonly at: number; readonly columns: ReadonlyMap<number, BoardLabel> }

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
      column._tag === "Status" ? [[column.label.id, column.label] as const] : [],
    ),
  ),
})

const sameLayout = (one: LayoutSeen, other: LayoutSeen | undefined) =>
  other !== undefined &&
  one.columns.size === other.columns.size &&
  [...one.columns].every(([id, { name }]) => other.columns.get(id)?.name === name)

/** `layouts` with `seen` among them: the same array when it adds nothing. */
export const withLayoutSeen = (layouts: LayoutsSeen, seen: LayoutSeen): LayoutsSeen => {
  if (layouts.some((each) => each.at === seen.at && sameLayout(each, seen))) return layouts
  const at = layouts.findIndex((each) => each.at > seen.at)
  const all = at === -1 ? [...layouts, seen] : layouts.toSpliced(at, 0, seen)
  return all.filter(
    (each, index) => !(sameLayout(each, all[index - 1]) && sameLayout(each, all[index + 1])),
  )
}

/**
 * One fact of a label at `at`: its name, and whether it was a status column's label then; for an
 * organization label a layout left out, no name (`null`), and none.
 */
type LabelFact = { readonly at: number; readonly name: string | null; readonly column: boolean }

/** One fact of a name at `at`: whether it keyed a status column then. */
type KeyFact = { readonly at: number; readonly keys: boolean }

export type LabelFacts = {
  /** Each label's facts by its id, the newest first. */
  readonly byId: ReadonlyMap<number, ReadonlyArray<LabelFact>>
  /** Each label as the newest layout or card that had it had it: its color and scope. */
  readonly seen: ReadonlyMap<number, CardLabel>
  /** The organization's labels the page knows of. */
  readonly org: ReadonlySet<number>
  /** Each repository label the page knows of: its repository's id by the label's. */
  readonly repoOf: ReadonlyMap<number, number>
  /** Each name's facts from cards, the newest first. */
  readonly keyed: ReadonlyMap<string, ReadonlyArray<KeyFact>>
  /** The layouts, the oldest first. */
  readonly layouts: LayoutsSeen
}

/** A status a read or answer had an issue of the repository `repoId` at, as of `at`. */
export type StatusSeen = IssueStatus & { readonly at: number; readonly repoId: number }

/** How a fact ranks among those of its moment: a column's first, then a named one. */
const rankAtMoment = ({ name, column }: LabelFact) => (column ? 0 : name === null ? 2 : 1)

/**
 * The facts of `layouts` and of `statuses`, each status a read or answer had an issue at, with when
 * that read was sent or answer came (`OrgReads.states`).
 */
export const labelFactsOf = (layouts: LayoutsSeen, statuses: Iterable<StatusSeen>): LabelFacts => {
  const org = new Set(layouts.flatMap(({ columns }) => [...columns.keys()]))
  const repoOf = new Map<number, number>()
  const byId = new Map<number, Array<LabelFact>>()
  const keyed = new Map<string, Array<KeyFact>>()
  const seenAt = new Map<number, { readonly at: number; readonly label: CardLabel }>()
  const learn = (id: number, fact: LabelFact) => {
    const each = byId.get(id)
    if (each === undefined) byId.set(id, [fact])
    else each.push(fact)
  }
  const saw = (label: CardLabel, at: number) => {
    if ((seenAt.get(label.id)?.at ?? Number.NEGATIVE_INFINITY) <= at) {
      seenAt.set(label.id, { at, label })
    }
  }
  for (const { at, columns } of layouts) {
    for (const label of columns.values()) {
      saw({ ...label, exclusive: true, org: true, column: true }, at)
    }
  }
  for (const { labels, at, repoId } of statuses) {
    for (const label of labels) {
      if (label.org) org.add(label.id)
      else repoOf.set(label.id, repoId)
      learn(label.id, { at, name: label.name, column: label.column })
      const named = keyed.get(label.name)
      if (named === undefined) keyed.set(label.name, [{ at, keys: label.column }])
      else named.push({ at, keys: label.column })
      saw(label, at)
    }
  }
  for (const { at, columns } of layouts) {
    for (const id of org) {
      const label = columns.get(id)
      learn(id, { at, name: label?.name ?? null, column: label !== undefined })
    }
  }
  // Of two facts at one moment, a column's comes first: one read keys no name both ways.
  for (const each of byId.values()) {
    each.sort((one, other) => other.at - one.at || rankAtMoment(one) - rankAtMoment(other))
  }
  for (const each of keyed.values()) {
    each.sort((one, other) => other.at - one.at || Number(other.keys) - Number(one.keys))
  }
  const seen = new Map([...seenAt].map(([id, { label }]) => [id, label]))
  return { byId, seen, org, repoOf, keyed, layouts }
}

const atOrBefore =
  (until: number | undefined) =>
  ({ at }: { readonly at: number }) =>
    until === undefined || at <= until

/** The newest fact of the label `id` at or before `until`, or of all when undefined. */
const factAt = (facts: LabelFacts, id: number, until: number | undefined) =>
  facts.byId.get(id)?.find(atOrBefore(until))

/**
 * Whether `name` keyed a status column at `until`, or now when undefined: as the newest layout or
 * card by then has it, a card's of the layout's moment that keys it before the layout. Unknown
 * with neither.
 */
const keysAt = (facts: LabelFacts, name: string, until: number | undefined) => {
  const layout = facts.layouts.findLast(atOrBefore(until))
  const card = facts.keyed.get(name)?.find(atOrBefore(until))
  if (layout === undefined) return card?.keys
  if (card !== undefined && (card.at > layout.at || (card.at === layout.at && card.keys))) {
    return card.keys
  }
  return [...layout.columns.values()].some((label) => label.name === name)
}

/**
 * The organization's label that had `name` as a status column's at `until`, or now when
 * undefined: of those whose newest fact by then names it so, the one named so last, while the
 * name keys a column then.
 */
const holderAt = (facts: LabelFacts, name: string, until: number | undefined) => {
  let holder: { readonly id: number; readonly at: number } | undefined
  for (const id of facts.org) {
    const then = factAt(facts, id, until)
    if (then?.name !== name || !then.column) continue
    if (holder === undefined || then.at > holder.at) holder = { id, at: then.at }
  }
  return keysAt(facts, name, until) === false ? undefined : holder?.id
}

/**
 * `label` as it is now, by its newest fact: under its newest name, a column's while that name keys
 * one now (`keysAt`), and none once a layout left the organization's label out; as it is when the
 * page knows nothing of it.
 */
const labelNow = (facts: LabelFacts, label: CardLabel): CardLabel => {
  const fact = factAt(facts, label.id, undefined)
  if (fact === undefined) return label
  const name = fact.name ?? label.name
  const column = fact.name !== null && (keysAt(facts, fact.name, undefined) ?? fact.column)
  return name === label.name && column === label.column ? label : { ...label, name, column }
}

/**
 * `status` with each label as it is now (`labelNow`), so in the column the worker reads it in now
 * (`statusColumn`), as a move's check of its column, or its writes, find it: a label renamed into
 * the status scope since names a column, and one renamed out of it none.
 */
export const namedNow = (status: IssueStatus, facts: LabelFacts): IssueStatus => {
  const labels = status.labels.map((label) => labelNow(facts, label))
  return labels.every((label, at) => label === status.labels[at])
    ? status
    : { state: status.state, labels }
}

/**
 * The column the worker finds `card`'s issue in now: the one its read had, unless the newest facts
 * change its labels (`namedNow`), and then the one they put it in (`statusColumn`).
 */
export const columnNow = (card: IssueStatus & { readonly column: string }, facts: LabelFacts) => {
  const now = namedNow(card, facts)
  return now === card ? card.column : statusColumn(now)
}

/**
 * The name of an organization column label of `status`, an issue of the repository `repoId`, that
 * a label of that repository has now as the page knows them: the issue's own, or any a card of the
 * repository had. Forgejo removes a label by its name as the repository's, so the worker refuses a
 * move of such an issue to Todo before any write (403, `moveCard`).
 */
export const shadowedNow = (status: IssueStatus, repoId: number, facts: LabelFacts) => {
  const now = namedNow(status, facts)
  const own = new Set(
    [
      ...now.labels.filter((label) => !label.org).map((label) => label.id),
      ...[...facts.repoOf].flatMap(([id, repo]) => (repo === repoId ? [id] : [])),
    ].flatMap((id) => {
      const name =
        factAt(facts, id, undefined)?.name ?? now.labels.find((label) => label.id === id)?.name
      return name == null ? [] : [name]
    }),
  )
  return columnLabelsOf(now).find((label) => label.org && own.has(label.name))?.name
}

/** The names of the label `id` as a column's the page has seen since `sentAt`, or all. */
const namedSince = (facts: LabelFacts, id: number, sentAt: number | undefined) =>
  (facts.byId.get(id) ?? []).flatMap(({ at, name, column }) =>
    name !== null && column && (sentAt === undefined || at > sentAt) ? [name] : [],
  )

/** The newest name of the label `id` as a column's, whether or not it is one now. */
export const newestName = (facts: LabelFacts, id: number) => namedSince(facts, id, undefined)[0]

/**
 * `label` under each name the page has seen it at as a column's since `sentAt`, its newest such
 * first, and under its own, which a request sent before a rename may still have taken it by.
 */
export const namesSince = (
  label: CardLabel,
  facts: LabelFacts,
  sentAt: number | undefined,
): ReadonlyArray<CardLabel> => {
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
 * then, and each one a read or answer since had under it. Each is a column's label, as the worker
 * adds it.
 */
export const labelsNamed = (
  name: string,
  facts: LabelFacts,
  sentAt?: number,
): ReadonlyArray<CardLabel> => {
  const ids = [holderAt(facts, name, undefined)]
  if (sentAt !== undefined) {
    ids.push(holderAt(facts, name, sentAt))
    for (const id of facts.org) {
      if (namedSince(facts, id, sentAt).includes(name)) ids.push(id)
    }
  }
  return [...new Set(ids)].flatMap((id) => {
    const seen = id === undefined ? undefined : facts.seen.get(id)
    return seen === undefined ? [] : [{ ...seen, name, exclusive: true, org: true, column: true }]
  })
}
