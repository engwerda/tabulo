import { type ReactNode, useEffect, useState, useSyncExternalStore } from "react"
import { Link } from "wouter"
import { DEFAULT_BOARD_ID } from "../../shared/api.ts"
import { type BoardView, boardViewHref, orgViewHref } from "../scope/views.ts"
import { sentence } from "../ui/ErrorNotice.tsx"
import { InfoIcon, KeyboardIcon, RefreshIcon } from "../ui/icons.tsx"
import { buttonClass, Kbd, Popover } from "../ui/primitives.tsx"

// The pieces around a board's contents: the clock and network hooks, the notices, the empty and
// missing states, and the options menu.

const subscribeOnline = (changed: () => void) => {
  window.addEventListener("online", changed)
  window.addEventListener("offline", changed)
  return () => {
    window.removeEventListener("online", changed)
    window.removeEventListener("offline", changed)
  }
}

/** Whether the browser has a network connection; writes wait while it has none. */
export const useOnline = () => useSyncExternalStore(subscribeOnline, () => navigator.onLine)

/** Re-renders every half minute so "updated 2 minutes ago" stays true. */
export const useNow = () => {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [])
  return now
}

/** A quiet line of information above the contents, such as what a viewer may not change. */
export const Notice = ({ children, className }: { children: ReactNode; className: string }) => (
  <div
    role="status"
    className={`flex items-start gap-2.5 rounded-xl border border-zinc-200 bg-white px-3.5 py-2.5 text-sm text-zinc-700 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-300 ${className}`}
  >
    <InfoIcon className="mt-0.5 size-4 text-zinc-400" />
    <div className="min-w-0 flex-1">{children}</div>
  </div>
)

export const EmptyBoard = ({
  title,
  children,
  action,
}: {
  title: string
  children: ReactNode
  action?: ReactNode
}) => (
  <div className="grid flex-1 place-items-center px-6 pb-16">
    <div className="max-w-sm text-center">
      <div className="mx-auto flex h-20 w-28 items-end justify-center gap-1.5 rounded-xl bg-gradient-to-b from-indigo-50 to-white p-3 ring-1 ring-indigo-100 dark:from-indigo-500/10 dark:to-transparent dark:ring-indigo-500/20">
        {[70, 45, 58].map((height) => (
          <span
            key={height}
            className="w-6 rounded-md bg-indigo-200/80 dark:bg-indigo-400/30"
            style={{ height: `${height}%` }}
          />
        ))}
      </div>
      <h2 className="mt-6 text-lg font-semibold tracking-tight">{title}</h2>
      <p className="mt-1.5 text-sm text-pretty text-zinc-600 dark:text-zinc-400">{children}</p>
      {action}
    </div>
  </div>
)

const NotFound = ({ title, children }: { title: string; children: ReactNode }) => (
  <div className="grid flex-1 place-items-center px-6 pb-16">
    <div className="max-w-sm text-center">
      <p className="text-sm font-semibold text-indigo-600 dark:text-indigo-400">404</p>
      <h2 className="mt-2 text-lg font-semibold tracking-tight">{title}</h2>
      {children}
    </div>
  </div>
)

export const OrgNotFound = ({ org, view }: { org: string; view: BoardView }) => (
  <NotFound title={`No organization named ${org}`}>
    <p className="mt-1.5 text-sm text-zinc-600 dark:text-zinc-400">
      It does not exist, or your Forgejo account cannot see it.
    </p>
    <Link href={orgViewHref(view)} className={`${buttonClass.primary} mt-6`}>
      Choose an organization
    </Link>
  </NotFound>
)

export const BoardNotFound = ({
  org,
  view,
  defaultName,
}: {
  org: string
  view: BoardView
  defaultName: string
}) => (
  <NotFound title="There is no such board">
    <p className="mt-1.5 text-sm text-zinc-600 dark:text-zinc-400">
      Someone may have deleted it, or the address is not quite right.
    </p>
    <Link
      href={boardViewHref(view, org, DEFAULT_BOARD_ID)}
      className={`${buttonClass.primary} mt-6`}
    >
      {view === "plan" ? `Open ${defaultName}'s plan` : `Open ${defaultName}`}
    </Link>
  </NotFound>
)

/** A text button inside a notice's sentence; on touch its hit area grows to 44px tall. */
const inlineAction =
  "relative font-medium pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:-inset-y-3 text-zinc-700 underline decoration-zinc-300 underline-offset-2 transition hover:text-zinc-900 hover:decoration-zinc-500 dark:text-zinc-300 dark:decoration-zinc-600 dark:hover:text-zinc-100"

export const FailedRepos = ({
  failures,
  named = false,
  action,
  onDismiss,
}: {
  failures: ReadonlyArray<{ readonly repo: string; readonly message: string }>
  named?: boolean
  action?:
    | { readonly label: string; readonly run: () => void; readonly pending?: boolean }
    | undefined
  onDismiss?: () => void
}) => (
  <>
    {named
      ? sentence(failures[0]?.message ?? "")
      : `${failures.map((failure) => `${failure.repo} (${failure.message})`).join(", ")}.`}
    {action !== undefined && (
      <>
        {" "}
        <button
          type="button"
          onClick={action.run}
          aria-disabled={action.pending || undefined}
          className={`${inlineAction} aria-disabled:opacity-60`}
        >
          {action.label}
        </button>
      </>
    )}
    {onDismiss !== undefined && (
      <>
        {action === undefined ? " " : <span aria-hidden="true"> · </span>}
        <button type="button" onClick={onDismiss} className={inlineAction}>
          Hide this
        </button>
      </>
    )}
  </>
)

const optionsMenuItem =
  "flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-sm text-zinc-700 transition pointer-coarse:min-h-11 hover:bg-zinc-100 focus-visible:bg-zinc-100 focus-visible:outline-none dark:text-zinc-300 dark:hover:bg-zinc-800 dark:focus-visible:bg-zinc-800"

/** A page's quieter actions: refreshing, which also says when the page was read, and help. */
export const OptionsMenu = ({
  name,
  updated,
  refreshing,
  onRefresh,
  onShortcuts,
  className = "",
}: {
  /** The menu's name, such as "Board options", which its button's label starts with. */
  name: string
  /** When the page was last read, in words; null before it first loads. */
  updated: string | null
  refreshing: boolean
  onRefresh: () => void
  onShortcuts: () => void
  className?: string
}) => (
  <Popover
    align="end"
    chevron={false}
    focusFirstItem
    containerClass={`relative ${className}`}
    accessibleLabel={`${name}${updated === null ? "" : `. ${updated}`}`}
    triggerClass={buttonClass.icon}
    panelClass="w-60 p-1"
    label={
      refreshing ? (
        <RefreshIcon className="size-4 animate-spin" />
      ) : (
        <svg aria-hidden="true" viewBox="0 0 16 16" className="size-4" fill="currentColor">
          <circle cx="3.5" cy="8" r="1.25" />
          <circle cx="8" cy="8" r="1.25" />
          <circle cx="12.5" cy="8" r="1.25" />
        </svg>
      )
    }
  >
    {(close) => (
      <div role="menu" aria-label={name}>
        <button
          type="button"
          role="menuitem"
          className={optionsMenuItem}
          onClick={() => {
            close()
            onRefresh()
          }}
        >
          <RefreshIcon className="size-4 text-zinc-500 dark:text-zinc-400" />
          <span className="flex min-w-0 flex-1 flex-col">
            Refresh
            {updated !== null && (
              <span className="text-xs text-zinc-500 dark:text-zinc-400">{updated}</span>
            )}
          </span>
          <span className="pointer-coarse:hidden">
            <Kbd>R</Kbd>
          </span>
        </button>
        <button
          type="button"
          role="menuitem"
          className={`${optionsMenuItem} pointer-coarse:hidden`}
          onClick={() => {
            close()
            onShortcuts()
          }}
        >
          <KeyboardIcon className="size-4 text-zinc-500 dark:text-zinc-400" />
          <span className="flex-1">Keyboard shortcuts</span>
          <Kbd>?</Kbd>
        </button>
      </div>
    )}
  </Popover>
)
