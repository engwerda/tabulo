import { useQueryClient } from "@tanstack/react-query"
import { useCallback, useRef, useSyncExternalStore } from "react"
import { orgQueue, orgReads, sessionNameOwners } from "./board-sync.ts"
import { type NameOwners, type OrgReads, type OrgViews, project } from "./projection.ts"
import type { OrgQueue, OrgWrite } from "./writes.ts"

type Snapshot = {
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
 * Subscribes to every change of the query cache and the mutation cache, which change the reads,
 * the writes on their way, and the name claims (`keepNameOwners`) the views show.
 */
const useCachesChanged = () => {
  const queryClient = useQueryClient()
  const subscribe = useCallback(
    (changed: () => void) => {
      const queries = queryClient.getQueryCache().subscribe(changed)
      const mutations = queryClient.getMutationCache().subscribe(changed)
      return () => {
        queries()
        mutations()
      }
    },
    [queryClient],
  )
  return { queryClient, subscribe }
}

/**
 * Every cached board and plan of the organization as it shows, with the organization's writes on
 * their way (`project`), and those writes, in the order the member made them. It follows the
 * query cache and the mutation cache, and keeps its answer while neither changes what it reads.
 */
export const useOrgViews = (org: string): Snapshot => {
  const { queryClient, subscribe } = useCachesChanged()
  const last = useRef<Snapshot | null>(null)
  const snapshot = () => {
    const reads = orgReads(queryClient, org)
    const queue = orgQueue(queryClient, org)
    const current = last.current
    if (
      current !== null &&
      sameReads(current.reads.boards, reads.boards) &&
      sameReads(current.reads.plans, reads.plans) &&
      sameReads(current.reads.saved, reads.saved) &&
      current.reads.known === reads.known &&
      current.reads.listed === reads.listed &&
      current.reads.owners === reads.owners &&
      current.reads.knownSprints === reads.knownSprints &&
      sameQueue(current.queue, queue)
    ) {
      return current
    }
    last.current = { reads, queue, writes: queue.pending, views: project(reads, queue) }
    return last.current
  }
  return useSyncExternalStore(subscribe, snapshot)
}

/**
 * Which repository has each name of every organization, and which name each repository has, by
 * the newest claims this session (`sessionNameOwners`), which it follows.
 */
export const useNameClaims = (): ReadonlyMap<string, NameOwners> => {
  const { queryClient, subscribe } = useCachesChanged()
  return useSyncExternalStore(subscribe, () => sessionNameOwners(queryClient))
}
