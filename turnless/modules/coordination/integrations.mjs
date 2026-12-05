// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Integrations record: what the company is connected to and which accounts it has,
// shown to a person on the Integrations page. Agents keep it current with
// integration.put as they set things up. It holds identities and locations, never
// secrets: a value that looks like a credential is refused.
import { assignTask } from "./tasks.mjs";

export const INTEGRATION_HEALTH = ["working", "expiring", "failing"];
const TEXT_LIMIT = 300;
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
// Token prefixes, JWTs and long hex: the shapes credentials take.
const SECRET_SHAPE =
  /\b(?:sk|pk|rk|ghp|gho|ghs|xox[bpa])[-_][A-Za-z0-9_-]{12,}|\beyJ[A-Za-z0-9_-]{10,}\.|\b[a-f0-9]{32,}\b/;

export function installIntegrationSchema(store) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS turnless_integrations (
      project_id TEXT NOT NULL, id TEXT NOT NULL, service TEXT NOT NULL, name TEXT NOT NULL,
      identity TEXT, account TEXT, purpose TEXT, health TEXT NOT NULL,
      expires_at TEXT, last_used_at TEXT, cost TEXT, added_by TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(project_id,id));
  `);
}

const toText = (value, label) => {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw Error(`${label} must be text`);
  const trimmed = value.trim();
  if (trimmed.length > TEXT_LIMIT) throw Error(`${label} is over ${TEXT_LIMIT} characters`);
  if (SECRET_SHAPE.test(trimmed))
    throw Error(
      `${label} looks like a credential. Record the identity or where it is kept, never the secret itself`,
    );
  return trimmed;
};

/** Validates an integration.put request and returns the stored shape. */
export function normalizeIntegration(input) {
  if (typeof input.id !== "string" || !ID_PATTERN.test(input.id))
    throw Error("Integration ID must be lowercase letters, digits and dashes, up to 64 characters");
  const service = toText(input.service, "Service");
  const name = toText(input.name, "Name");
  if (!service || !name) throw Error("Integration needs a service and a name");
  if (!INTEGRATION_HEALTH.includes(input.health))
    throw Error("Health must be working, expiring or failing");
  return {
    id: input.id,
    service,
    name,
    identity: toText(input.identity, "Identity"),
    account: toText(input.account, "Account"),
    purpose: toText(input.purpose, "Purpose"),
    health: input.health,
    expiresAt: toText(input.expiresAt, "Expires at"),
    lastUsedAt: toText(input.lastUsedAt, "Last used"),
    cost: toText(input.cost, "Cost"),
  };
}

/**
 * Records or updates one integration for the company. A red entry (expiring or
 * failing) gets one To-do; the To-do's ID is fixed to the entry, so a retry or a
 * second red update never makes a duplicate.
 */
export function putIntegration(store, principal, input) {
  installIntegrationSchema(store);
  const entry = normalizeIntegration(input);
  const now = store.now();
  store.db
    .prepare(
      `INSERT INTO turnless_integrations
        (project_id,id,service,name,identity,account,purpose,health,expires_at,last_used_at,cost,added_by,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(project_id,id) DO UPDATE SET service=excluded.service, name=excluded.name,
        identity=excluded.identity, account=excluded.account, purpose=excluded.purpose,
        health=excluded.health, expires_at=excluded.expires_at, last_used_at=excluded.last_used_at,
        cost=excluded.cost, updated_at=excluded.updated_at`,
    )
    .run(
      principal.projectId,
      entry.id,
      entry.service,
      entry.name,
      entry.identity,
      entry.account,
      entry.purpose,
      entry.health,
      entry.expiresAt,
      entry.lastUsedAt,
      entry.cost,
      principal.actor,
      now,
    );
  const todo = entry.health === "working" ? null : openRedTodo(store, principal, entry);
  return { entry: readIntegration(store, principal.projectId, entry.id), todo };
}

/**
 * Assigns red integration work to its recording seat. An existing legacy
 * integration-* To-do stays intact; new red entries are handled by an agent.
 */
function openRedTodo(store, principal, entry) {
  const legacy = store.db
    .prepare(
      `SELECT t.state
      FROM messages m
      LEFT JOIN turnless_tasks t ON t.id=m.id
      WHERE m.id=?`,
    )
    .get(`integration-${entry.id}`);
  if (legacy?.state === "waiting") return `integration-${entry.id}`;

  const id = `integration-agent-${entry.id}`;
  const existing = store.db.prepare("SELECT state FROM turnless_tasks WHERE id=?").get(id);
  if (existing) return existing.state === "done" ? null : id;

  const addedBy = store.db
    .prepare("SELECT added_by FROM turnless_integrations WHERE project_id=? AND id=?")
    .get(principal.projectId, entry.id)?.added_by;
  const owner = activeIntegrationOwner(store, principal.projectId, addedBy, principal.recoverySeat);
  const title = `Restore ${entry.service} integration`;
  const health = entry.health === "failing" ? "failing" : "expiring soon";
  const body = [
    `The ${entry.service} integration is ${health}. Investigate it and restore service.`,
    `Recorded name: ${entry.name}`,
    entry.purpose ? `Purpose: ${entry.purpose}` : null,
    entry.account ? `Account: ${entry.account}` : null,
    entry.identity ? `Identity: ${entry.identity}` : null,
    entry.expiresAt ? `Expires at: ${entry.expiresAt}` : null,
    "If recovery requires a specific human-only step, create a focused To-do for that step.",
  ].filter(Boolean).join("\n");
  const memberIds = new Set(principal.memberIds ?? []);
  memberIds.add(owner);
  assignTask(store, { ...principal, memberIds: [...memberIds] }, {
    command: "task.assign",
    key: id,
    id,
    owner,
    title,
    body,
    summary: `Restore the ${entry.service} integration.`,
  });
  return id;
}

function activeIntegrationOwner(store, projectId, addedBy, recoverySeat) {
  const rosterInstalled = store.db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='turnless_agent_roster'")
    .get();
  if (rosterInstalled) {
    const recorded = store.db.prepare(`
      SELECT coalesce(m.actor, r.native_thread_id) AS actor
      FROM turnless_agent_roster r
      LEFT JOIN turnless_task_members m
        ON m.project_id=r.project_id AND m.native_thread_id=r.native_thread_id
      WHERE r.project_id=? AND r.lifecycle='active'
        AND (r.native_thread_id=? OR m.actor=?)
      LIMIT 1`).get(projectId, addedBy, addedBy)?.actor;
    if (recorded && store.resolveRecipient(recorded) === recorded) return recorded;
  } else if (store.resolveRecipient(addedBy) === addedBy) {
    return addedBy;
  }

  if (recoverySeat === undefined)
    throw Error("Set a recovery seat in company/service-seats.json before assigning integration recovery");
  const recovery = rosterInstalled && store.db.prepare(`
    SELECT coalesce(m.actor, r.native_thread_id) AS actor
    FROM turnless_agent_roster r
    LEFT JOIN turnless_task_members m
      ON m.project_id=r.project_id AND m.native_thread_id=r.native_thread_id
    WHERE r.project_id=? AND r.lifecycle='active' AND r.native_thread_id=?
    LIMIT 1`).get(projectId, recoverySeat)?.actor;
  const fallback = recovery || recoverySeat;
  if (store.resolveRecipient(fallback) !== fallback)
    throw Error("The configured seat is not an available recipient for integration recovery");
  return fallback;
}

function readIntegration(store, projectId, id) {
  const row = store.db
    .prepare("SELECT * FROM turnless_integrations WHERE project_id=? AND id=?")
    .get(projectId, id);
  return row ? toEntry(store, row) : null;
}

// Agents show by their name, never their thread ID.
const agentName = (store, threadId) =>
  store.db.prepare("SELECT title FROM recipients WHERE id=?").get(threadId)?.title ?? threadId;

const toEntry = (store, row) => ({
  id: row.id,
  service: row.service,
  name: row.name,
  identity: row.identity,
  account: row.account,
  purpose: row.purpose,
  health: row.health,
  expiresAt: row.expires_at,
  lastUsedAt: row.last_used_at,
  cost: row.cost,
  addedBy: agentName(store, row.added_by),
  updatedAt: row.updated_at,
});

/** The company's integrations, grouped by service. Read-only; empty before any put. */
export function listIntegrations(store, principal) {
  installIntegrationSchema(store);
  return store.db
    .prepare("SELECT * FROM turnless_integrations WHERE project_id=? ORDER BY service, name, id")
    .all(principal.projectId)
    .map((row) => toEntry(store, row));
}
