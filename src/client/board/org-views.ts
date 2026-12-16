import { type OrgReads, type OrgViews, project } from "./projection.ts"
import type { OrgQueue, OrgWrite } from "./writes.ts"

/** The views of an organization (`project`), with the reads and writes they show. */
export type OrgViewsSnapshot = {
  readonly reads: OrgReads
  readonly queue: OrgQueue
  /** The organization's writes on their way, in the order the member made them. */
  readonly writes: ReadonlyArray<OrgWrite>
  readonly views: OrgViews
}

const sameReads = <A>(
  a: ReadonlyMap<string, { readonly data: A; readonly readAt: number }>,
  b: ReadonlyMap<string, { readonly data: A; readonly readAt: number }>,
) =>
  a.size === b.size &&
  [...a].every(([id, read]) => {
    const other = b.get(id)
    return other !== undefined && other.data === read.data && other.readAt === read.readAt
  })

const sameItems = <A>(a: ReadonlyArray<A>, b: ReadonlyArray<A>) =>
  a.length === b.length && a.every((item, index) => item === b[index])

const sameQueue = (a: OrgQueue, b: OrgQueue) =>
  sameItems(a.pending, b.pending) &&
  a.changing.length === b.changing.length &&
  a.changing.every((change, index) => {
    const other = b.changing[index]
    return (
      other !== undefined &&
      change.after === other.after &&
      (change._tag === "Settings"
        ? other._tag === "Settings" && change.request === other.request
        : other._tag === "Sprint" && change.write === other.write)
    )
  }) &&
  sameItems([...a.failed].flat(), [...b.failed].flat()) &&
  sameItems(a.unplaced, b.unplaced) &&
  sameItems([...a.created].flat(), [...b.created].flat()) &&
  a.unsettled === b.unsettled

/**
 * Whether each part of the reads is as before: a cached read by its answer and when it was sent,
 * and each of the session's maps, which are replaced, never changed, by itself. Every part has
 * one, so the views follow each part the projection reads.
 */
const SAME_READS: {
  readonly [K in keyof OrgReads]-?: (a: OrgReads[K], b: OrgReads[K]) => boolean
} = {
  boards: sameReads,
  plans: sameReads,
  saved: sameReads,
  known: Object.is,
  history: Object.is,
  batches: Object.is,
  sprintsSeen: Object.is,
  seen: Object.is,
  dead: Object.is,
  archived: Object.is,
  states: Object.is,
  layouts: Object.is,
  options: Object.is,
  owners: Object.is,
  replaced: Object.is,
  madeFrom: Object.is,
  knownSprints: Object.is,
  listed: Object.is,
}

const samePart = <K extends keyof OrgReads>(key: K, a: OrgReads, b: OrgReads) =>
  (SAME_READS[key] as (one: OrgReads[K], other: OrgReads[K]) => boolean)(a[key], b[key])

const sameOrgReads = (a: OrgReads, b: OrgReads) =>
  (Object.keys(SAME_READS) as Array<keyof OrgReads>).every((key) => samePart(key, a, b))

/** The views of `reads` and `queue`: `last` while they are the ones it shows. */
export const nextOrgViews = (
  last: OrgViewsSnapshot | null,
  reads: OrgReads,
  queue: OrgQueue,
): OrgViewsSnapshot =>
  last !== null && sameOrgReads(last.reads, reads) && sameQueue(last.queue, queue)
    ? last
    : { reads, queue, writes: queue.pending, views: project(reads, queue) }
