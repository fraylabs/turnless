// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off globalTimers:off preferSchemaOverJson:off - checks local Chromium process ownership and startup deadlines.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";

import {
  browserExecutableFromCommand,
  readBrowserLockPid,
  readProcessField,
} from "./browserProcess.ts";
import { browserPin } from "./browserPins.ts";
import { AGENT_BROWSER_EXTENSION_ID } from "./extensionId.ts";
import { listenLocalSocket } from "./localSocket.ts";
import { companyProfileDir } from "./profile.ts";
import { peerDescendsFrom } from "./socketPeer.ts";
import { browserHasNoWindowsOrPages } from "./darwinIdleBrowser.ts";

const GRACE_MS = 24 * 60 * 60 * 1000;
// The extension's 30 s alarm wakes a suspended worker to reconnect.
const PROBE_MS = 45_000;

interface Candidate {
  readonly pid: number;
  readonly identity: string;
  retirement?: Promise<boolean>;
}

/** Only this install's browsers already present at server start are candidates. */
export class LeftoverBrowsers {
  private readonly candidates = new Map<string, Candidate>();
  private readonly probes = new AbortController();
  private readonly timer: NodeJS.Timeout;

  private readonly stateDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly bundledExecutable: string | undefined;
  private readonly visibilityHelper: string | undefined;

  constructor(
    stateDir: string,
    platform: NodeJS.Platform,
    bundledExecutable?: string,
    visibilityHelper?: string,
  ) {
    this.stateDir = stateDir;
    this.platform = platform;
    this.bundledExecutable = bundledExecutable;
    this.visibilityHelper = visibilityHelper;
    const root = NodePath.dirname(companyProfileDir(stateDir, "default"));
    try {
      if (NodeFS.lstatSync(root).isDirectory()) {
        for (const entry of NodeFS.readdirSync(root, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          let profile: string;
          try {
            profile = companyProfileDir(stateDir, entry.name);
          } catch {
            continue;
          }
          const pid = this.lockPid(profile);
          const identity = pid === undefined ? undefined : this.identify(profile, pid);
          if (pid === undefined || identity === undefined) continue;
          const candidate = { pid, identity };
          this.candidates.set(profile, candidate);
          void this.reclaimIfIdle(profile, candidate);
        }
      }
    } catch {
      // A missing or unreadable browser root cannot identify an orphan.
    }
    this.timer = setTimeout(() => {
      for (const [profile, candidate] of this.candidates) void this.retire(profile, candidate);
    }, GRACE_MS);
    this.timer.unref();
  }

  holds(profile: string): boolean {
    const candidate = this.candidates.get(profile);
    if (!candidate) return false;
    if (this.stillOwns(profile, candidate)) {
      if (this.platform === "darwin") void this.retire(profile, candidate, true);
      return true;
    }
    this.candidates.delete(profile);
    return false;
  }

  recheckIdle(): void {
    if (this.platform !== "darwin" || this.probes.signal.aborted) return;
    // Chrome can lose its last window or renderer after the worker has replied or disconnected.
    for (const [profile, candidate] of this.candidates) {
      if (this.lockPid(profile) !== candidate.pid) this.candidates.delete(profile);
      else void this.retire(profile, candidate, true);
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.probes.abort();
  }

  private lockPid(profile: string): number | undefined {
    try {
      return readBrowserLockPid(profile);
    } catch {
      return undefined;
    }
  }

  private identify(profile: string, pid: number): string | undefined {
    const pin = browserPin(this.platform);
    const cache = NodePath.resolve(this.stateDir, "agent-browser-cache");
    const browserExecutable = (executable: string) => {
      if (this.bundledExecutable === executable) return true;
      if (!pin || !executable.startsWith(cache + NodePath.sep)) return false;
      const [version, ...suffix] = NodePath.relative(cache, executable).split(NodePath.sep);
      return (
        /^\d+\.\d+\.\d+\.\d+$/.test(version ?? "") && suffix.join(NodePath.sep) === pin.executable
      );
    };
    const userDir = `--user-data-dir=${profile}`;
    const extension = `--load-extension=${NodePath.join(profile, "turnless-extension")}`;
    try {
      if (this.platform === "linux") {
        const executable = NodeFS.readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, "");
        if (!browserExecutable(executable)) return undefined;
        const args = NodeFS.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
        if (!args.includes(userDir) || !args.includes(extension)) return undefined;
        const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
        return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      }
      if (this.platform === "darwin") {
        const command = readProcessField(pid, "command");
        const executable = browserExecutableFromCommand(command, profile);
        if (executable === undefined || !browserExecutable(executable)) return undefined;
        const extensionOnly = `--disable-extensions-except=${NodePath.join(profile, "turnless-extension")}`;
        if (!command.includes(` ${extension} ${extensionOnly} `)) return undefined;
        return readProcessField(pid, "lstart") || undefined;
      }
    } catch {}
    return undefined;
  }

  private stillOwns(profile: string, candidate: Candidate): boolean {
    return (
      this.lockPid(profile) === candidate.pid &&
      this.identify(profile, candidate.pid) === candidate.identity
    );
  }

  private async reclaimIfIdle(profile: string, candidate: Candidate): Promise<void> {
    if (this.platform === "darwin" && (await this.retire(profile, candidate, true))) return;
    if (!this.probes.signal.aborted) await this.askWorkerToQuitIfIdle(profile, candidate);
  }

  /**
   * An older or unreachable worker leaves the page state unknown. The current
   * worker can close its own disposable blank tab, using its original socket
   * and the same authenticated peer check as a normal connection.
   */
  private async askWorkerToQuitIfIdle(profile: string, candidate: Candidate): Promise<void> {
    try {
      const extension = NodePath.join(profile, "turnless-extension");
      const config = NodePath.join(extension, "config.json");
      if (!NodeFS.lstatSync(extension).isDirectory()) return;
      const stat = NodeFS.lstatSync(config);
      if (!stat.isFile() || stat.size > 1024) return;
      const { port, token } = JSON.parse(NodeFS.readFileSync(config, "utf8"));
      if (
        !Number.isInteger(port) ||
        port < 1024 ||
        port > 65535 ||
        typeof token !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(token)
      )
        return;
      const answered = new AbortController();
      const signal = AbortSignal.any([this.probes.signal, answered.signal]);
      const server = await listenLocalSocket({
        port,
        token,
        origin: `chrome-extension://${AGENT_BROWSER_EXTENSION_ID}`,
        peerAllowed: ({ clientPort, serverPort }) =>
          !signal.aborted && this.stillOwns(profile, candidate)
            ? peerDescendsFrom(candidate.pid, clientPort, serverPort, this.platform)
            : Promise.resolve(false),
        onConnection: (connection, events) => {
          if (signal.aborted || !this.stillOwns(profile, candidate)) return connection.close();
          events.onMessage((text) => {
            if (signal.aborted) return;
            try {
              const reply = JSON.parse(text);
              if (reply.id !== 0) return;
              answered.abort();
              if (this.platform === "darwin" && reply.ok === true && reply.result === "windowless")
                void this.retire(profile, candidate, true);
            } catch {
              // A malformed reply cannot establish that the browser is idle.
            }
          });
          connection.send(JSON.stringify({ id: 0, cmd: "quitIfIdle" }));
        },
      });
      try {
        await NodeTimersPromises.setTimeout(PROBE_MS, undefined, { signal, ref: false });
      } finally {
        await server.close();
      }
    } catch {
      // A refused or unavailable probe leaves the browser under the grace period.
    }
  }

  private retire(profile: string, candidate: Candidate, immediately = false): Promise<boolean> {
    if (this.probes.signal.aborted) return Promise.resolve(false);
    if (candidate.retirement) {
      // The 24-hour sweep queues behind an idle attempt already in progress.
      return immediately
        ? candidate.retirement
        : candidate.retirement.then(() => this.retire(profile, candidate));
    }
    candidate.retirement = this.signalBrowser(profile, candidate, immediately).finally(() => {
      delete candidate.retirement;
    });
    return candidate.retirement;
  }

  private async signalBrowser(
    profile: string,
    candidate: Candidate,
    immediately: boolean,
  ): Promise<boolean> {
    const canSignal = () => browserHasNoWindowsOrPages(this.visibilityHelper, candidate.pid);
    try {
      if (immediately && !this.stillOwns(profile, candidate)) return true;
      if (immediately && (!(await canSignal()) || this.probes.signal.aborted)) return false;
      if (!this.stillOwns(profile, candidate)) return false;
      process.kill(candidate.pid, "SIGTERM");
      for (let polls = 0; polls < 50 && this.stillOwns(profile, candidate); polls++)
        await NodeTimersPromises.setTimeout(200, undefined, {
          signal: this.probes.signal,
          ref: false,
        });
      if (
        immediately &&
        (!this.stillOwns(profile, candidate) || !(await canSignal()) || this.probes.signal.aborted)
      )
        return true;
      if (this.stillOwns(profile, candidate)) process.kill(candidate.pid, "SIGKILL");
    } catch {}
    return true;
  }
}
