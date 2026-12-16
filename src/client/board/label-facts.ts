import type { BoardColumn, CardLabel, ColumnLabel, OptionLabel } from "../../shared/api.ts"
import { type IssueStatus, type LabelsOf, statusColumn } from "../../shared/move-writes.ts"

/**
 * What the page knows of the organization's labels and its repositories', by Forgejo id, and of
 * the names that key a status column, dated on the clock that dates reads: the one model every
 * check of a column, a move's target, a removal by name, and the label a removal's identifier
 * finds (`knownLabels`) takes.
 *
 * - A board's or plan's read lays its columns out from every status label of the organization
 *   (`boardLayout`, hidden ones included), so its layout is complete (`LayoutSeen`): it keys
 *   exactly the names it lists, and gives a fact of each organization label the page knows, a
 *   column's under its name, as exclusive as the worker read it, for each it lists, and none for
 *   each it leaves out, as once renamed out of the status scope, archived, or deleted.
 * - Each card a read or answer had (`OrgReads.states`) has every label of its issue as the worker
 *   read it (`CardLabel`), a fact of each: its name and whether it was exclusive then, whether
 *   that name keyed a status column then, which is a fact of the name whoever's the label is, and
 *   whether it is the organization's or the issue's repository's, which stays for its id: Forgejo
 *   keeps a label's owner and id, and renames it in place.
 *
 * At a moment, each fact comes from the newest source by then that states it: a label's name,
 * and whether it is exclusive (`LabelFacts.seen`), by its id; whether a name keys a status column,
 * by the name (`keyedAt`), and a label is a column's while its name keys one, whoever's it is
 * (`boardLayout`'s `isColumnLabel`). The newest facts (no moment) answer a write not sent yet or
 * on its way, which comes after every read the views have; a lost write takes each moment since
 * it was sent.
 */

/** A board's or plan's layout: each status column's label by its id, as read at `at`. */
export type LayoutSeen = {
  readonly at: number
  readonly columns: ReadonlyMap<number, ColumnLabel>
}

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
  [...one.columns].every(([id, { name, exclusive }]) => {
    const theirs = other.columns.get(id)
    return theirs?.name === name && theirs.exclusive === exclusive
  })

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
type NameFact = { readonly at: number; readonly keys: boolean }

export type LabelFacts = {
  /** Each label's facts by its id, the newest first. */
  readonly byId: ReadonlyMap<number, ReadonlyArray<LabelFact>>
  /** Each name's facts from the cards' labels of it, the newest first. */
  readonly byName: ReadonlyMap<string, ReadonlyArray<NameFact>>
  /** The names each layout keyed, the newest layout first. */
  readonly keyed: ReadonlyArray<{ readonly at: number; readonly names: ReadonlySet<string> }>
  /**
   * Each label as the newest layout or card that had it had it: its name, color, and whether it
   * is exclusive. A layout that leaves an organization label out changes none of it.
   */
  readonly seen: ReadonlyMap<number, CardLabel>
  /** The organization's labels the page knows of. */
  readonly org: ReadonlySet<number>
  /** Each repository label the page knows of: its repository's id by the label's. */
  readonly repoOf: ReadonlyMap<number, number>
  /**
   * The labels the newest read of each repository's options listed, by the repository's id
   * (`OrgReads.options`): neither a column's nor archived, each with its owner.
   */
  readonly options: ReadonlyMap<number, ReadonlyArray<OptionLabel>>
}

/** A status a read or answer had an issue of the repository `repoId` at, as of `at`. */
export type StatusSeen = IssueStatus & { readonly at: number; readonly repoId: number }

/** How a fact ranks among those of its moment: a column's first, then a named one. */
const rankAtMoment = ({ name, column }: LabelFact) => (column ? 0 : name === null ? 2 : 1)

const newestFirst = <F extends { readonly at: number }>(
  facts: Iterable<Array<F>>,
  rank: (fact: F) => number,
) => {
  for (const each of facts) each.sort((one, other) => other.at - one.at || rank(one) - rank(other))
}

/**
 * The facts of `layouts` and of `statuses`, each status a read or answer had an issue at, with when
 * that read was sent or answer came (`OrgReads.states`), and the labels of each repository's
 * `options`.
 */
export const labelFactsOf = (
  layouts: LayoutsSeen,
  statuses: Iterable<StatusSeen>,
  options: ReadonlyMap<number, ReadonlyArray<OptionLabel>> = new Map(),
): LabelFacts => {
  const org = new Set(layouts.flatMap(({ columns }) => [...columns.keys()]))
  const repoOf = new Map<number, number>()
  const byId = new Map<number, Array<LabelFact>>()
  const byName = new Map<string, Array<NameFact>>()
  const seenAt = new Map<number, { readonly at: number; readonly label: CardLabel }>()
  const learn = <K, F>(facts: Map<K, Array<F>>, key: K, fact: F) => {
    const each = facts.get(key)
    if (each === undefined) facts.set(key, [fact])
    else each.push(fact)
  }
  const saw = (label: CardLabel, at: number) => {
    if ((seenAt.get(label.id)?.at ?? Number.NEGATIVE_INFINITY) <= at) {
      seenAt.set(label.id, { at, label })
    }
  }
  for (const { at, columns } of layouts) {
    for (const label of columns.values()) saw({ ...label, org: true, column: true }, at)
  }
  for (const { labels, at, repoId } of statuses) {
    for (const label of labels) {
      if (label.org) org.add(label.id)
      else repoOf.set(label.id, repoId)
      learn(byId, label.id, { at, name: label.name, column: label.column })
      learn(byName, label.name, { at, keys: label.column })
      saw(label, at)
    }
  }
  for (const { at, columns } of layouts) {
    for (const id of org) {
      const label = columns.get(id)
      learn(byId, id, { at, name: label?.name ?? null, column: label !== undefined })
    }
  }
  // Of two facts at one moment, a column's comes first: one read keys no name both ways.
  newestFirst(byId.values(), rankAtMoment)
  newestFirst(byName.values(), ({ keys }) => (keys ? 0 : 1))
  const keyed = layouts
    .map(({ at, columns }) => ({
      at,
      names: new Set([...columns.values()].map(({ name }) => name)),
    }))
    .reverse()
  const seen = new Map([...seenAt].map(([id, { label }]) => [id, label]))
  return { byId, byName, keyed, seen, org, repoOf, options }
}

/**
 * What each `LabelFacts` answered, by the question's key: it never changes, and the views ask the
 * same of many labels and statuses.
 */
const answered = new WeakMap<LabelFacts, Map<string, unknown>>()

/** `answer()` for `facts`, once per `key`. */
const once = <T>(facts: LabelFacts, key: string, answer: () => T): T => {
  let known = answered.get(facts)
  if (known === undefined) {
    known = new Map()
    answered.set(facts, known)
  }
  if (known.has(key)) return known.get(key) as T
  const value = answer()
  known.set(key, value)
  return value
}

const atOrBefore =
  (until: number | undefined) =>
  ({ at }: { readonly at: number }) =>
    until === undefined || at <= until

/** The newest fact of the label `id` at or before `until`, or of all when undefined. */
const factAt = (facts: LabelFacts, id: number, until: number | undefined) =>
  facts.byId.get(id)?.find(atOrBefore(until))

/**
 * The newest fact of `name` at or before `until`, or of all when undefined: of the newest layout,
 * which keys it when it lists it, and of the newest card label of it, whoever's, which keys it as
 * its `column` says; at one moment, a column's first.
 */
const nameFactAt = (facts: LabelFacts, name: string, until: number | undefined) => {
  const card = facts.byName.get(name)?.find(atOrBefore(until))
  const layout = facts.keyed.find(atOrBefore(until))
  const laidOut = layout && { at: layout.at, keys: layout.names.has(name) }
  if (card === undefined || laidOut === undefined) return card ?? laidOut
  if (card.at !== laidOut.at) return card.at > laidOut.at ? card : laidOut
  return { at: card.at, keys: card.keys || laidOut.keys }
}

/**
 * The newest moment at or before `until` at which `name` keyed no status column, by every fact of
 * the name then (`nameFactAt`), if any.
 */
const unkeyedAt = (facts: LabelFacts, name: string, until: number) => {
  const keys = new Map<number, boolean>()
  const learn = (at: number, keyed: boolean) => {
    if (at <= until) keys.set(at, keyed || (keys.get(at) ?? false))
  }
  for (const { at, keys: keyed } of facts.byName.get(name) ?? []) learn(at, keyed)
  for (const { at, names } of facts.keyed) learn(at, names.has(name))
  let newest: number | undefined
  for (const [at, keyed] of keys) if (!keyed && (newest === undefined || at > newest)) newest = at
  return newest
}

/**
 * The organization's labels by each name a fact of theirs gave them as a column's, the only ones
 * that may have held the name (`holdersAt`).
 */
const columnNamedBy = (facts: LabelFacts) =>
  once(facts, "column names", () => {
    const ids = new Map<string, Array<number>>()
    for (const id of facts.org) {
      const names = new Set(
        (facts.byId.get(id) ?? []).flatMap(({ name, column }) =>
          column && name !== null ? [name] : [],
        ),
      )
      for (const name of names) ids.set(name, [...(ids.get(name) ?? []), id])
    }
    return ids
  })

/**
 * The organization's labels that held `name` at `at`, the newest first: each whose newest fact by
 * then names it so, a status column's, since when no fact of the name said it keyed none. A fact
 * that the name keyed one, a repository label's or a card's without that label, leaves it so.
 */
const holdersAt = (facts: LabelFacts, name: string, at: number) => {
  const unkeyed = unkeyedAt(facts, name, at)
  return (columnNamedBy(facts).get(name) ?? [])
    .flatMap((id) => {
      const fact = factAt(facts, id, at)
      return fact?.name === name && fact.column && (unkeyed === undefined || fact.at > unkeyed)
        ? [{ id, at: fact.at }]
        : []
    })
    .sort((one, other) => other.at - one.at)
}

/**
 * The id of an organization's status label that no read the page holds has, which the page takes
 * as a label other than every one it knows: Forgejo answers no negative id.
 */
export const UNREAD_LABEL = -1

/**
 * The organization's label of `name` the page knows not: a status column's, as every label it
 * holds by its name, and exclusive, as `boardLayout` lays a column out of an exclusive label alone.
 */
export const unreadLabel = (name: string): CardLabel => ({
  id: UNREAD_LABEL,
  name,
  color: "",
  exclusive: true,
  org: true,
  column: true,
})

/**
 * Whether `name` keyed a status column at `until`, or now when undefined, and the organization's
 * label that held it then, which a move or new issue into the column adds (`UNREAD_LABEL` when the
 * page knows not which); undefined when it keyed none, or the page knows nothing of it. The newest
 * fact of the name by then decides (`nameFactAt`). When it keys one, so does the label that held
 * the name at that fact (`holdersAt`), the newest such, while that label's newest fact by then
 * still names it so; none once each such label's newer facts name it otherwise, as once renamed.
 * With no such label, as when a fact said the name keyed none since each one's and only a
 * repository's label of the name said it keys one again, it keys one whose holder the page knows
 * not.
 */
const keyedAt = (facts: LabelFacts, name: string, until: number | undefined) =>
  once(facts, `keyed ${until} ${name}`, () => {
    const newest = nameFactAt(facts, name, until)
    if (newest === undefined || !newest.keys) return undefined
    const held = holdersAt(facts, name, newest.at)
    if (held.length === 0) return { holder: UNREAD_LABEL }
    const still = held.find(({ id }) => {
      const then = factAt(facts, id, until)
      return then?.name === name && then.column
    })
    return still && { holder: still.id }
  })

/**
 * `label` as it is now: under its newest name, none once a layout left the organization's label
 * out; a column's while that name keys one (`keyedAt`), else as the label says when the page knows
 * nothing of the name; and as exclusive as the newest layout or card that had it had it.
 */
const labelNow = (facts: LabelFacts, label: CardLabel): CardLabel => {
  const { name, column, exclusive } = once(
    facts,
    `now ${label.id} ${label.column} ${label.exclusive} ${label.name}`,
    () => {
      const fact = factAt(facts, label.id, undefined)
      const name = fact?.name ?? label.name
      const column =
        fact?.name !== null &&
        (nameFactAt(facts, name, undefined) === undefined
          ? label.column
          : keyedAt(facts, name, undefined) !== undefined)
      return { name, column, exclusive: facts.seen.get(label.id)?.exclusive ?? label.exclusive }
    },
  )
  return name === label.name && column === label.column && exclusive === label.exclusive
    ? label
    : { ...label, name, column, exclusive }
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
 * The labels of the repository `repoId` and of the organization as the page knows them now, each
 * under the newest name a layout or card had it under (`LabelFacts.seen`), whether or not it is a
 * column's then, else as `status` or an options read names it: of `status`, an issue of it, each
 * a card or layout had, the repository's of a card of that repository, and each the newest read of
 * a repository's options listed (`LabelFacts.options`), by its owner: the repository's of its
 * own, the organization's of any; those a removal's check takes (`removedInstead`).
 */
export const knownLabels = (status: IssueStatus, repoId: number, facts: LabelFacts): LabelsOf => {
  const listed = [
    ...status.labels,
    ...[...facts.options].flatMap(([repo, labels]) =>
      labels.filter((label) => label.org || repo === repoId),
    ),
  ]
  const listedName = new Map<number, string>()
  for (const label of listed) if (!listedName.has(label.id)) listedName.set(label.id, label.name)
  const named = (ids: Iterable<number>) =>
    [...new Set(ids)].flatMap((id) => {
      const name = facts.seen.get(id)?.name ?? listedName.get(id)
      return name === undefined ? [] : [{ id, name }]
    })
  const of = (org: boolean) => listed.filter((label) => label.org === org).map((label) => label.id)
  return {
    repo: named([
      ...of(false),
      ...[...facts.repoOf].flatMap(([id, repo]) => (repo === repoId ? [id] : [])),
    ]),
    org: named([...of(true), ...facts.org]),
  }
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

/** The organization's labels by each name they had as a column's since `sentAt` (`namedSince`). */
const orgNamedSince = (facts: LabelFacts, sentAt: number) =>
  once(facts, `since ${sentAt}`, () => {
    const ids = new Map<string, Array<number>>()
    for (const id of facts.org) {
      for (const name of new Set(namedSince(facts, id, sentAt))) {
        ids.set(name, [...(ids.get(name) ?? []), id])
      }
    }
    return ids
  })

/**
 * The organization's labels `name` may stand for to the server, which takes a status column's key
 * when the worker reads the board's layout (`moveCard`, `createCard`), and an organization label's
 * removal by the name the worker read it under, when Forgejo comes to it (`labelIdentifier`):
 * names change hands as labels are renamed in place, keeping their ids. A write not sent yet or on
 * its way (`sentAt` undefined) comes after every read the views have, so it takes the label that
 * holds the name now (`keyedAt`), one the page knows not (`unreadLabel`) when the name keys a
 * column whose holder it cannot tell, and none when the newest facts key none; one sent at
 * `sentAt` whose answer was lost may come at any moment since, so it takes that one, the one that
 * held it then, and each one a read or answer since had under it. Each is a column's label, as
 * the worker adds it, as exclusive as the newest layout or card that had it had it.
 */
export const labelsNamed = (
  name: string,
  facts: LabelFacts,
  sentAt?: number,
): ReadonlyArray<CardLabel> => {
  const ids = [keyedAt(facts, name, undefined)?.holder]
  if (sentAt !== undefined) {
    ids.push(keyedAt(facts, name, sentAt)?.holder)
    ids.push(...(orgNamedSince(facts, sentAt).get(name) ?? []))
  }
  return [...new Set(ids)].flatMap((id) => {
    if (id === UNREAD_LABEL) return [unreadLabel(name)]
    const seen = id === undefined ? undefined : facts.seen.get(id)
    return seen === undefined ? [] : [{ ...seen, name, org: true, column: true }]
  })
}
