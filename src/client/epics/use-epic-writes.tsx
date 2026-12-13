import { useMutation, useMutationState, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"
import type { Epic } from "../../shared/api.ts"
import { createEpic, deleteEpic, fetchBoard, fetchPlan, updateEpic } from "../api.ts"
import { epicRecordWrites, storeEpic } from "../board/board-sync.ts"
import { useToast } from "../ui/toast.tsx"
import {
  type DialogEvent,
  type EpicDialogState,
  type EpicRecordWrite,
  type EpicSeen,
  epicDelete,
  epicFailedOutcome,
  epicRecordMutationKey,
  epicSavedNotice,
  epicSaving,
  epicUpdate,
  nextDialog,
} from "./epic-writes.ts"

const SENDS = { create: createEpic, update: updateEpic, delete: deleteEpic }

/** The toast key of an epic, or of an add: a newer toast about it replaces an older one. */
const aboutEpic = (write: EpicRecordWrite) =>
  write._tag === "EpicCreate" ? `epic-add:${write.title}` : `epic:${write.epic}`

/**
 * The Epics page's writes of its organization's epics (`epicRecordWrites`), and the dialog that
 * makes one (`nextDialog`). Each write names the epic as the member saw it when they began it
 * (`EpicSeen`), and its answer is stored before the next write starts (`storeEpic`). A write that
 * failed, and that the member may make again, opens its dialog again with what the member typed,
 * unless another dialog shows.
 */
export const useEpicWrites = (org: string) => {
  const queryClient = useQueryClient()
  const toast = useToast()
  const [dialog, setDialog] = useState<EpicDialogState | null>(null)
  const dialogEvent = (event: DialogEvent) => setDialog((current) => nextDialog(current, event))
  const pending = useMutationState({
    filters: { mutationKey: epicRecordMutationKey(org), status: "pending" },
    select: (mutation) => mutation.state.variables as EpicRecordWrite,
  })
  const mutation = useMutation({
    ...epicRecordWrites(queryClient, org, SENDS, { board: fetchBoard, plan: fetchPlan }),
    onSuccess: (saved, write) => {
      storeEpic(queryClient, org, write, saved)
      toast({ tone: "success", ...epicSavedNotice(write), key: aboutEpic(write) })
    },
    onError: (error, write) => {
      const { notice, again } = epicFailedOutcome(write, error)
      toast({ ...notice, key: aboutEpic(write) })
      if (again !== undefined) dialogEvent({ _tag: "Failed", again })
    },
  })
  return {
    dialog,
    setDialog,
    dialogEvent,
    saving: (epic: Pick<Epic, "id">) => epicSaving(pending, epic.id),
    add: (title: string) => mutation.mutate({ _tag: "EpicCreate", org, title }),
    update: (seen: EpicSeen, change: { readonly title?: string; readonly state?: Epic["state"] }) =>
      mutation.mutate(epicUpdate(org, seen, change)),
    remove: (seen: EpicSeen) => mutation.mutate(epicDelete(org, seen)),
  }
}
