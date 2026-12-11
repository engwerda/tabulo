import type { OrgQueue } from "../src/client/board/writes.ts"

/** An organization's writes when none is on its way and none has ended. */
export const NO_WRITES: OrgQueue = {
  pending: [],
  changing: [],
  failed: new Map(),
  listChanges: [],
  ended: new Map(),
  unplaced: [],
  created: new Map(),
}
