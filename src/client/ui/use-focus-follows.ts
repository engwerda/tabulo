import { useEffect, useLayoutEffect, useRef } from "react"

/** The items of a page that keyboard focus follows across redraws. */
export type FocusedItems = {
  /** The item a focused element belongs to, or null for an element focus does not follow. */
  readonly keyOf: (focused: Element) => string | null
  /** Where focus goes when it follows the item `key`. */
  readonly linkOf: (key: string) => HTMLElement | null
}

/**
 * When `shown` changes and the redraw removed the element that had keyboard focus, as an item that
 * moves to another list remounts, focus goes to that item's link if the page still shows it. Only
 * keyboard focus follows: focusing a mouse user's item again would scroll the page under the
 * pointer. `items` must keep its identity across renders.
 */
export const useFocusFollows = (shown: unknown, items: FocusedItems) => {
  const focused = useRef<{ readonly key: string; readonly element: Element } | null>(null)
  useEffect(() => {
    const focusIn = (event: FocusEvent) => {
      const element =
        event.target instanceof Element && event.target.matches(":focus-visible")
          ? event.target
          : null
      const key = element === null ? null : items.keyOf(element)
      focused.current = element === null || key === null ? null : { key, element }
    }
    // Clicking away leaves focus on the page with the element still there; only a removed element
    // is remembered, whether or not the browser reports its removal as a focus change.
    const focusOut = (event: FocusEvent) => {
      if (event.relatedTarget !== null) return
      const element = event.target
      queueMicrotask(() => {
        if (focused.current?.element === element && focused.current.element.isConnected) {
          focused.current = null
        }
      })
    }
    document.addEventListener("focusin", focusIn)
    document.addEventListener("focusout", focusOut)
    return () => {
      document.removeEventListener("focusin", focusIn)
      document.removeEventListener("focusout", focusOut)
    }
  }, [items])
  const previous = useRef(shown)
  useLayoutEffect(() => {
    const landed = previous.current !== shown
    previous.current = shown
    const last = focused.current
    if (last === null || last.element.isConnected) return
    focused.current = null
    const active = document.activeElement
    if (!landed || (active !== null && active !== document.body)) return
    items.linkOf(last.key)?.focus()
  })
}
