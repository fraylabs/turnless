// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Receipts before a retry. A step that sends, pays, posts or deploys must not
// run twice, and a retry is often a fresh run of the same seat. Before the step
// the seat (or any run acting as it) looks its chosen key up; after the step it
// records what it did under that key. The first receipt for a key is kept: a
// second record answers with the first. Receipts are rows on the Board, so they
// survive a relaunch, and each names the run and the work item it belongs to.
import { installed } from "./roster.mjs";
import { resolveWorkItem } from "./issues.mjs";

const KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DONE_MAX = 2000;

export function installStepReceiptSchema(store) {
  store.db.exec(`CREATE TABLE IF NOT EXISTS turnless_step_receipts (
    actor TEXT NOT NULL, key TEXT NOT NULL, done TEXT NOT NULL,
    run_id TEXT, issue INTEGER, recorded_at TEXT NOT NULL,
    PRIMARY KEY(actor, key))`);
  store.db.exec(
    "CREATE INDEX IF NOT EXISTS turnless_step_receipts_run ON turnless_step_receipts(run_id)",
  );
  store.db.exec(
    "CREATE INDEX IF NOT EXISTS turnless_step_receipts_issue ON turnless_step_receipts(issue)",
  );
}

const view = (row) => ({
  key: row.key,
  done: row.done,
  recordedAt: row.recorded_at,
  ...(row.run_id ? { run: row.run_id } : {}),
  ...(row.issue !== null ? { issue: row.issue } : {}),
});

function runIssue(store, runId) {
  if (!runId || !installed(store, "turnless_agent_runs")) return null;
  const columns = store.db.prepare("PRAGMA table_info(turnless_agent_runs)").all();
  if (!columns.some((column) => column.name === "issue")) return null;
  return store.db.prepare("SELECT issue FROM turnless_agent_runs WHERE run_id=?").get(runId)?.issue ?? null;
}

/**
 * Looks a receipt up ({key}) or records one ({key, done}). `principal.actor` is
 * the seat (a run acts as its seat, so a later run of the same seat sees it);
 * `principal.agentRunId` is set when a run calls.
 */
export function reconcileStepReceipt(store, principal, input) {
  const key = typeof input?.key === "string" ? input.key : "";
  if (!KEY.test(key))
    throw Error("A receipt key is letters, digits and . _ : - (at most 128), starting with a letter or digit");
  const find = () =>
    installed(store, "turnless_step_receipts")
      ? store.db.prepare("SELECT * FROM turnless_step_receipts WHERE actor=? AND key=?").get(principal.actor, key)
      : undefined;
  if (input.done === undefined) {
    const row = find();
    return row ? { key, found: true, receipt: view(row) } : { key, found: false };
  }
  if (typeof input.done !== "string" || !input.done.trim())
    throw Error("A receipt's done says what the step did (e.g. the post's URL or the payment ID)");
  if (input.done.length > DONE_MAX) throw Error(`A receipt's done is at most ${DONE_MAX} characters`);
  return store.tx(() => {
    const prior = find();
    if (prior) return { key, recorded: false, found: true, receipt: view(prior) };
    const runId = principal.agentRunId ?? null;
    const issue =
      runIssue(store, runId) ??
      resolveWorkItem(store, principal, { issue: input.issue })?.issue ??
      null;
    installStepReceiptSchema(store);
    store.db
      .prepare("INSERT INTO turnless_step_receipts VALUES(?,?,?,?,?,?)")
      .run(principal.actor, key, input.done.trim(), runId, issue, store.now());
    return { key, recorded: true, found: true, receipt: view(find()) };
  });
}

/** Receipts recorded by one run, oldest first. */
export function runReceipts(store, runId) {
  if (!installed(store, "turnless_step_receipts")) return [];
  return store.db
    .prepare("SELECT * FROM turnless_step_receipts WHERE run_id=? ORDER BY recorded_at, rowid")
    .all(runId)
    .map(view);
}

/** Receipts on one work item, oldest first. */
export function itemReceipts(store, issue) {
  if (!installed(store, "turnless_step_receipts")) return [];
  return store.db
    .prepare("SELECT * FROM turnless_step_receipts WHERE issue=? ORDER BY recorded_at, rowid")
    .all(issue)
    .map(view);
}
