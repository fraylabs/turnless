// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { ServerProvider, SkillInventory } from "@t3tools/contracts";

/**
 * The phone's Skills screen shows what the desktop's Skills settings hold, read-only (the phone
 * has no editor for them): the roles with who has each, the instruction library, and the skills
 * Codex and Claude report, each marked on or off there.
 */
export interface RoleRow {
  readonly id: string;
  readonly name: string;
  readonly skillCount: number;
  /** Characters that have this role, then a count of plain chats that do. */
  readonly holders: string;
}

export function roleRows(
  inventory: Pick<SkillInventory, "roles" | "threads">,
  characterNames: ReadonlyMap<string, string>,
): RoleRow[] {
  return inventory.roles.map((role) => {
    const threadIds = Object.entries(inventory.threads ?? {})
      .filter(([, roleId]) => roleId === role.id)
      .map(([threadId]) => threadId);
    const characters = threadIds
      .map((threadId) => characterNames.get(threadId))
      .filter((name): name is string => name !== undefined)
      .sort((a, b) => a.localeCompare(b));
    const chats = threadIds.length - characters.length;
    const parts = [
      ...characters,
      ...(chats > 0 ? [`${chats} ${chats === 1 ? "chat" : "chats"}`] : []),
    ];
    return {
      id: role.id,
      name: role.name,
      skillCount: role.skillIds.length,
      holders: parts.length > 0 ? parts.join(", ") : "Nobody yet",
    };
  });
}

export interface LibraryRow {
  readonly id: string;
  readonly name: string;
  readonly detail: string;
}

export function libraryRows(inventory: Pick<SkillInventory, "copies">): LibraryRow[] {
  return inventory.copies.map((copy) => ({
    id: copy.id,
    name: copy.name,
    detail: copy.version
      ? `Version ${copy.version.number}`
      : copy.files && copy.files.length > 1
        ? `Folder · ${copy.files.length} files`
        : "Instruction copy",
  }));
}

export interface HarnessGroup {
  readonly instanceId: string;
  readonly title: string;
  readonly skills: ReadonlyArray<{
    readonly key: string;
    readonly name: string;
    readonly state: "Enabled in harness" | "Disabled in harness";
  }>;
}

/** What each harness reports, once per skill, with its on/off state there. */
export function harnessGroups(providers: ReadonlyArray<ServerProvider>): HarnessGroup[] {
  return providers
    .filter(
      (provider) =>
        provider.enabled ||
        provider.skills.length > 0 ||
        provider.workspaceSnapshots?.some((snapshot) => snapshot.skills.length > 0),
    )
    .map((provider) => {
      const seen = new Set<string>();
      const skills = [
        ...provider.skills,
        ...(provider.workspaceSnapshots ?? []).flatMap((snapshot) => snapshot.skills),
      ].flatMap((skill) => {
        const key = JSON.stringify([skill.path, skill.scope, skill.name]);
        if (seen.has(key)) return [];
        seen.add(key);
        return [
          {
            key,
            name: skill.displayName ?? skill.name,
            state: skill.enabled
              ? ("Enabled in harness" as const)
              : ("Disabled in harness" as const),
          },
        ];
      });
      return {
        instanceId: String(provider.instanceId),
        title: provider.displayName ?? String(provider.instanceId),
        skills,
      };
    });
}
