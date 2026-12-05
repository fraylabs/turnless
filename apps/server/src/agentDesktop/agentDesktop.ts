// @effect-diagnostics nodeBuiltinImport:off - runs the bundled agent-desktop CLI as a child process.
// The desktop_* seat tools: a seat reads and acts on running Mac apps
// through the bundled agent-desktop CLI (vercel-labs/agent-desktop, pinned in
// apps/desktop/agent-desktop.json). Turnless spawns the CLI as a child, so its
// command host stays under Turnless's own Accessibility grant. The CLI always runs
// without --headed.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export class AgentDesktopError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function refuse(code: string, message: string): never {
  throw new AgentDesktopError(code, message);
}

/**
 * An unexpected error is a Turnless bug: its class and top stack frame. The message may
 * carry app text, so frames are read only after it and the message itself is never kept.
 */
export function turnlessBug(cause: unknown): { readonly name: string; readonly frame: string } {
  if (!(cause instanceof Error)) return { name: typeof cause, frame: "with no frame" };
  const stack = typeof cause.stack === "string" ? cause.stack : "";
  const at = stack.indexOf(cause.message);
  const frame = (at < 0 ? "" : stack.slice(at + cause.message.length))
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.startsWith("at "));
  return { name: cause.name, frame: frame ?? "with no frame" };
}

/** The bundled CLI, or undefined off the Mac or when this build bundles none. */
export function agentDesktopExecutable(
  dir: string | undefined,
  platform: NodeJS.Platform,
): string | undefined {
  if (!dir || platform !== "darwin") return undefined;
  const executable = NodePath.join(dir, "agent-desktop");
  return NodeFS.existsSync(executable) ? executable : undefined;
}

/**
 * The bundled CLI and this build's own bundle ID, or undefined when either is
 * missing: without its bundle ID the never-list can't refuse this build's family,
 * so the desktop tools are neither listed nor run.
 */
export function agentDesktopSetup(
  config: {
    readonly agentDesktopDir?: string | undefined;
    readonly installIdentity?: { readonly bundleId: string } | undefined;
  },
  platform: NodeJS.Platform,
): { readonly executable: string; readonly ownBundleId: string } | undefined {
  const executable = agentDesktopExecutable(config.agentDesktopDir, platform);
  const ownBundleId = config.installIdentity?.bundleId;
  return executable && ownBundleId ? { executable, ownBundleId } : undefined;
}

/**
 * Apps no seat may read or act on: Turnless itself and its agent
 * browser, Mail, Messages, Keychain Access, password managers, System
 * Settings and the system agents that show keychain and privacy prompts.
 * Each entry matches the bundle ID or any ID under it. This build's own
 * bundle ID is refused at runtime too (SeatDesktop.ownBundleId), together
 * with its siblings: a .dev or .headless ID also refuses the ID it is under.
 * Chrome is handled apart: see CHROME.
 */
export const NEVER_BUNDLES: ReadonlyArray<string> = [
  // Turnless's own agent browser.
  "com.google.chrome.for.testing",
  "org.chromium.Chromium",
  "dev.fray.turnless",
  "sh.turnless",
  "com.apple.mail",
  "com.apple.MobileSMS",
  "com.apple.keychainaccess",
  "com.apple.Passwords",
  "com.1password",
  "com.agilebits",
  "2BUA8C4S2C.com.1password",
  "com.bitwarden.desktop",
  "com.lastpass.LastPass",
  "com.dashlane",
  "org.keepassxc.keepassxc",
  "com.keepersecurity",
  "me.proton.pass",
  "in.sinew.Enpass-Desktop",
  "com.nordsec.nordpass",
  "com.markmcguill.strongbox",
  "com.hicknhacksoftware.MacPass",
  "net.antelle.keeweb",
  "com.outercorner.Secrets",
  "pw.buttercup.desktop",
  "com.siber",
  // The system agents behind keychain "Always Allow", authorization and privacy prompts.
  "com.apple.SecurityAgent",
  "com.apple.UserNotificationCenter",
  "com.apple.coreservices.uiagent",
  "com.apple.LocalAuthentication.UIAgent",
  "com.apple.systempreferences",
  "com.apple.Settings",
];

/**
 * Keep personal Chrome profiles out. The agent profile is the
 * agents' own, so Google Chrome is allowed only in agent profile
 * windows that are already open and independently confirmed by the host.
 * Every other Chrome window, channel and app shim is refused.
 */
export const CHROME = "com.google.Chrome";
const SLACK = "com.tinyspeck.slackmacgap";
/** Chrome controls that open a window or tab; desktop_act never presses them. */
const OPENS_WINDOW = /\bnew\s+(?:incognito\s+|guest\s+)?(?:window|tab)\b/i;

export function neverListed(bundleId: string, ownBundleId?: string): boolean {
  const id = bundleId.toLowerCase();
  if (id.startsWith(`${CHROME.toLowerCase()}.`)) return true;
  const own = ownBundleId ? [ownBundleId.replace(/\.(?:dev|headless)$/i, "")] : [];
  return [...NEVER_BUNDLES, ...own].some((entry) => {
    const never = entry.toLowerCase();
    return id === never || id.startsWith(`${never}.`);
  });
}

function allowed(desktop: SeatDesktop, bundleId: string | undefined): bundleId is string {
  return typeof bundleId === "string" && !neverListed(bundleId, desktop.ownBundleId);
}


/** One CLI reply: agent-desktop's JSON envelope. */
export interface Envelope {
  readonly ok: boolean;
  readonly data?: unknown;
  readonly error?: { readonly code?: unknown };
}

/**
 * The CLI commands Turnless sends; nothing else reaches the CLI. Without
 * --headed, v1.0.2's toggle is the semantic click chain and scroll uses only
 * scroll-bar and page AX actions; the physical wheel (which moves the
 * pointer) runs only headed (macos/src/actions/scroll.rs, toggle_state.rs).
 */
const CLI_COMMANDS = new Set([
  "list-apps",
  "list-windows",
  "snapshot",
  "get",
  "click",
  "set-value",
  "select",
  "toggle",
  "scroll",
  "wait",
]);

/**
 * v1.0.2's CLI forwards each command to a command host it starts in its own process
 * group under $TMPDIR/agent-desktop-host-<uid> (src/command_host/command_host_endpoint.rs),
 * and the host lives on for up to 900 s idle. Each install hands the CLI a folder of its
 * own, with one TMPDIR per seat inside it, so every host found there is this install's and
 * a seat's cancel stops only that seat's host. It sits under /tmp because the host's socket
 * path must fit macOS's 104-byte limit.
 */
export function hostTmpDir(stateDir: string, seat?: string): string {
  const digest = (text: string, length: number) =>
    NodeCrypto.createHash("sha256").update(text).digest("hex").slice(0, length);
  const root = NodePath.join(NodeFS.realpathSync("/tmp"), `turnless-ad-${digest(stateDir, 12)}`);
  return seat === undefined ? root : NodePath.join(root, digest(seat, 8));
}

/** The host refuses a TMPDIR anyone else owns or can read, and so does Turnless. */
function privateHostTmpDir(stateDir: string, seat: string): string {
  for (const dir of [hostTmpDir(stateDir), hostTmpDir(stateDir, seat)]) {
    NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = NodeFS.lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
      refuse("desktop_failed", "The desktop tools' private folder isn't private.");
  }
  return hostTmpDir(stateDir, seat);
}

const LSOF = ["/usr/sbin/lsof", "/usr/bin/lsof"];

/**
 * Kills this install's command hosts (one seat's, or every seat's) and their process
 * groups. A host holds its <socket>.owner.lock open while it serves, so the holders of
 * the lock files under our own TMPDIRs are our hosts and nothing else. Only folders we
 * own with mode 0700, and lock files we own that aren't links, count: /tmp is shared, so
 * anything else may be planted. Never rejects: a folder that is gone or unreadable has
 * nothing to stop. A seat's next call waits for a stop still running on its folder.
 */
export function stopDesktopHosts(stateDir: string, seat?: string): Promise<void> {
  const dir = hostTmpDir(stateDir, seat);
  const stop: Promise<void> = stopHostsUnder(stateDir, seat)
    .catch(() => undefined)
    .finally(() => {
      if (pendingStops.get(dir) === stop) pendingStops.delete(dir);
    });
  pendingStops.set(dir, stop);
  return stop;
}

const pendingStops = new Map<string, Promise<void>>();

/** Settles once no stop is running on this seat's folder or the whole install's. */
function stopsSettled(stateDir: string, seat: string): Promise<unknown> {
  return Promise.all([
    pendingStops.get(hostTmpDir(stateDir)),
    pendingStops.get(hostTmpDir(stateDir, seat)),
  ]);
}

const ours = (path: string, kind: "folder" | "file") => {
  try {
    const stat = NodeFS.lstatSync(path);
    if (stat.uid !== process.getuid?.()) return false;
    return kind === "file" ? stat.isFile() : stat.isDirectory() && (stat.mode & 0o077) === 0;
  } catch {
    return false;
  }
};

async function stopHostsUnder(stateDir: string, seat: string | undefined): Promise<void> {
  const entries = (dir: string) => {
    try {
      return NodeFS.readdirSync(dir).map((name) => NodePath.join(dir, name));
    } catch {
      return [];
    }
  };
  if (!ours(hostTmpDir(stateDir), "folder")) return;
  const seats =
    seat === undefined
      ? entries(hostTmpDir(stateDir)).filter((dir) => /\/[0-9a-f]{8}$/.test(dir))
      : [hostTmpDir(stateDir, seat)];
  const locks = seats
    .filter((dir) => ours(dir, "folder"))
    .flatMap(entries)
    .filter((dir) => /\/agent-desktop-host-\d+$/.test(dir) && ours(dir, "folder"))
    .flatMap(entries)
    .filter((file) => file.endsWith(".owner.lock") && ours(file, "file"));
  const lsof = LSOF.find((path) => NodeFS.existsSync(path));
  if (locks.length === 0 || !lsof) return;
  const listing = await new Promise<string>((resolve) =>
    NodeChildProcess.execFile(
      lsof,
      ["-F", "pg", "--", ...locks],
      { env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }, timeout: 10_000, encoding: "utf8" },
      // lsof exits 1 when no process holds a lock: nothing to stop.
      (_error, stdout) => resolve(stdout ?? ""),
    ),
  );
  let pid: number | undefined;
  const holders = new Map<number, number | undefined>();
  for (const line of listing.split("\n")) {
    if (line.startsWith("p")) holders.set((pid = Number(line.slice(1))), undefined);
    else if (line.startsWith("g") && pid !== undefined) holders.set(pid, Number(line.slice(1)));
  }
  for (const [holder, group] of holders) {
    if (!Number.isInteger(holder) || holder <= 1 || holder === process.pid) continue;
    try {
      // The host leads its own group; its helpers share it.
      process.kill(group === holder ? -holder : holder, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

export const OUTPUT_LIMIT_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 45_000;

export type DesktopCli = (args: ReadonlyArray<string>) => Promise<Envelope>;

/**
 * Runs the CLI with a fixed command list, no --headed, a plain environment
 * and a bounded reply. Its state stays under `<stateDir>/agent-desktop`.
 * Aborting `signal`, or a timeout, kills the running child and the seat's command
 * host, so a forwarded step can't land after the call ends; the seat's next call
 * waits for that stop, then starts a fresh host. Other seats keep theirs.
 */
export function desktopCli(
  executable: string,
  stateDir: string,
  signal?: AbortSignal,
  seat = "",
): DesktopCli {
  return async (args) => {
    if (!CLI_COMMANDS.has(args[0] ?? "") || args.some((arg) => /^--headed\b/.test(arg)))
      throw new AgentDesktopError("command_refused", "That desktop command isn't offered.");
    // A stop still running would kill the host this step starts.
    await stopsSettled(stateDir, seat);
    // Cancelled between two steps: never start the next one.
    if (signal?.aborted)
      throw new AgentDesktopError(
        "desktop_interrupted",
        "The desktop call was interrupted before it finished.",
      );
    const home = NodePath.join(stateDir, "agent-desktop");
    NodeFS.mkdirSync(home, { recursive: true, mode: 0o700 });
    const tmp = privateHostTmpDir(stateDir, seat);
    let stopping: Promise<void> | undefined;
    const stopHosts = () => (stopping ??= stopDesktopHosts(stateDir, seat));
    signal?.addEventListener("abort", stopHosts, { once: true });
    return new Promise<Envelope>((resolve, reject) => {
      NodeChildProcess.execFile(
        executable,
        [...args],
        {
          env: {
            PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
            HOME: process.env.HOME ?? home,
            TMPDIR: tmp,
            AGENT_DESKTOP_HOME: home,
          },
          timeout: TIMEOUT_MS,
          maxBuffer: OUTPUT_LIMIT_BYTES,
          ...(signal ? { signal } : {}),
          encoding: "utf8",
        },
        (error, stdout) => {
          signal?.removeEventListener("abort", stopHosts);
          if (error && (error as { code?: unknown }).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
            return reject(
              new AgentDesktopError("output_too_large", "The app's reply was too large."),
            );
          if (error?.name === "AbortError")
            return void stopHosts().finally(() =>
              reject(
                new AgentDesktopError(
                  "desktop_interrupted",
                  "The desktop call was interrupted before it finished.",
                ),
              ),
            );
          if (error?.killed)
            return void stopHosts().finally(() =>
              reject(new AgentDesktopError("desktop_timeout", "The desktop step timed out.")),
            );
          try {
            const envelope = JSON.parse(stdout) as Envelope;
            if (typeof envelope?.ok !== "boolean") throw new Error("envelope");
            resolve(envelope);
          } catch {
            reject(new AgentDesktopError("desktop_failed", "The desktop step failed."));
          }
        },
      );
    });
  };
}

/** What one step leaves in logs: the command, the app and counts, never app text. */
export interface DesktopTrace {
  readonly command: string;
  readonly bundleId?: string;
  readonly count?: number;
  readonly code?: string;
}

interface RecordedRef {
  readonly bundleId: string;
  readonly secure: boolean;
  readonly role: string;
  /** Chrome refs only: the agent profile window and the control's name. */
  readonly window?: string;
  readonly name?: string;
  readonly globalWindow?: WindowRow;
}

/** One seat acting on Mac apps. */
export interface SeatDesktop {
  readonly cli: DesktopCli;
  readonly seat: string;
  readonly trace: (event: DesktopTrace) => void;
  readonly confirmedChromeWindow: () => Promise<string | null>;
  /** This Turnless build's own bundle ID, refused like the built-in ones. */
  readonly ownBundleId?: string | undefined;
}

/** Each seat's refs from its latest snapshot; desktop_act takes only these. */
const seatRefs = new Map<string, Map<string, RecordedRef>>();

/** Seats whose latest refs are kept; past this the seat that read longest ago loses its refs. */
export const SEAT_REFS_CAP = 32;

/** A CLI error code is only ever passed on as a short uppercase token. */
function cliCode(envelope: Envelope): string {
  const code = envelope.error?.code;
  return typeof code === "string" && /^[A-Z_]{1,40}$/.test(code) ? code : "UNKNOWN";
}

const ACCESSIBILITY_CODES = new Set(["PERM_DENIED", "PERMISSION_DENIED"]);

async function run(
  desktop: SeatDesktop,
  args: ReadonlyArray<string>,
  bundleId?: string,
): Promise<unknown> {
  const envelope = await desktop.cli(args);
  if (envelope.ok) return envelope.data;
  const code = cliCode(envelope);
  desktop.trace({ command: args[0]!, ...(bundleId ? { bundleId } : {}), code });
  if (ACCESSIBILITY_CODES.has(code))
    refuse(
      "accessibility_unavailable",
      "Turnless doesn't have Accessibility access on this Mac, so desktop tools can't run.",
    );
  return refuse("desktop_failed", `The desktop step failed (${code}).`);
}

interface AppRow {
  readonly name: string;
  readonly pid: number;
  readonly bundleId: string;
}

async function runningApps(desktop: SeatDesktop): Promise<ReadonlyArray<AppRow>> {
  const data = await run(desktop, ["list-apps"]);
  const apps = Array.isArray(data) ? data : ((data as { apps?: unknown })?.apps ?? []);
  return (Array.isArray(apps) ? apps : []).flatMap((app: Record<string, unknown>) =>
    typeof app?.name === "string" &&
    typeof app.pid === "number" &&
    typeof app.bundle_id === "string"
      ? [{ name: app.name, pid: app.pid, bundleId: app.bundle_id }]
      : [],
  );
}

interface WindowRow {
  readonly id: string;
  readonly title: string;
  readonly pid: number;
  readonly visible?: boolean;
  readonly processInstance?: string;
}

async function windows(desktop: SeatDesktop, bundleId?: string): Promise<ReadonlyArray<WindowRow>> {
  const data = await run(
    desktop,
    bundleId ? ["list-windows", "--app", bundleId] : ["list-windows"],
    bundleId,
  );
  const rows = Array.isArray(data) ? data : ((data as { windows?: unknown })?.windows ?? []);
  return (Array.isArray(rows) ? rows : []).flatMap((row: Record<string, unknown>) =>
    typeof row?.id === "string" && typeof row.pid === "number"
      ? [{ id: row.id, title: typeof row.title === "string" ? row.title : "", pid: row.pid,
          ...(typeof row.visible === "boolean" ? { visible: row.visible } : {}),
          ...(typeof row.process_instance === "string" ? { processInstance: row.process_instance } : {}) }]
      : [],
  );
}

const TEXT_LIMIT = 300;
const clip = (text: string) => (text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT)}…` : text);

/** Running apps a seat may use, and their windows (Chrome: agent profile windows only). */
export async function desktopApps(desktop: SeatDesktop) {
  const apps = (await runningApps(desktop)).filter((app) => allowed(desktop, app.bundleId));
  const all = apps.length > 0 ? await windows(desktop) : [];
  const chrome = apps.some(app => app.bundleId === CHROME) ? await desktop.confirmedChromeWindow() : null;
  desktop.trace({ command: "desktop_apps", count: apps.length });
  return {
    apps: apps.map((app) => ({
      bundleId: app.bundleId,
      name: clip(app.name),
      windows: app.bundleId === CHROME
        ? chrome === null ? [] : [{ id: chrome, title: "agent profile" }]
        : all.filter((window) => window.pid === app.pid)
          .map((window) => ({ id: window.id, title: clip(window.title) })),
    })),
  };
}

export const SNAPSHOT_NODE_LIMIT = 1500;

/** agent-desktop's snapshot-qualified ref, `@<snapshot id>:e<N>`. */
export const DESKTOP_REF = /^@[A-Za-z0-9_-]{3,64}:e[1-9]\d{0,9}$/;

interface SnapshotNode {
  ref?: string;
  role: string;
  name?: string;
  value?: string;
  description?: string;
  states?: ReadonlyArray<string>;
  availableActions?: ReadonlyArray<string>;
  children?: SnapshotNode[];
  truncated?: true;
}
const SNAPSHOT_ACTIONS = new Set(["Click", "RightClick", "SetValue", "SetFocus", "Expand", "Collapse", "Select", "Toggle", "Scroll", "ScrollTo", "PressKey", "KeyDown", "KeyUp", "TypeText", "Hover", "Drag", "Check", "Uncheck"]);

// Leave room for the outer MCP result and formatting. Count UTF-8 JSON bytes,
// including escaped text, rather than assuming characters match tokens.
export const SLACK_TREE_BUDGET = 18_000;

function fitSlackTree(root: SnapshotNode, refs: Map<string, RecordedRef>) {
  const rank = new Map<SnapshotNode, number>();
  const score = (node: SnapshotNode): number => {
    const own = node.role === "treeitem" ? 0 : ["textfield", "heading"].includes(node.role) ? 1 : 2;
    const value = Math.min(own, ...(node.children ?? []).map(score));
    rank.set(node, value);
    return value;
  };
  score(root);
  let remaining = SLACK_TREE_BUDGET;
  let truncated = false;
  let nodes = 0;
  const keptRefs = new Set<string>();
  const fit = (node: SnapshotNode): SnapshotNode | undefined => {
    const { children, ...fields } = node;
    // Reserve for children array, commas and an explicit truncated marker.
    const cost = Buffer.byteLength(JSON.stringify(fields), "utf8") + 32;
    if (cost > remaining) { truncated = true; return undefined; }
    remaining -= cost;
    nodes++;
    if (fields.ref) keptRefs.add(fields.ref);
    const selected: Array<{ index: number; node: SnapshotNode }> = [];
    const ordered = (children ?? []).map((child, index) => ({ child, index }))
      .sort((a, b) => rank.get(a.child)! - rank.get(b.child)! || a.index - b.index);
    for (const { child, index } of ordered) {
      const kept = fit(child);
      if (kept) selected.push({ index, node: kept });
    }
    const omitted = selected.length !== (children?.length ?? 0);
    if (omitted) truncated = true;
    selected.sort((a, b) => a.index - b.index);
    return { ...fields, ...(selected.length ? { children: selected.map((entry) => entry.node) } : {}), ...(omitted ? { truncated: true as const } : {}) };
  };
  const tree = fit(root) ?? { role: "unknown", truncated: true as const };
  for (const ref of refs.keys()) if (!keptRefs.has(ref)) refs.delete(ref);
  return { tree, nodes, truncated };
}

/**
 * Copies the CLI tree into a capped tree: at most SNAPSHOT_NODE_LIMIT nodes,
 * each text clipped, with refs recorded for the nodes kept.
 */
function capTree(
  root: unknown,
  bundleId: string,
  refs: Map<string, RecordedRef>,
  chromeWindow: string | undefined,
  globalWindow: WindowRow | undefined,
): { tree: SnapshotNode | undefined; nodes: number; truncated: boolean } {
  let nodes = 0;
  let truncated = false;
  const copy = (node: unknown): SnapshotNode | undefined => {
    if (typeof node !== "object" || node === null) return undefined;
    if (nodes >= SNAPSHOT_NODE_LIMIT) {
      truncated = true;
      return undefined;
    }
    nodes += 1;
    const source = node as Record<string, unknown>;
    const states = Array.isArray(source.states)
      ? source.states.filter((state): state is string => typeof state === "string")
      : [];
    const out: SnapshotNode = { role: typeof source.role === "string" ? source.role : "unknown" };
    if (typeof source.ref_id === "string" && DESKTOP_REF.test(source.ref_id)) {
      out.ref = source.ref_id;
      refs.set(source.ref_id, {
        bundleId,
        secure: states.includes("secure"),
        role: out.role,
        ...(globalWindow !== undefined ? { globalWindow } : {}),
        ...(chromeWindow !== undefined
          ? {
              window: chromeWindow,
              name: [source.name, source.description]
                .filter((text) => typeof text === "string")
                .join(" "),
            }
          : {}),
      });
    }
    for (const key of ["name", "value", "description"] as const) {
      const text = source[key];
      if (typeof text === "string") out[key] = clip(text);
    }
    // A secure field's value never leaves Turnless, even if the CLI sent one.
    if (states.includes("secure")) delete out.value;
    if (states.length > 0) out.states = states;
    // Backend capabilities are generic (Click, SetValue, ...), not raw AX actions.
    if (Array.isArray(source.available_actions)) {
      const actions = [...new Set(source.available_actions.filter((value): value is string => typeof value === "string" && SNAPSHOT_ACTIONS.has(value)))];
      if (actions.length > 0) out.availableActions = actions;
    }
    const children = Array.isArray(source.children)
      ? source.children.flatMap((child) => copy(child) ?? [])
      : [];
    if (children.length > 0) out.children = children;
    if (
      source.subtree_truncated === true ||
      (Array.isArray(source.children) && children.length < source.children.length)
    )
      out.truncated = true;
    return out;
  };
  const tree = copy(root);
  return { tree, nodes, truncated };
}

const notAllowed = (bundleId: string) =>
  refuse("app_not_allowed", `Desktop tools never use ${bundleId}.`);

/** The Chrome window, if it is still an open agent profile window of that pid. */
async function agentProfileWindowOpen(desktop: SeatDesktop, id: string) {
  return (await desktop.confirmedChromeWindow()) === id;
}

/**
 * The accessibility tree of one app's window, with refs for desktop_act.
 * Electron and Chromium apps (Slack) publish an empty tree until asked: the
 * CLI's snapshot sets AXManualAccessibility (or AXEnhancedUserInterface) on the
 * app element itself with AXUIElementSetAttributeValue and retries, without
 * activating or raising the app (v1.0.2 core/src/tree/renderer_accessibility.rs,
 * macos/src/system/renderer_activation.rs). Re-check it on every bump.
 */
export async function desktopRead(
  desktop: SeatDesktop,
  input: { readonly app: string; readonly window?: string | undefined },
) {
  const bundleId = input.app;
  // Slack may expose a specifically identified background window through AX.
  // Try only that window; never choose another one or activate it.
  const backgroundSlack = bundleId === SLACK && input.window !== undefined;
  seatRefs.delete(desktop.seat);
  if (!allowed(desktop, bundleId)) notAllowed(bundleId);
  const chrome = bundleId === CHROME;
  if (chrome && input.window === undefined)
    refuse("window_required", "For Chrome, pass the agent profile window ID from desktop_apps.");
  const running = (await runningApps(desktop)).filter((app) => app.bundleId === bundleId);
  if (running.length !== 1)
    refuse(
      running.length === 0 ? "app_not_running" : "app_ambiguous",
      running.length === 0
        ? `${bundleId} isn't running; open it yourself (desktop tools never launch apps).`
        : `Several copies of ${bundleId} are running.`,
    );
  const app = running[0]!;
  let globalTarget: WindowRow | undefined;
  let selectedWindow = input.window;
  if (!chrome && selectedWindow === undefined) {
    const candidates = (await windows(desktop)).filter((window) => window.pid === app.pid);
    if (candidates.length === 0)
      refuse("window_not_found", "No window for that app is available in the window inventory.");
    const visible = candidates.filter((window) => window.visible === true);
    if (candidates.some((window) => window.visible === undefined))
      refuse("window_visibility_unavailable", "The window's on-screen state is unavailable; nothing was read.");
    if (visible.length === 1 && candidates.every((window) => window.visible !== undefined)) selectedWindow = visible[0]!.id;
    else if (candidates.length > 0 && candidates.every((window) => window.visible === false))
      refuse("window_not_on_screen", "The app's windows are not on screen; they may be on another Space, hidden or minimized.");
    else if (candidates.length > 0 && candidates.every((window) => window.visible !== undefined))
      refuse("window_required", "More than one window is on screen; pass the window ID from desktop_apps.");
  }
  if (selectedWindow !== undefined) {
    const owned = chrome
      ? await agentProfileWindowOpen(desktop, selectedWindow)
      : (await windows(desktop, bundleId)).some(
          (window) => window.id === selectedWindow && window.pid === app.pid,
        );
    if (chrome && !owned) refuse("window_not_found", "That window isn't an open agent profile Chrome window.");
    const global = (await windows(desktop)).filter(
      (window) => window.id === selectedWindow && window.pid === app.pid,
    );
    if (!owned && global.length === 0)
      refuse("window_not_found", "That window isn't one of the app's windows.");
    if (global.length !== 1)
      refuse("window_visibility_unavailable", "The window's on-screen state is unavailable; nothing was read.");
    if (global.length === 1 && global[0]!.visible === undefined)
      refuse("window_visibility_unavailable", "The window's on-screen state is unavailable; nothing was read.");
    if (global.length === 1 && global[0]!.visible === false && !backgroundSlack)
      refuse("window_not_on_screen", "That window is not on screen; it may be on another Space, hidden or minimized.");
    if (global.length === 1 && (global[0]!.visible === true || backgroundSlack) && (owned || !chrome)) {
      if (!global[0]!.processInstance)
        refuse("window_identity_unavailable", "The window's process identity is unavailable; nothing was read.");
      globalTarget = global[0];
    }
    if (!owned && globalTarget === undefined)
      refuse(
        "window_not_found",
        chrome
          ? "That window isn't an open agent profile Chrome window."
          : "That window isn't one of the app's windows.",
      );
  }
  const data = (await run(
    desktop,
    [
      "snapshot",
      ...(globalTarget === undefined ? ["--app", bundleId] : []),
      ...(selectedWindow !== undefined ? ["--window-id", selectedWindow] : []),
      "--compact",
    ],
    bundleId,
  )) as { app?: unknown; window?: { id?: unknown; title?: unknown }; tree?: unknown } | undefined;
  if (data?.app !== app.name || ((chrome || globalTarget !== undefined) && data.window?.id !== selectedWindow))
    refuse("app_changed", "The snapshot came from a different app; nothing was returned.");
  if (globalTarget !== undefined) {
    const matches = (await windows(desktop)).filter((window) => window.id === globalTarget!.id && window.pid === app.pid && (window.visible === true || (backgroundSlack && window.visible === false)) && window.processInstance === globalTarget!.processInstance);
    if (matches.length !== 1)
      refuse("window_not_found", "That window changed while it was being read; nothing was returned.");
  }
  if (chrome && !(await agentProfileWindowOpen(desktop, input.window!)))
    refuse("window_not_found", "That window isn't an open agent profile Chrome window.");
  const refs = new Map<string, RecordedRef>();
  const copied = capTree(data.tree, bundleId, refs, chrome ? input.window : undefined, globalTarget);
  const limited = bundleId === SLACK && copied.tree && Buffer.byteLength(JSON.stringify(copied.tree), "utf8") > SLACK_TREE_BUDGET
    ? fitSlackTree(copied.tree, refs) : undefined;
  const capped = limited ? { ...limited, truncated: copied.truncated || limited.truncated } : copied;
  seatRefs.delete(desktop.seat);
  seatRefs.set(desktop.seat, refs);
  for (const seat of seatRefs.keys()) {
    if (seatRefs.size <= SEAT_REFS_CAP) break;
    seatRefs.delete(seat);
  }
  desktop.trace({ command: "desktop_read", bundleId, count: capped.nodes });
  return {
    app: bundleId,
    window: {
      id: typeof data.window?.id === "string" ? data.window.id : "",
      title: typeof data.window?.title === "string" ? clip(data.window.title) : "",
    },
    refs: refs.size,
    truncated: capped.truncated,
    ...(capped.tree ? { tree: capped.tree } : {}),
  };
}

export type DesktopAction = "click" | "set-value" | "select" | "toggle" | "scroll" | "wait";

export interface DesktopActInput {
  readonly ref: string;
  readonly action: DesktopAction;
  readonly value?: string | undefined;
  readonly direction?: "up" | "down" | "left" | "right" | undefined;
  readonly amount?: number | undefined;
  readonly timeoutMs?: number | undefined;
}

/** One action on a ref from the seat's latest desktop_read. */
export async function desktopAct(desktop: SeatDesktop, input: DesktopActInput) {
  const recorded = seatRefs.get(desktop.seat)?.get(input.ref);
  if (!recorded)
    return refuse("ref_unknown", "That ref isn't from your latest desktop_read; take one first.");
  const { bundleId } = recorded;
  if (!allowed(desktop, bundleId)) notAllowed(bundleId);
  if (recorded.globalWindow !== undefined) {
    const target = recorded.globalWindow;
    const matches = (await windows(desktop)).filter((window) => window.id === target.id && window.pid === target.pid && window.processInstance === target.processInstance);
    if (matches.length !== 1) refuse("window_not_found", "The window changed; take a new desktop_read.");
    const backgroundSet = bundleId === SLACK && input.action === "set-value" && recorded.role === "textfield";
    if (matches[0]!.visible === false && !backgroundSet) refuse("window_not_on_screen", "The window is not on screen; it may be on another Space, hidden or minimized.");
    if (matches[0]!.visible !== true && !(backgroundSet && matches[0]!.visible === false)) refuse("window_not_found", "The window's on-screen state is unavailable; take a new desktop_read.");
  }
  const needsValue = input.action === "set-value" || input.action === "select";
  if (needsValue !== (input.value !== undefined))
    refuse(
      "invalid_input",
      needsValue ? `${input.action} needs a value.` : `${input.action} takes no value.`,
    );
  // A leading '-' would reach the CLI as a flag.
  if (needsValue && input.value!.startsWith("-"))
    refuse("invalid_input", "A value can't start with '-'.");
  if (input.action === "set-value") {
    if (recorded.secure) refuse("secure_field", "Secure text fields are never set.");
    if (
      bundleId === CHROME &&
      (recorded.window === undefined || !(await agentProfileWindowOpen(desktop, recorded.window)))
    )
      refuse("window_not_found", "That agent profile Chrome window is no longer open.");
    const states = await run(desktop, ["get", input.ref, "--property", "states"], bundleId);
    const live = (states as { value?: unknown } | undefined)?.value;
    if (!Array.isArray(live) || live.includes("secure"))
      refuse("secure_field", "Secure text fields are never set.");
  }
  const args =
    input.action === "set-value" || input.action === "select"
      ? [input.action, input.ref, input.value!]
      : input.action === "scroll"
        ? [
            "scroll",
            input.ref,
            "--direction",
            input.direction ?? "down",
            "--amount",
            String(input.amount ?? 3),
          ]
        : input.action === "wait"
          ? [
              "wait",
              "--element",
              input.ref,
              "--app",
              bundleId,
              "--timeout",
              String(input.timeoutMs ?? 5000),
            ]
          : [input.action, input.ref];
  let actionResult: unknown;
  if (bundleId !== CHROME) {
    actionResult = await run(desktop, args, bundleId);
  } else {
    // Chrome: only in the agent profile window and tabs already open.
    if (recorded.window === undefined || OPENS_WINDOW.test(recorded.name ?? ""))
      refuse("new_window_refused", "Desktop tools never open a Chrome window or tab.");
    const chrome = (await runningApps(desktop)).filter((app) => app.bundleId === CHROME);
    if (
      chrome.length !== 1 ||
      !(await agentProfileWindowOpen(desktop, recorded.window))
    )
      refuse("window_not_found", "That agent profile Chrome window is no longer open.");
    const before = new Set((await windows(desktop, CHROME)).map((window) => window.id));
    actionResult = await run(desktop, args, bundleId);
    if ((await windows(desktop, CHROME)).some((window) => !before.has(window.id))) {
      desktop.trace({ command: `desktop_act:${input.action}`, bundleId, code: "new_window" });
      refuse(
        "new_window_opened",
        "That step opened a new Chrome window. Leave it alone and report it to your administrator.",
      );
    }
  }
  desktop.trace({ command: `desktop_act:${input.action}`, bundleId });
  const steps = typeof actionResult === "object" && actionResult !== null
    ? (actionResult as { steps?: unknown }).steps : undefined;
  const clickLabels = new Set(["AXPress", "AXOpen", "AXConfirm", "activate_descendant", "select_within_container", "CGClick"]);
  const successful = input.action === "click" && Array.isArray(steps)
    ? steps.filter((step): step is { label: string; outcome: string; verified?: boolean } =>
        typeof step === "object" && step !== null && typeof step.label === "string" && clickLabels.has(step.label) && step.outcome === "succeeded").slice(0, 8).map((step) => ({ label: step.label, ...(typeof step.verified === "boolean" ? { verified: step.verified } : {}) }))
    : [];
  return { ref: input.ref, action: input.action, done: true, ...(successful.length ? { steps: successful } : {}) };
}

/** For tests: forget every seat's refs. */
export function resetDesktopRefs(): void {
  seatRefs.clear();
}
