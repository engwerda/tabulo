import { useMutation, useMutationState } from "@tanstack/react-query"
import { useState } from "react"
import type { Epic } from "../../shared/api.ts"
import { createEpic, deleteEpic, updateEpic } from "../api.ts"
import { placeScope } from "../plan/plan-view.ts"
import { useToast } from "../ui/toast.tsx"
import {
  type EpicDialogState,
  type EpicRecordWrite,
  epicFailedOutcome,
  epicRecordMutationKey,
  epicSavedNotice,
  epicSaving,
} from "./epic-writes.ts"

/** Sends what the member made, never read from a cache. */
const send = async (write: EpicRecordWrite) => {
  const { org } = write
  switch (write._tag) {
    case "EpicCreate":
      return createEpic({ org, title: write.title })
    case "EpicUpdate":
      return updateEpic({
        org,
        epic: write.epic,
        version: write.version,
        title: write.title,
        state: write.state,
      })
    case "EpicDelete":
      await deleteEpic({ org, epic: write.epic, version: write.version })
      return null
  }
}

/** The toast key of an epic, or of an add: a newer toast about it replaces an older one. */
const aboutEpic = (write: EpicRecordWrite) =>
  write._tag === "EpicCreate" ? `epic-add:${write.title}` : `epic:${write.epic}`

/**
 * The Epics page's writes of its organization's epics, and the dialog that makes one. Each goes in
 * the organization's one queue (`placeScope`), behind the moves, placements, and estimates made
 * before it, and is never sent again. Once the organization's last write ends, the Epics page, the
 * plans, and the boards read themselves again (`syncBoardsWithWrites`), so a chip shows a renamed
 * epic's title and no deleted epic. A write that failed, and that the member may make again,
 * opens its dialog again with what the member typed, unless another dialog shows.
 */
export const useEpicWrites = (org: string) => {
  const toast = useToast()
  const [dialog, setDialog] = useState<EpicDialogState | null>(null)
  const pending = useMutationState({
    filters: { mutationKey: epicRecordMutationKey(org), status: "pending" },
    select: (mutation) => mutation.state.variables as EpicRecordWrite,
  })
  const mutation = useMutation({
    mutationKey: epicRecordMutationKey(org),
    scope: placeScope(org),
    mutationFn: send,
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
