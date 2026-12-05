import { expect, it } from "vite-plus/test";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  accountQuotaState,
  effectivePoolPriority,
  hasCapacityAfterRejection,
  selectPooledModel,
  selectPoolAccount,
  type PoolAccount,
} from "./accountPool.ts";
const now = Date.parse("2026-09-20T02:00:00Z");
it("requires a later available reading before automatically retrying a rejected account", () => {
  const snapshot = {
    driver: "codex",
    usageLimits: {
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now - 1_000)),
      windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 20 }],
    },
  } as unknown as ServerProvider;
  expect(hasCapacityAfterRejection(snapshot, now - 5_000, now, 95)).toBe(true);
  expect(hasCapacityAfterRejection(snapshot, now - 500, now, 95)).toBe(false);
  expect(
    hasCapacityAfterRejection(
      {
        ...snapshot,
        usageLimits: { ...snapshot.usageLimits!, unavailable: { reason: "probeFailed" } },
      },
      now - 5_000,
      now,
      95,
    ),
  ).toBe(false);
});
const account = (id: string, minutes = 60): PoolAccount => ({
  id,
  driver: "codex",
  allowed: true,
  authenticated: true,
  available: true,
  supportsModel: true,
  continuationGroup: "shared-history",
  usage: {
    checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    windows: [
      {
        id: "session",
        kind: "session",
        label: "Session",
        usedPercent: 25,
        resetsAt: DateTime.formatIso(DateTime.makeUnsafe(now + minutes * 60_000)),
      },
    ],
  },
});
const choose = (accounts: PoolAccount[]) =>
  selectPoolAccount({
    accounts,
    driver: "codex",
    continuationGroup: "shared-history",
    now,
    maxAgeMs: 60_000,
  });
it("uses unknown subscription capacity only after a known-ready account", () => {
  const unknown = { ...account("unknown"), usage: undefined, priority: 100 };
  expect(choose([unknown])).toEqual({ kind: "selected", accountId: "unknown" });
  expect(choose([unknown, account("ready")])).toEqual({ kind: "selected", accountId: "ready" });
});
it("keeps a known exhausted account held until its future reset even if its snapshot is stale", () => {
  const full = account("full");
  expect(
    choose([
      {
        ...full,
        usage: {
          ...full.usage!,
          checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now - 600_000)),
          windows: full.usage!.windows.map((w) => ({ ...w, usedPercent: 100 })),
        },
      },
    ]),
  ).toMatchObject({ kind: "waiting", nextCheckAt: now + 3_600_000 });
});
it("picks usable allowance resetting sooner and spreads reserved starts", () => {
  expect(choose([account("late", 120), account("soon")])).toEqual({
    kind: "selected",
    accountId: "soon",
  });
  expect(choose([account("late", 120), { ...account("soon"), reserved: 1 }])).toEqual({
    kind: "selected",
    accountId: "late",
  });
});
it("never crosses project, model, authentication or history boundaries", () => {
  for (const patch of [
    { allowed: false },
    { supportsModel: false },
    { authenticated: false },
    { available: false },
    { driver: "claudeAgent" },
    { continuationGroup: "other-customer" },
  ]) {
    expect(choose([{ ...account("bad"), ...patch }]).kind).toBe("waiting");
  }
});
it("exhaustion in any window blocks and supplies the next recheck, not a blind retry", () => {
  const a = account("full");
  expect(
    choose([
      {
        ...a,
        usage: { ...a.usage!, windows: a.usage!.windows.map((w) => ({ ...w, usedPercent: 100 })) },
      },
    ]),
  ).toEqual({
    kind: "waiting",
    reason: "waiting-for-subscription-quota",
    nextCheckAt: now + 3_600_000,
    unknown: [],
  });
});
it("holds fresh exhausted usage without a reset while other accounts can start", () => {
  for (const usedPercent of [96, 100]) {
    const full = account("full");
    const usage = {
      ...full.usage!,
      windows: full.usage!.windows.map(({ resetsAt: _reset, ...window }) => ({
        ...window,
        usedPercent,
      })),
    };
    expect(choose([{ ...full, usage }])).toMatchObject({
      kind: "waiting",
      reason: "waiting-for-subscription-quota",
      nextCheckAt: null,
    });
    expect(choose([{ ...full, usage }, account("ready")])).toEqual({
      kind: "selected",
      accountId: "ready",
    });
  }
});
it("holds known exhaustion read during a cooldown even after that cooldown ends", () => {
  const full = account("full");
  const usage = {
    ...full.usage!,
    checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now - 10_000)),
    windows: full.usage!.windows.map((window) => ({ ...window, usedPercent: 100 })),
  };
  const blockedUntil = now - 5_000;
  expect(choose([{ ...full, usage, blockedUntil }])).toMatchObject({
    kind: "waiting",
    nextCheckAt: now + 3_600_000,
  });
  const withoutReset = {
    ...usage,
    windows: usage.windows.map(({ resetsAt: _reset, ...window }) => window),
  };
  expect(choose([{ ...full, usage: withoutReset, blockedUntil }])).toMatchObject({
    kind: "waiting",
    nextCheckAt: null,
  });
});
it("unknown, stale, elapsed-reset and unsupported usage do not hold an eligible account", () => {
  for (const usage of [
    undefined,
    { checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)), windows: [] },
    {
      ...account("stale").usage!,
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now - 120_000)),
    },
    account("reset", -1).usage,
    { ...account("api").usage!, unavailable: { reason: "unsupported" as const } },
  ]) {
    expect(choose([{ ...account("a"), usage }])).toMatchObject({
      kind: "selected",
      accountId: "a",
    });
  }
});
it("quota failure cooldown overrides an otherwise healthy cached probe", () => {
  expect(choose([{ ...account("a"), blockedUntil: now + 1000 }])).toMatchObject({
    kind: "waiting",
    nextCheckAt: now + 1000,
  });
});
it("uses an unknown account when the other account has a known quota reset", () => {
  const full = account("full");
  expect(
    choose([
      {
        ...full,
        usage: {
          ...full.usage!,
          windows: full.usage!.windows.map((w) => ({ ...w, usedPercent: 100 })),
        },
      },
      { ...account("unknown"), usage: undefined },
    ]),
  ).toEqual({
    kind: "selected",
    accountId: "unknown",
  });
});

const quota = (id: string, primary: number, secondary = 20): PoolAccount => {
  const a = account(id);
  return {
    ...a,
    usage: {
      ...a.usage!,
      credits: { hasCredits: true, unlimited: false, balance: "10" },
      creditsCheckedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      windows: [
        { ...a.usage!.windows[0]!, id: "primary", usedPercent: primary },
        { ...a.usage!.windows[0]!, id: "secondary", usedPercent: secondary },
      ],
    },
  };
};
const chooseWithCredits = (accounts: PoolAccount[], thresholdPercent = 95) =>
  selectPoolAccount({
    accounts,
    driver: "codex",
    continuationGroup: "shared-history",
    now,
    maxAgeMs: 60_000,
    codexSubscriptionPolicy: { thresholdPercent, allowCredits: true },
  });
it.each([
  [95, 20],
  [20, 95],
  [100, 100],
])("holds new turns at either threshold (%s, %s), even with credits", (primary, secondary) => {
  expect(choose([quota("full", primary, secondary)])).toMatchObject({
    kind: "waiting",
    reason: "waiting-for-subscription-quota",
    nextCheckAt: now + 3_600_000,
  });
});
it("admits just below threshold and honors a configured threshold", () => {
  expect(choose([quota("below", 94.99, 94.99)])).toMatchObject({ kind: "selected" });
  expect(
    selectPoolAccount({
      accounts: [quota("full", 80)],
      driver: "codex",
      now,
      maxAgeMs: 60_000,
      codexSubscriptionPolicy: { thresholdPercent: 80, allowCredits: false },
    }).kind,
  ).toBe("waiting");
});
it("uses credits only after every compatible subscription is exhausted and explicitly enabled", () => {
  expect(chooseWithCredits([quota("credits", 100), quota("subscription", 40)])).toEqual({
    kind: "selected",
    accountId: "subscription",
  });
  expect(chooseWithCredits([quota("credits", 100)])).toEqual({
    kind: "selected",
    accountId: "credits",
  });
  const noCredits = quota("empty", 100);
  expect(
    chooseWithCredits([
      {
        ...noCredits,
        usage: { ...noCredits.usage!, credits: { hasCredits: false, unlimited: true } },
      },
    ]).kind,
  ).toBe("waiting");
});
it("unknown subscription capacity is selected ahead of a credit fallback", () => {
  const unknown = { ...quota("unknown", 100), usage: undefined };
  expect(chooseWithCredits([unknown])).toEqual({ kind: "selected", accountId: "unknown" });
  expect(chooseWithCredits([quota("credits", 100), unknown])).toEqual({
    kind: "selected",
    accountId: "unknown",
  });
  const staleFull = quota("full", 100);
  expect(
    chooseWithCredits([
      {
        ...staleFull,
        usage: {
          ...staleFull.usage!,
          checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now - 120_000)),
        },
      },
    ]),
  ).toMatchObject({ kind: "waiting", nextCheckAt: now + 3_600_000 });
});
it("credit fallback preserves history and rejection cooldown boundaries", () => {
  expect(chooseWithCredits([{ ...quota("other", 100), continuationGroup: "other" }]).kind).toBe(
    "waiting",
  );
  expect(
    chooseWithCredits([{ ...quota("rejected", 100), blockedUntil: now + 1_000 }]),
  ).toMatchObject({ kind: "waiting", nextCheckAt: now + 1_000 });
});

it("requires independently fresh credit evidence despite a fresh window snapshot", () => {
  const a = quota("credits", 100);
  for (const creditsCheckedAt of [
    undefined,
    DateTime.formatIso(DateTime.makeUnsafe(now - 120_000)),
    DateTime.formatIso(DateTime.makeUnsafe(now + 1_000)),
  ]) {
    const { creditsCheckedAt: _, ...usage } = a.usage!;
    expect(
      chooseWithCredits([
        { ...a, usage: { ...usage, ...(creditsCheckedAt ? { creditsCheckedAt } : {}) } },
      ]).kind,
    ).toBe("waiting");
  }
});

it("unsupported Codex usage can start while explicit API-key billing stays unmanaged", () => {
  const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" };
  const source = {
    ...account("codex"),
    instanceId: selection.instanceId,
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated", type: "chatgpt" },
    models: [{ slug: selection.model }],
    usageLimits: { ...account("codex").usage!, unavailable: { reason: "unsupported" } },
  } as unknown as ServerProvider;
  const choose = (providers: ServerProvider[]) =>
    selectPooledModel({ providers, selection, allowed: () => true, now, hasHistory: false });
  expect(choose([])).toMatchObject({ kind: "waiting" });
  expect(choose([source])).toMatchObject({ kind: "selected", selection });
  expect(choose([{ ...source, auth: { status: "authenticated", type: "apiKey" } }])).toMatchObject({
    kind: "unmanaged",
    selection,
  });
});
it("subscription selection never falls back to an API-key account", () => {
  const source = {
    ...account("codex"),
    instanceId: ProviderInstanceId.make("codex"),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated", type: "chatgpt" },
    models: [{ slug: "gpt-6-astra" }],
    usageLimits: quota("codex", 100).usage,
  } as unknown as ServerProvider;
  const api = {
    ...source,
    instanceId: ProviderInstanceId.make("api"),
    auth: { status: "authenticated" as const, type: "apiKey" },
    usageLimits: account("api").usage,
  };
  expect(
    selectPooledModel({
      providers: [source, api],
      selection: { instanceId: source.instanceId, model: "gpt-6-astra" },
      allowed: () => true,
      now,
      hasHistory: false,
    }).kind,
  ).toBe("waiting");
});

it("routes a signed-out Claude duplicate to its authenticated same-account history alias", () => {
  const history = "claude:history:/shared/claude:/workspace/northwind";
  const source = {
    ...snapshot("source"),
    driver: "claudeAgent",
    auth: { status: "unauthenticated", type: "subscription" },
    lastAuthenticatedEmail: "alex@example.test",
    continuation: { groupKey: history },
  } as unknown as ServerProvider;
  const alias = {
    ...snapshot("alias"),
    driver: "claudeAgent",
    auth: { status: "authenticated", type: "subscription", email: "alex@example.test" },
    continuation: { groupKey: history },
  } as unknown as ServerProvider;

  expect(
    selectPooledModel({
      providers: [source, alias],
      selection: { instanceId: source.instanceId, model: "gpt-6-astra" },
      allowed: () => true,
      now,
      hasHistory: true,
      allowSubscriptionAccountPooling: false,
    }),
  ).toMatchObject({ kind: "selected", selection: { instanceId: alias.instanceId } });
});

it("does not count two provider entries for one account as extra quota", () => {
  const full = {
    ...account("first"),
    accountIdentity: "alex@example.test",
    usage: {
      ...account("first").usage!,
      windows: account("first").usage!.windows.map((window) => ({
        ...window,
        usedPercent: 100,
      })),
    },
  };
  const apparentSpare = { ...account("second"), accountIdentity: "alex@example.test" };
  expect(
    selectPoolAccount({
      accounts: [full, apparentSpare],
      driver: "codex",
      now,
      maxAgeMs: 60_000,
      preferredId: "first",
    }),
  ).toMatchObject({ kind: "waiting", reason: "waiting-for-subscription-quota" });
});

const snapshot = (id: string, minutes = 60): ServerProvider =>
  ({
    ...account(id, minutes),
    instanceId: ProviderInstanceId.make(id),
    driver: "codex",
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated", type: "chatgpt" },
    continuation: { groupKey: "shared-history" },
    models: [{ slug: "gpt-6-astra" }],
    usageLimits: account(id, minutes).usage,
  }) as unknown as ServerProvider;
const prefer = (providers: ServerProvider[], allowed = (_id: string) => true) =>
  selectPooledModel({
    providers,
    selection: { instanceId: ProviderInstanceId.make("source"), model: "gpt-6-astra" },
    allowSubscriptionAccountPooling: true,
    preferredInstanceId: ProviderInstanceId.make("last-good"),
    allowed,
    now,
    hasHistory: true,
    codexSubscriptionPolicy: { thresholdPercent: 95, allowCredits: true },
  });

it("reuses a healthy last execution account without evaluating the spare pool", () => {
  const allowed = (id: string) => {
    if (id === "spare") throw new Error("spare pool should not be evaluated");
    return true;
  };
  expect(
    prefer([snapshot("source"), snapshot("last-good", 120), snapshot("spare", 30)], allowed),
  ).toMatchObject({ kind: "selected", selection: { instanceId: "last-good" } });
});

it("last-account affinity never bypasses capacity, policy or history checks", () => {
  const good = snapshot("last-good");
  for (const patch of [
    { enabled: false },
    { auth: { status: "unauthenticated" } },
    { models: [] },
    { continuation: { groupKey: "different" } },
    { usageLimits: undefined },
    {
      usageLimits: {
        ...good.usageLimits!,
        checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now - 120_001)),
      },
    },
    { usageLimits: quota("last-good", 95).usage },
  ]) {
    expect(prefer([snapshot("source"), { ...good, ...patch } as ServerProvider])).toMatchObject({
      kind: "selected",
      selection: { instanceId: "source" },
    });
  }
  expect(prefer([snapshot("source"), good], (id) => id !== "last-good")).toMatchObject({
    kind: "selected",
    selection: { instanceId: "source" },
  });
});

it("keeps a thread on the account it used within the hour, on usage up to 15 minutes old", () => {
  const MINUTE = 60_000;
  const used = (id: string, percent: number, checkedMinutesAgo: number) =>
    ({
      ...snapshot(id),
      usageLimits: {
        ...quota(id, percent).usage!,
        checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now - checkedMinutesAgo * MINUTE)),
      },
    }) as ServerProvider;
  const instance = (lastGood: ServerProvider, lastUsedMinutesAgo: number, blocked?: number) => {
    const choice = selectPooledModel({
      providers: [used("source", 5, 0), lastGood],
      selection: { instanceId: ProviderInstanceId.make("source"), model: "gpt-6-astra" },
      allowSubscriptionAccountPooling: true,
      preferredInstanceId: ProviderInstanceId.make("last-good"),
      preferredUsedAt: now - lastUsedMinutesAgo * MINUTE,
      allowed: () => true,
      now,
      hasHistory: true,
      ...(blocked ? { blockedUntil: new Map([["last-good", blocked]]) } : {}),
      codexSubscriptionPolicy: { thresholdPercent: 95, allowCredits: false },
    });
    return choice.kind === "selected" ? choice.selection.instanceId : choice.kind;
  };
  // A warm account at 40% on a 10-minute-old reading beats a fresh one at 5%.
  expect(instance(used("last-good", 40, 10), 5)).toBe("last-good");
  // Its cache has gone cold after an hour, so it needs a reading as fresh as anyone's.
  expect(instance(used("last-good", 40, 10), 61)).toBe("source");
  // The 95% rule, a quota cooldown and a reading older than 15 minutes still move it.
  expect(instance(used("last-good", 96, 10), 5)).toBe("source");
  expect(instance(used("last-good", 40, 10), 5, now + MINUTE)).toBe("source");
  expect(instance(used("last-good", 40, 16), 5)).toBe("source");
});

it("ranks the thread's last account first among usable accounts", () => {
  expect(
    selectPoolAccount({
      accounts: [account("soon"), account("last-good", 120)],
      driver: "codex",
      continuationGroup: "shared-history",
      now,
      maxAgeMs: 60_000,
      preferredId: "last-good",
    }),
  ).toEqual({ kind: "selected", accountId: "last-good" });
});

it("unknown subscriptions are preferred to credits and cooldowns remain enforced", () => {
  const credits = { ...snapshot("last-good"), usageLimits: quota("last-good", 100).usage };
  expect(prefer([{ ...snapshot("source"), usageLimits: undefined }, credits])).toMatchObject({
    kind: "selected",
    selection: { instanceId: "source" },
  });
  expect(
    selectPooledModel({
      providers: [snapshot("source"), snapshot("last-good")],
      selection: { instanceId: ProviderInstanceId.make("source"), model: "gpt-6-astra" },
      allowSubscriptionAccountPooling: true,
      preferredInstanceId: ProviderInstanceId.make("last-good"),
      allowed: () => true,
      now,
      hasHistory: true,
      blockedUntil: new Map([["last-good", now + 1000]]),
    }),
  ).toMatchObject({ kind: "selected", selection: { instanceId: "source" } });
});

it("unsupported Claude telemetry cannot admit a disabled account", () => {
  const sourceDriver = ProviderDriverKind.make("claudeAgent");
  const source = {
    ...snapshot("source"),
    driver: sourceDriver,
    enabled: false,
    usageLimits: {
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      windows: [],
      unavailable: { reason: "unsupported" },
    },
  } as ServerProvider;
  expect(prefer([source])).toMatchObject({ kind: "waiting" });
});

it("keeps exhausted subscriptions on the selected account by default", () => {
  for (const driver of ["codex", "claudeAgent"]) {
    const source = {
      ...snapshot("source"),
      driver,
      usageLimits: quota("source", 100).usage,
    } as ServerProvider;
    const spare = { ...snapshot("spare"), driver } as ServerProvider;
    const input = {
      providers: [source, spare],
      selection: { instanceId: source.instanceId, model: "gpt-6-astra" },
      preferredInstanceId: spare.instanceId,
      allowed: () => true,
      now,
      hasHistory: false,
    };
    expect(selectPooledModel(input).kind).toBe("waiting");
    expect(selectPooledModel({ ...input, allowSubscriptionAccountPooling: false }).kind).toBe(
      "waiting",
    );
    expect(selectPooledModel({ ...input, allowSubscriptionAccountPooling: true })).toMatchObject({
      kind: "selected",
      selection: { instanceId: spare.instanceId },
    });
  }
});

it("explicit Claude API-key billing never moves into a subscription pool", () => {
  const source = {
    ...snapshot("source"),
    driver: "claudeAgent",
    auth: { status: "authenticated", type: "apiKey" },
  } as ServerProvider;
  const spare = { ...snapshot("spare"), driver: "claudeAgent" } as ServerProvider;
  const selection = { instanceId: source.instanceId, model: "gpt-6-astra" };
  expect(
    selectPooledModel({
      providers: [source, spare],
      selection,
      allowed: () => true,
      now,
      hasHistory: false,
      allowSubscriptionAccountPooling: true,
    }),
  ).toMatchObject({ kind: "unmanaged", selection });
});

it("pools blocked API keys only across API-key accounts without subscription opt-in", () => {
  const source = {
    ...snapshot("api-a"),
    auth: { status: "authenticated", type: "apiKey" },
  } as ServerProvider;
  const api = { ...source, instanceId: ProviderInstanceId.make("api-b") };
  const subscription = snapshot("subscription");
  const input = {
    providers: [source, subscription, api],
    selection: { instanceId: source.instanceId, model: "gpt-6-astra" },
    allowed: () => true,
    now,
    hasHistory: false,
    blockedUntil: new Map([[source.instanceId, now + 60000]]),
  };
  expect(selectPooledModel(input)).toMatchObject({
    kind: "selected",
    selection: { instanceId: api.instanceId },
  });
  expect(selectPooledModel({ ...input, providers: [source, subscription] })).toMatchObject({
    kind: "waiting",
    reason: "capacity-exhausted",
  });
});

const probeMessage = "Codex app-server provider probe failed: workspace routing discovery failed.";
const probeFailedUsage = {
  checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
  windows: [],
  unavailable: { reason: "probeFailed" as const, message: probeMessage },
};
const pooled = (providers: ServerProvider[]) =>
  selectPooledModel({
    providers,
    selection: { instanceId: ProviderInstanceId.make("source"), model: "gpt-6-astra" },
    allowSubscriptionAccountPooling: true,
    allowed: (id) => id !== "excluded",
    now,
    hasHistory: true,
  });

it("starts on a compatible account whose usage probe failed", () => {
  // The snapshot an account keeps after a failed probe: last good models and
  // sign-in, a warning, and usage unavailable until a probe succeeds.
  const kept = (id: string) =>
    ({ ...snapshot(id), status: "warning", usageLimits: probeFailedUsage }) as ServerProvider;
  expect(pooled([kept("source"), kept("spare"), kept("excluded")])).toEqual({
    kind: "selected",
    selection: { instanceId: "source", model: "gpt-6-astra" },
  });
  // Before, a failed probe erased the models and the wait read as if no
  // signed-in account offered the model.
  const erased = {
    ...snapshot("source"),
    status: "error",
    auth: { status: "unknown" },
    models: [],
    usageLimits: probeFailedUsage,
  } as unknown as ServerProvider;
  expect(pooled([erased])).toMatchObject({
    reason: "no-compatible-account",
    blocker: { kind: "probe-failed", detail: probeMessage },
  });
});

it("says what keeps a wait from clearing", () => {
  const source = snapshot("source");
  expect(pooled([{ ...source, auth: { status: "unauthenticated" } }])).toMatchObject({
    reason: "no-compatible-account",
    blocker: { kind: "signed-out", providerInstanceId: "source" },
  });
  expect(pooled([{ ...source, models: [] }])).toMatchObject({
    reason: "no-compatible-account",
    blocker: { kind: "model-not-offered" },
  });
  expect(pooled([{ ...source, usageLimits: quota("source", 100).usage }])).toMatchObject({
    reason: "waiting-for-subscription-quota",
    blocker: { kind: "over-quota" },
  });
  // Usage that is merely old does not hold a turn.
  const stale = {
    ...source,
    usageLimits: { ...source.usageLimits!, checkedAt: DateTime.formatIso(DateTime.makeUnsafe(0)) },
  };
  expect(pooled([stale])).toEqual({
    kind: "selected",
    selection: { instanceId: "source", model: "gpt-6-astra" },
  });
});

it("starts on unknown usage and still reports incompatible or exhausted accounts", () => {
  const source = snapshot("source");
  const spare = snapshot("spare");
  const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));
  // Usage read seconds ago, but before its window reset or the end of a quota
  // cooldown, cannot settle admission.
  const resetPassed = {
    ...source,
    usageLimits: {
      checkedAt: iso(now - 30_000),
      windows: [
        { id: "session", kind: "session", label: "Session", usedPercent: 100, resetsAt: iso(now) },
      ],
    },
  } as ServerProvider;
  expect(pooled([resetPassed])).toMatchObject({
    kind: "selected",
    selection: { instanceId: "source" },
  });
  expect(
    selectPooledModel({
      providers: [
        { ...source, usageLimits: { ...source.usageLimits!, checkedAt: iso(now - 30_000) } },
      ],
      selection: { instanceId: source.instanceId, model: "gpt-6-astra" },
      allowed: () => true,
      now,
      hasHistory: true,
      blockedUntil: new Map([[source.instanceId, now - 1000]]),
    }),
  ).toMatchObject({ kind: "selected", selection: { instanceId: "source" } });
  // Only the account admission could not read; an exhausted one waits for its reset.
  const exhausted = { ...source, usageLimits: quota("source", 100).usage } as ServerProvider;
  const unreadable = {
    ...spare,
    status: "warning",
    usageLimits: probeFailedUsage,
  } as ServerProvider;
  expect(pooled([exhausted, unreadable])).toMatchObject({
    kind: "selected",
    selection: { instanceId: "spare" },
  });
  expect(pooled([exhausted])).toMatchObject({
    reason: "waiting-for-subscription-quota",
    accounts: [],
  });
  // An errored account is probed. A disabled one is not, nor usage the driver
  // does not report.
  expect(
    pooled([
      { ...source, status: "error" },
      { ...spare, enabled: false, status: "error" },
    ]),
  ).toMatchObject({ reason: "no-compatible-account", accounts: ["source"] });
  expect(
    pooled([
      { ...source, usageLimits: { ...probeFailedUsage, unavailable: { reason: "unsupported" } } },
    ]),
  ).toMatchObject({ kind: "selected", selection: { instanceId: "source" } });
});

it("keeps today's pick when no account sets a priority, or sets zero", () => {
  expect(choose([account("late", 120), account("soon")])).toEqual({
    kind: "selected",
    accountId: "soon",
  });
  expect(
    choose([
      { ...account("late", 120), priority: 0 },
      { ...account("soon"), priority: 0 },
    ]),
  ).toEqual({ kind: "selected", accountId: "soon" });
});

it("picks a higher-priority account with room before a sooner-resetting one", () => {
  expect(choose([account("soon"), { ...account("high", 120), priority: 1 }])).toEqual({
    kind: "selected",
    accountId: "high",
  });
  expect(
    choose([
      { ...account("soon"), priority: -1 },
      { ...account("late", 120), priority: 0 },
    ]),
  ).toEqual({ kind: "selected", accountId: "late" });
});

it("ranks the warm preferred account first only among equal priorities", () => {
  const input = {
    driver: "codex",
    continuationGroup: "shared-history",
    now,
    maxAgeMs: 60_000,
    preferredId: "warm",
  };
  expect(
    selectPoolAccount({
      ...input,
      accounts: [account("warm", 120), { ...account("high"), priority: 5 }],
    }),
  ).toEqual({ kind: "selected", accountId: "high" });
  expect(
    selectPoolAccount({ ...input, accounts: [account("soon"), account("warm", 120)] }),
  ).toEqual({ kind: "selected", accountId: "warm" });
  expect(
    selectPoolAccount({
      ...input,
      accounts: [account("warm", 120), { ...account("high"), priority: 5 }],
      preferredOverPriority: true,
    }),
  ).toEqual({ kind: "selected", accountId: "warm" });
});

it("skips a full or unavailable higher-priority account", () => {
  const a = account("full");
  const full = {
    ...a,
    priority: 9,
    usage: { ...a.usage!, windows: a.usage!.windows.map((w) => ({ ...w, usedPercent: 100 })) },
  };
  expect(choose([full, account("spare", 120)])).toEqual({
    kind: "selected",
    accountId: "spare",
  });
  expect(
    choose([{ ...account("down"), priority: 9, available: false }, account("up", 120)]),
  ).toEqual({ kind: "selected", accountId: "up" });
});

it("carries a provider's priority from its snapshot into the pooled pick", () => {
  const source = snapshot("source", 120);
  const exhausted = {
    ...source,
    usageLimits: {
      ...source.usageLimits!,
      windows: source.usageLimits!.windows.map((w) => ({ ...w, usedPercent: 100 })),
    },
  } as ServerProvider;
  expect(
    selectPooledModel({
      providers: [exhausted, snapshot("soon", 30), { ...snapshot("high", 120), priority: 3 }],
      selection: { instanceId: ProviderInstanceId.make("source"), model: "gpt-6-astra" },
      allowSubscriptionAccountPooling: true,
      allowed: () => true,
      now,
      hasHistory: true,
      codexSubscriptionPolicy: { thresholdPercent: 95, allowCredits: false },
    }),
  ).toMatchObject({ kind: "selected", selection: { instanceId: "high" } });
});

const claude = (id: string, patch: Partial<ServerProvider> = {}): ServerProvider =>
  ({ ...snapshot(id), driver: "claudeAgent", ...patch }) as ServerProvider;
const spent = (p: ServerProvider): ServerProvider =>
  ({
    ...p,
    usageLimits: {
      ...p.usageLimits!,
      windows: p.usageLimits!.windows.map((w) => ({ ...w, usedPercent: 100 })),
    },
  }) as ServerProvider;
const personalOne = claude("personal-1");
const personalTwo = claude("personal-2");
// The company account: lowest default, first for Northwind work.
const company = {
  ...claude("claudeAgent_2"),
  priority: -1,
  projectPriorities: [{ path: "/Users/alex/coding/northwind", priority: 1 }],
} as ServerProvider;
const northwind = "/Users/alex/coding/northwind/repos/x";
const acme = "/Users/alex/coding/acme";

const pickFor = (
  providers: ServerProvider[],
  cwd: string | undefined,
  source = "personal-1",
  extra: Partial<Parameters<typeof selectPooledModel>[0]> = {},
) =>
  selectPooledModel({
    providers,
    selection: { instanceId: ProviderInstanceId.make(source), model: "gpt-6-astra" },
    allowSubscriptionAccountPooling: true,
    allowed: () => true,
    now,
    hasHistory: true,
    ...(cwd === undefined ? {} : { cwd }),
    codexSubscriptionPolicy: { thresholdPercent: 95, allowCredits: false },
    ...extra,
  });
const pickedId = (choice: ReturnType<typeof selectPooledModel>) =>
  choice.kind === "waiting" ? choice.reason : choice.selection.instanceId;

it("uses the company account first for Northwind work and personal accounts first elsewhere", () => {
  const providers = [personalOne, personalTwo, company];
  expect(pickedId(pickFor(providers, northwind))).toBe("claudeAgent_2");
  expect(pickedId(pickFor(providers, acme))).toBe("personal-1");
  // Selecting the company account does not pin Northwind or Acme to it.
  expect(pickedId(pickFor(providers, acme, "claudeAgent_2"))).toBe("personal-1");
});

it("falls back to a personal account for Acme and to the company account for Northwind", () => {
  expect(pickedId(pickFor([spent(personalOne), spent(personalTwo), company], acme))).toBe(
    "claudeAgent_2",
  );
  expect(
    pickedId(
      pickFor(
        [{ ...personalOne, enabled: false }, { ...personalTwo, enabled: false }, company],
        acme,
      ),
    ),
  ).toBe("claudeAgent_2");
  expect(pickedId(pickFor([personalOne, personalTwo, spent(company)], northwind))).toBe(
    "personal-1",
  );
});

it("matches a project folder only on a path-segment boundary", () => {
  expect(effectivePoolPriority(company, "/Users/alex/coding/northwind")).toBe(1);
  expect(effectivePoolPriority(company, "/Users/alex/coding/northwind/a/b")).toBe(1);
  expect(effectivePoolPriority(company, "/Users/alex/coding/northwindx")).toBe(-1);
  expect(effectivePoolPriority(company, "/Users/alex/coding/northwin")).toBe(-1);
  expect(effectivePoolPriority(company, "/Users/alex/coding")).toBe(-1);
  expect(pickedId(pickFor([personalOne, company], "/Users/alex/coding/northwindx"))).toBe(
    "personal-1",
  );
  // A root folder contains everything beneath it.
  expect(
    effectivePoolPriority({ projectPriorities: [{ path: "/", priority: 3 }] }, "/anything/at/all"),
  ).toBe(3);
});

it("the longest matching project folder wins, whatever the list order", () => {
  for (const projectPriorities of [
    [
      { path: "/a", priority: 5 },
      { path: "/a/b", priority: 2 },
    ],
    [
      { path: "/a/b", priority: 2 },
      { path: "/a", priority: 5 },
    ],
  ]) {
    const account = { priority: -1, projectPriorities };
    expect(effectivePoolPriority(account, "/a/b/c")).toBe(2);
    expect(effectivePoolPriority(account, "/a/c")).toBe(5);
    expect(effectivePoolPriority(account, "/z")).toBe(-1);
  }
});

it("expands a leading ~/ in a configured project folder", () => {
  const account = { projectPriorities: [{ path: "~/work", priority: 4 }] };
  expect(effectivePoolPriority(account, join(homedir(), "work", "repo"))).toBe(4);
  expect(effectivePoolPriority(account, join(homedir(), "workshop"))).toBeUndefined();
});

it("without a cwd only the default priority applies", () => {
  expect(effectivePoolPriority(company)).toBe(-1);
  expect(effectivePoolPriority({ projectPriorities: company.projectPriorities })).toBeUndefined();
  expect(pickedId(pickFor([personalOne, company], undefined))).toBe("personal-1");
});

it("with nothing set, a cwd changes nothing and the warm preferred account still wins", () => {
  const providers = [personalOne, personalTwo, claude("claudeAgent_2")];
  expect(pickedId(pickFor(providers, northwind))).toBe(pickedId(pickFor(providers, undefined)));
  expect(pickedId(pickFor(providers, northwind))).toBe("personal-1");
  const warm = pickFor(providers, northwind, "personal-1", {
    preferredInstanceId: ProviderInstanceId.make("personal-2"),
    preferredUsedAt: now - 60_000,
  });
  expect(pickedId(warm)).toBe("personal-2");
});

it("wins a Northwind thread back for the company account once it has room", () => {
  const warmOnPersonal = {
    preferredInstanceId: ProviderInstanceId.make("personal-2"),
    preferredUsedAt: now - 60_000,
  };
  const providers = [personalOne, personalTwo, company];
  expect(pickedId(pickFor(providers, northwind, "personal-1", warmOnPersonal))).toBe(
    "claudeAgent_2",
  );
  // While the company account is spent, the thread stays on its warm personal account.
  expect(
    pickedId(
      pickFor(
        [personalOne, personalTwo, spent(company)],
        northwind,
        "personal-1",
        warmOnPersonal,
      ),
    ),
  ).toBe("personal-2");
  // Elsewhere personal accounts rank first, so warm affinity holds.
  expect(pickedId(pickFor(providers, acme, "personal-1", warmOnPersonal))).toBe("personal-2");
  // A thread resumed mid-turn after a restart keeps its account while it has room.
  expect(
    pickedId(
      pickFor(providers, northwind, "personal-1", { ...warmOnPersonal, keepPreferred: true }),
    ),
  ).toBe("personal-2");
});

// #109: a model-only window (Claude's "Weekly · Fable") holds the account for that
// model alone; Session and Weekly hold it for every model.
const fableReset = DateTime.formatIso(DateTime.makeUnsafe(now + 3 * 86_400_000));
const claudeModels = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2"];
const claudeUsage = (id: string, used: { session?: number; weekly?: number; fable?: number }) =>
  claude(id, {
    models: claudeModels.map((slug) => ({ slug })),
    usageLimits: {
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent: used.session ?? 10,
          resetsAt: DateTime.formatIso(DateTime.makeUnsafe(now + 3_600_000)),
        },
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: used.weekly ?? 20,
          resetsAt: fableReset,
        },
        {
          id: "seven_day_fable",
          kind: "weekly",
          label: "Weekly · Fable",
          model: "Fable",
          usedPercent: used.fable ?? 0,
          resetsAt: fableReset,
        },
      ],
    },
  } as unknown as Partial<ServerProvider>);
const pickModel = (providers: ServerProvider[], model: string, source = "acct-a") =>
  selectPooledModel({
    providers,
    selection: { instanceId: ProviderInstanceId.make(source), model },
    allowSubscriptionAccountPooling: true,
    allowed: () => true,
    now,
    hasHistory: true,
  });

it("0496-109-A: an account with only its Fable weekly full is picked for Opus and for Sonnet", () => {
  const fableFull = claudeUsage("acct-a", { fable: 100 });
  for (const model of ["claude-opus-5-5", "claude-sonnet-5-5"]) {
    expect(pickedId(pickModel([fableFull], model))).toBe("acct-a");
  }
  // The turn keeps the model it asked for.
  expect(pickModel([fableFull], "claude-opus-5-5")).toMatchObject({
    kind: "selected",
    selection: { model: "claude-opus-5-5" },
  });
});

it("0496-109-B: an account with Fable full is passed over for Fable while another has Fable left", () => {
  const fableFull = claudeUsage("acct-a", { fable: 100 });
  const fableLeft = claudeUsage("acct-b", { fable: 40 });
  expect(pickModel([fableFull, fableLeft], "claude-fable-5-2")).toMatchObject({
    kind: "selected",
    selection: { instanceId: "acct-b", model: "claude-fable-5-2" },
  });
  // With no other account, the turn waits for the Fable reset; it is not moved to another model.
  expect(pickModel([fableFull], "claude-fable-5-2")).toMatchObject({
    kind: "waiting",
    reason: "capacity-exhausted",
    nextCheckAt: Date.parse(fableReset),
  });
});

it("0496-109-C: Session or Weekly at 100% still holds the account for every model", () => {
  for (const used of [{ session: 100 }, { weekly: 100 }]) {
    const spentAccount = claudeUsage("acct-a", used);
    const other = claudeUsage("acct-b", {});
    for (const model of claudeModels) {
      expect(pickModel([spentAccount], model)).toMatchObject({
        kind: "waiting",
        reason: "capacity-exhausted",
      });
      expect(pickedId(pickModel([spentAccount, other], model))).toBe("acct-b");
    }
  }
});

it("0496-109-D: an account with only its Fable weekly full is ready, and only the Fable line is full", () => {
  const fableFull = claudeUsage("acct-a", { fable: 100 });
  expect(
    fableFull.usageLimits!.windows.filter((w) => w.usedPercent >= 100).map((w) => w.label),
  ).toEqual(["Weekly · Fable"]);
  expect(
    accountQuotaState(fableFull, { thresholdPercent: 95, allowCredits: false }, now),
  ).toEqual({ state: "ready" });
  expect(
    accountQuotaState(
      claudeUsage("acct-a", { weekly: 100 }),
      { thresholdPercent: 95, allowCredits: false },
      now,
    ),
  ).toEqual({ state: "out-of-quota", resetsAt: Date.parse(fableReset) });
});

it("0496-109-E: a rejection on Opus is retried once readings show room, whatever the Fable window", () => {
  const fableFull = claudeUsage("acct-a", { fable: 100 });
  const rejectedAt = now - 5_000;
  const fresh = {
    ...fableFull,
    usageLimits: {
      ...fableFull.usageLimits!,
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now - 1_000)),
    },
  };
  expect(hasCapacityAfterRejection(fresh, rejectedAt, now, 95, "claude-opus-5-5")).toBe(true);
  expect(hasCapacityAfterRejection(fresh, rejectedAt, now, 95, "claude-fable-5-2")).toBe(false);
});
