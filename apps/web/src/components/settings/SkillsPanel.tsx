import { useState } from "react";
import { useThreadShells } from "../../state/entities";
import { importSkillFolder, skillFileChanges } from "./skillFolderImport";
import { randomUUID } from "../../lib/utils";
import type { EnvironmentId, ServerProvider } from "@t3tools/contracts";
import {
  removeSkillCopy,
  SKILL_LIBRARY_LIMITS,
  type SkillInventory,
} from "@t3tools/contracts/settings";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SettingsSection } from "./settingsLayout";

const field = "rounded-md border border-border bg-background px-3 py-2 text-sm";

export function SkillsPanel() {
  const { environments } = useEnvironments();
  return (
    <SettingsSection title="Skills" hideTitle>
      <div className="space-y-6 p-4 sm:p-5">
        <p className="text-sm text-muted-foreground">
          Browse available skills, keep pinned copies, and choose which optional skills each
          character receives through roles. A character’s role is picked on its own page; a chat’s
          role is picked from the chat’s menu. Available skills are not automatically loaded.
        </p>
        {environments.map((environment) =>
          environment.serverConfig ? (
            <EnvironmentSkills
              key={environment.environmentId}
              environmentId={environment.environmentId}
              label={environments.length > 1 ? environment.label : ""}
              providers={environment.serverConfig.providers}
              supported={environment.serverConfig.environment.capabilities.skillRoleDelivery === 1}
            />
          ) : null,
        )}
      </div>
    </SettingsSection>
  );
}

function EnvironmentSkills({
  environmentId,
  label,
  providers,
  supported,
}: {
  environmentId: EnvironmentId;
  label: string;
  providers: readonly ServerProvider[];
  supported: boolean;
}) {
  const settings = useEnvironmentSettings(environmentId);
  const threads = useThreadShells().filter(
    (thread) => thread.environmentId === environmentId && !thread.archivedAt,
  );
  const update = useAtomCommand(serverEnvironment.updateSettings, "Skills inventory");
  return (
    <SkillsInventoryEditor
      key={JSON.stringify(settings.skillInventory)}
      label={label}
      initial={settings.skillInventory}
      providers={providers}
      supported={supported}
      threads={threads}
      save={async (skillInventory) => {
        const result = await update({ environmentId, input: { patch: { skillInventory } } });
        return result._tag === "Success";
      }}
    />
  );
}

// Exported for isolated interaction tests; all writes go through the authenticated environment API.
const NO_THREADS: readonly { id: string; title: string }[] = [];
export function SkillsInventoryEditor({
  label,
  initial,
  providers,
  supported,
  save,
  threads = NO_THREADS,
}: {
  label: string;
  initial: SkillInventory;
  providers: readonly ServerProvider[];
  supported: boolean;
  save: (inventory: SkillInventory) => Promise<boolean>;
  threads?: readonly { id: string; title: string }[];
}) {
  const [draft, setDraft] = useState(initial);
  const [search, setSearch] = useState("");
  const [roleName, setRoleName] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [pending, setPending] = useState<SkillInventory["copies"][number]>();
  const [replaceId, setReplaceId] = useState("");
  const change = (next: SkillInventory) => {
    setDraft(next);
    setSaved(false);
  };
  const matches = (text: string) => text.toLowerCase().includes(search.toLowerCase());
  const prior = draft.copies.find((skill) => skill.id === replaceId);
  const visibleProviders = providers.filter(
    (provider) =>
      provider.enabled ||
      provider.skills.length > 0 ||
      provider.workspaceSnapshots?.some((snapshot) => snapshot.skills.length > 0),
  );
  const importFits =
    !pending ||
    (draft.copies.reduce(
      (size, skill) => size + (skill.id === replaceId ? 0 : skill.instructions.length),
      pending.instructions.length,
    ) <= SKILL_LIBRARY_LIMITS.instructionChars &&
      [...draft.copies.filter((copy) => copy.id !== replaceId), pending].reduce(
        (size, copy) =>
          size + (copy.files ?? []).reduce((sum, file) => sum + file.base64.length, 0),
        0,
      ) <= SKILL_LIBRARY_LIMITS.folderBase64Chars);

  return (
    <div className="space-y-6">
      {label && <h3 className="text-sm font-medium">{label}</h3>}
      <input
        className={`${field} w-full`}
        aria-label="Search skills"
        placeholder="Search skills and sources…"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
      <section className="space-y-3">
        <h3 className="font-medium">From Codex and Claude</h3>
        <p className="text-xs text-muted-foreground">
          Available to import, not the active agent selection. Codex and Claude native discovery is
          suppressed in new Turnless sessions; choose optional skills through roles below. Other
          harnesses retain their own defaults. Workspace entries appear after inspection.
        </p>
        {visibleProviders.map((provider) => {
          const seen = new Set<string>();
          const entries = [
            ...provider.skills.map((skill) => ({ skill, cwd: "" })),
            ...(provider.workspaceSnapshots ?? []).flatMap((snapshot) =>
              snapshot.skills.map((skill) => ({ skill, cwd: snapshot.cwd })),
            ),
          ].filter(({ skill, cwd }) => {
            const key = JSON.stringify([cwd, skill.path, skill.scope, skill.name]);
            if (seen.has(key)) return false;
            seen.add(key);
            return matches(
              `${skill.name} ${skill.description ?? ""} ${skill.path} ${cwd} ${provider.displayName ?? provider.instanceId}`,
            );
          });
          return (
            <details
              key={provider.instanceId}
              className="rounded-lg border border-border p-3"
              open={search.length > 0 || undefined}
            >
              <summary className="cursor-pointer text-sm font-medium">
                {provider.displayName ?? provider.instanceId} · {entries.length} reported
                {provider.enabled ? "" : " · Provider disabled"}
              </summary>
              <p className="mt-2 text-xs text-muted-foreground">
                Last checked {provider.checkedAt}
              </p>
              {entries.length === 0 && (
                <p className="mt-2 text-sm text-muted-foreground">
                  No matching skills reported. This does not prove the harness has none.
                </p>
              )}
              {entries.map(({ skill, cwd }) => (
                <details
                  key={JSON.stringify([cwd, skill.path, skill.scope, skill.name])}
                  className="mt-3 border-t border-border pt-3"
                >
                  <summary className="cursor-pointer text-sm">
                    {skill.displayName ?? skill.name} ·{" "}
                    {skill.enabled ? "Enabled in harness" : "Disabled in harness"}
                  </summary>
                  <p className="mt-2 text-sm text-muted-foreground">
                    {skill.description ?? skill.shortDescription ?? "No description reported."}
                  </p>
                  <p className="mt-2 break-all font-mono text-xs text-muted-foreground">
                    {skill.path}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {skill.scope ?? "Scope not reported"}
                    {cwd ? ` · ${cwd}` : ""} · Content/version not reported
                  </p>
                </details>
              ))}
            </details>
          );
        })}
        {visibleProviders.length === 0 && (
          <p className="text-sm text-muted-foreground">
            No enabled harnesses or reported skills in this environment.
          </p>
        )}
      </section>
      <section className="space-y-3">
        <h3 className="font-medium">Library</h3>
        <p className="text-xs text-muted-foreground">
          Import a SKILL.md as a pinned instruction copy (up to 64 KiB). Scripts and supporting
          files require a folder import. Copies stay unchanged until you explicitly replace them;
          importing does not execute them. Stored in this environment’s settings, not a secret
          vault.
        </p>
        {!supported && (
          <p role="status" className="text-sm">
            Update this environment to save a Skills inventory. Harness discovery remains available.
          </p>
        )}
        <label className="block text-sm">
          Import instruction file
          <input
            type="file"
            accept=".md,text/markdown,text/plain"
            disabled={!supported || busy}
            className="mt-2 block max-w-full text-sm"
            onChange={async (event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (!file) return;
              setError(undefined);
              try {
                if (file.size > 65536)
                  throw new Error("Choose an instruction file of at most 64 KiB.");
                const instructions = await file.text();
                if (!instructions.trim() || instructions.includes("\0"))
                  throw new Error("Choose a non-empty UTF-8 Markdown instruction file.");
                const hash = await crypto.subtle.digest(
                  "SHA-256",
                  new TextEncoder().encode(instructions),
                );
                const sha256 = Array.from(new Uint8Array(hash), (byte) =>
                  byte.toString(16).padStart(2, "0"),
                ).join("");
                setPending({
                  id: randomUUID(),
                  name: file.name.replace(/\.md$/i, ""),
                  source: file.name,
                  instructions,
                  sha256,
                });
                setReplaceId("");
              } catch (cause) {
                setError(cause instanceof Error ? cause.message : "Could not read this file.");
              }
            }}
          />
        </label>
        <label className="block text-sm">
          Import complete skill folder (up to 128 files, 1 MiB)
          <input
            aria-label="Import skill folder"
            className="mt-2 block w-full"
            type="file"
            multiple
            disabled={!supported || busy}
            ref={(input) => {
              input?.setAttribute("webkitdirectory", "");
            }}
            onChange={async (event) => {
              const files = Array.from(event.target.files ?? []);
              event.target.value = "";
              setError(undefined);
              if (!files.length) return;
              try {
                setPending(await importSkillFolder(files, randomUUID()));
                setReplaceId("");
              } catch (cause) {
                setError(cause instanceof Error ? cause.message : "Could not import this folder.");
              }
            }}
          />
        </label>
        {pending && (
          <div className="space-y-3 rounded-lg border border-border p-4">
            <details open>
              <summary className="text-sm">
                File changes ({skillFileChanges(prior, pending).length})
              </summary>
              <ul className="mt-2 max-h-48 overflow-auto text-xs">
                {skillFileChanges(prior, pending).map((file) => (
                  <li key={file.path}>
                    {file.change}: {file.path}
                  </li>
                ))}
              </ul>
            </details>
            <label className="block text-sm">
              Name{" "}
              <input
                aria-label="Instruction name"
                className={`${field} mt-1 w-full`}
                maxLength={160}
                value={pending.name}
                onChange={(event) => setPending({ ...pending, name: event.target.value })}
              />
            </label>
            <select
              aria-label="Import destination"
              className={`${field} w-full`}
              value={replaceId}
              onChange={(event) => setReplaceId(event.target.value)}
            >
              <option value="">Add a new copy</option>
              {draft.copies.map((skill) => (
                <option key={skill.id} value={skill.id}>
                  Replace {skill.name}
                </option>
              ))}
            </select>
            {prior && (
              <details>
                <summary className="text-sm">
                  Current pinned instructions · {prior.sha256.slice(0, 12)}
                </summary>
                <pre className="max-h-64 overflow-auto whitespace-pre-wrap text-xs">
                  {prior.instructions}
                </pre>
              </details>
            )}
            <details open>
              <summary className="text-sm">
                New instructions · {pending.sha256.slice(0, 12)}
              </summary>
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap text-xs">
                {pending.instructions}
              </pre>
            </details>
            {!importFits && (
              <p role="alert" className="text-sm text-destructive">
                The library is limited to 16 MiB of instruction text and 64 MiB of folder data.
                Remove a copy or choose a smaller folder.
              </p>
            )}
            <div className="flex gap-2">
              <Button
                type="button"
                disabled={
                  !pending.name.trim() || !importFits || (!prior && draft.copies.length >= SKILL_LIBRARY_LIMITS.copies)
                }
                onClick={() => {
                  const copy = {
                    ...pending,
                    id: prior?.id ?? pending.id,
                    name: pending.name.trim(),
                  };
                  change({
                    ...draft,
                    copies: prior
                      ? draft.copies.map((skill) => (skill.id === prior.id ? copy : skill))
                      : [...draft.copies, copy],
                  });
                  setPending(undefined);
                }}
              >
                {prior ? "Use replacement" : "Add copy"}
              </Button>
              <Button type="button" variant="outline" onClick={() => setPending(undefined)}>
                Cancel import
              </Button>
            </div>
          </div>
        )}
        {draft.copies.length === 0 && (
          <p className="text-sm text-muted-foreground">No pinned instruction copies yet.</p>
        )}
        {draft.copies
          .filter((skill) => matches(`${skill.name} ${skill.source}`))
          .map((skill) => (
            <details key={skill.id} className="rounded-lg border border-border p-3">
              <summary className="cursor-pointer text-sm font-medium">
                {skill.name} · Pinned copy
              </summary>
              <p className="mt-2 break-all text-xs text-muted-foreground">
                Source: {skill.source} · SHA-256 {skill.sha256}
              </p>
              <pre className="my-3 max-h-72 overflow-auto whitespace-pre-wrap text-xs">
                {skill.instructions}
              </pre>
              <Button
                type="button"
                variant="outline"
                disabled={!supported || busy}
                onClick={() => change(removeSkillCopy(draft, skill.id))}
              >
                Remove from library and roles
              </Button>
            </details>
          ))}
      </section>
      <section className="space-y-3">
        <h3 className="font-medium">Roles</h3>
        <p className="text-xs text-muted-foreground">
          Reusable skill selections. Assigned roles supply skill-file paths to Codex and Claude on
          their next normal turn. New Codex and Claude sessions suppress native optional skills.
          Existing sessions need a safe restart to apply suppression; conversation history is
          retained. Skills grant no extra permissions. Available does not mean executed.
        </p>
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!roleName.trim() || draft.roles.length >= SKILL_LIBRARY_LIMITS.roles) return;
            change({
              ...draft,
              roles: [...draft.roles, { id: randomUUID(), name: roleName.trim(), skillIds: [] }],
            });
            setRoleName("");
          }}
        >
          <input
            aria-label="New role name"
            className={`${field} min-w-0 flex-1`}
            maxLength={160}
            placeholder="Role name"
            value={roleName}
            disabled={!supported || busy}
            onChange={(event) => setRoleName(event.target.value)}
          />
          <Button
            type="submit"
            disabled={!supported || busy || !roleName.trim() || draft.roles.length >= SKILL_LIBRARY_LIMITS.roles}
          >
            Add role
          </Button>
        </form>
        {draft.roles.map((role) => (
          <div key={role.id} className="space-y-2 rounded-lg border border-border p-3">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-sm font-medium">{role.name}</h4>
              <Button
                type="button"
                variant="outline"
                disabled={!supported || busy}
                onClick={() =>
                  change({
                    ...draft,
                    roles: draft.roles.filter((entry) => entry.id !== role.id),
                    threads: Object.fromEntries(
                      Object.entries(draft.threads ?? {}).filter(([, id]) => id !== role.id),
                    ),
                  })
                }
              >
                Remove role
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              {(() => {
                const holders = threads.filter((thread) => draft.threads?.[thread.id] === role.id);
                return holders.length === 0
                  ? "Nobody has this role yet."
                  : `Has this role: ${holders.map((thread) => thread.title).join(", ")}`;
              })()}
            </p>
            {draft.copies.length === 0 && (
              <p className="text-xs text-muted-foreground">
                Import instructions to add them to this role.
              </p>
            )}
            {draft.copies.map((skill) => (
              <label key={skill.id} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  disabled={!supported || busy}
                  checked={role.skillIds.includes(skill.id)}
                  onChange={(event) =>
                    change({
                      ...draft,
                      roles: draft.roles.map((entry) =>
                        entry.id === role.id
                          ? {
                              ...entry,
                              skillIds: event.target.checked
                                ? [...entry.skillIds, skill.id]
                                : entry.skillIds.filter((id) => id !== skill.id),
                            }
                          : entry,
                      ),
                    })
                  }
                />
                {skill.name}
              </label>
            ))}
          </div>
        ))}
      </section>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex items-center gap-3">
        <Button
          type="button"
          disabled={
            !supported ||
            busy ||
            pending !== undefined ||
            JSON.stringify(initial) === JSON.stringify(draft)
          }
          onClick={async () => {
            setBusy(true);
            setError(undefined);
            try {
              if (await save(draft)) setSaved(true);
              else
                setError(
                  "Could not save the inventory. Your draft is still here; reconnect and retry.",
                );
            } catch {
              setError(
                "Could not save the inventory. Your draft is still here; reconnect and retry.",
              );
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? "Saving…" : "Save inventory"}
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={() => {
            change(initial);
            setPending(undefined);
            setError(undefined);
          }}
        >
          Discard changes
        </Button>
        {saved && (
          <span role="status" className="text-sm text-muted-foreground">
            Saved. Harness settings unchanged.
          </span>
        )}
      </div>
    </div>
  );
}
