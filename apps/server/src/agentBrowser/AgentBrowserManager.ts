import { safeClickMapping, type ClickMapping } from "./clickMapping.ts";
// @effect-diagnostics nodeBuiltinImport:off - owns a child Chromium process and its loopback socket.
// @effect-diagnostics globalTimers:off globalDate:off globalConsole:off - plain async process supervision, outside any Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { agentBrowserArgv, browserLaunchEnvironment, forbiddenAgentBrowserFlags } from "./argv.ts";
import { AGENT_BROWSER_EXTENSION_ID } from "./extensionId.ts";
import {
  listenLocalSocket,
  type LocalSocketConnection,
  type LocalSocketServer,
} from "./localSocket.ts";
import {
  companyProfileDir,
  configureBrowserMedia,
  originPatterns,
  writeExtensionCopy,
} from "./profile.ts";
import { LeftoverBrowsers } from "./leftoverBrowsers.ts";
import { peerDescendsFrom } from "./socketPeer.ts";
import { browserWindowsOffScreen } from "./windowVisibility.ts";
import { browserHasNoWindowsOrPages } from "./darwinIdleBrowser.ts";
import { UploadSnapshots, type UploadSnapshot } from "./uploadSnapshots.ts";
import { UploadSnapshotJournal } from "./uploadSnapshotJournal.ts";

import { browserPin } from "./browserPins.ts";
import {
  assertOwnerHoldCanStart,
  clearOwnerHoldWrite,
  launchOwnerBrowser,
  ownerBrowserAlive,
  ownerBrowserProcess,
  ownerHoldRefusal,
  quitOwnerBrowser,
  readOwnerHold,
  writeOwnerHold,
  type HeldSite,
  type OwnerHold,
} from "./ownerBrowserHold.ts";

/** The bundled Chromium inside `agent-browser/`, or undefined when this build ships none. */
export function agentBrowserExecutable(
  dir: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (!dir) return undefined;
  const executable =
    platform === "darwin"
      ? NodePath.join(dir, "Chromium.app", "Contents", "MacOS", "Chromium")
      : platform === "linux"
        ? NodePath.join(dir, "chrome-linux", "chrome")
        : undefined;
  return executable && NodeFS.existsSync(executable) ? executable : undefined;
}

/** Whether a build has either the first-use marker or its legacy bundled browser. */
export function agentBrowserConfigured(dir: string | undefined): boolean {
  return Boolean(dir && ((browserPin() && NodeFS.existsSync(NodePath.join(dir, "first-use.json"))) || agentBrowserExecutable(dir)));
}

export interface AgentBrowserOpen {
  readonly seat: string;
  readonly site: string;
  readonly title: string;
  readonly url: string;
  readonly allow: ReadonlyArray<string>;
}
export interface AgentBrowserWindow {
  readonly seat: string;
  readonly site: string;
  readonly windowId: number;
  readonly tabs: number;
  readonly origins: ReadonlyArray<string>;
  /** Pop-ups from this site's tabs that were reopened as tabs in the one window. */
  readonly popupsAsTabs: number;
  /** Origins the lock refused for this site's pages and frames, with counts. */
  readonly blocked: Readonly<Record<string, number>>;
}

/** What a seat may do in its own site's tab; each takes `seat` and `site`. */
const PAGE_COMMANDS = new Set([
  "screenshot",
  "click",
  "upload",
  "cancelUpload",
  "select",
  "key",
  "scroll",
  "drag",
  "type",
  "holdField",
  "fillField",
  "scanKeys",
  "scanEnrollment",
  "finishEnrollment",
  "goto",
  "closeNewest",
  "where",
  "exportSession",
  "restoreStorage",
]);

/** History kinds the extension may report; anything else is dropped. */
const EXTENSION_EVENTS = new Set(["popup_as_tab", "origin_blocked", "click_refused"]);
const SERVER_EVENTS = new Set([
  "opened",
  "fill_done",
  "key_capture_armed",
  "key_saved",
  "link_opened",
  "session_restored",
  "session_saved",
  "session_save_failed",
  "session_restore_failed",
  "session_not_saved",
  "mail_copy_revoke_unconfirmed",
  "mail_lookup_bug",
]);
const WORKING_MS = 60_000;
const THUMBNAIL_EVERY_MS = { small: 3_000, large: 2_000 } as const;
const THUMBNAIL_WIDTH = { small: 320, large: 960 } as const;
const HISTORY_LIMIT = 40;
/**
 * Open agent-browser tabs per seat, in the state folder, for tools outside the
 * app (an updater waits for them, since quitting closes every tab):
 * `{"updatedAt": <ms>, "seats": {"<seat>": <tabs>}}`. Seat ids and counts only, never
 * a URL, title or page content. Emptied on startup and shutdown.
 */
export const OPEN_TABS_FILE = "agent-browser-tabs.json";
const OPEN_TABS_EVERY_MS = 15_000;
const IDLE_BROWSER_MS = 30_000;

export interface AgentBrowserEvent {
  readonly at: number;
  readonly kind: string;
  readonly detail?: string;
}
export interface AgentBrowserThumbnail {
  /** A masked JPEG as base64. */
  readonly data: string;
  readonly width: number;
  readonly height: number;
  readonly at: number;
}
/** One seat site for the Browser page: where it is and what happened, never page text. */
export interface AgentBrowserFeedSite {
  readonly seat: string;
  readonly site: string;
  readonly origin: string | null;
  readonly path: string | null;
  readonly tabs: number;
  readonly state: "working" | "idle";
  readonly openedAt: number | null;
  readonly lastStepAt: number | null;
  readonly events: ReadonlyArray<AgentBrowserEvent>;
  readonly thumbnail: AgentBrowserThumbnail | null;
  readonly view: "shown" | "not_on_screen" | "unavailable" | "off";
}
export interface AgentBrowserFeed {
  readonly sites: ReadonlyArray<AgentBrowserFeedSite>;
  readonly closedToday: { readonly tabs: number; readonly keysSaved: number };
}

/** What the server itself saw of a seat site, in memory and gone when the browser quits. */
interface SiteActivity {
  openedAt: number;
  lastStepAt: number | undefined;
  readonly events: AgentBrowserEvent[];
  thumbnail: (AgentBrowserThumbnail & { size: "small" | "large" }) | undefined;
  view: "shown" | "not_on_screen" | "unavailable" | undefined;
  /** When a thumbnail was last tried, kept or not. */
  triedAt: number;
}

const HELLO_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 30_000;
// Page steps include navigation, paint, masking, capture and a possible retake.
const PAGE_CALL_TIMEOUT_MS = 90_000;
const STOP_GRACE_MS = 10_000;
const QUIT_GRACE_MS = 5_000;
const PING_MS = 20_000;

interface Instance {
  readonly companyId: string;
  readonly executable: string;
  readonly child: NodeChildProcess.ChildProcess;
  readonly server: LocalSocketServer;
  connection: LocalSocketConnection | undefined;
  connected: Promise<void>;
  markConnected: () => void;
  readonly pending: Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >;
  readonly exited: Promise<void>;
  dead: boolean;
  readonly ping: NodeJS.Timeout;
  /** The build the extension worker said it runs, from its latest hello. */
  helloBuild: string | undefined;
}

export class AgentBrowserError extends Error {
  readonly code: string;
  /** Where a page step failed, in fixed words and counts (never page text). */
  readonly detail: string | undefined;
  readonly mapping: ClickMapping | undefined;
  constructor(code: string, message: string, detail?: string, mapping?: unknown) {
    super(message);
    this.code = code;
    this.detail = detail;
    this.mapping = safeClickMapping(mapping);
  }
}

/** One finished launch, for the server log: which extension build answered and how. */
export interface AgentBrowserLaunch {
  readonly companyId: string;
  readonly build: string;
  /** The profile's service worker store was cleared because an older worker answered. */
  readonly clearedStaleWorker: boolean;
  /** Still an older worker after the clear: the open failed with extension_stale. */
  readonly stale: boolean;
}

export interface AgentBrowserManagerOptions {
  readonly stateDir: string;
  readonly executable: string | (() => Promise<string>);
  readonly platform?: NodeJS.Platform;
  readonly root?: boolean;
  readonly bundledExecutable?: string | undefined;
  readonly visibilityHelper?: string | undefined;
  /** The extension's files; the bundled ones unless a check swaps in others. */
  readonly extensionFiles?: Readonly<Record<string, string>>;
  /** The desktop build uses the pinned Chrome for Testing app for owner handover. */
  readonly ownerTakeover?: boolean;
  readonly ownerProcess?: {
    readonly launch: typeof launchOwnerBrowser;
    readonly find: typeof ownerBrowserProcess;
    readonly alive: typeof ownerBrowserAlive;
    readonly quit: typeof quitOwnerBrowser;
  };
}

/**
 * One Chromium per company, each on its own profile (and one more per site
 * session a site names with browserProfile, keyed `<companyId>+<slug>`), launched by the first
 * open and quit after it is confirmed idle. Status and page calls
 * with no browser running answer without one (list: no sites; the rest:
 * site_not_open), so checking status never puts a window on the screen. A
 * crashed browser is relaunched by the next open, never in a loop.
 */
export class AgentBrowserManager {
  readonly uploadJournal: UploadSnapshotJournal;
  private readonly uploadSnapshots = new UploadSnapshots({maxBytes: 1024 * 1024 * 1024, maxAgeMs: 30 * 60_000});
  private uploadKey(company: string, tabId: number) { return `${company}\0${tabId}`; }
  retainUpload(company: string, tabId: number, snapshot: UploadSnapshot) { return this.uploadSnapshots.retain(this.uploadKey(company, tabId), snapshot); }
  releaseUpload(company: string, tabId: number, selectionId: string) { return this.uploadSnapshots.release(this.uploadKey(company, tabId), selectionId); }
  closeUpload(company: string, tabId: number) { return this.uploadSnapshots.close(this.uploadKey(company, tabId)); }
  private readonly instances = new Map<string, Promise<Instance>>();
  private readonly opening = new Map<string, number>();
  private readonly emptySince = new WeakMap<Instance, number>();
  private readonly idleQuits = new WeakMap<Instance, Promise<void>>();
  private nextId = 1;
  private stopping = false;
  /** Launches redone because Chromium kept running an older extension worker. */
  staleRelaunches = 0;
  private launches: AgentBrowserLaunch[] = [];
  private readonly activity = new Map<string, Map<string, SiteActivity>>();
  private readonly closed = new Map<string, { day: string; tabs: number; keysSaved: number }>();
  /** Each browser's last reported open tabs per seat, for the open-tabs file. */
  private readonly openTabs = new Map<string, ReadonlyMap<string, number>>();
  private openTabsQueued: Promise<void> | undefined;
  private openTabsChain: Promise<void> = Promise.resolve();
  private readonly openTabsTimer: NodeJS.Timeout;
  private openTabsWarned = false;

  private readonly options: AgentBrowserManagerOptions;
  private readonly platform: NodeJS.Platform;
  private readonly leftovers: LeftoverBrowsers;
  private readonly ownerProcess: NonNullable<AgentBrowserManagerOptions["ownerProcess"]>;
  private ownerTransition: Promise<void> | undefined;
  private readonly ownerTimer: NodeJS.Timeout;
  private ownerCheckWarned = false;

  constructor(options: AgentBrowserManagerOptions) {
    this.options = options;
    this.platform = options.platform ?? process.platform;
    this.ownerProcess = options.ownerProcess ?? {
      launch: launchOwnerBrowser,
      find: ownerBrowserProcess,
      alive: ownerBrowserAlive,
      quit: quitOwnerBrowser,
    };
    clearOwnerHoldWrite(options.stateDir);
    this.leftovers = new LeftoverBrowsers(
      options.stateDir,
      this.platform,
      options.bundledExecutable ?? (typeof options.executable === "string" ? options.executable : undefined),
      options.visibilityHelper,
    );
    this.uploadJournal = new UploadSnapshotJournal(options.stateDir);
    // The open-tabs record only tracks browsers managed by this server.
    this.writeOpenTabs();
    // Also catches tabs closed outside the server: by a page, a pop-up or the window itself.
    this.openTabsTimer = setInterval(() => void this.recordOpenTabs(), OPEN_TABS_EVERY_MS);
    this.openTabsTimer.unref();
    this.ownerTimer = setInterval(() => void this.monitorOwnerQuit(), 1_000);
    this.ownerTimer.unref();
  }

  ownerStatus() {
    const hold = readOwnerHold(this.options.stateDir);
    return {
      available: this.options.ownerTakeover === true,
      held: hold !== undefined,
      ...(hold?.phase === "return-failed" ? { handBackFailed: true } : {}),
    };
  }

  private assertAgentControl(seat?: string) {
    const hold = readOwnerHold(this.options.stateDir);
    if (hold)
      throw new AgentBrowserError(
        "owner_browser_held",
        ownerHoldRefusal(hold, seat),
      );
  }

  private runOwnerTransition(run: () => Promise<void>): Promise<void> {
    if (this.ownerTransition || this.stopping)
      return Promise.reject(
        new AgentBrowserError("browser_busy", "The browser is changing hands."),
      );
    const transition = run().finally(() => {
      this.ownerTransition = undefined;
    });
    this.ownerTransition = transition;
    return transition;
  }

  /** The authenticated local owner's Use this page action is the only caller. */
  takeOver(browserId: string, target: { seat: string; site: string }): Promise<void> {
    return this.runOwnerTransition(async () => {
      if (!this.options.ownerTakeover)
        throw new AgentBrowserError(
          "browser_unavailable",
          "Camera handover requires Chrome for Testing on this Mac.",
        );
      this.assertAgentControl();
      const instance = await this.running(browserId);
      if (!instance || this.idleQuits.has(instance))
        throw new AgentBrowserError("site_not_open", "The page is no longer open.");
      const stateDir = this.options.stateDir;
      assertOwnerHoldCanStart(stateDir);
      if (this.opening.size > 0)
        throw new AgentBrowserError(
          "browser_busy",
          "A browser is opening a page. Try again in a moment.",
        );
      let hold: OwnerHold = {
        phase: "preparing",
        browserId,
        executable: instance.executable,
        sites: [],
      };
      writeOwnerHold(stateDir, hold);
      const profile = companyProfileDir(stateDir, browserId);
      try {
        const sites = await this.send<ReadonlyArray<HeldSite>>(
          instance,
          "snapshotOwnerTabs",
          target,
        );
        const selected = sites.find(
          (site) => site.seat === target.seat && site.site === target.site,
        );
        const address = selected?.urls.at(-1);
        if (!address) throw new AgentBrowserError("site_not_open", "The page is no longer open.");
        hold = { ...hold, sites };
        writeOwnerHold(stateDir, hold);
        await this.stopForOwner(instance);
        if (this.stopping) throw new Error("The server is stopping.");
        if (this.ownerProcess.find(profile, hold.executable))
          throw new Error("The agent browser is still using this profile.");
        NodeFS.rmSync(NodePath.join(profile, "turnless-extension"), {
          recursive: true,
          force: true,
        });
        // Launch the selected address first. Other tabs keep their seat order.
        const urls = sites.flatMap((site) =>
          site === selected ? site.urls.slice(0, -1) : site.urls,
        );
        configureBrowserMedia(profile, "ask");
        hold = { ...hold, phase: "opening" };
        writeOwnerHold(stateDir, hold);
        const owner = await this.ownerProcess.launch(
          hold.executable,
          profile,
          [address, ...urls],
          (launcher) => {
            hold = { ...hold, launcher };
            writeOwnerHold(stateDir, hold);
          },
        );
        writeOwnerHold(stateDir, { ...hold, phase: "active", process: owner });
      } catch (error) {
        // Once LaunchServices may have opened the browser, only a proven exit
        // can release the hold. Prior failures can recover the agent browser.
        if (hold.phase === "preparing" && !this.stopping) await this.returnToAgents(hold);
        throw error;
      }
    });
  }

  private async stopForOwner(instance: Instance): Promise<void> {
    if (instance.dead) return;
    instance.connection?.send(JSON.stringify({ id: 0, cmd: "quit", args: {} }));
    if (!(await exitsWithin(instance, QUIT_GRACE_MS))) {
      const pid = instance.child.pid;
      if (
        pid === undefined ||
        !(await browserHasNoWindowsOrPages(this.options.visibilityHelper, pid))
      )
        throw new Error("The agent browser did not close cleanly.");
      instance.child.kill("SIGTERM");
      if (!(await exitsWithin(instance, STOP_GRACE_MS)))
        throw new Error("The agent browser is still quitting.");
    }
    await instance.server.close();
  }

  handBack(): Promise<void> {
    return this.runOwnerTransition(async () => {
      let hold = readOwnerHold(this.options.stateDir);
      if (!hold) return;
      const owner = this.findOwner(hold);
      if (!owner && this.ownerLaunchPending(hold))
        throw new Error("Turnless is still verifying the browser launch.");
      if (owner) {
        if (hold.phase === "opening") {
          hold = { ...hold, phase: "active", process: owner };
          writeOwnerHold(this.options.stateDir, hold);
        }
        await this.ownerProcess.quit(owner);
      }
      await this.returnToAgents(hold);
    });
  }

  private findOwner(hold: OwnerHold) {
    if (hold.process && this.ownerProcess.alive(hold.process)) return hold.process;
    if (hold.phase !== "preparing")
      return this.ownerProcess.find(
        companyProfileDir(this.options.stateDir, hold.browserId),
        hold.executable,
      );
    return undefined;
  }

  private ownerLaunchPending(hold: OwnerHold) {
    return (
      hold.phase === "opening" &&
      hold.launcher !== undefined &&
      this.ownerProcess.alive(hold.launcher)
    );
  }

  private async monitorOwnerQuit(): Promise<void> {
    try {
      await this.checkOwnerQuit();
      this.ownerCheckWarned = false;
    } catch (error) {
      if (error instanceof AgentBrowserError && error.code === "owner_browser_return_failed") return;
      // Process and filesystem errors may contain arguments or local paths.
      if (!this.ownerCheckWarned) {
        this.ownerCheckWarned = true;
        console.warn("Turnless could not verify owner browser hand-back. Agent tools remain paused.");
      }
    }
  }

  async checkOwnerQuit(): Promise<void> {
    if (this.ownerTransition || this.stopping) return;
    const stateDir = this.options.stateDir;
    const hold = readOwnerHold(stateDir);
    if (!hold || hold.phase === "return-failed") return;
    const owner = this.findOwner(hold);
    if (owner) {
      if (hold.phase === "opening")
        writeOwnerHold(stateDir, { ...hold, phase: "active", process: owner });
      return;
    }
    if (!this.ownerLaunchPending(hold))
      await this.runOwnerTransition(() => this.returnToAgents(hold));
  }

  private async returnToAgents(hold: OwnerHold) {
    const stateDir = this.options.stateDir;
    const profile = companyProfileDir(stateDir, hold.browserId);
    if (this.ownerLaunchPending(hold) || this.findOwner(hold))
      throw new Error("The owner browser is still open.");
    let step = "reset browser media settings";
    try {
      const existing = await this.instances.get(hold.browserId)?.catch(() => undefined);
      const live = existing && !existing.dead ? existing : undefined;
      if (hold.phase === "preparing" && !hold.sites.length) {
        writeOwnerHold(stateDir);
        return;
      }
      if (!live) {
        if (this.leftovers.holds(profile)) {
          step = "wait for the previous agent browser to release its profile";
          throw new Error("The previous agent browser is still open.");
        }
        configureBrowserMedia(profile, "block");
      }
      step = "save hand-back progress";
      writeOwnerHold(stateDir, { ...hold, phase: "returning" });
      if (hold.sites.length) {
        step = "start the agent browser";
        const instance = live ?? (await this.launchInto(hold.browserId));
        step = "restore agent tabs";
        try {
          await this.send(instance, "restoreOwnerTabs", { sites: hold.sites });
        } catch (error) {
          await stop(instance);
          throw error;
        }
      }
      step = "clear the browser hold";
      writeOwnerHold(stateDir);
    } catch {
      console.warn(
        `Turnless browser hand-back failed while trying to ${step}. Agent tools remain paused.`,
      );
      writeOwnerHold(stateDir, { ...hold, phase: "return-failed" });
      throw new AgentBrowserError(
        "owner_browser_return_failed",
        "Hand-back failed. Retry hand-back to resume agents.",
      );
    }
    void this.recordOpenTabs();
  }

  /** Launches since the last call, oldest first; the caller logs them. */
  takeLaunches(): AgentBrowserLaunch[] {
    return this.launches.splice(0);
  }

  async open(companyId: string, input: AgentBrowserOpen) {
    this.assertAgentControl(input.seat);
    return this.withBrowser(companyId, async (instance) => {
      const opened = await this.send<{ windowId: number; tabId: number; reused: boolean }>(
        instance,
        "open",
        input,
      );
      if (!opened.reused || !this.siteActivity(companyId, input.seat, input.site, false))
        this.note(companyId, input.seat, input.site, "opened");
      void this.recordOpenTabs();
      return opened;
    });
  }

  async openOwnerPreview(companyId: string, address: string) {
    if (!this.options.ownerTakeover)
      throw new AgentBrowserError(
        "browser_unavailable",
        "Turnless browser handover is unavailable.",
      );
    const url = new URL(address);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
      throw new AgentBrowserError(
        "invalid_url",
        "The preview page needs an HTTP or HTTPS address.",
      );
    const target = {
      seat: "owner-preview",
      site: `preview-${NodeCrypto.createHash("sha256").update(url.href).digest("hex").slice(0, 24)}`,
    };
    await this.open(
      companyId,
      { ...target, title: "Preview", url: url.href, allow: originPatterns([url.origin], true) },
    );
    await this.call(companyId, "moveOwnerPreview", target);
    return target;
  }
  /** A saved session's cookies, set before the site's first tab opens; launches the browser if needed. */
  async restoreCookies(companyId: string, input: { readonly url: string; readonly cookies: unknown }) {
    return this.withBrowser(companyId, (instance) =>
      this.send<{ restored: number }>(instance, "restoreCookies", input),
    );
  }

  private async withBrowser<A>(companyId: string, use: (instance: Instance) => Promise<A>): Promise<A> {
    this.assertAgentControl();
    this.opening.set(companyId, (this.opening.get(companyId) ?? 0) + 1);
    try {
      const instance = await this.instance(companyId);
      this.emptySince.delete(instance);
      return await use(instance);
    } finally {
      const remaining = this.opening.get(companyId)! - 1;
      if (remaining) this.opening.set(companyId, remaining);
      else this.opening.delete(companyId);
    }
  }

  /** Closes a seat site's tabs; the seat's own close and Close tab on the Browser page. */
  async close(companyId: string, input: { readonly seat: string; readonly site: string }) {
    const closed = await this.call<{ closedTabs: number }>(companyId, "close", input);
    this.activity.get(companyId)?.delete(siteKey(input.seat, input.site));
    if (closed.closedTabs > 0) this.today(companyId).tabs += 1;
    void this.recordOpenTabs();
    return closed;
  }
  /** The seat's sites in a company's browsers (its own and its sites' own sessions), or in one site browser. */
  async list(companyId: string, seat: string): Promise<AgentBrowserWindow[]> {
    this.assertAgentControl(seat);
    const lists = await Promise.all(
      this.browserIds(companyId).map(async (id) => {
        const instance = await this.running(id);
        return instance ? this.send<AgentBrowserWindow[]>(instance, "list", { seat }) : [];
      }),
    );
    return lists.flat();
  }

  /**
   * A company id names its own browser and every `<companyId>+<slug>` browser of
   * sites with their own session; a site browser id names only itself.
   */
  private browserIds(id: string): string[] {
    if (id.includes("+")) return [id];
    return [id, ...[...this.instances.keys()].filter((key) => key.startsWith(`${id}+`))];
  }
  /** The company browser's window count (held at one) and the pop-ups it refused. */
  windows(companyId: string) {
    return this.call<{ windows: number; refusedPopups: number }>(companyId, "windows", {});
  }

  /** A step in a seat's own site tab. */
  page<A>(
    companyId: string,
    cmd: string,
    args: { readonly seat: string; readonly site: string } & Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    if (!PAGE_COMMANDS.has(cmd))
      return Promise.reject(new AgentBrowserError("unknown_command", "No such browser step."));
    if (signal?.aborted)
      return Promise.reject(new AgentBrowserError("upload_cancelled", "upload_cancelled"));
    const activity = this.siteActivity(companyId, args.seat, args.site, false);
    if (activity) activity.lastStepAt = Date.now();
    if (cmd !== "screenshot") return this.call<A>(companyId, cmd, args, signal);
    return (async () => {
      const instance = await this.running(companyId);
      if (!instance)
        throw new AgentBrowserError("site_not_open", "The agent browser isn't running.");
      const capture = async (offScreen: boolean) => {
        this.assertAgentControl(args.seat);
        return this.send<A>(instance, cmd, { ...args, offScreen });
      };
      if (await this.offScreen(companyId, instance)) return capture(true);
      try {
        return await capture(false);
      } catch (error: unknown) {
        if (
          !(error instanceof AgentBrowserError) ||
          error.code !== "browser_timeout" ||
          error.detail !== "screenshot capture hung" ||
          !(await this.offScreen(companyId, instance))
        ) {
          throw error;
        }
        return capture(true);
      }
    })();
  }

  /** The window server confirms none of this browser's windows is on screen; unknown is false. */
  private async offScreen(companyId: string, instance: Instance) {
    const helper = this.options.visibilityHelper;
    const pid = instance.child.pid;
    if (!helper || !pid || instance !== (await this.running(companyId))) return false;
    return (
      (await browserWindowsOffScreen(helper, pid)) === true &&
      instance === (await this.running(companyId))
    );
  }

  /**
   * Adds a history event the server saw for an open seat site: an open, a private
   * fill (its field kind only), a key capture armed, a key saved (its vault path only).
   */
  note(companyId: string, seat: string, site: string, kind: string, detail?: string) {
    if (!SERVER_EVENTS.has(kind)) return;
    const activity = this.siteActivity(companyId, seat, site, true)!;
    activity.events.push({ at: Date.now(), kind, ...(detail === undefined ? {} : { detail }) });
    if (activity.events.length > HISTORY_LIMIT)
      activity.events.splice(0, activity.events.length - HISTORY_LIMIT);
    if (kind === "key_saved") this.today(companyId).keysSaved += 1;
  }

  /**
   * Every seat site in the company's browser for the Browser page; never launches.
   * With thumbnails, the newest tab of each site (or just `focus`) is pictured,
   * masked, at most once every few seconds and only when the window already shows
   * it. A capture that fails leaves no picture at all.
   */
  async feed(
    companyId: string,
    options: {
      readonly thumbnails: "none" | "small" | "large";
      readonly focus?: { readonly seat: string; readonly site: string };
    },
  ): Promise<AgentBrowserFeed> {
    if (readOwnerHold(this.options.stateDir))
      return { sites: [], closedToday: { tabs: 0, keysSaved: 0 } };
    const feeds = await Promise.all(this.browserIds(companyId).map((id) => this.feedOne(id, options)));
    return {
      sites: feeds.flatMap((feed) => feed.sites),
      closedToday: {
        tabs: feeds.reduce((sum, feed) => sum + feed.closedToday.tabs, 0),
        keysSaved: feeds.reduce((sum, feed) => sum + feed.closedToday.keysSaved, 0),
      },
    };
  }

  private async feedOne(
    companyId: string,
    options: {
      readonly thumbnails: "none" | "small" | "large";
      readonly focus?: { readonly seat: string; readonly site: string };
    },
  ): Promise<AgentBrowserFeed> {
    const instance = await this.running(companyId).catch(() => undefined);
    const raw = instance ? await this.send<unknown>(instance, "tabs", {}) : [];
    const now = Date.now();
    const sites: AgentBrowserFeedSite[] = [];
    for (const entry of Array.isArray(raw) ? raw : []) {
      const read = readExtensionSite(entry);
      if (!read) continue;
      const activity = this.siteActivity(companyId, read.seat, read.site, true)!;
      const size = options.thumbnails;
      const wanted =
        instance !== undefined &&
        size !== "none" &&
        (!options.focus || (options.focus.seat === read.seat && options.focus.site === read.site));
      if (wanted && now - activity.triedAt >= THUMBNAIL_EVERY_MS[size]) {
        activity.triedAt = now;
        try {
          const shot = readThumbnail(
            await this.send<unknown>(instance, "thumbnail", {
              seat: read.seat,
              site: read.site,
              width: THUMBNAIL_WIDTH[size],
            }),
          );
          if (shot === "not_on_screen") activity.view = "not_on_screen";
          else {
            activity.thumbnail = { ...shot, at: now, size };
            activity.view = "shown";
          }
        } catch {
          activity.thumbnail = undefined;
          activity.view = "unavailable";
        }
      }
      const lastStepAt = activity.lastStepAt ?? null;
      sites.push({
        seat: read.seat,
        site: read.site,
        origin: read.origin,
        path: read.path,
        tabs: read.tabs,
        state: lastStepAt !== null && now - lastStepAt < WORKING_MS ? "working" : "idle",
        openedAt: read.openedAt ?? activity.openedAt,
        lastStepAt,
        events: [...read.events, ...activity.events]
          .sort((a, b) => a.at - b.at)
          .slice(-HISTORY_LIMIT),
        thumbnail:
          wanted && activity.thumbnail
            ? {
                data: activity.thumbnail.data,
                width: activity.thumbnail.width,
                height: activity.thumbnail.height,
                at: activity.thumbnail.at,
              }
            : null,
        view: wanted ? (activity.view ?? "not_on_screen") : "off",
      });
    }
    // Sites the browser no longer has are gone from the server's memory too.
    const live = new Set(sites.map(({ seat, site }) => siteKey(seat, site)));
    for (const key of this.activity.get(companyId)?.keys() ?? [])
      if (!live.has(key)) this.activity.get(companyId)!.delete(key);
    const { tabs, keysSaved } = this.today(companyId);
    return { sites, closedToday: { tabs, keysSaved } };
  }

  private siteActivity(companyId: string, seat: string, site: string, create: boolean) {
    let company = this.activity.get(companyId);
    if (!company) {
      if (!create) return undefined;
      company = new Map();
      this.activity.set(companyId, company);
    }
    const key = siteKey(seat, site);
    let activity = company.get(key);
    if (!activity && create) {
      activity = {
        openedAt: Date.now(),
        lastStepAt: undefined,
        events: [],
        thumbnail: undefined,
        view: undefined,
        triedAt: 0,
      };
      company.set(key, activity);
    }
    return activity;
  }

  private today(companyId: string) {
    const day = new Date().toLocaleDateString("en-CA");
    let counts = this.closed.get(companyId);
    if (counts?.day !== day) {
      counts = { day, tabs: 0, keysSaved: 0 };
      this.closed.set(companyId, counts);
    }
    return counts;
  }

  /**
   * Rewrites the open-tabs file from every browser's own report of its seat sites.
   * A browser that doesn't answer keeps its last counts; one that quit has none.
   * Calls made while one is waiting share it, so a change is always counted.
   */
  recordOpenTabs(): Promise<void> {
    if (this.openTabsQueued) return this.openTabsQueued;
    const run = this.openTabsChain.then(async () => {
      this.openTabsQueued = undefined;
      this.leftovers.recheckIdle();
      for (const [id, launching] of [...this.instances]) {
        const instance = await launching.catch(() => undefined);
        if (!instance || instance.dead) {
          this.openTabs.delete(id);
          continue;
        }
        try {
          const raw = await this.send<unknown>(instance, "tabs", {});
          const counts = new Map<string, number>();
          for (const entry of Array.isArray(raw) ? raw : []) {
            const read = readExtensionSite(entry);
            if (read && read.tabs > 0) counts.set(read.seat, (counts.get(read.seat) ?? 0) + read.tabs);
          }
          this.openTabs.set(id, counts);
          if (Array.isArray(raw) && raw.length === 0 && !this.stopping && !this.opening.has(id) && instance.pending.size === 0) {
            const now = Date.now();
            const since = this.emptySince.get(instance) ?? now;
            this.emptySince.set(instance, since);
            if (now - since >= IDLE_BROWSER_MS) {
              await this.trackIdleQuit(instance, this.quitIfIdle(instance));
            }
          } else this.emptySince.delete(instance);
        } catch {
          this.emptySince.delete(instance);
          if (this.platform === "darwin" && !instance.connection && !instance.dead &&
              !this.stopping && !this.opening.has(id)) {
            await this.trackIdleQuit(instance, this.terminateWindowless(instance, true));
          }
        }
      }
      for (const id of [...this.openTabs.keys()]) if (!this.instances.has(id)) this.openTabs.delete(id);
      // Shutdown writes the last, empty record itself.
      if (!this.stopping) this.writeOpenTabs();
    });
    this.openTabsQueued = run;
    this.openTabsChain = run.catch(() => {});
    return run;
  }

  private async trackIdleQuit(instance: Instance, quitting: Promise<void>): Promise<void> {
    this.idleQuits.set(instance, quitting);
    try {
      await quitting;
    } finally {
      this.idleQuits.delete(instance);
    }
  }

  /** The worker can close its own blank tab, but cannot see every native window. */
  private async quitIfIdle(instance: Instance): Promise<void> {
    try {
      if ((await this.send<unknown>(instance, "quitIfIdle", {})) !== "windowless") return;
    } catch {
      if (instance.connection || instance.dead) return;
      if (this.platform === "darwin") return this.terminateWindowless(instance, true);
      await exitsWithin(instance, QUIT_GRACE_MS);
      return;
    }
    if (this.platform === "darwin") {
      // The idle interval lets Chromium persist recent cookies before TERM.
      await this.terminateWindowless(instance, false);
    } else {
      await exitsWithin(instance, QUIT_GRACE_MS);
    }
  }

  private terminateWindowless(instance: Instance, disconnected: boolean): Promise<void> {
    return terminate(instance, async (pid) =>
      await browserHasNoWindowsOrPages(this.options.visibilityHelper, pid) &&
      !this.stopping && (!disconnected || !instance.connection));
  }

  private writeOpenTabs() {
    const seats = new Map<string, number>();
    for (const counts of this.openTabs.values())
      for (const [seat, tabs] of counts) seats.set(seat, (seats.get(seat) ?? 0) + tabs);
    const file = NodePath.join(this.options.stateDir, OPEN_TABS_FILE);
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      NodeFS.writeFileSync(
        temporary,
        `${JSON.stringify({ updatedAt: Date.now(), seats: Object.fromEntries(seats) })}\n`,
        { mode: 0o600 },
      );
      NodeFS.renameSync(temporary, file);
    } catch {
      try {
        NodeFS.rmSync(temporary, { force: true });
      } catch {}
      if (!this.openTabsWarned) {
        this.openTabsWarned = true;
        process.emitWarning("The agent browser's open-tabs record could not be written.");
      }
    }
  }

  /** Quit every browser by closing its windows; TERM after 5 s, KILL its group 10 s later. */
  async shutdown(): Promise<void> {
    this.stopping = true;
    clearInterval(this.openTabsTimer);
    clearInterval(this.ownerTimer);
    await this.ownerTransition?.catch(() => {});
    this.leftovers.dispose();
    const instances = await Promise.allSettled([...this.instances.values()]);
    this.instances.clear();
    await Promise.all(
      instances.map((settled) =>
        settled.status === "fulfilled" ? stop(settled.value) : undefined,
      ),
    );
    this.openTabs.clear();
    this.writeOpenTabs();
    await this.uploadSnapshots.closePrefix("").catch(() => process.emitWarning("Browser upload snapshot cleanup failed; recovery will retry on startup."));
  }

  /** A call to the company's running browser; with none running, site_not_open. */
  private async call<A>(companyId: string, cmd: string, args: unknown, signal?: AbortSignal): Promise<A> {
    this.assertAgentControl(
      typeof args === "object" && args !== null && "seat" in args && typeof args.seat === "string"
        ? args.seat
        : undefined,
    );
    const instance = await this.running(companyId);
    if (!instance) throw new AgentBrowserError("site_not_open", "The agent browser isn't running.");
    if (signal?.aborted) throw new AgentBrowserError("upload_cancelled", "upload_cancelled");
    return this.send<A>(instance, cmd, args);
  }

  /** The company's live browser, waiting out one that is starting; never launches. */
  private async running(companyId: string): Promise<Instance | undefined> {
    if (this.stopping) throw new AgentBrowserError("browser_stopping", "The server is stopping.");
    const instance = await this.instances.get(companyId)?.catch(() => undefined);
    return instance && !instance.dead ? instance : undefined;
  }

  private send<A>(instance: Instance, cmd: string, args: unknown): Promise<A> {
    const connection = instance.connection;
    if (!connection)
      throw new AgentBrowserError("browser_unavailable", "The agent browser isn't connected.");
    const id = this.nextId++;
    return new Promise<A>((resolve, reject) => {
      const timer = setTimeout(() => {
        instance.pending.delete(id);
        reject(
          new AgentBrowserError(
            "browser_timeout",
            "The agent browser didn't answer.",
            "extension round-trip hung",
          ),
        );
      }, PAGE_COMMANDS.has(cmd) ? PAGE_CALL_TIMEOUT_MS : CALL_TIMEOUT_MS);
      instance.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as A);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      connection.send(JSON.stringify({ id, cmd, args }));
    });
  }

  private instance(companyId: string): Promise<Instance> {
    if (this.stopping)
      return Promise.reject(new AgentBrowserError("browser_stopping", "The server is stopping."));
    const existing = this.instances.get(companyId);
    if (existing) {
      return existing.then(
        async (instance) => {
          const quitting = this.idleQuits.get(instance);
          if (quitting) {
            await quitting;
            if (this.stopping) return this.instance(companyId);
          }
          if (!instance.dead) return instance;
          return this.instances.get(companyId) === existing
            ? this.launchInto(companyId)
            : this.instance(companyId);
        },
        () => this.instances.get(companyId) === existing
          ? this.launchInto(companyId)
          : this.instance(companyId),
      );
    }
    return this.launchInto(companyId);
  }

  private launchInto(companyId: string): Promise<Instance> {
    if (this.leftovers.holds(companyProfileDir(this.options.stateDir, companyId)))
      return Promise.reject(new AgentBrowserError(
        "browser_unavailable",
        "An agent browser from the previous server still holds this profile. Quit that browser completely, or retry once this Turnless server has been running for 24 hours.",
      ));
    const launching = this.launch(companyId);
    this.instances.set(companyId, launching);
    return launching;
  }

  private async launch(companyId: string, retried = false): Promise<Instance> {
    const platform = this.platform;
    const root =
      this.options.root ?? (typeof process.getuid === "function" && process.getuid() === 0);
    const profileDir = companyProfileDir(this.options.stateDir, companyId);
    configureBrowserMedia(profileDir, "block");
    const executable = typeof this.options.executable === "function" ? await this.options.executable() : this.options.executable;

    const token = NodeCrypto.randomBytes(32).toString("base64url");
    let instance: Instance | undefined;
    const server = await listenLocalSocket({
      token,
      origin: `chrome-extension://${AGENT_BROWSER_EXTENSION_ID}`,
      // Only this launch's Chromium may hold the socket, never another local process.
      peerAllowed: async ({ clientPort, serverPort }) => {
        const pid = instance?.dead === false ? instance.child.pid : undefined;
        return pid !== undefined && peerDescendsFrom(pid, clientPort, serverPort, platform);
      },
      onConnection: (connection, events) => {
        if (!instance || instance.dead) return connection.close();
        const current = instance;
        const uploadsBeforeReconnect = this.uploadSnapshots.keys(`${companyId}\0`);
        current.connection = connection;
        events.onMessage((text) => {
          let message: {
            id?: number;
            ok?: boolean;
            result?: unknown;
            error?: string;
            detail?: string;
            mapping?: unknown;
            event?: string;
            build?: string;
            tabId?: number;
            tabIds?: unknown;
            selectionId?: unknown;
          };
          try {
            message = JSON.parse(text);
          } catch {
            return;
          }
          if (message.event === "hello") {
            current.helloBuild = typeof message.build === "string" ? message.build : undefined;
            return current.markConnected();
          }
          if (message.event === "upload_tab_closed" && Number.isSafeInteger(message.tabId) && (message.tabId ?? -1) >= 0) {
            void this.closeUpload(companyId, message.tabId!).catch(() => process.emitWarning("Browser upload snapshot cleanup failed."));
            return;
          }
          if (message.event === "upload_selection_changed" && Number.isSafeInteger(message.tabId) && (message.tabId ?? -1) >= 0 && typeof message.selectionId === "string" && /^[0-9a-f-]{36}$/.test(message.selectionId)) {
            void this.uploadSnapshots.selectionChanged(this.uploadKey(companyId, message.tabId!), message.selectionId).catch(() => process.emitWarning("Browser upload snapshot cleanup failed."));
            return;
          }
          if (message.event === "upload_verify" && Number.isSafeInteger(message.tabId) && (message.tabId ?? -1) >= 0 && typeof message.selectionId === "string" && /^[0-9a-f-]{36}$/.test(message.selectionId)) {
            const selectionId = message.selectionId;
            void this.uploadSnapshots.verify(this.uploadKey(companyId, message.tabId!), selectionId).then(
              () => connection.send(JSON.stringify({event:"upload_verify_result",selectionId,ok:true})),
              () => connection.send(JSON.stringify({event:"upload_verify_result",selectionId,ok:false})),
            ).catch(() => {});
            return;
          }
          if (message.event === "upload_tabs_live" && Array.isArray(message.tabIds) && message.tabIds.every((id: unknown) => Number.isSafeInteger(id) && (id as number) >= 0)) {
            const live = new Set(message.tabIds.map((id: number) => this.uploadKey(companyId, id)));
            void this.uploadSnapshots.closeMissing(uploadsBeforeReconnect, live).catch(() => process.emitWarning("Browser upload snapshot cleanup failed."));
            return;
          }
          if (typeof message.id !== "number") return;
          const waiter = current.pending.get(message.id);
          if (!waiter) return;
          current.pending.delete(message.id);
          if (message.ok) waiter.resolve(message.result);
          else
            waiter.reject(
              new AgentBrowserError(
                message.error ?? "browser_error",
                message.error ?? "The agent browser refused.",
                typeof message.detail === "string" ? message.detail.slice(0, ["target_geometry_invalid", "target_shrank", "viewport_changed", "option_not_found", "option_ambiguous"].includes(message.error ?? "") ? 4096 : 300) : undefined,
                message.mapping,
              ),
            );
        });
        events.onClose(() => {
          if (current.connection !== connection) return;
          current.connection = undefined;
          // The extension worker reconnects on its own; calls in flight are lost.
          rejectAll(
            current,
            new AgentBrowserError("browser_disconnected", "The agent browser disconnected."),
          );
          resetConnected(current);
        });
      },
    });

    const { dir: extensionDir, build } = writeExtensionCopy(
      profileDir,
      { port: server.port, token },
      this.options.extensionFiles,
    );
    const argv = agentBrowserArgv({ profileDir, extensionDir, platform, root });
    const forbidden = forbiddenAgentBrowserFlags(argv, {
      allowNoSandbox: platform === "linux" && root,
    });
    if (forbidden.length > 0) {
      await server.close();
      throw new AgentBrowserError(
        "browser_flags_refused",
        `Refused to launch with ${forbidden.join(" ")}.`,
      );
    }
    const child = NodeChildProcess.spawn(executable, argv, {
      detached: true,
      stdio: "ignore",
      env: browserLaunchEnvironment(),
    });
    child.unref();
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.once("error", () => resolve());
    });

    let markConnected = () => {};
    const connected = new Promise<void>((resolve) => (markConnected = resolve));
    instance = {
      companyId,
      executable,
      child,
      server,
      connection: undefined,
      connected,
      markConnected,
      pending: new Map(),
      exited,
      dead: false,
      ping: setInterval(() => {
        // Keeps the extension's service worker awake between commands.
        instance?.connection?.send(JSON.stringify({ id: 0, cmd: "ping" }));
      }, PING_MS),
      helloBuild: undefined,
    };
    instance.ping.unref();
    const launched = instance;
    void exited.then(() => {
      launched.dead = true;
      // The Browser page's history and pictures live only as long as the browser.
      this.activity.delete(companyId);
      this.uploadSnapshots.clearClosedPrefix(`${companyId}\0`);
      void this.uploadSnapshots.closePrefix(`${companyId}\0`).catch(() => process.emitWarning("Browser upload snapshot cleanup failed."));
      clearInterval(launched.ping);
      rejectAll(launched, new AgentBrowserError("browser_exited", "The agent browser quit."));
      void server.close();
      void this.recordOpenTabs();
    });

    const helloTimeout = new Promise<"timeout">((resolve) =>
      setTimeout(() => resolve("timeout"), HELLO_TIMEOUT_MS).unref(),
    );
    const outcome = await Promise.race([
      connected.then(() => "ok" as const),
      exited.then(() => "exited" as const),
      helloTimeout,
    ]);
    if (outcome !== "ok") {
      await stop(launched);
      throw new AgentBrowserError(
        "browser_unavailable",
        outcome === "exited"
          ? "The agent browser quit while starting."
          : "The agent browser didn't start in time.",
      );
    }
    if (launched.helloBuild !== build) {
      // Chromium kept an older copy's worker: clear the profile's service worker
      // store (site workers are only caches) and launch once more.
      await stop(launched);
      if (retried) {
        this.launches.push({ companyId, build, clearedStaleWorker: true, stale: true });
        throw new AgentBrowserError(
          "extension_stale",
          "The agent browser kept running an older Turnless extension.",
        );
      }
      NodeFS.rmSync(NodePath.join(profileDir, "Default", "Service Worker"), {
        recursive: true,
        force: true,
      });
      this.staleRelaunches += 1;
      return this.launch(companyId, true);
    }
    this.launches.push({ companyId, build, clearedStaleWorker: retried, stale: false });
    return launched;
  }
}

const siteKey = (seat: string, site: string) => `${seat}\n${site}`;

const short = (value: unknown, max: number) =>
  typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;

/** An http(s) origin exactly, or undefined. */
function exactOrigin(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 300) return undefined;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.origin === value
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

/** A path with any query or fragment cut off, at most 200 characters. */
function plainPath(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith("/")) return null;
  return value.split(/[?#]/, 1)[0]!.slice(0, 200);
}

/**
 * The extension's report of one seat site, cut down to the fields the Browser
 * page shows. Whatever else it carries (a title, a query, an unknown event) is dropped.
 */
export function readExtensionSite(value: unknown) {
  if (typeof value !== "object" || value === null) return undefined;
  const entry = value as Record<string, unknown>;
  const seat = short(entry.seat, 200);
  const site = short(entry.site, 200);
  if (!seat || !site) return undefined;
  const tabs = Array.isArray(entry.tabs) ? (entry.tabs as Array<Record<string, unknown>>) : [];
  const newest = tabs.at(-1);
  const origin = exactOrigin(newest?.origin) ?? null;
  const events: AgentBrowserEvent[] = [];
  for (const event of Array.isArray(entry.events) ? entry.events : []) {
    const { at, kind, detail } = (event ?? {}) as Record<string, unknown>;
    if (typeof at !== "number" || typeof kind !== "string" || !EXTENSION_EVENTS.has(kind)) continue;
    const blocked = kind === "origin_blocked" ? exactOrigin(detail) : undefined;
    if (kind === "origin_blocked" && !blocked) continue;
    const clickReason = kind === "click_refused" && typeof detail === "string" && /^(target_detached|target_replaced|key_target_changed|target_geometry_invalid|target_shrank|target_offscreen|layout_unstable|guard_unarmed|target_button_unsupported|click_may_have_landed|target_covered(?::(?:a|button|div|input|label|span|svg|iframe|other)(?::(?:button|radio|tab|option|menuitem|link))?)?)$/.test(detail) ? detail : undefined;
    if (kind === "click_refused" && !clickReason) continue;
    const safeDetail = blocked ?? clickReason;
    events.push(safeDetail === undefined ? { at, kind } : { at, kind, detail: safeDetail });
  }
  return {
    seat,
    site,
    origin,
    path: origin ? plainPath(newest?.path) : null,
    tabs: tabs.length,
    openedAt: typeof entry.openedAt === "number" ? entry.openedAt : undefined,
    events: events.slice(-HISTORY_LIMIT),
  };
}

/** The extension's thumbnail answer: a JPEG, or not on screen. Anything else throws. */
function readThumbnail(value: unknown) {
  const shot = (value ?? {}) as Record<string, unknown>;
  if (shot.shown === false) return "not_on_screen" as const;
  const { data, width, height } = shot;
  if (
    shot.shown !== true ||
    typeof data !== "string" ||
    !/^[A-Za-z0-9+/]+=*$/.test(data) ||
    !data.startsWith("/9j/") ||
    typeof width !== "number" ||
    typeof height !== "number"
  )
    throw new AgentBrowserError("thumbnail_unreadable", "The thumbnail wasn't a JPEG.");
  return { data, width, height };
}

function rejectAll(instance: Instance, error: Error) {
  for (const waiter of instance.pending.values()) waiter.reject(error);
  instance.pending.clear();
}

function resetConnected(instance: Instance) {
  instance.connected = new Promise<void>((resolve) => (instance.markConnected = resolve));
}

const exitsWithin = (instance: Instance, ms: number) =>
  Promise.race([
    instance.exited.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
  ]);

/**
 * Asks the extension to close every window first: Chromium then exits the
 * normal way and writes its cookies to disk, so a sign-in just before a
 * Turnless update survives the relaunch. A TERM drops cookies from the last
 * 30 s, so it is only the fallback, and KILL after that.
 */
async function stop(instance: Instance): Promise<void> {
  clearInterval(instance.ping);
  if (!instance.dead && instance.child.pid !== undefined) {
    let quit = false;
    if (instance.connection) {
      try {
        instance.connection.send(JSON.stringify({ id: 0, cmd: "quit", args: {} }));
        quit = await exitsWithin(instance, QUIT_GRACE_MS);
      } catch {}
    }
    if (!quit) await terminate(instance);
  } else if (instance.child.pid !== undefined) {
    // The main process is gone; renderers it leaves behind go with the group.
    killGroup(instance.child.pid);
  }
  instance.dead = true;
  await instance.server.close();
}

async function terminate(
  instance: Instance,
  maySignal?: (pid: number) => Promise<boolean>,
): Promise<void> {
  const pid = instance.child.pid;
  if (instance.dead || pid === undefined) return;
  if (maySignal && (!(await maySignal(pid)) || instance.dead)) return;
  try {
    instance.child.kill("SIGTERM");
  } catch {}
  if (await exitsWithin(instance, STOP_GRACE_MS)) return;
  if (maySignal && (!(await maySignal(pid)) || instance.dead)) return;
  killGroup(pid);
  await exitsWithin(instance, QUIT_GRACE_MS);
}

function killGroup(pid: number) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {}
}
