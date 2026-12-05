/**
 * Per-company Integrations page: a plain record of the services and accounts this
 * company is connected to. Agents keep it current with integration.put. Red entries
 * (expiring or failing) also raise one To-do each.
 *
 * The record holds identities and locations only. Secrets never reach it, so this
 * page never shows a key or token.
 *
 * @module CompanyIntegrationsSettings
 */
import type { TurnlessHumanIntegration } from "@t3tools/contracts";
import { Fragment, useEffect, useState } from "react";

import { usePrimaryEnvironmentId } from "../../state/environments";
import { turnlessHumanEnvironment } from "../../state/turnlessHuman";
import { useAtomCommand } from "../../state/use-atom-command";
import { useCompanyScope } from "../../turnless/human/CompanyScope";
import { SettingsSection } from "./settingsLayout";

type IntegrationsState =
  | { readonly status: "loading" }
  | { readonly status: "failed" }
  | { readonly status: "ready"; readonly integrations: readonly TurnlessHumanIntegration[] };

export function CompanyIntegrationsPanel() {
  const environmentId = usePrimaryEnvironmentId();
  const companyId = useCompanyScope()?.current?.id;
  const read = useAtomCommand(turnlessHumanEnvironment.snapshot, { reportFailure: false });
  const [state, setState] = useState<IntegrationsState>({ status: "loading" });
  useEffect(() => {
    if (!environmentId) return;
    let live = true;
    void read({ environmentId, input: companyId ? { companyId } : {} }).then((result) => {
      if (!live) return;
      if (result._tag !== "Success" || result.value.status !== "ready") {
        setState({ status: "failed" });
        return;
      }
      setState({ status: "ready", integrations: result.value.integrations ?? [] });
    });
    return () => {
      live = false;
    };
  }, [environmentId, read, companyId]);

  return (
    <SettingsSection title="Integrations">
      {state.status === "loading" ? (
        <p className="text-xs text-muted-foreground">Loading integrations…</p>
      ) : null}
      {state.status === "failed" ? (
        <p className="text-xs text-muted-foreground">Integrations couldn't be read.</p>
      ) : null}
      {state.status === "ready" && state.integrations.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          Nothing recorded yet. Ask an agent in chat to connect a service, for example "connect
          Stripe".
        </p>
      ) : null}
      {state.status === "ready"
        ? state.integrations.map((integration) => (
            <IntegrationRow key={integration.id} integration={integration} />
          ))
        : null}
    </SettingsSection>
  );
}

function IntegrationRow({ integration }: { readonly integration: TurnlessHumanIntegration }) {
  // Last used and Cost are on every entry, so they always show; the rest appear only when recorded.
  const facts: ReadonlyArray<readonly [string, string | null, boolean]> = [
    ["Identity", integration.identity, false],
    ["Account", integration.account, false],
    ["Purpose", integration.purpose, false],
    ["Last used", integration.lastUsedAt, true],
    ["Expires", integration.expiresAt, false],
    ["Cost", integration.cost, true],
    ["Added by", integration.addedBy, false],
  ];
  return (
    <div className="space-y-3 rounded-xl border border-border p-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h3 className="text-sm font-medium">{integration.service}</h3>
          <p className="text-xs text-muted-foreground">{integration.name}</p>
        </div>
        <HealthPill health={integration.health} />
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
        {facts
          .filter(([, value, always]) => value || always)
          .map(([label, value]) => (
            <Fragment key={label}>
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="break-all">{value || "Not recorded"}</dd>
            </Fragment>
          ))}
      </dl>
      {integration.health !== "working" ? (
        <p className="text-xs text-destructive">Needs attention. Check your To-do list.</p>
      ) : null}
    </div>
  );
}

function HealthPill({ health }: { readonly health: TurnlessHumanIntegration["health"] }) {
  const tone =
    health === "failing"
      ? "border-destructive/40 text-destructive"
      : health === "expiring"
        ? "border-warning/40 text-warning"
        : "border-border text-muted-foreground";
  const label = health === "failing" ? "Failing" : health === "expiring" ? "Expiring" : "Working";
  return (
    <span className={`shrink-0 rounded-full border px-2 py-0.5 text-xs ${tone}`}>{label}</span>
  );
}
