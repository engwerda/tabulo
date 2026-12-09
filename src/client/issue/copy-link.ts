import type { useToast } from "../ui/toast.tsx"
import type { PanelIssue } from "./panel-issue.ts"

/**
 * Copies the address of an issue or pull request in Forgejo and says how that went. Apart from
 * the issue panel, so the pages that copy a link from a row do not load the panel with them.
 */
export const copyIssueLink = (
  toast: ReturnType<typeof useToast>,
  url: string,
  kind: PanelIssue["kind"],
) => {
  navigator.clipboard.writeText(url).then(
    () =>
      toast({
        tone: "info",
        title: kind === "pull" ? "Pull request link copied" : "Issue link copied",
        detail: url,
      }),
    () => toast({ tone: "error", title: "Could not copy the link", detail: url }),
  )
}
