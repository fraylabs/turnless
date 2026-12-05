// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics globalFetch:off cryptoRandomUUID:off globalDate:off - a Cloudflare Worker, not Effect code.
import {
  createFaultReporter,
  MAX_FAULTS_PER_RUN,
} from "../../../packages/shared/src/faultReport.ts";

/** The part of a Worker's execution context that lets a report outlive the response. */
export interface Waiter {
  waitUntil(promise: Promise<unknown>): void;
}

export type ReportRelayFault = (
  dsn: string | undefined,
  waiter: Waiter | undefined,
  error: unknown,
  request: Request,
) => void;

/**
 * Names the step that failed without naming whose request it was. Phone traffic passes through
 * with paths of the Mac's own, so only the relay's own fixed routes are spelled out.
 */
function faultWhere(request: Request): string {
  const path = new URL(request.url).pathname;
  return `${request.method} ${/^\/v1\/[a-z-]+$/.test(path) ? path : "(forwarded)"}`;
}

/**
 * Tells the operator's own fault collector that the relay failed unexpectedly. Off unless the
 * deployment names a collector. Only the error's name, message and stack and the route leave the
 * relay, masked first; no header, body, host name or Mac ID is read. One isolate serves many
 * requests, so a fault that repeats on every one stops being reported.
 */
export function relayFaults(
  send: typeof fetch = (url, init) => fetch(url, init),
): ReportRelayFault {
  let sent = 0;
  return (dsn, waiter, error, request) => {
    if (!dsn || sent >= MAX_FAULTS_PER_RUN) return;
    sent += 1;
    createFaultReporter({
      dsn,
      context: { app: "relay", release: "unversioned", platform: "worker" },
      fetch: (url, init) => {
        const sending = send(url, init);
        waiter?.waitUntil(sending.catch(() => undefined));
        return sending;
      },
      randomHex: () => crypto.randomUUID().replaceAll("-", ""),
      now: () => Date.now(),
    })(error, faultWhere(request));
  };
}
