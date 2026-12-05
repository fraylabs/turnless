import type { CodexSubscriptionPolicy, ServerProviderUsageLimits } from "@t3tools/contracts";

export function codexSubscriptionStatus(
  limits: ServerProviderUsageLimits | undefined,
  policy: CodexSubscriptionPolicy,
  now: number,
) {
  const checked = limits ? Date.parse(limits.checkedAt) : NaN;
  const fresh =
    limits &&
    !limits.unavailable &&
    limits.windows.length > 0 &&
    Number.isFinite(checked) &&
    checked <= now &&
    now - checked <= 120_000 &&
    limits.windows.every((window) => !window.resetsAt || Date.parse(window.resetsAt) > now);
  const windows = limits?.windows ?? [];
  const exhausted = windows.some((window) => window.usedPercent >= 100);
  const nearLimit = windows.some((window) => window.usedPercent >= policy.thresholdPercent);
  const creditChecked = limits?.creditsCheckedAt ? Date.parse(limits.creditsCheckedAt) : NaN;
  const creditsFresh =
    Number.isFinite(creditChecked) && creditChecked <= now && now - creditChecked <= 120_000;
  const credits =
    !creditsFresh || !limits?.credits
      ? "Credit availability unknown"
      : limits.credits.hasCredits
        ? `Credits available${limits.credits.balance ? ` · balance ${limits.credits.balance}` : limits.credits.unlimited ? " · unlimited" : ""}`
        : "No credits available";
  return {
    quota: !fresh
      ? "Subscription usage needs a fresh check"
      : exhausted
        ? "Subscription quota exhausted"
        : nearLimit
          ? `Near limit · ${policy.thresholdPercent}% routing threshold reached`
          : "Subscription quota available",
    credits,
    routing: policy.allowCredits
      ? "Credit fallback enabled when no compatible subscription account remains"
      : "New turns wait or use another subscription account; credits disabled",
  };
}

export function CodexSubscriptionUsage({
  label,
  limits,
  policy,
  supported,
  now,
}: {
  label: string;
  limits: ServerProviderUsageLimits | undefined;
  policy: CodexSubscriptionPolicy;
  supported: boolean;
  now: number;
}) {
  const status = codexSubscriptionStatus(limits, policy, now);
  return (
    <div className="space-y-1 rounded-lg border border-border p-3 text-xs">
      <div className="font-medium">{label}</div>
      <p>{status.quota}</p>
      <p>{status.credits}</p>
      <p className="text-muted-foreground">
        {supported ? status.routing : "Update this environment for subscription protection"}
      </p>
    </div>
  );
}
