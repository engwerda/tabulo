import { useQuery } from "@tanstack/react-query"
import { fetchBoard, fetchPlan } from "../api.ts"
import { type LinkedBoard, newestBoard } from "../epics/epics-view.ts"
import { planQueryKey } from "../plan/plan-view.ts"
import { rememberedBoard } from "../scope/remembered.ts"
import { boardQueryKey } from "./board-view.ts"

/**
 * The organization's last board as this tab last read it, on the board or its plan, or undefined.
 * Links read only the cache: fetching the board to learn its repositories would load every card.
 */
export const useLastBoard = (org: string): LinkedBoard | undefined => {
  const id = rememberedBoard(org)
  const board = useQuery({
    queryKey: boardQueryKey(org, id),
    queryFn: ({ client, signal }) => fetchBoard(client, org, id, signal),
    enabled: false,
    select: (data) => data.board,
  })
  const plan = useQuery({
    queryKey: planQueryKey(org, id),
    queryFn: ({ client, signal }) => fetchPlan(client, org, id, signal),
    enabled: false,
    select: (data) => data.board,
  })
  return newestBoard([board, plan])
}
