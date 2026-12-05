import { SECRET_FILE } from "./computerUpload.ts";

const shellWord = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

const sensitiveShellCheck = `case "$resolved" in */.git/*) echo upload_file_sensitive_name; exit 27;; esac; if printf '%s\\n' "$resolved" | grep -Eiq -- ${shellWord(SECRET_FILE.source)}; then echo upload_file_sensitive_name; exit 27; fi`;
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;

export function isAllowedComputerUploadPath(value: string): boolean {
  if (value.length < 1 || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value) || !value.startsWith("/home/user/")) return false;
  const segments = value.split("/");
  if (segments.some((segment) => segment === "..")) return false;
  return !segments.includes(".git") && !SECRET_FILE.test(value);
}

export function buildComputerUploadChooserCommand(input: {
  path: string;
  profile?: string;
  x: number;
  y: number;
}): string {
  if (!isAllowedComputerUploadPath(input.path) || !Number.isInteger(input.x) || input.x < 0 || input.x >= 1920 ||
      !Number.isInteger(input.y) || input.y < 0 || input.y >= 1080 ||
      (input.profile !== undefined && !/^turnless-cu-(?:site-[a-f0-9]{24}|apple-profile|stripe-profile)$/.test(input.profile))) {
    throw new Error("invalid computer upload request");
  }
  const profileCheck = input.profile
    ? `case "$args" in *--user-data-dir=/dev/shm/${input.profile}*) chrome_profile=1;; esac`
    : `case "$comm" in chrome|google-chrome) chrome_profile=1;; esac`;
  return [
    "set -eu",
    `candidate=${shellWord(input.path)}`,
    'resolved=$(realpath -e -- "$candidate" 2>/dev/null) || { echo upload_file_missing; exit 25; }',
    'case "$resolved" in /home/user/*) ;; *) echo upload_file_path_denied; exit 24;; esac',
    '[ -f "$resolved" ] && [ -r "$resolved" ] || { echo upload_file_not_readable; exit 26; }',
    sensitiveShellCheck,
    `size=$(stat -c '%s' -- "$resolved" 2>/dev/null) || { echo upload_file_stat_failed; exit 28; }; case "$size" in ''|*[!0-9]*) echo upload_file_stat_failed; exit 28;; esac; [ "$size" -le ${MAX_UPLOAD_BYTES} ] || { echo upload_file_too_large; exit 29; }`,
    'wid=$(xdotool getactivewindow 2>/dev/null) || { echo managed_chrome_not_active; exit 30; }',
    'chrome_window=$wid',
    'pid=$(xdotool getwindowpid "$wid" 2>/dev/null) || { echo managed_chrome_not_active; exit 30; }',
    'chrome_profile=0; while [ "$pid" -gt 1 ]; do comm=$(ps -p "$pid" -o comm= 2>/dev/null | tr -d " ") || comm=""; args=$(ps -p "$pid" -o args= 2>/dev/null) || args=""; ' + profileCheck + '; [ "$chrome_profile" -eq 1 ] && break; pid=$(ps -p "$pid" -o ppid= 2>/dev/null | tr -d " ") || pid=0; [ -n "$pid" ] || pid=0; done; [ "$chrome_profile" -eq 1 ] || { echo managed_chrome_not_active; exit 30; }',
    `xdotool mousemove --sync ${input.x} ${input.y} click 1`,
    'chooser=0; for n in $(seq 1 50); do wid=$(xdotool getactivewindow 2>/dev/null || true); title=$(xdotool getwindowname "$wid" 2>/dev/null || true); case "$title" in Open|"Open File"|"Open Files"|"Select File"|"Select Files"|"Choose a File"|"Choose Files") chooser=1;; Open*|Select*|Choose*|*File*|*file*) [ "$wid" != "$chrome_window" ] && chooser=1;; esac; [ "$chooser" -eq 1 ] && break; sleep 0.1; done; [ "$chooser" -eq 1 ] || { echo upload_chooser_not_open; exit 31; }',
    'case "$DISPLAY" in :[0-9]*|:[0-9]*.[0-9]*) printf "upload_chooser_ready|%s" "$DISPLAY";; *) echo upload_display_unavailable; exit 32;; esac',
  ].join("\n");
}

export function buildComputerUploadSelectionCommand(profile?: string): string {
  if (profile !== undefined && !/^turnless-cu-(?:site-[a-f0-9]{24}|apple-profile|stripe-profile)$/.test(profile)) {
    throw new Error("invalid computer upload profile");
  }
  const profileCheck = profile
    ? `case "$args" in *--user-data-dir=/dev/shm/${profile}*) chrome_profile=1;; esac`
    : `case "$comm" in chrome|google-chrome) chrome_profile=1;; esac`;
  return [
    'case "$DISPLAY" in :[0-9]*|:[0-9]*.[0-9]*) ;; *) echo upload_display_unavailable; exit 32;; esac',
    'chooser_window=$(xdotool getactivewindow 2>/dev/null) || { echo upload_selection_unconfirmed; exit 33; }; chooser_title=$(xdotool getwindowname "$chooser_window" 2>/dev/null || true); xdotool key --clearmodifiers Return',
    'selection_confirmed=0; for n in $(seq 1 50); do wid=$(xdotool getactivewindow 2>/dev/null || true); title=$(xdotool getwindowname "$wid" 2>/dev/null || true); if [ "$wid" = "$chooser_window" ] && [ "$title" = "$chooser_title" ]; then sleep 0.1; continue; fi; pid=$(xdotool getwindowpid "$wid" 2>/dev/null || echo 0); chrome_profile=0; while [ "$pid" -gt 1 ]; do comm=$(ps -p "$pid" -o comm= 2>/dev/null | tr -d " ") || comm=""; args=$(ps -p "$pid" -o args= 2>/dev/null) || args=""; ' + profileCheck + '; [ "$chrome_profile" -eq 1 ] && break; pid=$(ps -p "$pid" -o ppid= 2>/dev/null | tr -d " ") || pid=0; [ -n "$pid" ] || pid=0; done; if [ "$chrome_profile" -eq 1 ]; then selection_confirmed=1; break; fi; sleep 0.1; done; [ "$selection_confirmed" -eq 1 ] || { echo upload_selection_unconfirmed; exit 33; }',
    'echo upload_file_selected',
  ].join("\n");
}

export function buildComputerUploadFileManagerCommand(input: { path: string; profile?: string }): string {
  if (!isAllowedComputerUploadPath(input.path) || (input.profile !== undefined && !/^turnless-cu-(?:site-[a-f0-9]{24}|apple-profile|stripe-profile)$/.test(input.profile))) {
    throw new Error("invalid computer upload request");
  }
  const profileCheck = input.profile
    ? `case "$args" in *--user-data-dir=/dev/shm/${input.profile}*) chrome_profile=1;; esac`
    : `case "$comm" in chrome|google-chrome) chrome_profile=1;; esac`;
  return [
    "set -eu",
    `candidate=${shellWord(input.path)}`,
    'resolved=$(realpath -e -- "$candidate" 2>/dev/null) || { echo upload_file_missing; exit 25; }',
    'case "$resolved" in /home/user/*) ;; *) echo upload_file_path_denied; exit 24;; esac',
    '[ -f "$resolved" ] && [ -r "$resolved" ] || { echo upload_file_not_readable; exit 26; }',
    sensitiveShellCheck,
    `size=$(stat -c '%s' -- "$resolved" 2>/dev/null) || { echo upload_file_stat_failed; exit 28; }; case "$size" in ''|*[!0-9]*) echo upload_file_stat_failed; exit 28;; esac; [ "$size" -le ${MAX_UPLOAD_BYTES} ] || { echo upload_file_too_large; exit 29; }`,
    'wid=$(xdotool getactivewindow 2>/dev/null) || { echo managed_chrome_not_active; exit 30; }',
    'pid=$(xdotool getwindowpid "$wid" 2>/dev/null) || { echo managed_chrome_not_active; exit 30; }',
    'chrome_profile=0; while [ "$pid" -gt 1 ]; do comm=$(ps -p "$pid" -o comm= 2>/dev/null | tr -d " ") || comm=""; args=$(ps -p "$pid" -o args= 2>/dev/null) || args=""; ' + profileCheck + '; [ "$chrome_profile" -eq 1 ] && break; pid=$(ps -p "$pid" -o ppid= 2>/dev/null | tr -d " ") || pid=0; [ -n "$pid" ] || pid=0; done; [ "$chrome_profile" -eq 1 ] || { echo managed_chrome_not_active; exit 30; }',
    'chrome_window=$wid',
    'dir=${resolved%/*}; manager=""; for candidate in thunar nautilus nemo pcmanfm pcmanfm-qt; do if command -v "$candidate" >/dev/null 2>&1; then manager=$candidate; break; fi; done; [ -n "$manager" ] || { echo upload_file_manager_unavailable; exit 34; }',
    'case "$manager" in thunar) "$manager" "$dir" >/dev/null 2>&1 & ;; *) "$manager" --new-window "$dir" >/dev/null 2>&1 & ;; esac',
    'manager_window=""; for n in $(seq 1 50); do wid=$(xdotool getactivewindow 2>/dev/null || true); pid=$(xdotool getwindowpid "$wid" 2>/dev/null || echo 0); while [ "$pid" -gt 1 ]; do comm=$(ps -p "$pid" -o comm= 2>/dev/null | tr -d " ") || comm=""; case "$comm" in thunar|nautilus|nemo|pcmanfm|pcmanfm-qt) manager_window=$wid; break;; esac; pid=$(ps -p "$pid" -o ppid= 2>/dev/null | tr -d " ") || pid=0; [ -n "$pid" ] || pid=0; done; [ -n "$manager_window" ] && break; sleep 0.1; done; [ -n "$manager_window" ] || { echo upload_file_manager_not_open; exit 35; }',
    'if command -v wmctrl >/dev/null 2>&1; then wmctrl -ir "$manager_window" -b remove,maximized_vert,maximized_horz >/dev/null 2>&1 || true; fi; xdotool windowmove "$manager_window" 0 40; xdotool windowsize "$manager_window" 780 980; xdotool windowraise "$manager_window"; printf "upload_file_manager_opened|%s" "$chrome_window"',
  ].join("\n");
}

export function buildComputerUploadDragCommand(input: { profile?: string; targetWindowId?: number; sourceX: number; sourceY: number; targetX: number; targetY: number }): string {
  const validProfile = input.profile === undefined || /^turnless-cu-(?:site-[a-f0-9]{24}|apple-profile|stripe-profile)$/.test(input.profile);
  if (!validProfile || (input.targetWindowId !== undefined && (!Number.isInteger(input.targetWindowId) || input.targetWindowId < 1 || input.targetWindowId > 0xffffffff)) || ![input.sourceX, input.sourceY, input.targetX, input.targetY].every(Number.isInteger) ||
      input.sourceX < 0 || input.sourceX >= 780 || input.sourceY < 0 || input.sourceY >= 1080 ||
      input.targetX < 780 || input.targetX >= 1920 || input.targetY < 0 || input.targetY >= 1080) {
    throw new Error("invalid computer upload drag request");
  }
  const profileCheck = input.profile
    ? `case "$args" in *--user-data-dir=/dev/shm/${input.profile}*) chrome_profile=1;; esac`
    : `case "$comm" in chrome|google-chrome) chrome_profile=1;; esac`;
  // Begin the drag near the icon before crossing into Chrome. A single warp can
  // leave the source without a later motion for the newly-created DND operation.
  const startX = input.sourceX + (input.sourceX < 756 ? 24 : -24);
  const steps = Math.ceil(Math.max(Math.abs(input.targetX - startX), Math.abs(input.targetY - input.sourceY)) / 48);
  const motion = Array.from({ length: steps }, (_, index) => {
    const fraction = (index + 1) / steps;
    const x = Math.round(startX + (input.targetX - startX) * fraction);
    const y = Math.round(input.sourceY + (input.targetY - input.sourceY) * fraction);
    return `xdotool mousemove --sync ${x} ${y}; sleep 0.04`;
  }).join("; ");
  return [
    "set -eu",
    'case "$DISPLAY" in :[0-9]*|:[0-9]*.[0-9]*) ;; *) echo upload_display_unavailable; exit 32;; esac',
    'window_pid_at() { xdotool mousemove --sync "$1" "$2"; wid=$(xdotool getmouselocation --shell | sed -n \'s/^WINDOW=//p\'); [ -n "$wid" ] || return 1; xdotool getwindowpid "$wid"; }',
    'is_file_manager_pid() { pid=$1; while [ -n "$pid" ] && [ "$pid" -gt 1 ]; do comm=$(ps -p "$pid" -o comm= 2>/dev/null | tr -d " ") || comm=""; case "$comm" in thunar|nautilus|nemo|pcmanfm|pcmanfm-qt) return 0;; esac; pid=$(ps -p "$pid" -o ppid= 2>/dev/null | tr -d " ") || pid=0; [ -n "$pid" ] || pid=0; done; return 1; }',
    `source_pid=$(window_pid_at ${input.sourceX} ${input.sourceY}) || source_pid=0; if ! is_file_manager_pid "$source_pid"; then active_window=$(xdotool getactivewindow 2>/dev/null || true); active_pid=$(xdotool getwindowpid "$active_window" 2>/dev/null || true); geometry=$(xdotool getwindowgeometry --shell "$active_window" 2>/dev/null || true); window_x=$(printf '%s\\n' "$geometry" | sed -n 's/^X=//p' | head -n 1); window_y=$(printf '%s\\n' "$geometry" | sed -n 's/^Y=//p' | head -n 1); window_width=$(printf '%s\\n' "$geometry" | sed -n 's/^WIDTH=//p' | head -n 1); window_height=$(printf '%s\\n' "$geometry" | sed -n 's/^HEIGHT=//p' | head -n 1); case "$window_x:$window_y:$window_width:$window_height" in *[!0-9:]*|:*|*::*|*:) echo upload_drag_source_invalid; exit 36;; esac; if ! is_file_manager_pid "$active_pid" || [ ${input.sourceX} -lt "$window_x" ] || [ ${input.sourceY} -lt "$window_y" ] || [ ${input.sourceX} -ge $((window_x + window_width)) ] || [ ${input.sourceY} -ge $((window_y + window_height)) ]; then echo upload_drag_source_invalid; exit 36; fi; fi`,
    // The saved client window was validated before the file manager took focus. Do not
    // substitute an arbitrary active/search result when pointer hit-testing has no PID.
    `target_pid=$(window_pid_at ${input.targetX} ${input.targetY}) || { ${input.targetWindowId === undefined ? "echo upload_drag_target_invalid; exit 37" : `target_pid=$(xdotool getwindowpid ${input.targetWindowId} 2>/dev/null) || { echo upload_drag_target_invalid; exit 37; }; geometry=$(xdotool getwindowgeometry --shell ${input.targetWindowId} 2>/dev/null || true); window_x=$(printf '%s\\n' "$geometry" | sed -n 's/^X=//p' | head -n 1); window_y=$(printf '%s\\n' "$geometry" | sed -n 's/^Y=//p' | head -n 1); window_width=$(printf '%s\\n' "$geometry" | sed -n 's/^WIDTH=//p' | head -n 1); window_height=$(printf '%s\\n' "$geometry" | sed -n 's/^HEIGHT=//p' | head -n 1); case "$window_x:$window_y:$window_width:$window_height" in *[!0-9:]*|:*|*::*|*:) echo upload_drag_target_invalid; exit 37;; esac; if [ ${input.targetX} -lt "$window_x" ] || [ ${input.targetY} -lt "$window_y" ] || [ ${input.targetX} -ge $((window_x + window_width)) ] || [ ${input.targetY} -ge $((window_y + window_height)) ]; then echo upload_drag_target_invalid; exit 37; fi`}; }`,
    `chrome_profile=0; pid=$target_pid; while [ "$pid" -gt 1 ]; do comm=$(ps -p "$pid" -o comm= 2>/dev/null | tr -d " ") || comm=""; args=$(ps -p "$pid" -o args= 2>/dev/null) || args=""; ${profileCheck}; [ "$chrome_profile" -eq 1 ] && break; pid=$(ps -p "$pid" -o ppid= 2>/dev/null | tr -d " ") || pid=0; [ -n "$pid" ] || pid=0; done; [ "$chrome_profile" -eq 1 ] || { echo managed_chrome_not_active; exit 37; }`,
    `xdotool mousemove --sync ${input.sourceX} ${input.sourceY}; xdotool mousedown 1; drag_cleanup() { xdotool mouseup 1 >/dev/null 2>&1 || true; }; trap drag_cleanup EXIT HUP INT TERM; sleep 0.25; xdotool mousemove --sync ${startX} ${input.sourceY}; sleep 0.25; ${motion}; sleep 0.25; xdotool mouseup 1; trap - EXIT HUP INT TERM; echo upload_file_dropped`,
  ].join("\n");
}

/** The fallback returns only the validated X11 client window ID, never titles or paths. */
export function computerUploadFileManagerWindow(output: string): number | undefined {
  const value = output.trim().match(/^upload_file_manager_opened\|([1-9][0-9]{0,9})$/)?.[1];
  if (!value) return undefined;
  const id = Number(value);
  return id <= 0xffffffff ? id : undefined;
}

export function computerUploadDisplay(output: string): string | undefined {
  return output.trim().match(/^upload_chooser_ready\|(:[0-9]+(?:\.[0-9]+)?)$/)?.[1];
}

export type ComputerUploadChooserFailure = {
  readonly exitCode: 1 | 31;
  readonly stdoutTail: "upload_chooser_not_open";
};

/** Only the chooser script's exact miss marker may continue to the file-manager fallback.
 * Boat can surface the script's exit 31 as 1 in its desktop-command reply.
 */
export function computerUploadChooserFailure(cause: unknown): ComputerUploadChooserFailure | undefined {
  if (typeof cause !== "object" || cause === null) return undefined;
  const diagnostic = cause as Record<string, unknown>;
  if ((diagnostic.exitCode !== 1 && diagnostic.exitCode !== 31) || typeof diagnostic.stdoutTail !== "string") return undefined;
  return diagnostic.stdoutTail.trim() === "upload_chooser_not_open"
    ? { exitCode: diagnostic.exitCode, stdoutTail: "upload_chooser_not_open" }
    : undefined;
}

/** Convert the native chooser's expected no-open result into the visible drag fallback. */
export async function executeComputerUploadChooserOrFallback(input: {
  readonly chooser: () => Promise<string>;
  readonly fallback: () => Promise<string>;
  readonly onChooserFailure: (failure: ComputerUploadChooserFailure) => void;
}): Promise<{ readonly kind: "chooser"; readonly display: string } | { readonly kind: "fallback"; readonly output: string }> {
  try {
    const output = await input.chooser();
    const display = computerUploadDisplay(output);
    if (display) return { kind: "chooser", display };
  } catch (cause) {
    const failure = computerUploadChooserFailure(cause);
    if (!failure) throw cause;
    input.onChooserFailure(failure);
  }
  return { kind: "fallback", output: await input.fallback() };
}
