import { type PointerEvent as ReactPointerEvent, useCallback, useRef, useState } from "react"
import { type FocusedItems, useFocusFollows } from "../ui/use-focus-follows.ts"
import {
  type BoardActivity,
  type BoardSeen,
  landHold,
  NO_HOLD,
  nextHold,
  nextSeen,
  type ShownBoard,
  shownThrough,
  type VisibleOn,
} from "./board-view.ts"

/** How long after a touch or a scroll the person still counts as using the columns. */
const RECENT_MS = 1000

/**
 * Whether the person is using the columns that `ref` and `handlers` mark: a mouse or pen over
 * them, or a touch or a scroll in them within the last second. Focus does not count, or a click
 * would hold the board for good.
 */
export const useColumnsInUse = () => {
  const [pointerOver, setPointerOver] = useState(false)
  const [recent, setRecent] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  const touched = useCallback(() => {
    setRecent(true)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setRecent(false), RECENT_MS)
  }, [])
  const ref = useCallback(
    (element: HTMLElement | null) => {
      if (element === null) return
      // React's onScroll does not bubble, so a column list's scroll is caught natively.
      element.addEventListener("scroll", touched, { capture: true, passive: true })
      // The columns can go while the pointer is over them, as when no card matches the filters.
      return () => {
        element.removeEventListener("scroll", touched, { capture: true })
        window.clearTimeout(timer.current)
        setPointerOver(false)
        setRecent(false)
      }
    },
    [touched],
  )
  // React's pointer events, not the DOM's: a card's menu renders in a portal outside the columns,
  // and React counts it as inside them, so moving into the menu does not release the board.
  const handlers = {
    onPointerEnter: (event: ReactPointerEvent) => {
      if (event.pointerType !== "touch") setPointerOver(true)
    },
    onPointerLeave: (event: ReactPointerEvent) => {
      if (event.pointerType !== "touch") setPointerOver(false)
    },
    onPointerDown: (event: ReactPointerEvent) => {
      if (event.pointerType === "touch") touched()
    },
  }
  return { ref, handlers, inUse: pointerOver || recent }
}

const CARD_LINK = "a[data-card-link]"

/**
 * A card that changes column remounts, so keyboard focus follows its link to the new column; by
 * `cardMountKey`, so never to another repository's issue that took its key.
 */
const CARDS: FocusedItems = {
  keyOf: (focused) =>
    focused.matches(CARD_LINK)
      ? (focused.closest("[data-card-mount]")?.getAttribute("data-card-mount") ?? null)
      : null,
  linkOf: (key) =>
    document.querySelector<HTMLElement>(`[data-card-mount="${CSS.escape(key)}"] ${CARD_LINK}`),
}

/**
 * The board to show, and the board's own read its cards came from (`read`), which judges with it
 * whether they are all (`unloadedColumns`). While the person uses it, layout changes, a change of
 * the active sprint among them, wait and content changes show at once; a write, and the read after
 * it, show as they come. `live` is the board as the projection shows it and `read` its own read,
 * `visibleOn` the board's filters on a board, by its own active sprint, and `fetched` whether the
 * board was read since the page opened. The page judges its cards by the sprint of the board it
 * shows (`visible`). `land` shows what waits and the board's next read at once, as Refresh does.
 */
export const useHeldBoard = (
  live: ShownBoard | undefined,
  read: ShownBoard | undefined,
  { fetched, ...activity }: BoardActivity & { readonly fetched: boolean },
  visibleOn: VisibleOn,
) => {
  const [hold, setHold] = useState(NO_HOLD)
  const next = nextHold(hold, live, read, activity, visibleOn)
  if (next !== hold) setHold(next)
  const { board: shown, read: listed } = shownThrough(next, live, read)
  const visible = shown === undefined ? () => false : visibleOn(shown)

  const now = { board: shown, following: next.following, fetched }
  const [seen, setSeen] = useState<BoardSeen>({ ...now, fetched: false, announcement: null })
  const told = nextSeen(seen, now, live, visibleOn)
  if (told !== seen) setSeen(told)

  useFocusFollows(shown, CARDS)
  const land = useCallback(() => setHold(landHold), [])
  return {
    shown,
    read: listed,
    visible,
    waiting: shown !== live,
    announcement: told.announcement,
    land,
  }
}
