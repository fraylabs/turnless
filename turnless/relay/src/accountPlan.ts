// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics globalDate:off - a Cloudflare Worker, not Effect code.

/**
 * Asks the operator's account service whether the account a Mac is signed in to has a paid
 * Mobile plan. Optional: a relay with no account service configured lets Macs in by its
 * MOBILE_GATE and MOBILE_ALLOWED settings alone.
 */
export interface AccountPlanConfig {
  /** The account service, e.g. "https://accounts.example.invalid". */
  readonly origin: string;
  /** Shared with the account service alone. */
  readonly secret: string;
  readonly fetcher: typeof fetch;
  readonly now: () => number;
}

/** A yes is kept this long, so a plan that ends stops carrying a Mac within minutes. */
export const PLAN_YES_MS = 5 * 60_000;
/** A no is kept only briefly, so a Mac is let in soon after its plan is bought. */
export const PLAN_NO_MS = 20_000;
/** When the account service cannot be reached, the last yes carries a Mac this long. */
export const PLAN_STALE_YES_MS = 60 * 60_000;
const MAX_KEPT = 5_000;

interface Kept {
  readonly active: boolean;
  readonly at: number;
}

export type AccountPlan = (macId: string) => Promise<boolean>;

/** One per isolate: the answers it has heard are kept between requests. */
export function accountPlan(config: AccountPlanConfig): AccountPlan {
  const kept = new Map<string, Kept>();
  return async (macId) => {
    const now = config.now();
    const last = kept.get(macId);
    if (last && now - last.at < (last.active ? PLAN_YES_MS : PLAN_NO_MS)) return last.active;
    let active: boolean | null = null;
    try {
      const response = await config.fetcher(
        `${config.origin}/v1/relay/mac-plan?macId=${encodeURIComponent(macId)}`,
        { headers: { "x-turnless-relay": config.secret } },
      );
      if (response.status === 200) {
        const body = (await response.json()) as { active?: unknown };
        if (typeof body.active === "boolean") active = body.active;
      }
    } catch {
      active = null;
    }
    if (active === null)
      // No answer: closed, except a Mac that was paid within the hour.
      return last?.active === true && now - last.at < PLAN_STALE_YES_MS;
    if (kept.size >= MAX_KEPT) kept.clear();
    kept.set(macId, { active, at: now });
    return active;
  };
}
