import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import DOMPurify from "dompurify"
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import type { AddCommentRequest, CardPullRequest, CardPullRequests } from "../../shared/api.ts"
import { Avatar } from "../Avatar.tsx"
import { addComment, fetchCardDetail, fetchCardPullRequests } from "../api.ts"
import { boardWriteKey } from "../board/board-view.ts"
import { clearSentDraft, commentDraftKey, drafts, onDraftSent } from "../board/drafts.ts"
import { absoluteTime, relativeTime } from "../format.ts"
import { ErrorNotice } from "../ui/ErrorNotice.tsx"
import { IssueRef } from "../ui/IssueRef.tsx"
import { ExternalIcon, IssueClosedIcon, LinkIcon, XIcon } from "../ui/icons.tsx"
import { buttonClass, Kbd } from "../ui/primitives.tsx"
import { useToast } from "../ui/toast.tsx"
import { copyIssueLink } from "./copy-link.ts"
import {
  issueRead,
  type PanelIssue,
  type PanelRetry,
  type PanelShown,
  panelMountKey,
  panelQuery,
  panelReads,
  panelRetry,
  panelShown,
  storeDetailComment,
} from "./panel-issue.ts"
import { type ForgejoPage, forgejoPage, type RenderedUnder, unlinkedIn } from "./preview.ts"
import { useForgejoLinks, useRefusals } from "./use-forgejo-links.ts"

/**
 * The board and the dashboard read the same issue under the same key; Forgejo ignores case. The
 * repository's id keeps an issue of another repository that took the name apart.
 */
const FORM_TAGS = ["button", "dialog", "form", "option", "select", "textarea"]
const FORM_ATTRIBUTES = ["action", "formaction", "popover", "popovertarget"]

/**
 * Forgejo already sanitizes rendered Markdown; this keeps Tabulo safe if it ever does not. A link
 * `unlinked` names keeps its text and links nothing.
 */
const sanitize = (html: string, unlinked: (href: string) => boolean) => {
  const content = DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: [...FORM_TAGS, "style"],
    FORBID_ATTR: [...FORM_ATTRIBUTES, "style"],
    RETURN_DOM_FRAGMENT: true,
  })
  for (const link of content.querySelectorAll("a[href]")) {
    const href = link.getAttribute("href") ?? ""
    if (href.startsWith("#")) continue
    if (unlinked(href)) {
      const text = document.createElement("span")
      text.append(...link.childNodes)
      link.replaceWith(text)
      continue
    }
    link.setAttribute("target", "_blank")
    link.setAttribute("rel", "noreferrer")
    const hint = document.createElement("span")
    hint.className = "sr-only"
    hint.textContent = " (opens in a new tab)"
    link.append(hint)
  }
  // The panel's own headings are h2 and h3, so a text's highest heading becomes h4.
  const headings = [...content.querySelectorAll("h1, h2, h3, h4, h5, h6")]
  const top = Math.min(...headings.map((heading) => Number(heading.tagName.slice(1))))
  for (const heading of headings) {
    const level = Math.min(6, Number(heading.tagName.slice(1)) - top + 4)
    const demoted = document.createElement(`h${level}`)
    for (const { name, value } of heading.attributes) demoted.setAttribute(name, value)
    demoted.append(...heading.childNodes)
    heading.replaceWith(demoted)
  }
  for (const input of content.querySelectorAll("input")) {
    if (input.type !== "checkbox") {
      input.remove()
      continue
    }
    input.setAttribute("disabled", "")
    input.setAttribute("aria-label", input.closest("li")?.textContent?.trim() || "Task")
  }
  const container = document.createElement("div")
  container.append(content)
  return container.innerHTML
}

/** Forgejo-rendered Markdown; a link `unlinked` names shows as text (`sanitize`). */
const Rendered = ({ html, unlinked }: { html: string; unlinked: (href: string) => boolean }) => (
  <div
    className="prose-forgejo"
    // biome-ignore lint/security/noDangerouslySetInnerHtml: Forgejo-rendered Markdown, sanitized again with DOMPurify
    dangerouslySetInnerHTML={{ __html: sanitize(html, unlinked) }}
  />
)

/**
 * The member's Retry of reads on this page (`panelRetry`), which renders the component again as a
 * press starts and as each read it sent ends. It lives as long as the component, whose reads' keys
 * may change meanwhile: each notice asks it of the keys it names now.
 */
export const usePanelRetry = () => {
  const queryClient = useQueryClient()
  const [, render] = useReducer((count: number) => count + 1, 0)
  const [retry] = useState(() => panelRetry(queryClient, render))
  return retry
}

/** One row of the panel's property list. */
export const Property = ({ name, children }: { name: string; children: ReactNode }) => (
  <>
    <dt className="pt-1.5 text-xs font-medium text-zinc-500 pointer-coarse:pt-3.5 dark:text-zinc-400">
      {name}
    </dt>
    <dd className="min-w-0 text-sm text-zinc-800 pointer-coarse:flex pointer-coarse:min-h-11 pointer-coarse:items-center dark:text-zinc-200">
      {children}
    </dd>
  </>
)

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform)

// From the lg breakpoint the board's panel sits beside the board; below it, it covers the board
// as a modal.
const wideQuery = window.matchMedia("(min-width: 64rem)")
const subscribeWide = (changed: () => void) => {
  wideQuery.addEventListener("change", changed)
  return () => wideQuery.removeEventListener("change", changed)
}

/**
 * Toasts stay usable over a modal panel, since their Undo and Retry act on the open issue, and so
 * do dialogs opened over it, such as the shortcut list.
 */
const STAYS_LIVE = 'section[aria-label="Notifications"], dialog'

/**
 * While `modal`, everything outside `layer` is inert, so focus and assistive technology stay in
 * the panel. Popovers the panel opens render into the body later and stay live.
 */
const useInertOutside = (
  modal: boolean,
  layer: { readonly current: HTMLElement | null },
  restoreFocus: () => void,
) => {
  const restore = useRef(restoreFocus)
  restore.current = restoreFocus
  useEffect(() => {
    if (!modal) return
    const made: HTMLElement[] = []
    for (
      let node = layer.current;
      node !== null && node !== document.body;
      node = node.parentElement
    ) {
      for (const sibling of node.parentElement?.children ?? []) {
        if (
          sibling !== node &&
          sibling instanceof HTMLElement &&
          !sibling.inert &&
          !sibling.matches(STAYS_LIVE)
        ) {
          sibling.inert = true
          made.push(sibling)
        }
      }
    }
    return () => {
      for (const element of made) element.inert = false
      // Closing tried to focus the opener while the page was still inert; it can take focus now.
      if (document.activeElement === null || document.activeElement === document.body) {
        restore.current()
      }
    }
  }, [modal, layer])
}

const FOCUSABLE =
  'a[href], button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])'

/**
 * Tab and Shift+Tab wrap around inside a modal panel. The rest of the page is inert, so without
 * this Tab past the last control leaves for the browser's own controls. Beside the board only Tab
 * wraps: the panel comes last on the page, and its header's controls sit above the heading that
 * takes focus, so Tab past the last control goes back to them while Shift+Tab still reaches the
 * board. Keys from a picker's panel bubble here through the portal; the picker handles its own Tab.
 */
const loopFocus = (event: KeyboardEvent<HTMLElement>, modal: boolean) => {
  if (event.key !== "Tab" || event.defaultPrevented || (event.shiftKey && !modal)) return
  const dialog = event.currentTarget
  if (!(event.target instanceof Node) || !dialog.contains(event.target)) return
  const stops = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (element) => element.getClientRects().length > 0,
  )
  const first = stops[0]
  const last = stops.at(-1)
  if (first === undefined || last === undefined) return
  const active = document.activeElement
  if (event.shiftKey ? active === first || active === dialog : active === last) {
    event.preventDefault()
    ;(event.shiftKey ? last : first).focus()
  }
}

const sectionTitle =
  "text-2xs font-semibold tracking-wide text-zinc-500 uppercase dark:text-zinc-400"

const forgejoLink =
  "flex w-fit items-center gap-1.5 text-xs font-medium text-indigo-700 hover:underline dark:text-indigo-300"

const CommentBox = ({
  issue,
  ready,
  onCommented,
}: {
  /**
   * The issue the comment goes to. The panel keys the box by it, its repository's id included, so
   * a comment still pending when the panel steps to another issue, or another repository takes the
   * name of its repository's, goes to, and shows on, the one it was written for.
   */
  issue: PanelIssue
  /** False until the comments have loaded, so a new one cannot land before the ones it follows. */
  ready: boolean
  onCommented: (issue: PanelIssue) => void
}) => {
  const queryClient = useQueryClient()
  const toast = useToast()
  // A comment changes the comment count that boards show, so it is a board write. It names the
  // issue as the member wrote it for, which a comment waiting to be sent keeps whatever the box
  // shows by then.
  const comment = useMutation({
    mutationKey: [...boardWriteKey(issue.owner), "comment"],
    mutationFn: (request: AddCommentRequest) => addComment(queryClient, request),
    onMutate: () => {
      if (!navigator.onLine) {
        toast({
          tone: "info",
          title: "You are offline",
          detail: "The comment is sent once you are back online.",
        })
      }
    },
    onSuccess: async ({ comment: added }) => {
      await storeDetailComment(queryClient, issue, added)
      onCommented(issue)
    },
    onError: (error) =>
      toast({ tone: "error", title: "Could not add the comment", detail: error.message }),
  })
  // Where the unsent text is kept, so closing the panel or stepping to another card keeps it.
  const draftKey = commentDraftKey(issue)
  const [body, setBodyState] = useState(() => drafts.read(draftKey))
  // The text in the box now, which a comment's answer compares with the text it sent.
  const bodyNow = useRef(body)
  const setBody = (next: string) => {
    bodyNow.current = next
    setBodyState(next)
    drafts.write(draftKey, next)
  }
  // A comment saved from this issue's draft, here or in a box since closed, empties this box while
  // it still shows the text sent.
  useEffect(
    () =>
      onDraftSent(draftKey, (sent) => {
        if (bodyNow.current !== sent) return
        bodyNow.current = ""
        setBodyState("")
      }),
    [draftKey],
  )
  const [pending, setPending] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const form = useRef<HTMLFormElement>(null)
  const submit = () => {
    const sent = body
    const sentKey = draftKey
    const trimmed = sent.trim()
    if (trimmed === "" || pending || !ready) return
    setPending(true)
    comment
      .mutateAsync({
        org: issue.owner,
        repo: issue.repo,
        repoId: issue.repoId,
        number: issue.number,
        body: trimmed,
      } satisfies AddCommentRequest)
      .then(() => clearSentDraft(sentKey, sent))
      .catch(() => {})
      .finally(() => setPending(false))
  }
  return (
    // The form takes focus from the box on Escape: the reader keeps their place in the thread,
    // the box keeps its focus border, and a second Escape closes the panel.
    <form
      ref={form}
      tabIndex={-1}
      aria-label="New comment"
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
      className="rounded-xl border border-zinc-200 bg-white shadow-card transition outline-none focus-within:border-indigo-400 focus-within:ring-3 focus-within:ring-indigo-500/15 dark:border-zinc-800 dark:bg-zinc-900 dark:focus-within:border-indigo-500"
    >
      <label htmlFor="card-comment" className="sr-only">
        Add a comment
      </label>
      <textarea
        id="card-comment"
        ref={input}
        value={body}
        rows={3}
        readOnly={pending}
        placeholder="Add a comment. Markdown works."
        onChange={(event) => {
          setBody(event.target.value)
          // The box grows as you type; keep its Comment button in view.
          event.currentTarget.form?.scrollIntoView({ block: "nearest" })
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            submit()
          }
          if (event.key === "Escape") form.current?.focus({ preventScroll: true })
        }}
        className="block max-h-64 min-h-[4.5rem] w-full resize-none rounded-t-xl bg-transparent px-3 py-2.5 [field-sizing:content] text-base text-zinc-900 sm:text-sm placeholder:text-zinc-500 dark:placeholder:text-zinc-400 read-only:opacity-60 focus:outline-none dark:text-zinc-100"
      />
      <div className="flex items-center justify-end gap-2 border-t border-zinc-100 px-2 py-1.5 dark:border-zinc-800">
        <span className="mr-auto hidden items-center gap-1 pl-1 text-2xs text-zinc-500 sm:flex pointer-coarse:hidden dark:text-zinc-400">
          <Kbd>{IS_MAC ? "⌘" : "Ctrl"}</Kbd>
          <Kbd>Enter</Kbd> to comment
        </span>
        {body !== "" && !pending && (
          <button
            type="button"
            onClick={() => {
              setBody("")
              input.current?.focus()
            }}
            className={`${buttonClass.ghost} h-7 px-2 text-xs pointer-coarse:h-11 pointer-coarse:px-3 pointer-coarse:text-sm`}
          >
            Discard
          </button>
        )}
        <button
          type="submit"
          disabled={pending || !ready || body.trim() === ""}
          className={`${buttonClass.primary} h-7 px-2.5 text-xs pointer-coarse:h-11 pointer-coarse:px-4 pointer-coarse:text-sm`}
        >
          {pending ? "Commenting…" : "Comment"}
        </button>
      </div>
    </form>
  )
}

const PULL_STATES: Record<
  CardPullRequest["state"],
  { readonly word: string; readonly tint: string }
> = {
  open: {
    word: "Open",
    tint: "bg-emerald-50 text-emerald-800 ring-emerald-600/20 dark:bg-emerald-950/60 dark:text-emerald-300 dark:ring-emerald-400/20",
  },
  draft: {
    word: "Draft",
    tint: "bg-zinc-50 text-zinc-600 ring-zinc-900/10 dark:bg-zinc-800/60 dark:text-zinc-300 dark:ring-white/10",
  },
  merged: {
    word: "Merged",
    tint: "bg-violet-50 text-violet-700 ring-violet-600/20 dark:bg-violet-950/60 dark:text-violet-300 dark:ring-violet-400/20",
  },
  closed: {
    word: "Closed",
    tint: "bg-red-50 text-red-700 ring-red-600/15 dark:bg-red-950/60 dark:text-red-300 dark:ring-red-400/20",
  },
}

/**
 * `#12` in the issue's repository, by its id, whatever its name now; `repo#12` elsewhere under its
 * owner; or `owner/repo#12`.
 */
const pullRepo = (
  issue: PanelIssue,
  { repo, repoId }: Pick<CardPullRequest, "repo" | "repoId">,
) => {
  if (repoId === issue.repoId) return ""
  return repo.toLowerCase().startsWith(`${issue.owner.toLowerCase()}/`)
    ? repo.slice(issue.owner.length + 1)
    : repo
}

/**
 * The pull requests that reference the issue, as `shown` (`panelShown`): only when there is one,
 * when the read failed, a refresh of it included, or when Forgejo may list more. Nothing shows
 * while loading, so an issue without pull requests never flashes an empty section, nor while a
 * refusal shows in place of the description and comments. `url` is the issue's Forgejo address,
 * null when another repository took its name, and then no pull request links to Forgejo either; nor
 * does one without its own address (`linkOf`).
 */
const PullRequestList = ({
  issue,
  shown,
  retry,
  url,
  linkOf,
}: {
  issue: PanelIssue
  shown: PanelShown<CardPullRequests>
  retry: PanelRetry
  url: string | null
  linkOf: (page: ForgejoPage) => string | null
}) => {
  if (shown.shows === "loading" || shown.shows === "refused") return null
  const data = shown.shows === "answer" ? shown.answer : undefined
  const refreshFailed = shown.shows === "answer" ? shown.refreshFailed : null
  if (
    data !== undefined &&
    data.pullRequests.length === 0 &&
    data.complete &&
    refreshFailed === null
  ) {
    return null
  }
  return (
    <section aria-labelledby="card-pulls" className="mt-8">
      <h3 id="card-pulls" className={`${sectionTitle} flex w-fit items-center gap-2`}>
        Pull requests
        {data !== undefined && data.pullRequests.length > 0 && (
          <span className="font-medium text-zinc-500 tabular-nums dark:text-zinc-400">
            {data.pullRequests.length}
          </span>
        )}
      </h3>
      {shown.shows === "failed" ? (
        <ErrorNotice
          bare
          tone="warning"
          title="Could not load the pull requests"
          onRetry={() => void retry.press(shown.retry)}
          retrying={retry.onItsWay(shown.retry)}
          className="mt-3"
        />
      ) : data === undefined ? null : (
        <>
          {refreshFailed !== null && (
            <ErrorNotice
              bare
              tone="warning"
              title="Could not refresh the pull requests"
              onRetry={() => void retry.press(refreshFailed.retry)}
              retrying={retry.onItsWay(refreshFailed.retry)}
              className="mt-3"
            >
              {`These were loaded ${relativeTime(new Date(refreshFailed.loadedAt).toISOString())}. ${refreshFailed.message}`}
            </ErrorNotice>
          )}
          <ul className="mt-2 space-y-0.5">
            {data.pullRequests.map((pull) => {
              const row = (
                <>
                  <span
                    className={`inline-flex h-5 w-14 shrink-0 items-center justify-center rounded-md text-2xs font-medium ring-1 ring-inset ${PULL_STATES[pull.state].tint}`}
                  >
                    {PULL_STATES[pull.state].word}
                  </span>
                  <IssueRef
                    repo={pullRepo(issue, pull)}
                    number={pull.number}
                    className="max-w-1/2 text-xs text-zinc-500 dark:text-zinc-400"
                  />
                  <span
                    title={pull.title}
                    className="min-w-0 flex-1 truncate text-sm text-zinc-800 group-hover:text-indigo-700 dark:text-zinc-200 dark:group-hover:text-indigo-300"
                  >
                    {pull.title}
                  </span>
                  {pull.reference === "closes" && (
                    <span
                      title="Merging it into the default branch closes this issue"
                      className="inline-flex h-5 shrink-0 items-center rounded-md border border-zinc-200 px-1.5 text-2xs font-medium text-zinc-600 dark:border-zinc-700/80 dark:text-zinc-300"
                    >
                      Closes<span className="sr-only"> this issue</span>
                    </span>
                  )}
                </>
              )
              // Its address is by its repository's name, which another may have taken.
              const pullUrl = url === null ? null : linkOf(forgejoPage(pull.repo, pull))
              return (
                <li key={`${pull.repoId}:${pull.key}`}>
                  {pullUrl === null ? (
                    <div className="-mx-1.5 flex items-center gap-2 px-1.5 py-1 pointer-coarse:min-h-11">
                      {row}
                    </div>
                  ) : (
                    <a
                      href={pullUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="group -mx-1.5 flex items-center gap-2 rounded-lg px-1.5 py-1 transition hover:bg-zinc-100 pointer-coarse:min-h-11 dark:hover:bg-zinc-800/70"
                    >
                      {row}
                      <span className="sr-only"> (opens in Forgejo)</span>
                    </a>
                  )}
                </li>
              )
            })}
          </ul>
          {!data.complete && (
            <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
              Tabulo could not read every pull request that references this issue.
              {url !== null && (
                <>
                  {" "}
                  <a
                    href={url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 font-medium text-indigo-700 hover:underline dark:text-indigo-300"
                  >
                    Forgejo may list more
                    <ExternalIcon className="size-3.5" />
                  </a>
                </>
              )}
            </p>
          )}
        </>
      )}
    </section>
  )
}

type IssuePanelProps = {
  readonly issue: PanelIssue
  /** The reference in words, which names the panel: `repo#12` on a board, else `owner/repo#12`. */
  readonly name: string
  /** The reference in the header, such as the board's `RepoIssueRef`. */
  readonly reference: ReactNode
  /**
   * "beside": the board's panel, complementary beside the board from lg up and modal below.
   * "over": modal at every width, with its backdrop always shown.
   */
  readonly placement: "beside" | "over"
  /** Whether the panel offers a comment box. */
  readonly canComment: boolean
  /** Controls before the copy, open, and close buttons, such as the board's previous and next. */
  readonly headerControls?: ReactNode
  /** The rows of the property list, built from `Property`. */
  readonly properties: ReactNode
  /**
   * Runs after a comment is added to `issue`, which can be after the panel stepped to another issue
   * or closed, or another repository's issue took its key: it acts on that issue, by its identity,
   * not on what the panel shows now.
   */
  readonly onCommented: (issue: PanelIssue) => void
  /** Where focus goes when the panel closes while focus is inside it. */
  readonly restoreFocus: () => void
  readonly onClose: () => void
}

/**
 * An issue or pull request with its description and latest comments, as the board's card panel
 * and the dashboard's preview show it.
 */
export const IssuePanel = ({
  issue,
  name,
  reference,
  placement,
  canComment,
  headerControls,
  properties,
  onCommented,
  restoreFocus,
  onClose,
}: IssuePanelProps) => {
  const toast = useToast()
  const queryClient = useQueryClient()
  // An issue's pull requests are read with it; a pull request reads none of its own.
  const pulls = useQuery({
    ...panelQuery(queryClient, "issue-pulls", issue, () =>
      fetchCardPullRequests(queryClient, issue),
    ),
    enabled: issue.kind === "issue",
  })
  const detail = useQuery(
    panelQuery(queryClient, "issue-detail", issue, () => fetchCardDetail(queryClient, issue)),
  )
  // What the panel shows of each read, by the session's refusals and its record of the read under
  // the key it has now (`panelShown`), whatever comment was stored on it since, and the member's
  // Retry of each notice, on its way only while a read it sent of a key the notice names now is:
  // never one of a name the issue had before.
  const refusals = useRefusals()
  const body = panelShown(
    refusals,
    queryClient,
    issueRead("issue-detail", issue),
    detail.data,
    panelReads(issue),
  )
  const shownPulls = panelShown(refusals, queryClient, issueRead("issue-pulls", issue), pulls.data)
  const retry = usePanelRetry()
  // Null while the session keeps a refusal of the name or the newest word of it names another
  // repository (`forgejoUrl`): the panel links nothing to Forgejo and says why. A referencing pull
  // request, and a description's or comment's link into a repository, go by their own names.
  const linkOf = useForgejoLinks()
  const url = linkOf(issue)
  // Each text's links into the repository carry the name Forgejo rendered it under: the
  // description the name the panel reads the issue by, and a comment its own, which a comment
  // saved under another name keeps (`storeDetailComment`). Each link is decided by that name and
  // id and the issue or pull request it opens, as any other link to that page.
  const unlinked = (rendered: RenderedUnder) => unlinkedIn(linkOf, issue, rendered)
  const readUnder = { repo: `${issue.owner}/${issue.repo}`, repoId: issue.repoId }
  // The description and comments as the last read answered them, while no refusal came since, and
  // the failure of the read since.
  const answer = body.shows === "answer" ? body.answer : undefined
  const refreshFailed = body.shows === "answer" ? body.refreshFailed : null
  const heading = useRef<HTMLHeadingElement>(null)
  const layer = useRef<HTMLDivElement>(null)
  const wide = useSyncExternalStore(subscribeWide, () => wideQuery.matches)
  const beside = placement === "beside"
  const modal = !beside || !wide
  useInertOutside(modal, layer, restoreFocus)

  // Focus the heading when the panel opens or shows another issue, so screen readers announce it;
  // not when a read gives the same issue its repository's new name, which would take focus from
  // the comment box.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs again for each issue shown
  useEffect(() => {
    heading.current?.focus({ preventScroll: true })
  }, [issue.repoId, issue.number])

  return (
    <div ref={layer} data-card-panel="">
      {/*
        A modal panel covers the page; a tap beside it closes it. The press keeps focus in the
        panel, or the page's focusable container would take it and closing could not return it.
      */}
      <div
        aria-hidden="true"
        onMouseDown={(event) => event.preventDefault()}
        onClick={onClose}
        className={
          beside
            ? "fixed inset-0 z-30 animate-fade-in bg-zinc-950/30 lg:hidden"
            : "fixed inset-0 z-30 animate-fade-in bg-zinc-950/30"
        }
      />
      {/* biome-ignore lint/a11y/noStaticElementInteractions: the role, set below, is dialog or complementary */}
      <div
        {...{
          role: modal ? "dialog" : "complementary",
          "aria-modal": modal || undefined,
          "aria-label": `${name} details`,
        }}
        onKeyDown={(event) => loopFocus(event, modal)}
        className={`fixed inset-y-0 right-0 z-40 flex w-full animate-slide-in flex-col border-zinc-200 bg-white shadow-pop sm:w-[32rem] ${
          beside ? "lg:border-l lg:absolute lg:rounded-tl-xl lg:border-t" : "sm:border-l"
        } dark:border-zinc-800 dark:bg-zinc-950`}
      >
        <div className="flex h-14 shrink-0 items-center gap-1 border-b border-zinc-200/70 pr-2 pl-4 dark:border-zinc-800">
          <span className="flex min-w-0 items-center gap-2 text-sm text-zinc-600 dark:text-zinc-400">
            <span className="min-w-0 font-medium">{reference}</span>
            {issue.closed && (
              <span className="inline-flex items-center gap-1 rounded-md bg-zinc-100 px-1.5 py-0.5 text-xs font-medium text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                <IssueClosedIcon className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                Closed
              </span>
            )}
          </span>
          <span className="ml-auto flex items-center gap-0.5">
            {headerControls}
            {url !== null && (
              <>
                <button
                  type="button"
                  onClick={() => copyIssueLink(toast, url, issue.kind)}
                  aria-label={issue.kind === "pull" ? "Copy pull request link" : "Copy issue link"}
                  title={issue.kind === "pull" ? "Copy pull request link" : "Copy issue link"}
                  className={buttonClass.icon}
                >
                  <LinkIcon />
                </button>
                <a
                  href={url}
                  target="_blank"
                  rel="noreferrer"
                  aria-label="Open in Forgejo"
                  title="Open in Forgejo (O)"
                  className={buttonClass.icon}
                >
                  <ExternalIcon />
                </a>
              </>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close details"
              title="Close (Esc)"
              className={buttonClass.icon}
            >
              <XIcon />
            </button>
          </span>
        </div>
        <div data-scroll="" className="scroll-thin min-h-0 flex-1 overflow-y-auto">
          <div className="px-6 pt-5 pb-8">
            <h2
              ref={heading}
              tabIndex={-1}
              className="text-xl leading-7 font-semibold tracking-tight text-balance break-words text-zinc-900 focus:outline-none dark:text-zinc-50"
            >
              {issue.title}
            </h2>
            {url === null && (
              <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
                Another repository now has the name {issue.owner}/{issue.repo}, so Tabulo cannot
                link to this {issue.kind === "pull" ? "pull request" : "issue"} in Forgejo.
              </p>
            )}

            <dl className="mt-6 grid grid-cols-[6.5rem_1fr] items-start gap-x-3 gap-y-2.5 pointer-coarse:gap-y-1">
              {properties}
            </dl>

            {issue.kind === "pull" ? (
              url !== null && (
                <a href={url} target="_blank" rel="noreferrer" className={`mt-6 ${forgejoLink}`}>
                  Files, review comments, and checks
                  <ExternalIcon className="size-3.5" />
                  <span className="sr-only"> (opens in Forgejo)</span>
                </a>
              )
            ) : (
              <PullRequestList
                issue={issue}
                shown={shownPulls}
                retry={retry}
                url={url}
                linkOf={linkOf}
              />
            )}

            {body.shows === "refused" || body.shows === "failed" ? (
              <ErrorNotice
                bare
                title="Could not load the description and comments"
                onRetry={() => void retry.press(body.retry)}
                retrying={retry.onItsWay(body.retry)}
                className="mt-8"
              >
                {body.message ?? undefined}
              </ErrorNotice>
            ) : (
              <>
                {refreshFailed !== null && (
                  <ErrorNotice
                    bare
                    tone="warning"
                    title="Could not refresh the description and comments"
                    onRetry={() => void retry.press(refreshFailed.retry)}
                    retrying={retry.onItsWay(refreshFailed.retry)}
                    className="mt-8"
                  >
                    {`These were loaded ${relativeTime(new Date(refreshFailed.loadedAt).toISOString())}, so newer comments may be missing. ${refreshFailed.message}`}
                  </ErrorNotice>
                )}
                <section aria-labelledby="card-description" className="mt-8">
                  <h3 id="card-description" className={sectionTitle}>
                    Description
                  </h3>
                  <div className="mt-3">
                    {answer !== undefined ? (
                      answer.bodyHtml.trim() === "" ? (
                        <p className="text-sm text-zinc-500 italic dark:text-zinc-400">
                          No description provided.
                        </p>
                      ) : (
                        <Rendered html={answer.bodyHtml} unlinked={unlinked(readUnder)} />
                      )
                    ) : (
                      <div role="status" className="space-y-2">
                        <span className="sr-only">Loading the description and comments</span>
                        {["w-11/12", "w-full", "w-3/4", "w-5/6"].map((width) => (
                          <div
                            key={width}
                            className={`h-3.5 animate-shimmer rounded bg-zinc-200 dark:bg-zinc-800 ${width}`}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                </section>

                <section aria-labelledby="card-comments" className="mt-8">
                  <h3
                    id="card-comments"
                    className={`${sectionTitle} flex w-fit items-center gap-2`}
                  >
                    Comments
                    {answer !== undefined && (
                      <span className="font-medium text-zinc-500 tabular-nums dark:text-zinc-400">
                        {answer.commentCount}
                      </span>
                    )}
                  </h3>
                  {url !== null &&
                    answer !== undefined &&
                    answer.commentCount > answer.comments.length && (
                      <a
                        href={url}
                        target="_blank"
                        rel="noreferrer"
                        className="mt-3 flex items-center gap-1.5 text-xs font-medium text-indigo-700 hover:underline dark:text-indigo-300"
                      >
                        {answer.commentCount - answer.comments.length} earlier comments in Forgejo
                        <ExternalIcon className="size-3.5" />
                      </a>
                    )}
                  <ol className="mt-3 space-y-4">
                    {(answer?.comments ?? []).map((item) => (
                      <li key={item.id} className="flex gap-3">
                        <Avatar url={item.author.avatarUrl} name={item.author.login} size="sm" />
                        <div className="min-w-0 flex-1">
                          <p className="flex items-baseline gap-2 text-xs">
                            <span className="font-semibold text-zinc-800 dark:text-zinc-200">
                              {item.author.login}
                            </span>
                            <time
                              dateTime={item.createdAt}
                              title={absoluteTime(item.createdAt)}
                              className="text-zinc-500 dark:text-zinc-400"
                            >
                              {relativeTime(item.createdAt)}
                            </time>
                          </p>
                          <div className="mt-1 rounded-xl rounded-tl-sm bg-zinc-50 px-3 py-2 dark:bg-zinc-900">
                            {item.bodyHtml.trim() === "" ? (
                              <p className="text-sm text-zinc-500 italic dark:text-zinc-400">
                                No text.
                              </p>
                            ) : (
                              <Rendered html={item.bodyHtml} unlinked={unlinked(item)} />
                            )}
                          </div>
                        </div>
                      </li>
                    ))}
                  </ol>
                  {answer !== undefined && answer.comments.length === 0 && (
                    <p className="mt-3 text-sm text-zinc-500 dark:text-zinc-400">
                      No comments yet.
                    </p>
                  )}
                  {canComment && (
                    <div className="mt-4">
                      <CommentBox
                        key={panelMountKey(issue)}
                        issue={issue}
                        ready={answer !== undefined}
                        onCommented={onCommented}
                      />
                    </div>
                  )}
                </section>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
