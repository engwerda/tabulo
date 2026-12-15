import { useQueryClient } from "@tanstack/react-query"
import { useCallback, useSyncExternalStore } from "react"
import { subscribeNameClaims } from "../board/board-sync.ts"
import { useNameClaims } from "../board/use-org-views.ts"
import { refusalsOf } from "./panel-issue.ts"
import { type ForgejoPage, forgejoUrl } from "./preview.ts"

/**
 * What the session heard of the server's refusals of names now (`refusalsOf`). The component
 * renders again as the session hears the server refuse a request because another repository has a
 * name, or a read under the name answer since (`learnAsked`), whatever the cache does with that
 * answer.
 */
export const useRefusals = () => {
  const queryClient = useQueryClient()
  const subscribe = useCallback(
    (listener: () => void) => subscribeNameClaims(queryClient, listener),
    [queryClient],
  )
  return useSyncExternalStore(subscribe, () => refusalsOf(queryClient))
}

/**
 * The address of a Forgejo page as `forgejoUrl` decides it. The component renders again as the
 * session hears a refusal or a read since (`useRefusals`), and when a claim of any organization's
 * names changes (`useNameClaims`), and the function is a new one then, so a memo that calls it
 * follows, as an open menu or palette does.
 */
export const useForgejoLinks = () => {
  const queryClient = useQueryClient()
  const refused = useRefusals()
  const claims = useNameClaims()
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new function for each refusal or claim
  return useCallback(
    (page: ForgejoPage) => forgejoUrl(queryClient, page),
    [queryClient, refused, claims],
  )
}
