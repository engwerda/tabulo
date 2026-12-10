import { useMutation, useQueryClient } from "@tanstack/react-query"
import { type ReactNode, useEffect, useRef, useState } from "react"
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
import { sectionHeadingId } from "./PlanSection.tsx"
import {
  nextSprintDraft,
  type PlanLists,
  sprintListId,
  sprintLists,
  startsLater,
} from "./plan-view.ts"
import {
  SprintDeleteDialog,
  SprintDialog,
  type SprintDialogMode,
  SprintStartDialog,
} from "./SprintDialog.tsx"
import { NEW_SPRINT_BUTTON, type SprintActions, sprintMenuId } from "./SprintSection.tsx"

/**
 * The name each sprint write's notices call its sprint by: the one the page showed when the member
 * made it, since a deletion or a rename shows at once and the sprint may be gone when they appear.
 */
const sprintNames = new WeakMap<SprintWrite, string>()

/** A failed sprint write made again; a new sprint gets a new id, as the failed one leaves the plan. */
const sprintAgain = (write: SprintWrite): SprintWrite =>
  write._tag === "SprintCreate" ? madeSprint(write.org, write.board, write.fields) : { ...write }

/**
 * Where focus goes when the page, as it shows a write the member just made, takes away the element
 * that had focus, as a deletion takes its sprint's menu: the first of the ids it is given that the
 * page holds then. It holds them until the member next presses a key or the pointer.
 */
const useFocusFallback = () => {
  const fallback = useRef<ReadonlyArray<string>>([])
  useEffect(() => {
    const forget = () => {
      fallback.current = []
    }
    document.addEventListener("keydown", forget, true)
    document.addEventListener("pointerdown", forget, true)
    return () => {
      document.removeEventListener("keydown", forget, true)
      document.removeEventListener("pointerdown", forget, true)
    }
  }, [])
  useEffect(() => {
    const active = document.activeElement
    if (fallback.current.length === 0 || (active !== null && active !== document.body)) return
    const target = fallback.current
      .map((id) => document.getElementById(id))
      .find((element) => element !== null)
    if (target === undefined) return
    target.focus()
    fallback.current = []
  })
  return (ids: ReadonlyArray<string>) => {
    fallback.current = ids
  }
}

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
 * The sprint writes of the plan of `board`: the add and edit dialogs, the confirmations of a
 * deletion and of a start before the sprint's first day, and the writes they send, in the
 * organization's one queue, with the notices that say how each went. Focus stays on the sprint's
 * menu after a start or a save, or the New sprint button after an add, and goes to the list below a
 * deleted sprint. `dialogs` renders the open dialog each time the page renders.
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
  const focusFallback = useFocusFallback()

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
        title: `Deleted ${sprintNames.get(write)}`,
        detail: "Its issues are back in the backlog, in their order.",
        key: `sprint:${write.sprint}`,
      })
    },
    // The page shows the sprint as the plan has it again, as the write leaves the queue. The
    // server would refuse a refused write again, so only one that failed on the way offers Retry.
    onError: (error, write) => {
      const name = sprintNames.get(write) ?? ""
      const what =
        write._tag === "SprintCreate"
          ? `add ${name}`
          : write._tag === "SprintUpdate"
            ? `save ${name}`
            : write._tag === "SprintStart"
              ? `start ${name}`
              : `delete ${name}`
      const refused = error instanceof RequestFailed && error.status < 500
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
              : sentence(error.message)
      toast({
        tone: refused ? "warning" : "error",
        title: `Could not ${what}`,
        detail,
        key: `sprint:${write.sprint}`,
        ...(refused
          ? {}
          : { action: { label: "Retry", run: () => sendSprint(sprintAgain(write), name) } }),
      })
    },
  })

  /** Queues a write of a sprint behind the organization's other writes; the plan shows it at once. */
  const sendSprint = (write: SprintWrite, name: string) => {
    sprintNames.set(write, name)
    if (!navigator.onLine) offlineNotice(`${name} is saved once you are back online.`)
    sprintWrite.mutate(write)
  }

  const [sprintDialog, setSprintDialog] = useState<SprintDialogMode | null>(null)
  const [deleting, setDeleting] = useState<Sprint | null>(null)
  const [starting, setStarting] = useState<{ sprint: Sprint; startsOn: string } | null>(null)
  const start = (sprint: Sprint) => {
    focusFallback([sprintMenuId(sprint.id)])
    sendSprint(
      { _tag: "SprintStart", org, board: sprint.board, sprint: sprint.id, version: sprint.version },
      sprint.name,
    )
  }
  const actions: SprintActions = {
    add: () => setSprintDialog({ _tag: "Add", draft: nextSprintDraft(plan?.sprints ?? [], today) }),
    edit: (sprint) => setSprintDialog({ _tag: "Edit", sprint }),
    start: (sprint) => {
      const startsOn = startsLater(sprint, today)
      if (startsOn === undefined) start(sprint)
      else setStarting({ sprint, startsOn })
    },
    remove: setDeleting,
  }
  const saveSprint = (fields: SprintFields) => {
    if (sprintDialog === null) return
    if (sprintDialog._tag === "Add") {
      focusFallback([NEW_SPRINT_BUTTON])
      sendSprint(madeSprint(org, board, fields), fields.name)
      return
    }
    const { sprint } = sprintDialog
    focusFallback([sprintMenuId(sprint.id)])
    sendSprint(
      {
        _tag: "SprintUpdate",
        org,
        board: sprint.board,
        sprint: sprint.id,
        version: sprint.version,
        fields,
      },
      sprint.name,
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
          onDelete={() => {
            const order =
              lists === undefined ? [] : sprintLists(lists).map((each) => each.sprint.id)
            const below = order[order.indexOf(deleting.id) + 1]
            focusFallback([
              ...(below === undefined ? [] : [sectionHeadingId(sprintListId(below))]),
              sectionHeadingId("backlog"),
              NEW_SPRINT_BUTTON,
            ])
            sendSprint(
              {
                _tag: "SprintDelete",
                org,
                board: deleting.board,
                sprint: deleting.id,
                version: deleting.version,
              },
              deleting.name,
            )
          }}
          onClose={() => setDeleting(null)}
        />
      )}
      {starting !== null && (
        <SprintStartDialog
          sprint={starting.sprint}
          startsOn={starting.startsOn}
          onStart={() => start(starting.sprint)}
          onClose={() => setStarting(null)}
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
