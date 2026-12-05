// Turnless values that cross a process or file boundary. Each has one source here.
// The turnless/modules .mjs files can't import TypeScript, so they keep their own
// literals and turnlessPolicy.test.ts fails if a literal drifts from this file.

/** The Board's title and body limits, shared by the MCP tools and the agent brief. */
export const BOARD_TITLE_MAX_CHARS = 200;
export const BOARD_BODY_MAX_CHARS = 16_000;

/** Company basics and agent notes. */
export const COMPANY_MAX_CHARS = 4_000;
export const NOTES_MAX_BYTES = 16 * 1024;

/** The delivery status file the server writes and the desktop health monitor reads. */
export const COORDINATION_STATUS_FILE = "coordination-status.json";
/** The desktop monitor treats a status file older than this as stale. */
export const COORDINATION_STATUS_STALE_MS = 60_000;

/** The relay bridge gives up on an upstream HTTP request after this long. */
export const RELAY_HTTP_TIMEOUT_MS = 60_000;
/** Margin the local origin keeps inside the relay's timeout, so the relay never fires first. */
export const RELAY_LOCAL_MARGIN_MS = 5_000;
/** Local requests end before the relay's own timeout gives up on them. */
export const RELAY_LOCAL_TIMEOUT_MS = RELAY_HTTP_TIMEOUT_MS - RELAY_LOCAL_MARGIN_MS;

/** Disk guard: bytes are decimal GB, as Finder reports them. */
const GB = 1_000_000_000;
/** A seat's scratch folder over this is reported to the seat and its reportsTo. */
export const DISK_SEAT_SOFT_QUOTA_BYTES = 10 * GB;
/** Free space under this starts a low-disk episode: administrators are alerted, new task starts on over-quota seats wait. */
export const DISK_LOW_FREE_BYTES = 25 * GB;
/** Free space must rise above this before a low-disk episode clears (hysteresis). */
export const DISK_CLEAR_FREE_BYTES = 30 * GB;
/** How often the disk guard measures, besides once at startup. */
export const DISK_CHECK_INTERVAL_MS = 10 * 60_000;
/** A seat's over-quota notice repeats at most this often while it stays over. */
export const DISK_RENOTIFY_MS = 24 * 60 * 60_000;
