import { useEffect, useRef } from "react"

/**
 * Reports a drag's start and end to `onDragChange`, and its end once more as the drag surface
 * unmounts mid-drag, as when a filter takes it away during a keyboard drag, whose end it then
 * never sees.
 */
export const useDragReport = (onDragChange: (dragging: boolean) => void) => {
  const report = useRef(onDragChange)
  report.current = onDragChange
  const dragging = useRef(false)
  useEffect(
    () => () => {
      if (dragging.current) report.current(false)
    },
    [],
  )
  return (now: boolean) => {
    dragging.current = now
    report.current(now)
  }
}
