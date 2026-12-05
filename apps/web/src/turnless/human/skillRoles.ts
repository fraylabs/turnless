import type { SkillInventory } from "@t3tools/contracts/settings";

/**
 * The inventory with one conversation's role set (or cleared with an empty role ID).
 * Every place that picks a role (a character's page, a chat's menu) saves through this,
 * so the saved inventory has one shape: `threads` maps a conversation ID to a role ID.
 */
export function withThreadRole(
  inventory: SkillInventory,
  threadId: string,
  roleId: string,
): SkillInventory {
  const threads = { ...inventory.threads };
  if (roleId) threads[threadId] = roleId;
  else delete threads[threadId];
  return { ...inventory, threads };
}
