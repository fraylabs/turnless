// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)

/**
 * Fault reports: an app tells our own error collector what went wrong, so the cause can be read
 * without anyone sending a log. Events use the open Sentry event format, which the collector
 * (GlitchTip) accepts on its store endpoint.
 *
 * Nothing here touches a platform API: the caller hands in `fetch`, a clock and a random source,
 * because the phone's engine has no global `crypto` and the same code runs on the phone, the
 * desktop app and our services.
 *
 * What leaves the device is the error's name, message and stack, the app's name and build, the
 * platform and the step that failed. Addresses, tokens, host names and query strings are masked
 * first. Thread text, file contents and account details are never read.
 */

export interface FaultTarget {
  /** The collector's store endpoint for one project. */
  readonly storeUrl: string;
  readonly publicKey: string;
}

export interface FaultContext {
  /** Which app is reporting: "phone", "desktop", or a service name. */
  readonly app: string;
  /** Version and build, such as "1.1.0 (25)". */
  readonly release: string;
  /** "ios", "android", "macos", "worker"… */
  readonly platform: string;
  readonly osVersion?: string | undefined;
}

export interface FaultReporterOptions {
  /** The project's DSN. Without one the reporter does nothing. */
  readonly dsn: string | null | undefined;
  readonly context: FaultContext;
  readonly fetch: (url: string, init: FaultRequest) => Promise<unknown>;
  /** Sixteen random bytes as 32 hex characters, for the event ID. */
  readonly randomHex: () => string;
  /** Milliseconds since the epoch. */
  readonly now: () => number;
}

export interface FaultRequest {
  readonly method: "POST";
  readonly headers: Record<string, string>;
  readonly body: string;
}

export type ReportFault = (error: unknown, where: string) => void;

/** A floor against a fault that repeats on every render: enough to see it, not a flood. */
export const MAX_FAULTS_PER_RUN = 20;
const MAX_MESSAGE_LENGTH = 400;
const MAX_FRAMES = 40;

/** Reads `https://<key>@host/<project>` into the store endpoint. Anything else is no target. */
export function parseFaultDsn(dsn: string | null | undefined): FaultTarget | null {
  const text = dsn?.trim();
  if (!text) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const project = url.pathname.replace(/^\/+|\/+$/g, "");
  if (url.protocol !== "https:" || !url.username || url.password || !/^\d+$/.test(project)) {
    return null;
  }
  return {
    storeUrl: `https://${url.host}/api/${project}/store/?sentry_key=${url.username}`,
    publicKey: url.username,
  };
}

/** Masks what could name a person, an account or a machine, then cuts the text to length. */
export function scrubFaultText(text: string, maxLength: number = MAX_MESSAGE_LENGTH): string {
  return (
    text
      .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/g, "[token]")
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, "[address]")
      .replace(
        /\b([a-z][a-z0-9+.-]*):\/\/[^\s/"'<>)]+([^\s"'<>)?#]*)[^\s"'<>)]*/gi,
        "$1://[host]$2",
      )
      .replace(/\b(?:[a-z0-9-]+\.)+(?:ts\.net|turnless\.sh|local)\b/gi, "[host]")
      .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "[ip]")
      .replace(/(\/(?:Users|home)\/)[^/\s:]+/g, "$1[user]")
      // No "/" in this class, so a file path in a stack line stays readable.
      .replace(/[A-Za-z0-9+_=-]{24,}/g, "[long]")
      .slice(0, maxLength)
  );
}

interface FaultFrame {
  readonly function: string;
  readonly filename: string;
  readonly lineno?: number;
  readonly colno?: number;
}

/** Reads "at name (file:line:col)" stacks (V8 and Hermes), oldest call first as the format asks. */
export function parseFaultStack(stack: string | undefined): ReadonlyArray<FaultFrame> {
  if (!stack) return [];
  const frames: FaultFrame[] = [];
  for (const line of stack.split("\n")) {
    const match =
      /^\s*at (?:(.*?) \((?:address at )?(.*?)(?::(\d+))?(?::(\d+))?\)|(.*?)(?::(\d+))?(?::(\d+))?)\s*$/.exec(
        line,
      );
    if (!match) continue;
    const name = match[1] ?? "?";
    const file = match[2] ?? match[5] ?? "?";
    const lineNumber = Number(match[3] ?? match[6]);
    const column = Number(match[4] ?? match[7]);
    frames.push({
      function: scrubFaultText(name, 120),
      filename: scrubFaultText(file, 200),
      ...(Number.isFinite(lineNumber) && lineNumber > 0 ? { lineno: lineNumber } : {}),
      ...(Number.isFinite(column) && column > 0 ? { colno: column } : {}),
    });
    if (frames.length === MAX_FRAMES) break;
  }
  return frames.toReversed();
}

function faultName(error: unknown): string {
  if (error instanceof Error) return scrubFaultText(error.name || "Error", 80);
  return typeof error;
}

function faultMessage(error: unknown): string {
  if (error instanceof Error) return scrubFaultText(error.message);
  if (typeof error === "string") return scrubFaultText(error);
  return "A value that is not an Error was thrown.";
}

export function buildFaultEvent(
  error: unknown,
  where: string,
  context: FaultContext,
  nowMs: number,
  eventId: string,
): Record<string, unknown> {
  const frames = parseFaultStack(error instanceof Error ? error.stack : undefined);
  return {
    event_id: eventId,
    timestamp: nowMs / 1000,
    platform: "javascript",
    level: "error",
    release: `${context.app}@${context.release}`,
    tags: {
      app: context.app,
      where: scrubFaultText(where, 80),
      os: context.platform,
      ...(context.osVersion ? { os_version: scrubFaultText(context.osVersion, 40) } : {}),
    },
    exception: {
      values: [
        {
          type: faultName(error),
          value: faultMessage(error),
          ...(frames.length > 0 ? { stacktrace: { frames } } : {}),
        },
      ],
    },
  };
}

/**
 * Makes the one function an app calls where something failed. It never throws and never waits:
 * a report that cannot be sent is dropped, because reporting must not add a second fault.
 */
export function createFaultReporter(options: FaultReporterOptions): ReportFault {
  const target = parseFaultDsn(options.dsn);
  let sent = 0;
  return (error, where) => {
    if (target === null || sent >= MAX_FAULTS_PER_RUN) return;
    sent += 1;
    try {
      const event = buildFaultEvent(
        error,
        where,
        options.context,
        options.now(),
        options.randomHex(),
      );
      void options
        .fetch(target.storeUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(event),
        })
        .catch(() => undefined);
    } catch {
      // Dropped: see above.
    }
  };
}

/** The runtime's hook for errors nothing caught (React Native's `ErrorUtils`). */
export interface UncaughtErrorHooks {
  getGlobalHandler(): ((error: unknown, isFatal?: boolean) => void) | undefined;
  setGlobalHandler(handler: (error: unknown, isFatal?: boolean) => void): void;
}

/**
 * Reports errors nothing caught, then hands them to the handler that was there before, so the
 * app behaves exactly as it did. A fatal one may end the app before its report is sent.
 */
export function reportUncaughtFaults(
  hooks: UncaughtErrorHooks | undefined,
  report: ReportFault,
): void {
  if (!hooks) return;
  const previous = hooks.getGlobalHandler();
  hooks.setGlobalHandler((error, isFatal) => {
    report(error, isFatal ? "uncaught, fatal" : "uncaught");
    previous?.(error, isFatal);
  });
}
