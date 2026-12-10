import { IssueRef } from "../ui/IssueRef.tsx"
import type { ToastInput } from "../ui/toast.tsx"
import type { MoveNotice, NoticeTitle } from "./move-notices.ts"

const shownTitle = (title: NoticeTitle) =>
  typeof title === "string" ? (
    title
  ) : (
    <>
      {title.before}
      <IssueRef repo={title.issue.repo} number={title.issue.number} />
      {title.after}
    </>
  )

/** A notice about a move as a toast, its title linking the issue it names. */
export const moveToast = (notice: MoveNotice): ToastInput => ({
  ...notice,
  title: shownTitle(notice.title),
})
