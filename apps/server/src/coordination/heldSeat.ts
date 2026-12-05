// @effect-diagnostics nodeBuiltinImport:off
// A seat the new app wakes is held quiet here: while <root>/held-seats/<thread id> exists, no
// turn starts by itself in that thread. Read right before each start, so it holds at once,
// outlives a restart, and removing the file gives the seat back with everything that waited.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const heldSeat = (root: string | undefined, threadId: string): boolean =>
  root !== undefined &&
  /^[A-Za-z0-9-]+$/.test(threadId) &&
  NodeFS.existsSync(NodePath.join(root, "held-seats", threadId));
