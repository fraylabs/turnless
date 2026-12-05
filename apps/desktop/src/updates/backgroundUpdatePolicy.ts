// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
/** Public feeds are checked gently; failed checks/downloads back off to one day. */
export const BACKGROUND_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
export function nextBackgroundUpdateAttempt(now: number, failures: number): number {
  return (
    now + Math.min(24 * 60 * 60 * 1000, BACKGROUND_UPDATE_INTERVAL_MS * 2 ** Math.max(0, failures))
  );
}
