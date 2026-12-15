import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { App } from "./App.tsx"
import { RequestFailed, Unauthenticated } from "./api.ts"
import {
  keepBoardReads,
  keepKnownSprints,
  keepLastSeen,
  keepNameOwners,
  keepNewestPlans,
  settleOverlappingReads,
  syncBoardsWithWrites,
} from "./board/board-sync.ts"
import { keepListingReads } from "./board/composer.ts"
import { keepReplacedReads } from "./issue/panel-issue.ts"
import { startTheme } from "./theme.ts"
import "./styles.css"
import { keepDataToSessionUser, SESSION_USER } from "./session.ts"
import { ToastProvider } from "./ui/toast.tsx"

startTheme()

// Any request that finds the session gone sends the app back to the sign-in screen.
const signOutOnUnauthenticated = (error: Error) => {
  if (error instanceof Unauthenticated) queryClient.setQueryData(SESSION_USER, null)
}

const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: signOutOnUnauthenticated }),
  mutationCache: new MutationCache({ onError: signOutOnUnauthenticated }),
  defaultOptions: {
    queries: {
      // A 4xx answer will not change on retry, so only server and network failures retry.
      retry: (failureCount, error) =>
        !(error instanceof Unauthenticated) &&
        !(error instanceof RequestFailed && error.status < 500) &&
        failureCount < 2,
    },
  },
})
keepDataToSessionUser(queryClient)
keepBoardReads(queryClient)
keepListingReads(queryClient)
keepReplacedReads(queryClient)
// Before every other reader of the cache, which may read the newest plans, the names' owners,
// and the sprints that were active as a read lands.
keepNewestPlans(queryClient)
keepLastSeen(queryClient)
keepNameOwners(queryClient)
keepKnownSprints(queryClient)
syncBoardsWithWrites(queryClient)
settleOverlappingReads(queryClient)

const root = document.getElementById("root")
if (root === null) throw new Error("index.html is missing #root")

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <App />
      </ToastProvider>
    </QueryClientProvider>
  </StrictMode>,
)
