// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
/** True while the window is hidden, so the Issues poll skips its reads (#14). */
export const pollPaused = (): boolean =>
  typeof document !== "undefined" && document.visibilityState === "hidden";

/**
 * How often the Issues list re-reads (#14). Every poll costs one
 * server call per company project and is one of the server's biggest steady
 * loads, so lists refresh every 30 s; Refresh still
 * re-read at once.
 */
export const HUMAN_LIST_POLL_MS = 30_000;
