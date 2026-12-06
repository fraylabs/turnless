// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { describe, expect, it } from "vite-plus/test";

import { accountPlan, PLAN_NO_MS, PLAN_STALE_YES_MS, PLAN_YES_MS } from "./accountPlan.ts";

const MAC = "m".repeat(43);

function service(answer: () => Response | Promise<Response>) {
  const calls: Array<{ url: string; secret: string | null }> = [];
  let now = 1_000_000;
  const plan = accountPlan({
    origin: "https://accounts.example.invalid",
    secret: "relay-secret",
    now: () => now,
    fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        secret: new Headers(init?.headers).get("x-turnless-relay"),
      });
      return answer();
    }) as typeof fetch,
  });
  return { plan, calls, advance: (ms: number) => (now += ms) };
}

const says = (active: boolean) => () => Response.json({ active });

describe("accountPlan", () => {
  it("asks the account service about the Mac, with the relay's secret", async () => {
    const s = service(says(true));
    expect(await s.plan(MAC)).toBe(true);
    expect(s.calls).toEqual([
      {
        url: `https://accounts.example.invalid/v1/relay/mac-plan?macId=${MAC}`,
        secret: "relay-secret",
      },
    ]);
  });

  it("lets a Mac in soon after its plan is bought, and shuts it out soon after the plan ends", async () => {
    let active = false;
    const s = service(() => Response.json({ active }));
    expect(await s.plan(MAC)).toBe(false);
    active = true;
    expect(await s.plan(MAC)).toBe(false); // the no is kept for a moment
    s.advance(PLAN_NO_MS);
    expect(await s.plan(MAC)).toBe(true);
    active = false;
    s.advance(PLAN_YES_MS - 1);
    expect(await s.plan(MAC)).toBe(true); // the yes is kept for a few minutes
    s.advance(1);
    expect(await s.plan(MAC)).toBe(false);
    expect(s.calls.length).toBe(3);
  });

  it("is closed when the account service gives no answer", async () => {
    for (const answer of [
      () => new Response("no", { status: 403 }),
      () => new Response("{}", { status: 200 }),
      () => Response.json({ active: "yes" }),
      () => Promise.reject(new Error("down")),
    ]) {
      const s = service(answer);
      expect(await s.plan(MAC)).toBe(false);
    }
  });

  it("carries a paid Mac through an outage for an hour, and no longer", async () => {
    let up = true;
    const s = service(() =>
      up ? Response.json({ active: true }) : new Response("", { status: 503 }),
    );
    expect(await s.plan(MAC)).toBe(true);
    up = false;
    s.advance(PLAN_YES_MS);
    expect(await s.plan(MAC)).toBe(true);
    s.advance(PLAN_STALE_YES_MS - PLAN_YES_MS);
    expect(await s.plan(MAC)).toBe(false);
  });
});
