import { SUBSCRIPTION_POOLING_INCLUDED } from "@t3tools/contracts";
import { useState } from "react";
import type { CodexSubscriptionPolicy, EnvironmentId } from "@t3tools/contracts";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { SettingsSection } from "./settingsLayout";

export function CodexSubscriptionSettings() {
  const { environments } = useEnvironments();
  return (
    <>
      <SettingsSection title="Codex subscription usage">
        {environments.map((environment) =>
          environment.serverConfig ? (
            <EnvironmentPolicy
              key={environment.environmentId}
              environmentId={environment.environmentId}
              label={environments.length > 1 ? environment.label : undefined}
              supported={
                environment.serverConfig.environment.capabilities.codexSubscriptionPolicy === 1
              }
            />
          ) : null,
        )}
      </SettingsSection>
      {SUBSCRIPTION_POOLING_INCLUDED &&
        environments.some(
          (e) => e.serverConfig?.environment.capabilities.subscriptionAccountPooling === 1,
        ) && (
          <SettingsSection title="Subscription account pooling">
            {environments
              .filter(
                (e) => e.serverConfig?.environment.capabilities.subscriptionAccountPooling === 1,
              )
              .map((e) => (
                <ManagedPoolingSettings
                  key={e.environmentId}
                  environmentId={e.environmentId}
                  label={environments.length > 1 ? e.label : undefined}
                />
              ))}
          </SettingsSection>
        )}
    </>
  );
}

function EnvironmentPolicy({
  environmentId,
  label,
  supported,
}: {
  environmentId: EnvironmentId;
  label?: string | undefined;
  supported: boolean;
}) {
  const settings = useEnvironmentSettings(environmentId);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  return (
    <div className="space-y-4">
      <CodexSubscriptionEditor
        key={JSON.stringify(settings.codexSubscriptionPolicy)}
        initial={settings.codexSubscriptionPolicy}
        label={label}
        supported={supported}
        save={async (policy) => {
          const result = await update({
            environmentId,
            input: { patch: { codexSubscriptionPolicy: policy } },
          });
          if (result._tag !== "Success")
            throw new Error(
              "Could not save the Codex usage policy. Your change has not been confirmed.",
            );
        }}
      />
    </div>
  );
}

function ManagedPoolingSettings({
  environmentId,
  label,
}: {
  environmentId: EnvironmentId;
  label?: string | undefined;
}) {
  const settings = useEnvironmentSettings(environmentId);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  return (
    <SubscriptionPoolingEditor
      key={String(settings.allowSubscriptionAccountPooling)}
      initial={settings.allowSubscriptionAccountPooling}
      supported={true}
      label={label}
      save={async (allowSubscriptionAccountPooling) => {
        const result = await update({
          environmentId,
          input: { patch: { allowSubscriptionAccountPooling } },
        });
        if (result._tag !== "Success")
          throw new Error("Could not save account pooling. Your change has not been confirmed.");
      }}
    />
  );
}

export function SubscriptionPoolingEditor({
  label,
  initial,
  supported,
  save,
}: {
  label?: string | undefined;
  initial: boolean;
  supported: boolean;
  save: (enabled: boolean) => Promise<void>;
}) {
  const [enabled, setEnabled] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="space-y-2 rounded-xl border border-border p-4">
      {label && <h3 className="font-medium">{label}</h3>}
      <label className="flex items-center gap-2 text-sm">
        <Checkbox
          aria-label="Pool subscription accounts"
          checked={enabled}
          disabled={saving || !supported}
          onCheckedChange={async (value) => {
            if (saving || !supported) return;
            setSaving(true);
            setError(null);
            try {
              await save(value === true);
              setEnabled(value === true);
            } catch (error) {
              setError(error instanceof Error ? error.message : "Could not save account pooling.");
            } finally {
              setSaving(false);
            }
          }}
        />
        Pool subscription accounts
      </label>
      <p className="text-xs text-muted-foreground">
        Automatically moving work between Claude or Codex subscription accounts may violate your
        provider's terms and limits. Applies only to this environment.
      </p>
      {error && (
        <p role="alert" className="text-sm">
          {error}
        </p>
      )}
    </div>
  );
}

export function CodexSubscriptionEditor({
  initial,
  save,
  label,
  supported = true,
}: {
  initial: CodexSubscriptionPolicy;
  save: (policy: CodexSubscriptionPolicy) => Promise<void>;
  label?: string | undefined;
  supported?: boolean;
}) {
  const [threshold, setThreshold] = useState(String(initial.thresholdPercent));
  const [allowCredits, setAllowCredits] = useState(initial.allowCredits);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const number = Number(threshold);
  const valid = threshold.trim() !== "" && Number.isInteger(number) && number >= 1 && number <= 100;
  return (
    <div className="space-y-4 rounded-xl border border-border p-4">
      {label && <h3 className="font-medium">{label}</h3>}
      <p className="text-sm text-muted-foreground">
        Applies to this install. New Codex turns use subscription quota first. When no eligible
        quota remains, work waits for it to reset.
      </p>
      <label className="flex flex-wrap items-center gap-3 text-sm">
        Stop new turns at usage (%)
        <input
          type="number"
          min={1}
          max={100}
          step={1}
          aria-label="Codex usage threshold"
          className="w-24 rounded border border-border bg-background px-2 py-1"
          value={threshold}
          disabled={saving || !supported}
          onChange={(event) => {
            setThreshold(event.target.value);
            setSaved(false);
          }}
        />
      </label>
      <p className="text-xs text-muted-foreground">
        Default: 95% in either subscription window, leaving 5% headroom. A turn already running when
        the plan limit is reached may finish on credits; headroom reduces this risk.
      </p>
      <label className="flex items-start gap-2 text-sm">
        <Checkbox
          checked={allowCredits}
          disabled={saving || !supported}
          aria-label="Allow Codex credits when all subscription quota is exhausted"
          onCheckedChange={(checked) => {
            setAllowCredits(checked === true);
            setSaved(false);
          }}
        />
        Allow Codex credits when all subscription quota is exhausted
      </label>
      <p className="text-xs text-muted-foreground">
        Off by default. Enabling this allows credit-backed accounts after every compatible
        subscription account reaches the threshold above. It can spend your existing credit balance.
      </p>
      {!supported && (
        <p role="alert" className="text-sm">
          Update this environment to configure subscription protection.
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm">
          {error}
        </p>
      )}
      {saved && (
        <p role="status" className="text-sm">
          Codex usage policy saved.
        </p>
      )}
      <Button
        disabled={!valid || saving || !supported}
        onClick={async () => {
          if (!valid || !supported || saving) return;
          setSaving(true);
          setError(null);
          setSaved(false);
          try {
            await save({ thresholdPercent: number, allowCredits });
            setSaved(true);
          } catch (error) {
            setError(error instanceof Error ? error.message : "Could not save policy.");
          } finally {
            setSaving(false);
          }
        }}
      >
        Save Codex usage policy
      </Button>
    </div>
  );
}
