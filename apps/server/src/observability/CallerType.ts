export const CALLER_TYPES = [
  "phone",
  "desktop_ui",
  "seat_mcp",
  "heartbeat_internal",
  "unknown",
] as const;

export type CallerType = (typeof CALLER_TYPES)[number];

/** Map validated WebSocket client surface metadata to a coarse trace label. */
export function callerTypeFromClientSurface(surface: unknown): CallerType {
  switch (surface) {
    case "mobile":
      return "phone";
    case "desktop":
    case "web":
      return "desktop_ui";
    default:
      return "unknown";
  }
}

/** Accept only the public categories that an HTTP UI may self-report. */
export function callerTypeFromBoardHttpHeader(value: string | undefined): CallerType {
  switch (value) {
    case "phone":
    case "desktop_ui":
      return value;
    default:
      return "unknown";
  }
}
