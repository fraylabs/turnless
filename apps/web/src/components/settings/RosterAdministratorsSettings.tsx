import { useRef, useState } from "react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useThreadShells } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export function RosterAdministratorsSettings({
  environmentId,
  projectId,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
}) {
  const settings = useEnvironmentSettings(environmentId);
  const threads = useThreadShells().filter(
    (thread) =>
      thread.environmentId === environmentId &&
      thread.projectId === projectId &&
      !thread.archivedAt,
  );
  const update = useAtomCommand(serverEnvironment.updateSettings, "Administrator");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const save = async (id: string, enabled: boolean) => {
    if (pending.current) return;
    pending.current = true;
    setSaving(true);
    setError(null);
    try {
      const current = settings.rosterAdministrators;
      const rosterAdministrators = enabled
        ? [...new Set([...current, id])]
        : current.filter((x) => x !== id);
      const result = await update({ environmentId, input: { patch: { rosterAdministrators } } });
      if (result._tag !== "Success")
        setError("Administrator change was not confirmed. Refresh before trying again.");
    } catch {
      setError("Administrator change was not confirmed. Refresh before trying again.");
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };
  return (
    <SettingsSection title="Company administrators">
      <p className="px-4 py-3 text-sm text-muted-foreground">
        Choose agents that may hire or archive agents and manage the company. This does not give
        them additional account access.
      </p>
      {threads.length === 0 && (
        <p className="px-4 pb-3 text-sm text-muted-foreground">
          Start an agent conversation in this project, then choose it here.
        </p>
      )}
      {threads.map((thread) => (
        <SettingsRow
          key={thread.id}
          title={thread.title}
          description="Can manage agents in this project"
          control={
            <Switch
              aria-label={`Allow ${thread.title} to manage company agents`}
              checked={settings.rosterAdministrators.includes(thread.id)}
              disabled={saving}
              onCheckedChange={(enabled) => void save(thread.id, enabled)}
            />
          }
        />
      ))}
      {error && (
        <p role="alert" className="px-4 pb-3 text-sm text-destructive">
          {error}
        </p>
      )}
    </SettingsSection>
  );
}
