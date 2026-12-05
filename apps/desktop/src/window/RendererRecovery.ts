// @effect-diagnostics globalTimers:off -- These synchronous Electron callback helpers own native timers outside an Effect runtime and cancel them when the window closes.
/** One recovery budget per window; a minute of confirmed health rearms it. */
export function createRendererRecovery(input: {
  now: () => number;
  reload: () => void;
  report: (reason: string, recovering: boolean) => void;
}) {
  let attempts = 0;
  let pending = false;
  let stopped = false;
  let exhaustedReported = false;
  let unhealthyChecks = 0;
  let healthySince: number | undefined;
  let loadStartedAt = input.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const request = (reason: string) => {
    if (stopped || pending) return;
    healthySince = undefined;
    unhealthyChecks = 0;
    const recovering = attempts < 3;
    if (!recovering && exhaustedReported) return;
    if (!recovering) exhaustedReported = true;
    input.report(reason, recovering);
    if (!recovering) return;
    attempts++;
    pending = true;
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped) return;
      pending = false;
      loadStartedAt = input.now();
      input.reload();
    }, 500);
  };
  return {
    request,
    loading: () => {
      loadStartedAt = input.now();
      unhealthyChecks = 0;
      healthySince = undefined;
    },
    observe: (healthy: boolean) => {
      if (stopped || pending || input.now() - loadStartedAt < 30_000) return;
      if (healthy) {
        unhealthyChecks = 0;
        healthySince ??= input.now();
        if (input.now() - healthySince >= 60_000) {
          attempts = 0;
          exhaustedReported = false;
        }
      } else {
        healthySince = undefined;
        if (++unhealthyChecks === 2) request("renderer missing, blank or unresponsive");
      }
    },
    stop: () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

// A script in the local application's isolated renderer, never page/user input.
export const RENDERER_HEALTH_SCRIPT = 'Boolean(document.getElementById("root")?.childElementCount)';

export async function probeRendererHealth(
  input: {
    processId: () => number;
    evaluate: () => Promise<unknown>;
  },
  timeoutMs = 5_000,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (input.processId() <= 0) return false;
    return await Promise.race([
      input.evaluate().then(
        (result) => result === true,
        () => false,
      ),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } catch {
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Keep the native 15-second cadence and prevent overlapping renderer probes. */
export function startRendererHealthMonitor(input: {
  shouldProbe: () => boolean;
  probe: () => Promise<boolean>;
  observe: (healthy: boolean) => void;
}) {
  let pending = false;
  const timer = setInterval(() => {
    if (pending || !input.shouldProbe()) return;
    pending = true;
    void input
      .probe()
      .then(input.observe)
      .finally(() => {
        pending = false;
      });
  }, 15_000);
  timer.unref();
  return () => clearInterval(timer);
}
