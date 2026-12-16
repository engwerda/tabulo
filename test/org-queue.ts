import type { OrgQueue } from "../src/client/board/writes.ts"

/** An organization's writes when none is on its way and none has ended. */
export const NO_WRITES: OrgQueue = {
  pending: [],
  changing: [],
  failed: new Map(),
  unplaced: [],
  created: new Map(),
  answers: new Map(),
  endings: new Map(),
  changedNothing: new Set(),
  changedAsSent: new Set(),
  unsettled: [],
  closedWhenSent: new Map(),
  movesAsSent: new Map(),
  sent: new Map(),
  sentFrom: new Map(),
}
