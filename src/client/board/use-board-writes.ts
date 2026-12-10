import { useMutation, useQueryClient } from "@tanstack/react-query"
import { createBoard, deleteBoard, updateBoard } from "../api.ts"
import { forgetBoard } from "../scope/remembered.ts"
import { boardDeletes, dropBoardReads, settingsWrites, storeSavedBoard } from "./board-sync.ts"
import { boardListQueryKey } from "./board-view.ts"

/** Saves a board's settings and shows the saved board at once. */
export const useBoardUpdate = (org: string) => {
  const queryClient = useQueryClient()
  return useMutation({
    ...settingsWrites(queryClient, org, updateBoard),
    onSuccess: (saved) => {
      storeSavedBoard(queryClient, org, saved)
      void queryClient.invalidateQueries({ queryKey: boardListQueryKey(org) })
    },
  })
}

export const useBoardWrites = (org: string) => {
  const queryClient = useQueryClient()
  const refreshList = () => void queryClient.invalidateQueries({ queryKey: boardListQueryKey(org) })
  const create = useMutation({ mutationFn: createBoard, onSuccess: refreshList })
  const update = useBoardUpdate(org)
  const remove = useMutation({
    ...boardDeletes(queryClient, org, deleteBoard),
    onSuccess: (_, { board }) => {
      forgetBoard(org, board)
      // No page offers a write on the board from a read that predates the deletion.
      dropBoardReads(queryClient, org, board)
      refreshList()
    },
  })
  return { create, update, remove }
}
