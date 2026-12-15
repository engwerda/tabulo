import { useQueryClient } from "@tanstack/react-query"
import { useCallback, useRef, useSyncExternalStore } from "react"
import { orgQueue, orgReads, sessionNameOwners, subscribeNameClaims } from "./board-sync.ts"
import { nextOrgViews, type OrgViewsSnapshot } from "./org-views.ts"
import type { NameOwners } from "./projection.ts"

/**
 * Subscribes to every change of the query cache, the mutation cache, and the name claims
 * (`subscribeNameClaims`), which change the reads, the writes on their way, and which repository
 * has each name, which the views show, also by an answer no cache holds (`keepNameOwners`).
 */
const useCachesChanged = () => {
  const queryClient = useQueryClient()
  const subscribe = useCallback(
    (changed: () => void) => {
      const queries = queryClient.getQueryCache().subscribe(changed)
      const mutations = queryClient.getMutationCache().subscribe(changed)
      const claims = subscribeNameClaims(queryClient, changed)
      return () => {
        queries()
        mutations()
        claims()
      }
    },
    [queryClient],
  )
  return { queryClient, subscribe }
}

/**
 * Every cached board and plan of the organization as it shows, with the organization's writes on
 * their way (`project`), and those writes, in the order the member made them. It follows the
 * caches and the name claims, and keeps its answer while none changes what it reads.
 */
export const useOrgViews = (org: string): OrgViewsSnapshot => {
  const { queryClient, subscribe } = useCachesChanged()
  const last = useRef<OrgViewsSnapshot | null>(null)
  const snapshot = () => {
    last.current = nextOrgViews(
      last.current,
      orgReads(queryClient, org),
      orgQueue(queryClient, org),
    )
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
