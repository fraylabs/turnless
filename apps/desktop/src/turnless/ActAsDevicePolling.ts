// @effect-diagnostics globalDate:off globalTimers:off - native device authorization waits on consent without blocking Electron main.
export type DevicePollResult = "pending" | "slow_down" | "approved" | "denied" | "expired";
export class DevicePollTransportError extends Error {}
export class DeviceApprovalStopped extends Error {
  readonly reason: "cancelled" | "expired" | "denied" | "invalid_response";
  constructor(reason: "cancelled" | "expired" | "denied" | "invalid_response") { super(reason); this.reason = reason; }
}
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new DeviceApprovalStopped("cancelled")); return; }
    const cancel = () => { clearTimeout(timer); reject(new DeviceApprovalStopped("cancelled")); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", cancel); resolve(); }, ms);
    signal.addEventListener("abort", cancel, { once: true });
  });
}
/** RFC 8628 section 3.5 timing, independent of the agreed HTTP wire format. */
export async function waitForDeviceApproval(options: {
  intervalSeconds: number;
  expiresAt: number;
  signal: AbortSignal;
  poll: (signal: AbortSignal) => Promise<DevicePollResult>;
  now?: () => number;
  delay?: (ms: number, signal: AbortSignal) => Promise<void>;
}): Promise<void> {
  const now = options.now ?? Date.now;
  const sleep = options.delay ?? delay;
  let interval = Math.max(5, options.intervalSeconds) * 1000;
  if (!Number.isFinite(interval) || !Number.isFinite(options.expiresAt)) throw new DeviceApprovalStopped("invalid_response");
  for (;;) {
    if (options.signal.aborted) throw new DeviceApprovalStopped("cancelled");
    const remaining = options.expiresAt - now();
    if (remaining <= 0) throw new DeviceApprovalStopped("expired");
    await sleep(Math.min(interval, remaining), options.signal);
    if (options.signal.aborted) throw new DeviceApprovalStopped("cancelled");
    if (now() >= options.expiresAt) throw new DeviceApprovalStopped("expired");
    let result: DevicePollResult;
    try { result = await options.poll(options.signal); }
    catch (error) {
      if (options.signal.aborted) throw new DeviceApprovalStopped("cancelled");
      if (!(error instanceof DevicePollTransportError)) throw new DeviceApprovalStopped("invalid_response");
      interval *= 2; // Connection failure: reduce frequency before the next request.
      continue;
    }
    switch (result) {
      case "approved": return;
      case "pending": break;
      case "slow_down": interval += 5000; break;
      case "denied": throw new DeviceApprovalStopped("denied");
      case "expired": throw new DeviceApprovalStopped("expired");
      default: throw new DeviceApprovalStopped("invalid_response");
    }
  }
}
