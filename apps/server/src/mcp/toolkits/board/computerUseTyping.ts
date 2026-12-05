type TypeFailureReceipt = {
  failures: Array<{
    at: string;
    operation: string;
    detail: string;
    step?: string;
    exitCode?: number;
    stderrTail?: string;
    stdoutTail?: string;
  }>;
};

type ActionFailureReceipt = {
  failures: Array<{
    at: string;
    operation: string;
    detail: string;
    step?: string;
    exitCode?: number;
    stderrTail?: string;
    stdoutTail?: string;
  }>;
};

const appleAppValues = new Set(["Turnless", "sh.turnless.mobile", "turnless-mobile"]);
const emailAddress = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export function privateInputScreenshotIsFresh(input: {
  readonly lastScreenshotAt: number | undefined;
  readonly lastScreenshotActionCount: number | undefined;
  readonly actionCount: number;
  readonly now: number;
}): boolean {
  const age = input.lastScreenshotAt === undefined ? Number.POSITIVE_INFINITY : input.now - input.lastScreenshotAt;
  return input.lastScreenshotAt !== undefined && input.lastScreenshotActionCount === input.actionCount && age >= 0 && age <= 60_000;
}

export type ComputerStopFailureSummary = {
  readonly stopped: false;
  readonly cleanupPending: true;
  readonly machineId?: string;
  readonly removalConfirmed: boolean;
  readonly stopVerified: boolean;
  readonly terminalStopCompletion: "completed" | "unknown" | "failed";
  readonly diskErasure: "unknown";
  readonly finalBillingCutoff: "unknown";
  readonly reason: "removal_confirmed_terminal_status_unavailable" | "cleanup_unconfirmed" | "lease_cleanup_unconfirmed";
  readonly missingEvidence?: string;
};

export function computerStopFailureSummary(receipt: {
  readonly machineId?: string;
  readonly removalConfirmed?: boolean;
  readonly stopVerified?: boolean;
  readonly terminalStopCompletion?: "completed" | "unknown" | "failed";
  readonly diskErasure?: "unknown";
  readonly finalBillingCutoff?: "unknown";
  readonly missingEvidence?: string;
}): ComputerStopFailureSummary {
  const removalConfirmed = receipt.removalConfirmed === true;
  const missingEvidence = receipt.missingEvidence;
  return {
    stopped: false,
    cleanupPending: true,
    ...(receipt.machineId ? { machineId: receipt.machineId } : {}),
    removalConfirmed,
    stopVerified: receipt.stopVerified === true,
    terminalStopCompletion: receipt.terminalStopCompletion === "completed" ? "completed" : receipt.terminalStopCompletion === "failed" ? "failed" : "unknown",
    diskErasure: "unknown",
    finalBillingCutoff: "unknown",
    reason: missingEvidence ? "lease_cleanup_unconfirmed" : removalConfirmed ? "removal_confirmed_terminal_status_unavailable" : "cleanup_unconfirmed",
    ...(missingEvidence ? { missingEvidence } : {}),
  };
}

/**
 * Accept only the same local X display form that can map to /tmp/.X11-unix/X<n>.
 * The marker must be alone on its line, and exactly once; other lines (tool warnings) are ignored.
 * Terminal control sequences are dropped first: Boat's logout clear appends ESC[3J to the reply.
 */
export function privateInputDisplayFromWindowCheck(output: string): string | undefined {
  const matches = output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split(/\r?\n/).map((line) => line.trim().match(/^chrome-profile\|(:[0-9]+(?:\.[0-9]+)?)$/)).filter((match) => match !== null);
  return matches.length === 1 ? matches[0]![1] : undefined;
}

/** A bounded, character-limited view of a window-check reply that didn't parse, for the private receipt. */
export function windowCheckOutputDiagnostic(output: string): string {
  return `window check output (${output.length} chars): ${output.replace(/[^A-Za-z0-9 :|._/=-]/g, "?").slice(-200)}`;
}

export function buildAppWindowCheckCommand(processName: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(processName)) throw new Error("invalid app-window process name");
  return `wid=$(xdotool getactivewindow); pid=$(xdotool getwindowpid "$wid"); while [ "$pid" -gt 1 ]; do comm=$(ps -p "$pid" -o comm= | sed 's/^[[:space:]]*//;s/[[:space:]]*$//'); if [ "$comm" = '${processName}' ]; then case "$DISPLAY" in :[0-9]*|:[0-9]*.[0-9]*) printf 'app-window|%s|%s' "$DISPLAY" "$comm"; exit 0;; esac; exit 24; fi; pid=$(ps -p "$pid" -o ppid= | tr -d ' '); done; exit 23`;
}

export function buildDesktopPointerCommand(operation: "click" | "move" | "scroll", x: number, y: number, button?: number, clicks = 1): string {
  if (!Number.isInteger(x) || x < 0 || x >= 1920 || !Number.isInteger(y) || y < 0 || y >= 1080)
    throw new Error("desktop pointer coordinates are outside the screen");
  if (operation === "move") return `xdotool mousemove ${x} ${y}`;
  if (operation === "click") return `xdotool mousemove ${x} ${y} click ${button ?? 1}`;
  if (!Number.isInteger(button) || button! < 1 || button! > 10 || !Number.isInteger(clicks) || clicks < 1 || clicks > 20)
    throw new Error("invalid desktop scroll parameters");
  return `xdotool mousemove --sync ${x} ${y}; xdotool click --delay 80 --repeat ${clicks} ${button}`;
}

/** X11 wheel buttons are inverted from the sign convention used by computer_scroll. */
export function computerScrollButton(deltaY: number): 4 | 5 {
  return deltaY > 0 ? 5 : 4;
}

/** Hash the active window identity and title inside the desktop; never return title text. */
export function buildDesktopWindowFingerprintCommand(): string {
  return 'wid=$(xdotool getactivewindow) || exit 1; title=$(xdotool getwindowname "$wid") || exit 1; printf "%s:%s" "$wid" "$title" | sha256sum | cut -d " " -f 1';
}

export function desktopWindowFingerprint(output: string): string | undefined {
  const value = output.trim();
  return /^[a-f0-9]{64}$/.test(value) ? value : undefined;
}

export function privateRedactionsForWindow(input: {
  readonly redactions: ReadonlyArray<{ x: number; y: number; width: number; height: number }>;
  readonly storedFingerprint?: string;
  readonly currentFingerprint?: string;
}): { readonly redactions: ReadonlyArray<{ x: number; y: number; width: number; height: number }>; readonly clear: boolean } {
  const clear = input.redactions.length > 0 && input.storedFingerprint !== undefined &&
    input.currentFingerprint !== undefined && input.storedFingerprint !== input.currentFingerprint;
  return { redactions: clear ? [] : input.redactions, clear };
}

/** Private input masks must be small, on-screen field rectangles; broad bands can hide unrelated UI. */
export function privateFieldRedaction(rect: { x: number; y: number; width: number; height: number }, display = { width: 1920, height: 1080 }) {
  if (![rect.x, rect.y, rect.width, rect.height, display.width, display.height].every(Number.isInteger) ||
      rect.x < 0 || rect.y < 0 || rect.width < 24 || rect.height < 12 ||
      rect.width > 800 || rect.height > 96 || rect.x + rect.width > display.width || rect.y + rect.height > display.height)
    throw new Error("private-field mask must fit the visible field bounds");
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}

/** Do not let a stored field rectangle drift under scrolling or dragging page content. */
export function privateMaskRequiresClearBeforeViewportMotion(redactions: ReadonlyArray<unknown>): boolean {
  return redactions.length > 0;
}

/** A new private input replaces the old field rectangle instead of accumulating stale bands. */
export function privateFieldRedactionsForNewInput(rect: { x: number; y: number; width: number; height: number }) {
  return [privateFieldRedaction(rect)];
}

/**
 * Every box that received private typing stays masked in every later screenshot, across page
 * changes, until a confirmed clear on a non-secret page.
 */
export function typedFieldRedactionsAfterInput(
  previous: ReadonlyArray<{ x: number; y: number; width: number; height: number }>,
  added: ReadonlyArray<{ x: number; y: number; width: number; height: number }>,
) {
  const all = [...previous, ...added];
  return all.filter((rect, index) => all.findIndex((other) =>
    other.x === rect.x && other.y === rect.y && other.width === rect.width && other.height === rect.height) === index);
}

export function privateInputDisplayFromAppWindowCheck(output: string, processName: string): string | undefined {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(processName)) return undefined;
  const match = output.trim().match(/^app-window\|(:[0-9]+(?:\.[0-9]+)?)\|([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/);
  return match?.[2] === processName ? match[1] : undefined;
}

/** Apple sign-in accepts only an email-form account identifier or the app fields authorized for this job. */
// Phone (SMS) codes reach agents through a person, so they are typed as ordinary text.
export const smsCode = /^\d{4,8}$/;

export function appleOrdinaryTypeFailure(text: string): string | undefined {
  if (appleAppValues.has(text) || (text.length <= 254 && emailAddress.test(text)) || smsCode.test(text)) return undefined;
  return "The Apple setup job accepts only an email-form account identifier, its three pre-authorized app fields, or a phone code a person sent you through ordinary typing.";
}

export function recordComputerTypeFailure(receipt: TypeFailureReceipt, at: string, detail: string) {
  receipt.failures.push({ at, operation: "type", detail: detail.slice(0, 300) });
}

function sanitize(value: string, redact?: string) {
  let result = value.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (redact && redact.length >= 3) result = result.split(redact).join("[redacted]");
  return result;
}

/** Keep the actual bounded command failure while excluding the text being typed from the receipt. */
export function recordComputerActionFailure(
  receipt: ActionFailureReceipt,
  operation: string,
  at: string,
  cause: unknown,
  redact?: string,
): ActionFailureReceipt["failures"][number] {
  const diagnostic = typeof cause === "object" && cause !== null ? cause as Record<string, unknown> : {};
  const message = sanitize(cause instanceof Error ? cause.message : "Unknown desktop command failure", redact) || "Desktop command failed";
  const step = typeof diagnostic.step === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(diagnostic.step)
    ? diagnostic.step
    : "desktop_command";
  const exitCode = typeof diagnostic.exitCode === "number" && Number.isInteger(diagnostic.exitCode)
    ? diagnostic.exitCode
    : undefined;
  const stderrTail = typeof diagnostic.stderrTail === "string"
    ? sanitize(diagnostic.stderrTail, redact).slice(-240)
    : undefined;
  const stdoutTail = typeof diagnostic.stdoutTail === "string"
    ? sanitize(diagnostic.stdoutTail, redact).slice(-240)
    : undefined;
  const detail = [message, `step=${step}`, ...(exitCode === undefined ? [] : [`exit=${exitCode}`]), ...(stderrTail ? [`stderr=${stderrTail}`] : []), ...(stdoutTail ? [`stdout=${stdoutTail}`] : [])]
    .join(" ").slice(0, 500);
  const failure = {
    at,
    operation,
    detail,
    step,
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(stderrTail === undefined ? {} : { stderrTail }),
    ...(stdoutTail === undefined ? {} : { stdoutTail }),
  };
  receipt.failures.push(failure);
  return failure;
}

export function computerUseFailureText(toolName: string, safeTypeDetail?: string) {
  if (toolName === "computer_type" && safeTypeDetail) return safeTypeDetail.slice(0, 500);
  return "Computer-use action failed; details are in its private receipt.";
}
