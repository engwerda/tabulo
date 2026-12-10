import type { ShortcutSection } from "../palette/ShortcutsDialog.tsx"

/** The Plan page's keys, which PlanPage and its rows handle; the preview adds its own. */
export const PLAN_SHORTCUTS: ReadonlyArray<ShortcutSection> = [
  {
    title: "Plan",
    rows: [{ keys: ["R"], label: "Refresh the plan" }],
  },
  {
    title: "Issues",
    rows: [
      { keys: ["Tab"], label: "Go from the backlog to New" },
      { keys: ["↑", "↓"], label: "Go to another issue in the list" },
      { keys: ["←", "→"], label: "Go to the other list" },
      { keys: ["Home", "End"], label: "First or last issue in the list" },
      { keys: ["↵"], label: "Open the issue's preview" },
      { keys: ["."], label: "Open the issue's menu" },
      { keys: ["Space"], label: "Pick the issue up, then drop it" },
      {
        keys: ["←", "↑", "↓", "→"],
        label: "Move a picked-up issue within its list, or between the sprints and the backlog",
      },
      { keys: ["Esc"], label: "Cancel a move" },
    ],
  },
]
