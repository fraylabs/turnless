import { useAtomValue } from "@effect/atom-react";
import type {
  AccountPoolAccount,
  AccountPoolName,
  AccountPoolsReport,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";

import { cn } from "../../lib/utils";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { SettingsSection } from "./settingsLayout";

const POOL_TITLES: Record<AccountPoolName, string> = {
  any: "Any",
  personal: "Personal",
  work: "Work",
  custom: "Selected accounts",
};

const resetLabel = (at: string | undefined) => {
  if (!at) return "out of quota";
  const time = new Date(at);
  const sameDay = time.toDateString() === new Date().toDateString();
  return `out of quota · resets ${sameDay ? "" : `${time.toLocaleDateString(undefined, { weekday: "short" })} `}${time.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;
};

function StateBadge({ account }: { account: AccountPoolAccount }) {
  const [text, tone] =
    account.state === "ready"
      ? ["ready", "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"]
      : account.state === "out-of-quota"
        ? [resetLabel(account.resetsAt), "bg-amber-500/10 text-amber-700 dark:text-amber-400"]
        : account.state === "signed-out"
          ? ["signed out", "bg-destructive/10 text-destructive"]
          : account.state === "disabled"
            ? ["disabled", "bg-muted text-muted-foreground"]
            : account.state === "error"
              ? ["error", "bg-destructive/10 text-destructive"]
              : ["usage unknown", "bg-muted text-muted-foreground"];
  return (
    <span className={cn("shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium", tone)}>
      {text}
    </span>
  );
}

/** Read-only: each pool, the projects on it and the order their turns try accounts. */
export function AccountPoolsPanel() {
  const { environments } = useEnvironments();
  return (
    <SettingsSection title="Pools">
      {environments.map((environment) =>
        environment.serverConfig ? (
          <EnvironmentPools
            key={environment.environmentId}
            environmentId={environment.environmentId}
            label={environments.length > 1 ? environment.label : undefined}
          />
        ) : null,
      )}
    </SettingsSection>
  );
}

function EnvironmentPools({
  environmentId,
  label,
}: {
  environmentId: EnvironmentId;
  label?: string | undefined;
}) {
  const result = useAtomValue(serverEnvironment.accountPools({ environmentId, input: {} }));
  const report = Option.getOrNull(AsyncResult.value(result));
  return (
    <div className="space-y-4 rounded-xl border border-border p-4">
      {label && <h3 className="font-medium">{label}</h3>}
      {report ? (
        <PoolsReport report={report} />
      ) : result._tag === "Failure" ? (
        <p className="text-xs text-muted-foreground">
          This environment can't show its pools. Update it to see them here.
        </p>
      ) : (
        <p className="text-xs text-muted-foreground">Loading pools…</p>
      )}
    </div>
  );
}

function PoolsReport({ report }: { report: AccountPoolsReport }) {
  const accounts = new Map(report.accounts.map((account) => [account.instanceId, account]));
  return (
    <>
      {report.pools.map((pool) => (
        <div
          key={`${pool.pool}:${pool.accounts.join(",")}`}
          className="space-y-3 rounded-lg border border-border/60 p-3"
        >
          <div>
            <h3 className="text-sm font-medium">
              {POOL_TITLES[pool.pool]}
              {pool.isDefault ? " · Default" : ""}
            </h3>
            <p className="text-xs text-muted-foreground">
              {pool.accounts.length === 0
                ? "No accounts. Projects here can't start new turns."
                : `${pool.accounts.length} account${pool.accounts.length === 1 ? "" : "s"}`}
              {pool.projects.length === 0 ? " · no projects" : ""}
            </p>
          </div>
          {pool.projects.map((project) => (
            <div key={project.projectId} className="space-y-1.5">
              <div className="truncate text-xs font-medium text-muted-foreground">
                {project.title}
              </div>
              <ol className="space-y-1">
                {project.accounts.map((entry, index) => {
                  const account = accounts.get(entry.instanceId);
                  return (
                    <li key={entry.instanceId} className="flex items-center gap-2 text-sm">
                      <span className="w-4 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
                        {index + 1}
                      </span>
                      <span className="min-w-0 truncate">{account?.label ?? entry.instanceId}</span>
                      {entry.projectPriority && (
                        <span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
                          project priority
                        </span>
                      )}
                      <span className="flex-1" />
                      {account && <StateBadge account={account} />}
                    </li>
                  );
                })}
              </ol>
            </div>
          ))}
        </div>
      ))}
      <p className="text-xs text-muted-foreground">
        Turns try accounts in this order and only move between accounts of the same kind. A
        project's own priority comes first; edit priorities under Providers.
      </p>
    </>
  );
}
