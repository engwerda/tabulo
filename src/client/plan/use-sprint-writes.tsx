import { useMutation, useQueryClient } from "@tanstack/react-query"
import { type ReactNode, useEffect, useRef, useState } from "react"
import type { CloseSprintResult, Sprint, SprintDeleted } from "../../shared/api.ts"
import {
  boardReads,
  closeSprint,
  createSprint,
  deleteSprint,
  fetchSprints,
  mayHaveSaved,
  startSprint,
  updateSprint,
} from "../api.ts"
import { sprintWrites, storeSprint, storeSprintEnded } from "../board/board-sync.ts"
import {
  type BoardChange,
  endsSprint,
  madeSprint,
  type SprintCreate,
  type SprintEnd,
  type SprintEnded,
  type SprintFields,
  type SprintWait,
  type SprintWrite,
  sprintWait,
} from "../board/writes.ts"
import { useToast } from "../ui/toast.tsx"
import { CloseSprintDialog } from "./CloseSprintDialog.tsx"
import { sectionHeadingId } from "./PlanSection.tsx"
import {
  addsAgain,
  listedForAnotherAdd,
  nextSprintDraft,
  type PlanLists,
  planQueryKey,
  type ShownPlan,
  type SprintChange,
  type SprintEndOutcome,
  settledAsRead,
  sprintClosedNotice,
  sprintDeletedNotice,
  sprintEndedNotice,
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
import { lostSprintEnds } from "./sprint-ends.ts"

/**
 * The name each sprint write's notices call its sprint by: the one the page showed when the member
 * made it, since a deletion or a rename shows at once and the sprint may be gone when they appear.
 */
const sprintNames = new WeakMap<SprintWrite, string>()

/**
 * The name a close's notice calls the list its unfinished issues went to, as the page showed it
 * when the member closed the sprint.
 */
const rolloverNames = new WeakMap<SprintWrite, string>()

/**
 * By board, the member's last add that failed on its way (`unconfirmedAdd`), whose name and days
 * the next add dialog of the board starts from until the member adds a sprint or cancels, or a read
 * of the board's plan shows the add saved (`settledAsRead`).
 */
const unconfirmedAdds = new Map<string, SprintCreate>()
const addKey = (org: string, board: string) => `${org}/${board}`

/**
 * By board, the notices of adds, saves, and starts that failed without saying whether they were
 * saved (`mayHaveSaved`), each with its write, why it failed, and what dismisses it once a read
 * of the board's plan shows it saved (`settledAsRead`), or the member adds the same sprint again
 * (`addsAgain`). A notice outlives the add dialog's draft, which the member's next add or cancel
 * forgets.
 */
const unconfirmedNotices = new Map<
  string,
  Array<{ readonly write: SprintChange; readonly error: Error; readonly dismiss: () => void }>
>()

/** The member's deletions and closes whose answer was lost, until reads decide them. */
const lostEnds = lostSprintEnds<() => void>((dismiss) => dismiss())

/**
 * By board, the ids of the sprints the member's adds were saved as: each enters as the server
 * answers an add, or a read of the board's plan shows an add whose answer was lost saved, so a
 * sprint shows at most one add saved (`settledAsRead`).
 */
const savedAdds = new Map<string, ReadonlySet<number>>()

/** Whether `sprints`, those of a read of the board's plan, show `write` saved, which takes them. */
const settles = (
  key: string,
  error: Error,
  write: SprintChange,
  sprints: ReadonlyArray<Sprint>,
) => {
  const taken = settledAsRead(error, write, sprints, savedAdds.get(key) ?? new Set())
  if (taken === undefined) return false
  savedAdds.set(key, taken)
  return true
}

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
  /**
   * The plan as the server last answered it, which shows whether a write whose answer was lost was
   * saved.
   */
  readonly read: ShownPlan | undefined
  /** The plan as the page shows it, with the organization's writes on their way. */
  readonly plan: ShownPlan | undefined
  readonly lists: PlanLists | undefined
  /** The board changes on their way (`OrgQueue.changing`). */
  readonly changing: ReadonlyArray<BoardChange>
  /** The sprints whose record the page shows is behind the server's (`OrgViews.behind`). */
  readonly behind: ReadonlySet<number>
  /** The browser's date, which a new sprint's days start from. */
  readonly today: string
  readonly offlineNotice: (detail: string) => void
}

/**
 * The sprint writes of the plan of `board`: the add and edit dialogs, the confirmations of a
 * deletion and of a start before the sprint's first day, the close dialog, and the writes they
 * send, in the organization's one queue, with the notices that say how each went. Focus stays on
 * the sprint's menu after a start or a save, or the New sprint button after an add, goes to the
 * list below a deleted sprint, and to the list a closed sprint's unfinished issues went to. A
 * deletion or close whose answer was lost waits until the plan no longer lists the sprint and a
 * read of the board's history made since decides how it ended (`lostSprintEnds`). A sprint takes
 * no write while one of it is on its way or its record is behind the server's (`sprintWait`), and
 * the close dialog leaves once it is. `dialogs` renders the open dialog each time the page renders.
 */
export const useSprintWrites = (
  org: string,
  board: string,
  page: SprintPage,
): {
  readonly actions: SprintActions
  /** Why each sprint takes no write now, if it waits (`sprintWait`). */
  readonly waitOf: (sprint: number) => SprintWait | undefined
  readonly dialogs: ReactNode
} => {
  const queryClient = useQueryClient()
  const toast = useToast()
  const { read, plan, lists, changing, behind, today, offlineNotice } = page
  const focusFallback = useFocusFallback()
  /** What the page says once reads decide how a deletion or close whose answer was lost went. */
  const tellEnded = (write: SprintEnd, outcome: SprintEndOutcome) =>
    toast(
      sprintEndedNotice(
        write,
        sprintNames.get(write) ?? "",
        rolloverNames.get(write) ?? "",
        outcome,
      ),
    )

  // Each read of the plan or its history that lands may decide a deletion or close whose answer
  // was lost (`lostSprintEnds`), told as the page says it now.
  const tellEndedNow = useRef(tellEnded)
  tellEndedNow.current = tellEnded
  useEffect(
    () =>
      lostEnds.watch(queryClient, org, board, (write, outcome) =>
        tellEndedNow.current(write, outcome),
      ),
    [queryClient, org, board],
  )

  // Each read of the plan says whether an add, save, or start whose answer was lost was saved.
  useEffect(() => {
    if (read === undefined) return
    const key = addKey(org, board)
    const waiting = unconfirmedNotices.get(key) ?? []
    const saved = waiting.filter(({ write, error }) => settles(key, error, write, read.sprints))
    for (const { dismiss } of saved) dismiss()
    if (saved.length > 0) {
      unconfirmedNotices.set(
        key,
        waiting.filter((each) => !saved.includes(each)),
      )
    }
    // The draft is the add of one of those notices.
    const added = unconfirmedAdds.get(key)
    if (saved.some(({ write }) => write === added)) unconfirmedAdds.delete(key)
  }, [read, org, board])

  const sprintWrite = useMutation({
    // In the one queue with the organization's other writes, so a placement made after a sprint
    // was added, started, or deleted reaches the server after it.
    ...sprintWrites(
      queryClient,
      org,
      {
        create: createSprint,
        update: updateSprint,
        start: startSprint,
        delete: (request) => deleteSprint(queryClient, request),
        close: (request) => closeSprint(queryClient, request),
      },
      boardReads(queryClient),
    ),
    onSuccess: (saved, write) => {
      lostEnds.saved(write)
      if (endsSprint(write)) {
        storeSprintEnded(queryClient, org, write, saved as SprintEnded)
        const name = sprintNames.get(write) ?? ""
        toast(
          write._tag === "SprintClose"
            ? sprintClosedNotice(
                write,
                name,
                rolloverNames.get(write) ?? "",
                saved as CloseSprintResult,
              )
            : sprintDeletedNotice(write, name, saved as SprintDeleted),
        )
        return
      }
      saved = saved as Sprint
      storeSprint(queryClient, org, saved)
      if (write._tag === "SprintCreate") {
        const key = addKey(write.org, write.board)
        savedAdds.set(key, new Set([...(savedAdds.get(key) ?? []), saved.id]))
      }
    },
    // The page shows the sprint as the plan has it again, as the write leaves the queue.
    onError: async (error, write) => {
      const name = sprintNames.get(write) ?? ""
      if (endsSprint(write)) {
        if (!mayHaveSaved(error)) {
          toast(sprintFailedNotice(error, write, name))
          return
        }
        await lostEnds.failed(
          queryClient,
          write,
          fetchSprints,
          () => toast(sprintFailedNotice(error, write, name)),
          tellEnded,
        )
        return
      }
      const key = addKey(write.org, write.board)
      // The plan read itself again before the write ended, and may show it saved, which then
      // needs no notice.
      const read = queryClient.getQueryData<ShownPlan>(planQueryKey(write.org, write.board))
      if (read !== undefined && settles(key, error, write, read.sprints)) return
      const another =
        read !== undefined &&
        listedForAnotherAdd(write, read.sprints, savedAdds.get(key) ?? new Set())
      const dismiss = toast(sprintFailedNotice(error, write, name, another))
      const add = unconfirmedAdd(error, write)
      if (add !== undefined) unconfirmedAdds.set(addKey(add.org, add.board), add)
      if (mayHaveSaved(error)) {
        unconfirmedNotices.set(key, [
          ...(unconfirmedNotices.get(key) ?? []),
          { write, error, dismiss },
        ])
      }
    },
  })

  /**
   * Queues a write of a sprint behind the organization's other writes; the plan shows it at once.
   */
  const sendSprint = (write: SprintWrite, name: string) => {
    sprintNames.set(write, name)
    if (!navigator.onLine) offlineNotice(`${name} is saved once you are back online.`)
    sprintWrite.mutate(write)
  }

  const [sprintDialog, setSprintDialog] = useState<SprintDialogMode | null>(null)
  const [deleting, setDeleting] = useState<Sprint | null>(null)
  const [closingSprint, setClosingSprint] = useState<Sprint | null>(null)
  /**
   * The active sprint the close dialog asks about, while the plan shows it as the member opened the
   * dialog on it and its record is the server's; a close of it at another version, or of a sprint
   * no longer active, the server refuses.
   */
  const closing =
    closingSprint !== null &&
    lists?.active?.sprint.id === closingSprint.id &&
    lists.active.sprint.version === closingSprint.version &&
    !behind.has(closingSprint.id)
      ? lists.active
      : undefined
  // The dialog leaves once the sprint changes, and focus goes to the sprint's menu, as it does
  // from a dialog the member closes, or below once the sprint is gone.
  useEffect(() => {
    if (closingSprint === null || closing !== undefined) return
    focusFallback([
      sprintMenuId(closingSprint.id),
      sectionHeadingId("backlog"),
      NEW_SPRINT_BUTTON,
      OPEN_BOARD_LINK,
    ])
    setClosingSprint(null)
  })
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
    close: setClosingSprint,
    remove: setDeleting,
  }
  const saveSprint = (fields: SprintFields) => {
    if (sprintDialog === null) return
    if (sprintDialog._tag === "Add") {
      const key = addKey(org, board)
      unconfirmedAdds.delete(key)
      const waiting = unconfirmedNotices.get(key) ?? []
      const again = waiting.filter(({ write }) => addsAgain(write, fields))
      for (const { dismiss } of again) dismiss()
      if (again.length > 0) {
        unconfirmedNotices.set(
          key,
          waiting.filter((each) => !again.includes(each)),
        )
      }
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
              },
              deleting.name,
            )
          }}
          onClose={() => setDeleting(null)}
        />
      )}
      {closingSprint !== null && closing !== undefined && lists !== undefined && (
        <CloseSprintDialog
          closing={closing}
          planned={lists.planned}
          today={today}
          onCloseSprint={(rollover) => {
            // The close takes the sprint off the plan at once, which is no change of someone's.
            setClosingSprint(null)
            const order = sprintLists(lists).map((each) => each.sprint.id)
            const below = order[order.indexOf(closingSprint.id) + 1]
            // Focus goes to the list the unfinished issues went to.
            focusFallback([
              sectionHeadingId(rollover === null ? "backlog" : sprintListId(rollover)),
              ...(below === undefined ? [] : [sectionHeadingId(sprintListId(below))]),
              sectionHeadingId("backlog"),
              NEW_SPRINT_BUTTON,
              OPEN_BOARD_LINK,
            ])
            const write: SprintWrite = {
              _tag: "SprintClose",
              org,
              board: closingSprint.board,
              sprint: closingSprint.id,
              version: closingSprint.version,
              rollover,
            }
            rolloverNames.set(
              write,
              rollover === null
                ? "the backlog"
                : (lists.planned.find((each) => each.sprint.id === rollover)?.sprint.name ??
                    "the next sprint"),
            )
            sendSprint(write, closingSprint.name)
          }}
          onClose={() => setClosingSprint(null)}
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
    waitOf: (sprint) => sprintWait(sprint, changing, behind),
    dialogs,
  }
}
