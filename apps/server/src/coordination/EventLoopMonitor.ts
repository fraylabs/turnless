// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off - one unref'd minute timer, cleared by its finalizer.
import * as NodePerfHooks from "node:perf_hooks";

export interface EventLoopDelay {
  readonly meanMs: number;
  readonly p99Ms: number;
  readonly maxMs: number;
}

/**
 * How long the server's event loop was blocked, reported once a minute. Every
 * request waits behind a blocked loop, so this is the direct measure of the
 * freezes that showed the user 'Some requests are slow'.
 */
export function startEventLoopMonitor(report: (delay: EventLoopDelay) => void): () => void {
  const histogram = NodePerfHooks.monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  const ms = (nanoseconds: number) => Math.round(nanoseconds / 1e6);
  const timer = setInterval(() => {
    report({
      meanMs: ms(histogram.mean),
      p99Ms: ms(histogram.percentile(99)),
      maxMs: ms(histogram.max),
    });
    histogram.reset();
  }, 60_000);
  timer.unref();
  return () => {
    clearInterval(timer);
    histogram.disable();
  };
}
