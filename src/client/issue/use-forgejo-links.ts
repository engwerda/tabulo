import { useQueryClient } from "@tanstack/react-query"
import { useCallback, useSyncExternalStore } from "react"
import { useNameClaims } from "../board/use-org-views.ts"
import { replacedReadsOf } from "./panel-issue.ts"
import { type ForgejoPage, forgejoUrl, type NameTaken } from "./preview.ts"

/**
 * The address of a Forgejo page as `forgejoUrl` decides it, with `taken`, what the page lists. The
 * component renders again when a panel's read answers that another repository has an issue's name,
 * or no longer has it (`keepReplacedReads`), or the server refuses a write so (`sentAbout`), and
 * when a claim of any organization's names changes (`useNameClaims`), and the function is a new
 * one then, so a memo that calls it follows, as an open menu or palette does.
 */
export const useForgejoLinks = (taken?: NameTaken) => {
  const queryClient = useQueryClient()
  const subscribe = useCallback(
    (listener: () => void) => {
      const reads = queryClient.getQueryCache().subscribe(listener)
      const writes = queryClient.getMutationCache().subscribe(listener)
      return () => {
        reads()
        writes()
      }
    },
    [queryClient],
  )
  const replaced = useSyncExternalStore(subscribe, () => replacedReadsOf(queryClient))
  const claims = useNameClaims()
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new function for each answer or claim
  return useCallback(
    (page: ForgejoPage) => forgejoUrl(queryClient, page, taken),
    [queryClient, taken, replaced, claims],
  )
}
