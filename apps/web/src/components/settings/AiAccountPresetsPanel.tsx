import * as Schema from "effect/Schema";
import { useState } from "react";
import { IS_TURNLESS_BUILD } from "../../branding";
import { AiAccountPresetName, type EnvironmentId, type ProviderInstanceId } from "@t3tools/contracts";
import type { AiAccountPresets } from "@t3tools/contracts/settings";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironments } from "../../state/environments";
import { useProjects } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./settingsLayout";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";

const isPresetName = Schema.is(AiAccountPresetName);

export function AiAccountPresetsPanel() {
  const { environments } = useEnvironments();
  return (
    <SettingsSection title="Account presets">
      {environments.map((environment) =>
        environment.serverConfig ? (
          <EnvironmentPresets
            key={environment.environmentId}
            environmentId={environment.environmentId}
            label={environments.length > 1 ? environment.label : undefined}
            supported={
              environment.serverConfig.environment.capabilities.projectAccountPresets === 1
            }
            accounts={environment.serverConfig.providers
              .filter((provider) => provider.enabled)
              .map((provider) => ({
                id: provider.instanceId,
                label: provider.displayName ?? provider.instanceId,
              }))}
          />
        ) : null,
      )}
    </SettingsSection>
  );
}

function EnvironmentPresets({
  environmentId,
  label,
  accounts,
  supported,
}: {
  environmentId: EnvironmentId;
  label?: string | undefined;
  accounts: readonly { id: ProviderInstanceId; label: string }[];
  supported: boolean;
}) {
  const settings = useEnvironmentSettings(environmentId);
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  // Remount drafts after a confirmed save or an external settings update.
  return (
    <PresetEditor
      key={JSON.stringify(settings.aiAccountPresets)}
      environmentId={environmentId}
      label={label}
      accounts={accounts}
      supported={supported}
      initial={settings.aiAccountPresets}
      projects={projects}
    />
  );
}

function PresetEditor({
  environmentId,
  label,
  accounts,
  supported,
  initial,
  projects,
}: {
  environmentId: EnvironmentId;
  label?: string | undefined;
  accounts: readonly { id: ProviderInstanceId; label: string }[];
  supported: boolean;
  initial: AiAccountPresets;
  projects: ReturnType<typeof useProjects>;
}) {
  const [draft, setDraft] = useState(initial);
  const [saving, setSaving] = useState(false);
  const update = useAtomCommand(serverEnvironment.updateSettings, "AI account presets");
  const entries = [
    ...accounts,
    ...Array.from(new Set([...(draft.personal ?? []), ...(draft.work ?? [])]))
      .filter((id) => !accounts.some((account) => account.id === id))
      .map((id) => ({ id, label: `${id} (unavailable)` })),
  ];
  return (
    <div className="space-y-4 rounded-xl border border-border p-4">
      {label && <h3 className="font-medium">{label}</h3>}
      <div className="flex items-center justify-between gap-4">
        <div>
          <h3 className="text-sm font-medium">Default preset</h3>
          <p className="text-xs text-muted-foreground">Used by projects set to Default.</p>
        </div>
        <select
          aria-label="Default AI account preset"
          value={draft.defaultPreset}
          disabled={saving || !supported}
          className="rounded-md border border-border bg-background px-3 py-2 text-sm"
          onChange={(event) => {
            const value = event.target.value;
            if (isPresetName(value))
              setDraft({ ...draft, defaultPreset: value });
          }}
        >
          <option value="any">Any</option>
          <option value="personal">Personal</option>
          <option value="work">Work</option>
        </select>
      </div>
      <div className="rounded-lg border border-border/60 p-3">
        <h3 className="text-sm font-medium">Any</h3>
        <p className="text-xs text-muted-foreground">
          All accounts, including accounts connected later.
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {(["personal", "work"] as const).map((preset) => (
          <div key={preset} className="space-y-3 rounded-lg border border-border/60 p-3">
            <h3 className="text-sm font-medium">
              {preset === "personal" ? "Personal" : "Work"}
              {draft.defaultPreset === preset ? " · Default" : ""}
            </h3>
            <select
              aria-label={`${preset} account selection`}
              value={draft[preset] === null ? "all" : "selected"}
              disabled={saving || !supported}
              className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
              onChange={(event) =>
                setDraft({ ...draft, [preset]: event.target.value === "all" ? null : [] })
              }
            >
              <option value="selected">Selected accounts</option>
              <option value="all">All accounts</option>
            </select>
            {draft[preset] === null ? (
              <p className="text-xs text-muted-foreground">Includes accounts connected later.</p>
            ) : (
              entries.map((account) => (
                <label key={account.id} className="flex items-center gap-2 text-sm">
                  <Checkbox
                    disabled={saving || !supported}
                    checked={draft[preset]?.includes(account.id) ?? false}
                    onCheckedChange={(checked) =>
                      setDraft({
                        ...draft,
                        [preset]:
                          checked === true
                            ? [...(draft[preset] ?? []), account.id]
                            : (draft[preset]?.filter((id) => id !== account.id) ?? []),
                      })
                    }
                  />
                  <span className="truncate">{account.label}</span>
                </label>
              ))
            )}
            {draft[preset]?.length === 0 && (
              <p className="text-xs text-muted-foreground">
                No accounts selected. This preset cannot start new turns.
              </p>
            )}
          </div>
        ))}
      </div>
      {!IS_TURNLESS_BUILD ? (
        <>

        <div className="space-y-3">
          <h3 className="text-sm font-medium">Projects</h3>
          {projects.length === 0 && <p className="text-xs text-muted-foreground">No projects yet.</p>}
          {projects.map((project) => {
            const legacy =
              "legacyAllowedProviderInstanceIds" in project
                ? project.legacyAllowedProviderInstanceIds
                : project.allowedProviderInstanceIds;
            const selected = draft.projects[project.id] ?? (legacy != null ? "legacy" : "default");
            return (
              <div
                key={project.id}
                className="flex items-center justify-between gap-4 rounded-lg border border-border/60 p-3"
              >
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium">{project.title}</div>
                  <div className="truncate text-xs text-muted-foreground">
                    {project.workspaceRoot}
                  </div>
                </div>
                <select
                  aria-label={`AI account preset for ${project.title}`}
                  className="rounded-md border border-border bg-background px-3 py-2 text-sm"
                  value={selected}
                  disabled={saving || !supported}
                  onChange={(event) => {
                    const value = event.target.value;
                    if (value === "default" || isPresetName(value))
                      setDraft({ ...draft, projects: { ...draft.projects, [project.id]: value } });
                  }}
                >
                  {selected === "legacy" && (
                    <option value="legacy" disabled>
                      Existing selected accounts
                    </option>
                  )}
                  <option value="default">
                    Default —{" "}
                    {draft.defaultPreset === "any"
                      ? "Any"
                      : draft.defaultPreset === "personal"
                        ? "Personal"
                        : "Work"}
                  </option>
                  <option value="any">Any</option>
                  <option value="personal">Personal</option>
                  <option value="work">Work</option>
                </select>
              </div>
            );
          })}
        </div>
        <p className="text-xs text-muted-foreground">
          Failover never leaves the project's preset. Existing selected-account project restrictions
          stay unchanged until you select a preset.
        </p>
        </>
      ) : null}
      {!supported && (
        <p className="text-xs text-muted-foreground">Update this environment to manage presets.</p>
      )}
      <div className="flex justify-end">
        <Button
          size="sm"
          disabled={saving || !supported || JSON.stringify(draft) === JSON.stringify(initial)}
          onClick={async () => {
            setSaving(true);
            try {
              await update({ environmentId, input: { patch: { aiAccountPresets: draft } } });
            } finally {
              setSaving(false);
            }
          }}
        >
          {saving ? "Saving…" : "Save presets"}
        </Button>
      </div>
    </div>
  );
}
