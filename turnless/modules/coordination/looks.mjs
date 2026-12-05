// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// An agent's character look, chosen once when it is hired: the colour family and
// body shape the active team uses least, so teammates don't look alike. Existing
// agents without a stored look get one from the app, avoiding the stored ones.
const installed = (store, table) =>
  Boolean(store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(table));

export const LOOK_FAMILIES = 6;
export const LOOK_SHAPES = 3;

export function installLookSchema(store) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS turnless_agent_looks (
      project_id TEXT NOT NULL, native_thread_id TEXT NOT NULL,
      family INTEGER NOT NULL, shape INTEGER NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(project_id,native_thread_id));
  `);
}

/**
 * Stored looks by native thread ID: active members only (what a new hire avoids),
 * or every member, off ones included (what the app shows). Read-only; empty before
 * any hire.
 */
export function readLooks(store, { includeOff = false } = {}) {
  if (!installed(store, "turnless_agent_looks")) return new Map();
  const active =
    !includeOff && installed(store, "turnless_agent_roster")
      ? `AND EXISTS (SELECT 1 FROM turnless_agent_roster r WHERE r.project_id=l.project_id
        AND r.native_thread_id=l.native_thread_id AND r.lifecycle='active')`
      : "";
  return new Map(
    store.db
      .prepare(
        `SELECT native_thread_id AS id, family, shape FROM turnless_agent_looks l WHERE 1 ${active}`,
      )
      .all()
      .map((row) => [row.id, { family: row.family, shape: row.shape }]),
  );
}

const spread = (seed) => {
  let value = 2166136261;
  for (let index = 0; index < seed.length; index += 1) {
    value ^= seed.charCodeAt(index);
    value = Math.imul(value, 16777619);
  }
  return value >>> 0;
};

/** Picks the least-used family, then the least-used shape in it; ties go by the thread ID. */
export function chooseLook(used, seed) {
  const families = Array.from({ length: LOOK_FAMILIES }, (_, family) => family);
  const familyCount = (family) => used.filter((look) => look.family === family).length;
  const offset = spread(seed);
  const rotate = (list) => list.map((_, i) => list[(i + offset) % list.length]);
  const family = rotate(families).reduce((best, next) =>
    familyCount(next) < familyCount(best) ? next : best,
  );
  const shapes = rotate(Array.from({ length: LOOK_SHAPES }, (_, shape) => shape));
  const shapeCount = (shape) => used.filter((look) => look.shape === shape).length;
  const sameFamily = (shape) =>
    used.filter((look) => look.family === family && look.shape === shape).length;
  const shape = shapes.reduce((best, next) =>
    sameFamily(next) < sameFamily(best) ||
    (sameFamily(next) === sameFamily(best) && shapeCount(next) < shapeCount(best))
      ? next
      : best,
  );
  return { family, shape };
}

/** Called once at hire; a retry keeps the first look. */
export function assignLook(store, projectId, threadId, used = null) {
  installLookSchema(store);
  const existing = store.db
    .prepare(
      "SELECT family, shape FROM turnless_agent_looks WHERE project_id=? AND native_thread_id=?",
    )
    .get(projectId, threadId);
  if (existing) return { family: existing.family, shape: existing.shape };
  const look = chooseLook(used ?? [...readLooks(store).values()], threadId);
  store.db
    .prepare("INSERT OR IGNORE INTO turnless_agent_looks VALUES(?,?,?,?,?)")
    .run(projectId, threadId, look.family, look.shape, new Date().toISOString());
  return look;
}

/**
 * Stores a look for every member that has none (agents hired before looks were
 * stored, or enrolled by roster.put), so the app never has to work one out and a
 * member's face never changes when someone is hired later. It makes the app's own
 * choice: thread-ID order, counting every member's look, off ones included, so
 * nobody's face changes on upgrade.
 */
export function backfillLooks(store) {
  if (!installed(store, "turnless_agent_roster")) return 0;
  installLookSchema(store);
  const missing = store.db
    .prepare(
      `SELECT r.project_id AS projectId, r.native_thread_id AS threadId FROM turnless_agent_roster r
      WHERE NOT EXISTS (SELECT 1 FROM turnless_agent_looks l
        WHERE l.project_id=r.project_id AND l.native_thread_id=r.native_thread_id)
      ORDER BY r.native_thread_id`,
    )
    .all();
  const used = store.db
    .prepare(
      `SELECT l.family, l.shape FROM turnless_agent_looks l JOIN turnless_agent_roster r
      ON r.project_id=l.project_id AND r.native_thread_id=l.native_thread_id`,
    )
    .all()
    .map((row) => ({ family: row.family, shape: row.shape }));
  for (const member of missing)
    used.push(assignLook(store, member.projectId, member.threadId, used));
  return missing.length;
}
