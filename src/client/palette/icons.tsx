import type { ReactNode } from "react"
import type { GlyphName } from "./item.ts"

const Icon = ({ children, className }: { children: ReactNode; className?: string }) => (
  <svg
    aria-hidden="true"
    viewBox="0 0 20 20"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className ?? "size-4"}
  >
    {children}
  </svg>
)

const GLYPHS = {
  dashboard: (
    <>
      <rect x="3" y="3" width="6" height="7" rx="1.25" />
      <rect x="11" y="3" width="6" height="4" rx="1.25" />
      <rect x="11" y="9" width="6" height="8" rx="1.25" />
      <rect x="3" y="12" width="6" height="5" rx="1.25" />
    </>
  ),
  board: (
    <>
      <rect x="3" y="3.5" width="4" height="13" rx="1.25" />
      <rect x="8.5" y="3.5" width="4" height="8" rx="1.25" />
      <rect x="14" y="3.5" width="3" height="10.5" rx="1.25" />
    </>
  ),
  plan: (
    <>
      <path d="M3.5 5h13M3.5 10h9.5M3.5 15h5.5" />
    </>
  ),
  insights: (
    <>
      <path d="M3.5 3.5v13h13" />
      <path d="m6.5 12.5 3-3.5 2.5 2 4-5" />
    </>
  ),
  // A stack of work, not a flag: the milestone glyph is a flag, and cards show both.
  epics: (
    <>
      <path d="M10 3 16.5 6.5 10 10 3.5 6.5Z" />
      <path d="m3.5 10 6.5 3.5 6.5-3.5" />
      <path d="m3.5 13.5 6.5 3.5 6.5-3.5" />
    </>
  ),
  repository: (
    <>
      <path d="M5 3.5h9.5a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H5a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 5 3.5Z" />
      <path d="M3.5 14a1.5 1.5 0 0 1 1.5-1.5h10.5M7.5 6.5h4" />
    </>
  ),
  external: (
    <>
      <path d="M8 4.5H5a1.5 1.5 0 0 0-1.5 1.5v9A1.5 1.5 0 0 0 5 16.5h9a1.5 1.5 0 0 0 1.5-1.5v-3" />
      <path d="M11.5 3.5h5v5M16.5 3.5 9.5 10.5" />
    </>
  ),
  system: (
    <>
      <rect x="2.5" y="3.5" width="15" height="10" rx="1.5" />
      <path d="M7 16.5h6M10 13.5v3" />
    </>
  ),
  light: (
    <>
      <circle cx="10" cy="10" r="3.25" />
      <path d="M10 2.5v1.5M10 16v1.5M2.5 10H4M16 10h1.5M4.7 4.7l1.06 1.06M14.24 14.24l1.06 1.06M4.7 15.3l1.06-1.06M14.24 5.76l1.06-1.06" />
    </>
  ),
  dark: <path d="M16.5 12.2A6.75 6.75 0 0 1 7.8 3.5a6.75 6.75 0 1 0 8.7 8.7Z" />,
  link: (
    <>
      <path d="M8.5 11.5a3 3 0 0 0 4.24 0l2.5-2.5a3 3 0 0 0-4.24-4.24L10 5.5" />
      <path d="M11.5 8.5a3 3 0 0 0-4.24 0l-2.5 2.5a3 3 0 0 0 4.24 4.24L10 14.5" />
    </>
  ),
  keyboard: (
    <>
      <rect x="2.5" y="5" width="15" height="10" rx="1.75" />
      <path d="M5.5 8h.01M8.5 8h.01M11.5 8h.01M14.5 8h.01M6.5 12h7" />
    </>
  ),
  signout: (
    <>
      <path d="M8 3.5H5.5A1.5 1.5 0 0 0 4 5v10a1.5 1.5 0 0 0 1.5 1.5H8" />
      <path d="M12 6.5 15.5 10 12 13.5M15.5 10H8" />
    </>
  ),
  issue: (
    <>
      <circle cx="10" cy="10" r="6.5" />
      <circle cx="10" cy="10" r="1.25" fill="currentColor" />
    </>
  ),
  pull: (
    <>
      <circle cx="5" cy="4.5" r="1.75" />
      <circle cx="5" cy="15.5" r="1.75" />
      <circle cx="15" cy="15.5" r="1.75" />
      <path d="M5 6.25v7.5M15 13.75V8a2.5 2.5 0 0 0-2.5-2.5H10M11.75 3.75 10 5.5l1.75 1.75" />
    </>
  ),
  recent: (
    <>
      <circle cx="10" cy="10" r="6.5" />
      <path d="M10 6.5V10l2.5 1.5" />
    </>
  ),
  plus: <path d="M10 4.5v11M4.5 10h11" />,
  refresh: (
    <>
      <path d="M15.5 9.5a5.5 5.5 0 0 0-9.9-3.1L4 8" />
      <path d="M4 4v4h4" />
      <path d="M4.5 10.5a5.5 5.5 0 0 0 9.9 3.1L16 12" />
      <path d="M16 16v-4h-4" />
    </>
  ),
  search: (
    <>
      <circle cx="9" cy="9" r="5.5" />
      <path d="m13.25 13.25 3.25 3.25" />
    </>
  ),
  person: (
    <>
      <circle cx="10" cy="7" r="3" />
      <path d="M4.5 16.5a5.5 5.5 0 0 1 11 0" />
    </>
  ),
  tag: (
    <>
      <path d="M3.5 4.5v4.6a1 1 0 0 0 .3.7l6.4 6.4a1 1 0 0 0 1.4 0l4.6-4.6a1 1 0 0 0 0-1.4L9.8 3.8a1 1 0 0 0-.7-.3H4.5a1 1 0 0 0-1 1Z" />
      <circle cx="7" cy="7" r="1" fill="currentColor" />
    </>
  ),
  milestone: (
    <>
      <path d="M10 3.5v13" />
      <path d="M10 4.5h5l1.5 2-1.5 2h-5" />
    </>
  ),
  clear: (
    <>
      <path d="M3.5 5h13l-5 6v4.5l-3 1.5v-6Z" />
      <path d="m13.5 13.5 3 3m0-3-3 3" />
    </>
  ),
  settings: (
    <>
      <path d="M3.5 6h6.5M14 6h2.5M3.5 14h2.5M10 14h6.5" />
      <circle cx="12" cy="6" r="2" />
      <circle cx="8" cy="14" r="2" />
    </>
  ),
} as const satisfies Record<GlyphName, ReactNode>

export const Glyph = ({ name, className }: { name: GlyphName; className?: string }) => (
  <Icon {...(className === undefined ? {} : { className })}>{GLYPHS[name]}</Icon>
)

export const SearchIcon = ({ className }: { className?: string }) => (
  <Glyph name="search" {...(className === undefined ? {} : { className })} />
)
