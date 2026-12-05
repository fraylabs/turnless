// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off - one unref'd window timer, cleared by its stop function.
import * as NodeInspector from "node:inspector";
import * as NodePath from "node:path";

/** One stretch where the event loop never got back to idle, and what held it. */
export interface LoopFreeze {
  readonly durationMs: number;
  readonly samples: number;
  /** The most common stacks during the freeze, leaf first: "62% fn file:line < caller ...". */
  readonly stacks: ReadonlyArray<string>;
}

interface CallFrame {
  readonly functionName: string;
  readonly url: string;
  readonly lineNumber: number;
}
interface ProfileNode {
  readonly id: number;
  readonly callFrame: CallFrame;
  readonly children?: ReadonlyArray<number>;
}
export interface CpuProfile {
  readonly nodes: ReadonlyArray<ProfileNode>;
  readonly startTime: number;
  readonly endTime: number;
  readonly samples?: ReadonlyArray<number>;
  readonly timeDeltas?: ReadonlyArray<number>;
}

/** Leaves that mean the loop was waiting, not running something. */
const IDLE = new Set(["(idle)", "(program)", "(root)"]);
const STACK_DEPTH = 8;
const TOP_STACKS = 4;

const frameLabel = (frame: CallFrame): string => {
  const name = frame.functionName || "(anonymous)";
  if (!frame.url) return name;
  return `${name} ${NodePath.basename(frame.url)}:${frame.lineNumber + 1}`;
};

/**
 * Every run of consecutive busy samples at least `minMs` long. A run with no idle
 * sample in it is one blocked stretch: no timer, socket or request was served.
 */
export function findLoopFreezes(profile: CpuProfile, minMs: number): LoopFreeze[] {
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  if (samples.length === 0) return [];
  const byId = new Map<number, ProfileNode>();
  const parent = new Map<number, number>();
  for (const node of profile.nodes) {
    byId.set(node.id, node);
    for (const child of node.children ?? []) parent.set(child, node.id);
  }
  const stackOf = new Map<number, string>();
  const stackLabel = (leaf: number): string => {
    const known = stackOf.get(leaf);
    if (known !== undefined) return known;
    const frames: string[] = [];
    for (let id: number | undefined = leaf; id !== undefined && frames.length < STACK_DEPTH; id = parent.get(id)) {
      const node = byId.get(id);
      if (!node || node.callFrame.functionName === "(root)") break;
      frames.push(frameLabel(node.callFrame));
    }
    const label = frames.join(" < ");
    stackOf.set(leaf, label);
    return label;
  };
  const busy = (leaf: number) => !IDLE.has(byId.get(leaf)?.callFrame.functionName ?? "(idle)");

  const times: number[] = [];
  let t = profile.startTime;
  for (let i = 0; i < samples.length; i++) {
    t += deltas[i] ?? 0;
    times.push(t);
  }
  const freezes: LoopFreeze[] = [];
  let start = -1;
  const close = (end: number) => {
    // The run lasts until the next (idle) sample, or the profile's end.
    const until = end < samples.length ? times[end]! : profile.endTime;
    const durationMs = (until - times[start]!) / 1000;
    if (durationMs >= minMs) {
      const counts = new Map<string, number>();
      for (let i = start; i < end; i++) {
        const label = stackLabel(samples[i]!);
        counts.set(label, (counts.get(label) ?? 0) + 1);
      }
      const total = end - start;
      const stacks = [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, TOP_STACKS)
        .map(([label, n]) => `${Math.round((n / total) * 100)}% ${label}`);
      freezes.push({ durationMs: Math.round(durationMs), samples: total, stacks });
    }
    start = -1;
  };
  for (let i = 0; i < samples.length; i++) {
    if (busy(samples[i]!)) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      close(i);
    }
  }
  if (start >= 0) close(samples.length);
  return freezes;
}

export interface LoopFreezeProfilerOptions {
  /** Freezes shorter than this are not reported. */
  readonly minMs?: number;
  /** How often the rolling profile is cut and read. */
  readonly windowMs?: number;
  /** Sampling interval in microseconds. */
  readonly intervalUs?: number;
}

/**
 * Keeps a low-rate CPU profile of the server's own thread running and, after
 * each window, reports every freeze in it with the stacks that held the loop.
 * The sampler runs on V8's own thread, so it records a freeze while the loop is
 * stuck; the window is cut on the loop, so a freeze is never split across two.
 * The per-minute delay monitor says how long; this says what (issue #14).
 * Returns a stop function. Where the inspector is unavailable it does nothing.
 */
export function startLoopFreezeProfiler(
  report: (freeze: LoopFreeze) => void,
  options: LoopFreezeProfilerOptions = {},
): () => void {
  const minMs = options.minMs ?? 2000;
  const windowMs = options.windowMs ?? 20_000;
  const intervalUs = options.intervalUs ?? 5000;
  let session: NodeInspector.Session;
  try {
    session = new NodeInspector.Session();
    session.connect();
  } catch {
    return () => {};
  }
  let stopped = false;
  const post = (method: string, params?: object) =>
    new Promise<unknown>((resolve, reject) =>
      session.post(method, params ?? {}, (error, result) => (error ? reject(error) : resolve(result))),
    );
  const begin = () =>
    post("Profiler.enable")
      .then(() => post("Profiler.setSamplingInterval", { interval: intervalUs }))
      .then(() => post("Profiler.start"));
  let ready = begin().catch(() => {
    stopped = true;
  });
  const cut = () => {
    ready = ready.then(async () => {
      if (stopped) return;
      const result = (await post("Profiler.stop")) as { profile: CpuProfile };
      if (!stopped) await post("Profiler.start");
      for (const freeze of findLoopFreezes(result.profile, minMs)) report(freeze);
    }).catch(() => {});
    return ready;
  };
  const timer = setInterval(() => void cut(), windowMs);
  timer.unref();
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    void ready.finally(() => {
      try {
        session.post("Profiler.stop", () => session.disconnect());
      } catch {
        // Already gone.
      }
    });
  };
}
