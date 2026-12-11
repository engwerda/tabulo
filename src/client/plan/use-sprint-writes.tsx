import { useMutation, useQueryClient } from "@tanstack/react-query"
import { type ReactNode, useEffect, useRef, useState } from "react"
import type { Plan, Sprint } from "../../shared/api.ts"
import {
  createSprint,
  deleteSprint,
  failedRequestAs,
  fetchBoard,
  fetchPlan,
  startSprint,
  updateSprint,
} from "../api.ts"
import { orgQueue, sprintWrites, storeSprint, storeSprintDeleted } from "../board/board-sync.ts"
import {
  type BoardChange,
  isSprintDelete,
  knowingAdded,
  madeSprint,
  type SprintCreate,
  type SprintFields,
  type SprintWrite,
} from "../board/writes.ts"
import { useToast } from "../ui/toast.tsx"
import { sectionHeadingId } from "./PlanSection.tsx"
import {
  listsAdded,
  nextSprintDraft,
  type PlanLists,
  planQueryKey,
  savedAsRead,
  sprintDeletedNotice,
  sprintFailedNotice,
  sprintIssues,
  sprintListId,
  sprintLists,
  startsLater,
  unconfirmedAdd,
} from "./plan-view.ts"
import {
  SprintDeleteDialog,
  SprintDialog,
  type SprintDialogMode,
  SprintStartDialog,
} from "./SprintDialog.tsx"
import {
  NEW_SPRINT_BUTTON,
  OPEN_BOARD_LINK,
  type SprintActions,
  sprintMenuId,
} from "./SprintSection.tsx"

/**
 * The name each sprint write's notices call its sprint by: the one the page showed when the member
 * made it, since a deletion or a rename shows at once and the sprint may be gone when they appear.
 */
const sprintNames = new WeakMap<SprintWrite, string>()

/**
 * By board, the member's last add that failed on its way (`unconfirmedAdd`), whose name and days
 * the next add dialog of the board starts from until the member adds a sprint or cancels, or a read
 * of the board's plan lists the sprint it added (`listsAdded`).
 */
const unconfirmedAdds = new Map<string, SprintCreate>()
const addKey = (org: string, board: string) => `${org}/${board}`

/**
 * By board, the notices of adds that failed on its way, each with the add and what dismisses it
 * once a read of the board's plan lists the sprint it added (`listsAdded`). A notice outlives the
 * add dialog's draft, which the member's next add or cancel forgets.
 */
const unconfirmedAddNotices = new Map<
  string,
  Array<{ readonly add: SprintCreate; readonly dismiss: () => void }>
>()

/**
 * By board, the notices of deletions whose answer was lost, by sprint, each with what dismisses it
 * once a read of the board's plan no longer lists the sprint, which the deletion removed.
 */
const unconfirmedDeletes = new Map<string, Map<number, () => void>>()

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
  /** The plan as the server last answered it, which shows whether a write whose answer was lost was saved. */
  readonly read: Plan | undefined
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
  const { read, plan, lists, changing, today, offlineNotice } = page
  const focusFallback = useFocusFallback()

  // A read of the plan says whether an add or a deletion whose answer was lost was saved.
  useEffect(() => {
    if (read === undefined) return
    const key = addKey(org, board)
    const added = unconfirmedAdds.get(key)
    if (added !== undefined && listsAdded(read.sprints, added)) unconfirmedAdds.delete(key)
    const adding = unconfirmedAddNotices.get(key) ?? []
    const saved = adding.filter(({ add }) => listsAdded(read.sprints, add))
    for (const { dismiss } of saved) dismiss()
    if (saved.length > 0) {
      unconfirmedAddNotices.set(
        key,
        adding.filter((each) => !saved.includes(each)),
      )
    }
    const deleting = unconfirmedDeletes.get(key)
    for (const [id, dismiss] of deleting ?? []) {
      if (read.sprints.some((sprint) => sprint.id === id)) continue
      dismiss()
      deleting?.delete(id)
    }
  }, [read, org, board])

  const sprintWrite = useMutation({
    // In the one queue with the organization's other writes, so a placement made after a sprint
    // was added, started, or deleted reaches the server after it.
    ...sprintWrites(
      queryClient,
      org,
      { create: createSprint, update: updateSprint, start: startSprint, delete: deleteSprint },
      { board: fetchBoard, plan: fetchPlan },
    ),
    onSuccess: (saved, write) => {
      if (saved !== null) {
        storeSprint(queryClient, org, saved)
        return
      }
      storeSprintDeleted(queryClient, org, write.sprint)
      if (isSprintDelete(write)) toast(sprintDeletedNotice(write, sprintNames.get(write) ?? ""))
    },
    // The page shows the sprint as the plan has it again, as the write leaves the queue.
    onError: (error, made) => {
      const name = sprintNames.get(made) ?? ""
      const write = knowingAdded(made, orgQueue(queryClient, org).addedSprints)
      // The plan read itself again before the write ended, and may show it saved, which then
      // needs no notice but a deletion's.
      const read = queryClient.getQueryData<Plan>(planQueryKey(write.org, write.board))
      if (read !== undefined && savedAsRead(error, write, read.sprints)) {
        if (!isSprintDelete(write)) return
        storeSprintDeleted(queryClient, org, write.sprint)
        toast(sprintDeletedNotice(write, name))
        return
      }
      const dismiss = toast(
        sprintFailedNotice(error, write, name, () => sendSprint({ ...write }, name)),
      )
      const add = unconfirmedAdd(error, write)
      if (add !== undefined) {
        const key = addKey(add.org, add.board)
        unconfirmedAdds.set(key, add)
        unconfirmedAddNotices.set(key, [
          ...(unconfirmedAddNotices.get(key) ?? []),
          { add, dismiss },
        ])
      }
      if (write._tag === "SprintDelete" && failedRequestAs(error) === "unknown") {
        const key = addKey(write.org, write.board)
        const deleting = unconfirmedDeletes.get(key) ?? new Map<number, () => void>()
        unconfirmedDeletes.set(key, deleting.set(write.sprint, dismiss))
      }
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
    add: () =>
      setSprintDialog({
        _tag: "Add",
        draft:
          unconfirmedAdds.get(addKey(org, board))?.fields ??
          nextSprintDraft(plan?.sprints ?? [], today),
      }),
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
      unconfirmedAdds.delete(addKey(org, board))
      focusFallback([NEW_SPRINT_BUTTON])
      // The sprints the page knew then, the read's too while a deletion of one is on its way.
      sendSprint(
        madeSprint(org, board, fields, [...(read?.sprints ?? []), ...(plan?.sprints ?? [])]),
        fields.name,
      )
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
          onClose={() => {
            if (sprintDialog._tag === "Add") unconfirmedAdds.delete(addKey(org, board))
            setSprintDialog(null)
          }}
        />
      )}
      {deleting !== null && (
        <SprintDeleteDialog
          sprint={deleting}
          issues={sprintIssues(lists, deleting.id)}
          onDelete={() => {
            const order =
              lists === undefined ? [] : sprintLists(lists).map((each) => each.sprint.id)
            const below = order[order.indexOf(deleting.id) + 1]
            focusFallback([
              ...(below === undefined ? [] : [sectionHeadingId(sprintListId(below))]),
              sectionHeadingId("backlog"),
              NEW_SPRINT_BUTTON,
              OPEN_BOARD_LINK,
            ])
            sendSprint(
              {
                _tag: "SprintDelete",
                org,
                board: deleting.board,
                sprint: deleting.id,
                version: deleting.version,
                issues: sprintIssues(lists, deleting.id),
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
