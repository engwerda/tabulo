import { useMutation, useQueryClient } from "@tanstack/react-query"
import type { UpdateBoardRequest } from "../../shared/api.ts"
import { createBoard, deleteBoard, updateBoard } from "../api.ts"
import { forgetBoard } from "../scope/remembered.ts"
import { storeSavedBoard } from "./board-sync.ts"
import { boardListQueryKey, boardWriteKey } from "./board-view.ts"

/** Saves a board's settings and shows the saved board at once. */
export const useBoardUpdate = (org: string) => {
  const queryClient = useQueryClient()
  return useMutation({
    mutationKey: [...boardWriteKey(org), "settings"],
    mutationFn: (request: UpdateBoardRequest) => updateBoard(request),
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
    mutationKey: [...boardWriteKey(org), "delete"],
    mutationFn: deleteBoard,
    onSuccess: (_, { board }) => {
      forgetBoard(org, board)
      refreshList()
    },
  })
  return { create, update, remove }
}
