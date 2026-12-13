import { useMutation, useMutationState, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"
import type { Epic } from "../../shared/api.ts"
import { createEpic, deleteEpic, fetchBoard, fetchPlan, updateEpic } from "../api.ts"
import { epicRecordWrites } from "../board/board-sync.ts"
import { useToast } from "../ui/toast.tsx"
import {
  type EpicDialogState,
  type EpicRecordWrite,
  epicFailedOutcome,
  epicRecordMutationKey,
  epicSavedNotice,
  epicSaving,
} from "./epic-writes.ts"

const SENDS = { create: createEpic, update: updateEpic, delete: deleteEpic }

/** The toast key of an epic, or of an add: a newer toast about it replaces an older one. */
const aboutEpic = (write: EpicRecordWrite) =>
  write._tag === "EpicCreate" ? `epic-add:${write.title}` : `epic:${write.epic}`

/**
 * The Epics page's writes of its organization's epics (`epicRecordWrites`), and the dialog that
 * makes one. A write that failed, and that the member may make again, opens its dialog again with
 * what the member typed, unless another dialog shows.
 */
export const useEpicWrites = (org: string) => {
  const queryClient = useQueryClient()
  const toast = useToast()
  const [dialog, setDialog] = useState<EpicDialogState | null>(null)
  const pending = useMutationState({
    filters: { mutationKey: epicRecordMutationKey(org), status: "pending" },
    select: (mutation) => mutation.state.variables as EpicRecordWrite,
  })
  const mutation = useMutation({
    ...epicRecordWrites(queryClient, org, SENDS, { board: fetchBoard, plan: fetchPlan }),
    onSuccess: (_, write) => {
      toast({ tone: "success", ...epicSavedNotice(write), key: aboutEpic(write) })
    },
    onError: (error, write) => {
      const { notice, again } = epicFailedOutcome(write, error)
      toast({ ...notice, key: aboutEpic(write) })
      if (again !== undefined) setDialog((current) => current ?? again)
    },
  })
  return {
    dialog,
    setDialog,
    saving: (epic: Pick<Epic, "id">) => epicSaving(pending, epic.id),
    add: (title: string) => mutation.mutate({ _tag: "EpicCreate", org, title }),
    update: (epic: Epic, change: { readonly title?: string; readonly state?: Epic["state"] }) =>
      mutation.mutate({
        _tag: "EpicUpdate",
        org,
        epic: epic.id,
        version: epic.version,
        title: change.title ?? epic.title,
        state: change.state ?? epic.state,
        was: { title: epic.title, state: epic.state },
      }),
    remove: (epic: Epic) =>
      mutation.mutate({
        _tag: "EpicDelete",
        org,
        epic: epic.id,
        version: epic.version,
        title: epic.title,
      }),
  }
}
