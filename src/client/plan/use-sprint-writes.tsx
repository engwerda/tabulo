import { useMutation, useQueryClient } from "@tanstack/react-query"
import { type ReactNode, useState } from "react"
import type { Plan, Sprint } from "../../shared/api.ts"
import { createSprint, deleteSprint, RequestFailed, startSprint, updateSprint } from "../api.ts"
import { sprintWrites, storeSprint, storeSprintDeleted } from "../board/board-sync.ts"
import {
  type BoardChange,
  madeSprint,
  type SprintFields,
  type SprintWrite,
} from "../board/writes.ts"
import { sentence } from "../format.ts"
import { useToast } from "../ui/toast.tsx"
import { nextSprintDraft, type PlanLists, sprintLists } from "./plan-view.ts"
import { SprintDeleteDialog, SprintDialog, type SprintDialogMode } from "./SprintDialog.tsx"
import type { SprintActions } from "./SprintSection.tsx"

/** What the Plan page tells its sprint writes each time it renders. */
export type SprintPage = {
  /** The plan as the page shows it, with the organization's writes on their way. */
  readonly plan: Plan | undefined
  readonly lists: PlanLists | undefined
  /** The board changes on their way (`OrgQueue.changing`). */
  readonly changing: ReadonlyArray<BoardChange>
  /** The browser's date, which a new sprint's days start from. */
  readonly today: string
  readonly offlineNotice: (detail: string) => void
}

/**
 * The sprint writes of the plan of `board`: the add and edit dialogs, the delete confirmation, and
 * the writes they and Start send, in the organization's one queue, with the notices that say how
 * each went. `dialogs` renders the open dialog each time the page renders.
 */
export const useSprintWrites = (
  org: string,
  board: string,
  page: SprintPage,
): {
  readonly actions: SprintActions
  /** The sprints with a write on its way, which take no other until it ends. */
  readonly saving: ReadonlySet<number>
  readonly dialogs: ReactNode
} => {
  const queryClient = useQueryClient()
  const toast = useToast()
  const { plan, lists, changing, today, offlineNotice } = page

  const sprintName = (write: SprintWrite) =>
    write._tag === "SprintCreate"
      ? write.fields.name
      : (plan?.sprints.find((sprint) => sprint.id === write.sprint)?.name ?? "The sprint")

  const sprintWrite = useMutation({
    // In the one queue with the organization's other writes, so a placement made after a sprint
    // was added, started, or deleted reaches the server after it.
    ...sprintWrites(queryClient, org, {
      create: createSprint,
      update: updateSprint,
      start: startSprint,
      delete: deleteSprint,
    }),
    onSuccess: (saved, write) => {
      if (saved !== null) {
        storeSprint(queryClient, org, saved)
        return
      }
      storeSprintDeleted(queryClient, org, write.sprint)
      toast({
        tone: "success",
        title: `Deleted ${sprintName(write)}`,
        detail: "Its issues are back in the backlog, in their order.",
        key: `sprint:${write.sprint}`,
      })
    },
    // The page shows the sprint as the plan has it again, as the write leaves the queue. A 409
    // would answer the same again, so nothing goes again on its own.
    onError: (error, write) => {
      const name = sprintName(write)
      const what =
        write._tag === "SprintCreate"
          ? `add ${name}`
          : write._tag === "SprintUpdate"
            ? `save ${name}`
            : write._tag === "SprintStart"
              ? `start ${name}`
              : `delete ${name}`
      const code = error instanceof RequestFailed ? error.code : undefined
      const detail =
        code === "sprint_not_found"
          ? "Someone deleted it meanwhile."
          : code === "board_not_found"
            ? "Someone deleted this board meanwhile."
            : code === "plan_changed"
              ? write._tag === "SprintStart"
                ? "Another sprint of the board started, or someone changed this one, meanwhile. The plan shows it as it is now."
                : "Someone changed it meanwhile. The plan shows it as it is now."
              : `${sentence(error.message)}${error instanceof RequestFailed && error.status < 500 ? "" : " Try again in a moment."}`
      toast({
        tone: code === undefined ? "error" : "warning",
        title: `Could not ${what}`,
        detail,
        key: `sprint:${write.sprint}`,
      })
    },
  })

  /** Queues a write of a sprint behind the organization's other writes; the plan shows it at once. */
  const sendSprint = (write: SprintWrite) => {
    if (!navigator.onLine) {
      offlineNotice(`${sprintName(write)} is saved once you are back online.`)
    }
    sprintWrite.mutate(write)
  }

  const [sprintDialog, setSprintDialog] = useState<SprintDialogMode | null>(null)
  const [deleting, setDeleting] = useState<Sprint | null>(null)
  const actions: SprintActions = {
    add: () => setSprintDialog({ _tag: "Add", draft: nextSprintDraft(plan?.sprints ?? [], today) }),
    edit: (sprint) => setSprintDialog({ _tag: "Edit", sprint }),
    start: (sprint) =>
      sendSprint({
        _tag: "SprintStart",
        org,
        board: sprint.board,
        sprint: sprint.id,
        version: sprint.version,
      }),
    remove: setDeleting,
  }
  const saveSprint = (fields: SprintFields) => {
    if (sprintDialog === null) return
    sendSprint(
      sprintDialog._tag === "Add"
        ? madeSprint(org, board, fields)
        : {
            _tag: "SprintUpdate",
            org,
            board: sprintDialog.sprint.board,
            sprint: sprintDialog.sprint.id,
            version: sprintDialog.sprint.version,
            fields,
          },
    )
  }

  const dialogs = (
    <>
      {sprintDialog !== null && plan !== undefined && (
        <SprintDialog
          boardName={plan.board.name}
          mode={sprintDialog}
          onSave={saveSprint}
          onClose={() => setSprintDialog(null)}
        />
      )}
      {deleting !== null && (
        <SprintDeleteDialog
          sprint={deleting}
          issues={
            (lists === undefined
              ? 0
              : (sprintLists(lists).find((each) => each.sprint.id === deleting.id)?.items.length ??
                0)) + (plan?.unlisted[deleting.id] ?? 0)
          }
          onDelete={() =>
            sendSprint({
              _tag: "SprintDelete",
              org,
              board: deleting.board,
              sprint: deleting.id,
              version: deleting.version,
            })
          }
          onClose={() => setDeleting(null)}
        />
      )}
    </>
  )

  return {
    actions,
    saving: new Set(
      changing.flatMap((change) => (change._tag === "Sprint" ? [change.write.sprint] : [])),
    ),
    dialogs,
  }
}
