import type { EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { withThreadRole } from "./skillRoles";

/**
 * The role picker that used to sit in Settings as "Agent roles", for one conversation:
 * a character's page shows it under its Skills button, a plain chat's menu opens it.
 * A pick saves the skill inventory at once, through the same settings update the
 * Skills page uses; it applies on the conversation's next normal turn.
 */
export function ThreadRolePicker({
  environmentId,
  threadId,
  title,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly title: string;
}) {
  const settings = useEnvironmentSettings(environmentId);
  const { environments } = useEnvironments();
  const update = useAtomCommand(serverEnvironment.updateSettings, "Skills inventory");
  const [state, setState] = useState<"idle" | "saving" | "saved" | "failed">("idle");
  const inventory = settings.skillInventory;
  const supported =
    environments.find((environment) => environment.environmentId === environmentId)?.serverConfig
      ?.environment.capabilities.skillRoleDelivery === 1;
  return (
    <div className="flex flex-col gap-2 text-sm">
      <label className="flex items-center justify-between gap-3">
        <span>Role</span>
        <select
          aria-label={`Skill role for ${title}`}
          className="rounded-md border border-border bg-background px-3 py-2 text-sm"
          disabled={!supported || state === "saving"}
          value={inventory.threads?.[threadId] ?? ""}
          onChange={(event) => {
            setState("saving");
            void update({
              environmentId,
              input: {
                patch: { skillInventory: withThreadRole(inventory, threadId, event.target.value) },
              },
            }).then((result) => setState(result._tag === "Success" ? "saved" : "failed"));
          }}
        >
          <option value="">Baseline only — no optional skills</option>
          {inventory.roles.map((role) => (
            <option key={role.id} value={role.id}>
              {role.name}
            </option>
          ))}
        </select>
      </label>
      <p className="text-xs text-muted-foreground">
        {supported
          ? "Changes apply on the next normal turn, not to a running turn."
          : "Update this environment to pick a role."}
      </p>
      {state === "saved" ? (
        <p role="status" className="text-xs text-muted-foreground">
          Saved.
        </p>
      ) : null}
      {state === "failed" ? (
        <p role="alert" className="text-xs text-destructive">
          Could not save the role. Try again.
        </p>
      ) : null}
    </div>
  );
}
