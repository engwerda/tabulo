import type { QueryClient } from "@tanstack/react-query"
import type { Board, BoardCard, Plan, PlanResult } from "../../shared/api.ts"
import { everyPlanQueryKey, placedPlan, withBoardCard } from "../plan/plan-view.ts"
import { boardWriteKey, everyBoardOnly, everyBoardQueryKey, withCardPlan } from "./board-view.ts"

const [BOARD_WRITE] = boardWriteKey("")

/** Whether a board write of the organization is pending, so a read now could undo it on screen. */
export const writingBoards = (queryClient: QueryClient, org: string) =>
  queryClient.isMutating({ mutationKey: boardWriteKey(org) }) > 0

/**
 * Makes every mutation keyed under `boardWriteKey(org)` a board write. When one starts, it stops
 * the organization's board reads in flight, whose answers predate it. When the organization's
 * last pending write ends, it stops the reads that started meanwhile and reads the boards again,
 * once, however many writes ended with it. A board's first read would otherwise not restart: the
 * read again joins a read in flight while the board has no answer yet.
 */
export const syncBoardsWithWrites = (queryClient: QueryClient) =>
  queryClient.getMutationCache().subscribe((event) => {
    if (event.type !== "updated") return
    const [scope, org] = event.mutation.options.mutationKey ?? []
    if (scope !== BOARD_WRITE || typeof org !== "string") return
    const started = event.action.type === "pending"
    const ended =
      (event.action.type === "success" || event.action.type === "error") &&
      !writingBoards(queryClient, org)
    if (!started && !ended) return
    const boards = { queryKey: everyBoardQueryKey(org) }
    void queryClient.cancelQueries(boards)
    if (ended) void queryClient.invalidateQueries(boards)
  })

/**
 * Shows a board move or new issue as the server answered it on every cached plan of the
 * organization, and its plan on every cached board that shows the card. A Plan page placement
 * queued behind the write resolves its neighbours from these plans when its turn comes.
 */
export const storeBoardCard = (queryClient: QueryClient, org: string, card: BoardCard) => {
  queryClient.setQueriesData<Plan>({ queryKey: everyPlanQueryKey(org) }, (plan) =>
    plan === undefined ? plan : withBoardCard(plan, card),
  )
  queryClient.setQueriesData<Board>(everyBoardOnly(org), (board) =>
    board === undefined ? board : withCardPlan(board, card.key, card.plan),
  )
}

/** Shows a placement's stored plan on every cached plan and board of the organization. */
export const storePlacement = (queryClient: QueryClient, org: string, result: PlanResult) => {
  queryClient.setQueriesData<Plan>({ queryKey: everyPlanQueryKey(org) }, (plan) =>
    plan === undefined ? plan : placedPlan(plan, result),
  )
  queryClient.setQueriesData<Board>(everyBoardOnly(org), (board) =>
    board === undefined ? board : withCardPlan(board, result.key, result.plan),
  )
}
