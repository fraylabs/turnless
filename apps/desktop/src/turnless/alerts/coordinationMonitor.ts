// @effect-diagnostics globalTimers:off - Cancellable timer at the Electron callback boundary.
import { COORDINATION_STATUS_STALE_MS } from "@t3tools/contracts";

export type BackendHealthEvent = "starting" | "ready" | "unexpected-exit" | "stopping";

// The process supervisor publishes facts, never raw child output or credentials.
// Keeping this boundary free of Electron also lets process tests run without a UI.
const backendListeners = new Set<(event: BackendHealthEvent) => void>();
export function reportCoordinationBackend(event: BackendHealthEvent) {
  for (const listener of backendListeners) listener(event);
}
export function observeCoordinationBackend(listener: (event: BackendHealthEvent) => void) {
  backendListeners.add(listener);
  return () => backendListeners.delete(listener);
}

export interface CoordinationIncident {
  readonly code: string;
  readonly title: string;
}

interface MonitorOptions {
  readonly readStatus: (signal: AbortSignal) => Promise<unknown>;
  readonly alert: (incident: CoordinationIncident) => void;
  readonly clear: () => void;
  readonly now?: () => number;
  readonly intervalMs?: number;
  readonly staleMs?: number;
}

/** Read-only, main-process monitor; independent of renderer/window lifetime. */
export function createCoordinationMonitor(options: MonitorOptions) {
  const now = options.now ?? Date.now;
  const intervalMs = options.intervalMs ?? 5_000;
  const staleMs = options.staleMs ?? COORDINATION_STATUS_STALE_MS;
  let startedAt = now();
  let requiredHeartbeatAt = startedAt;
  let stopped = false;
  let paused = false;
  let backendExited = false;
  let inFlight = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let pendingRead: { readonly abort: () => void } | undefined;
  const notified = new Set<string>();

  const clear = () => {
    if (notified.size) options.clear();
    notified.clear();
  };
  const alert = (code: string, title: string, category = code) => {
    if (stopped || paused || notified.has(category)) return;
    notified.add(category);
    options.alert({ code, title });
  };
  const readBounded = (): Promise<unknown> => {
    // A callback which ignores cancellation keeps its sole in-flight slot.
    // Continue checking elapsed health without piling up more stuck reads.
    if (pendingRead) return Promise.resolve(null);
    return new Promise((resolve) => {
      const controller = new AbortController();
      const read = {
        abort() {
          clearTimeout(timeout);
          controller.abort();
          resolve(null);
        },
      };
      const timeout = setTimeout(() => read.abort(), 5_000);
      pendingRead = read;
      const finish = (value: unknown) => {
        if (pendingRead === read) pendingRead = undefined;
        clearTimeout(timeout);
        resolve(value);
      };
      try {
        void options.readStatus(controller.signal).then(finish, () => finish(null));
      } catch {
        finish(null);
      }
    });
  };
  const schedule = () => {
    if (!stopped && !paused) timer = setTimeout(() => void poll(), intervalMs);
  };
  const poll = async () => {
    if (stopped || paused || inFlight) return;
    inFlight = true;
    const readGeneration = generation;
    let status: unknown;
    try {
      status = await readBounded();
    } catch {
      status = null;
    } finally {
      inFlight = false;
    }
    if (stopped || paused) return;
    if (readGeneration !== generation) {
      schedule();
      return;
    }
    if (backendExited) {
      alert("server-exited", "Turnless's local server stopped unexpectedly");
    } else {
      const value =
        status && typeof status === "object" ? (status as Record<string, unknown>) : null;
      const updatedAt = typeof value?.updatedAt === "string" ? Date.parse(value.updatedAt) : NaN;
      const validState = ["starting", "idle", "running", "stalled", "stopped"].includes(
        String(value?.state),
      );
      const fresh =
        validState &&
        Number.isFinite(updatedAt) &&
        updatedAt >= requiredHeartbeatAt &&
        now() - updatedAt <= staleMs &&
        updatedAt <= now() + intervalMs;
      if (fresh) {
        if (value?.state === "stalled" || value?.state === "stopped") {
          alert(
            typeof value.code === "string" ? value.code : "delivery-stalled",
            "Turnless task delivery needs attention",
            "delivery-stalled",
          );
        } else if (value?.state === "idle") {
          // A running recovery pass has not established healthy delivery yet.
          clear();
        } else if (value?.state === "starting" && now() - startedAt >= staleMs) {
          alert("delivery-starting", "Turnless task delivery has not become ready");
        }
      } else if (now() - startedAt >= staleMs) {
        alert("status-unavailable", "Turnless task delivery is not reporting its health");
      }
    }
    schedule();
  };
  const backend = (event: BackendHealthEvent) => {
    if (stopped) return;
    generation++;
    if (event === "stopping") {
      paused = true;
      if (timer) clearTimeout(timer);
      pendingRead?.abort();
      clear();
    } else if (event === "starting") {
      paused = false;
      backendExited = false;
      startedAt = requiredHeartbeatAt = now();
      if (timer) clearTimeout(timer);
      void poll();
    } else if (event === "unexpected-exit") {
      backendExited = true;
      alert("server-exited", "Turnless's local server stopped unexpectedly");
    } else {
      backendExited = false;
      // Old healthy files cannot clear a crash incident before this run heartbeats.
      requiredHeartbeatAt = now();
    }
  };
  void poll();
  return {
    backend,
    stop() {
      stopped = true;
      generation++;
      if (timer) clearTimeout(timer);
      pendingRead?.abort();
      clear();
    },
  };
}
