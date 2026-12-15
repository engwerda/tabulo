import type { MutationFilters, QueryClient } from "@tanstack/react-query"
import type { AddCommentRequest, AddCommentResult } from "../../shared/api.ts"
import { onItsWay } from "../board/board-sync.ts"
import { boardWriteKey } from "../board/board-view.ts"
import { clearSentDraft, commentDraftKey } from "../board/drafts.ts"
import { placeScope } from "../plan/plan-view.ts"
import { type PanelIssue, storeDetailComment } from "./panel-issue.ts"

/** The issue a comment goes to: its repository's name and Forgejo id, and its number. */
type Commented = Pick<PanelIssue, "owner" | "repo" | "repoId" | "number">

/**
 * A comment the member sends from an issue's comment box: its request, and the text of the draft it
 * was made of, which every box of the issue shows as on its way until the comment ends
 * (`commentWrite`).
 */
export type CommentSend = { readonly request: AddCommentRequest; readonly draft: string }

const [BOARD_WRITE] = boardWriteKey("")

const COMMENT = "comment"

/**
 * The member's comments on the issue of repository `repoId` numbered `number` on their way, as the
 * mutation cache holds them (`commentWrite`): from when the member sends one until it has been
 * saved and taken in, or failed, whatever name and organization the box that sent it named the
 * repository by, and whatever box shows now.
 */
export const commentsOnTheirWay = ({
  repoId,
  number,
}: Pick<Commented, "repoId" | "number">): MutationFilters => ({
  predicate: ({ options }) => {
    const [scope, , kind, ofRepo, ofNumber] = options.mutationKey ?? []
    return scope === BOARD_WRITE && kind === COMMENT && ofRepo === repoId && ofNumber === number
  },
})

/** Whether a comment of the member's on `issue` is on its way now (`commentsOnTheirWay`). */
export const commentOnItsWay = (
  queryClient: QueryClient,
  issue: Pick<Commented, "repoId" | "number">,
) => queryClient.isMutating(commentsOnTheirWay(issue)) > 0

/**
 * What a comment box of `issue` sends of the `draft` it shows: none while it is blank, before the
 * comments it follows have loaded (`ready`), or while a comment on the issue is on its way
 * (`commentOnItsWay`), whichever box sent it, one a refusal hid or a panel closed since among them,
 * under whatever name: the box shows that comment's draft as on its way.
 */
export const commentToSend = (
  queryClient: QueryClient,
  issue: Commented,
  draft: string,
  ready: boolean,
): CommentSend | null => {
  const body = draft.trim()
  if (body === "" || !ready || commentOnItsWay(queryClient, issue)) return null
  const { owner: org, repo, repoId, number } = issue
  return { request: { org, repo, repoId, number, body }, draft }
}

/**
 * The options of the member's comments on `issue`, as the member wrote them for it, which `send`
 * sends: a board write of its organization (`boardWriteKey`), since a comment changes the comment
 * count boards show, keyed by the issue's repository id and number too (`commentsOnTheirWay`). It
 * goes in the organization's one queue, after the writes the member made before it, and its
 * request through `onItsWay`, so its answer, which every board and plan counts and whose names the
 * session claims, never comes while another write's request is on its way. Once
 * one is saved, while it is still on its way, it shows on every cached detail of the issue
 * (`storeDetailComment`), lets go of the draft it was made of, emptying every box of the issue that
 * still shows it (`clearSentDraft`), and runs `onCommented`. A box shows the comment as on its way
 * until then, whenever it mounts, and never offers its draft again.
 */
export const commentWrite = <I extends Commented>(
  queryClient: QueryClient,
  issue: I,
  send: (request: AddCommentRequest) => Promise<AddCommentResult>,
  onCommented: (issue: I) => void,
) => ({
  mutationKey: [...boardWriteKey(issue.owner), COMMENT, issue.repoId, issue.number],
  scope: placeScope(issue.owner),
  mutationFn: ({ request }: CommentSend) => onItsWay(queryClient, issue.owner, () => send(request)),
  onSuccess: async ({ comment }: AddCommentResult, { draft }: CommentSend) => {
    await storeDetailComment(queryClient, issue, comment)
    clearSentDraft(commentDraftKey(issue), draft)
    onCommented(issue)
  },
})
