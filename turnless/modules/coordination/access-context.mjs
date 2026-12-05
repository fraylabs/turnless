// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Custody-authored references only: never read credentials or infer grants from
// filesystem visibility. An exact project/actor binding cannot be inherited.
const text = (value, max = 160) =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= max &&
  !/[\x00-\x1f]/.test(value);
export function validateAgentAccess(entries = []) {
  if (!Array.isArray(entries) || entries.length > 500)
    throw Error("Invalid agent access summaries");
  const seen = new Set();
  for (const row of entries) {
    if (
      !row ||
      Object.keys(row).some(
        (key) =>
          !["projectId", "actor", "email", "resources", "technicalContact", "expiresAt"].includes(
            key,
          ),
      ) ||
      !text(row.projectId) ||
      !text(row.actor) ||
      !text(row.technicalContact) ||
      (row.email !== undefined && (!text(row.email) || !/^[^\s@]+@[^\s@]+$/.test(row.email))) ||
      (row.expiresAt !== undefined && !Number.isFinite(Date.parse(row.expiresAt))) ||
      !Array.isArray(row.resources) ||
      row.resources.length > 4 ||
      row.resources.some(
        (r) =>
          !r ||
          Object.keys(r).some((key) => !["reference", "operations"].includes(key)) ||
          !text(r.reference) ||
          !text(r.operations, 200),
      )
    )
      throw Error("Invalid agent access summary");
    const key = JSON.stringify([row.projectId, row.actor]);
    if (seen.has(key)) throw Error("Duplicate agent access summary");
    seen.add(key);
  }
  return entries;
}
export function agentAccessFor(entries, projectId, actor, now = Date.now()) {
  const row = validateAgentAccess(entries).find(
    (r) => r.projectId === projectId && r.actor === actor,
  );
  return row && (row.expiresAt === undefined || Date.parse(row.expiresAt) > now) ? row : null;
}
export function formatAgentAccess(row) {
  if (!row) return "";
  validateAgentAccess([row]);
  return [
    "Assigned access (existing scope):",
    row.email && `Email: ${row.email}.`,
    ...row.resources.map((r) => `${r.reference}: ${r.operations}.`),
    `Technical contact: ${row.technicalContact}. Use these grants for this assignment; resolve technical dependencies with the contact.`,
  ]
    .filter(Boolean)
    .join(" ");
}
