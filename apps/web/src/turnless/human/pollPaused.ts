// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
/** True while the window is hidden, so the Meetings and Issues polls skip their reads (#14). */
export const pollPaused = (): boolean =>
  typeof document !== "undefined" && document.visibilityState === "hidden";

/**
 * How often the Meetings and Issues lists re-read (#14). Every poll costs one
 * server call per company project and is one of the server's biggest steady
 * loads, so lists refresh every 30 s; Refresh and meeting actions still
 * re-read at once.
 */
export const HUMAN_LIST_POLL_MS = 30_000;
