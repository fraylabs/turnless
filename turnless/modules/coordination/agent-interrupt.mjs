// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { createHash } from "node:crypto";
import { canonical, requireHiringAuthority, isWorkerRole } from "./roster.mjs";
import { endDelivery, startedDeliveries } from "./delivery.mjs";
function install(store) {
  store.db.exec(`CREATE TABLE IF NOT EXISTS turnless_agent_interrupts (
    actor TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL, project_id TEXT NOT NULL,
    thread_id TEXT NOT NULL, turn_id TEXT, command_id TEXT NOT NULL, created_at TEXT NOT NULL,
    ready INTEGER NOT NULL DEFAULT 0, settled INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(actor,key))`);
}
const view = (row) => ({
  actor: row.actor,
  key: row.key,
  projectId: row.project_id,
  threadId: row.thread_id,
  turnId: row.turn_id,
  commandId: row.command_id,
  createdAt: row.created_at,
  ready: Boolean(row.ready),
  settled: Boolean(row.settled),
});
const hash = (value) => createHash("sha256").update(value).digest("hex");
export function recordAgentInterrupt(store, principal, input, turnId) {
  const { projects, administrator } = requireHiringAuthority(store, principal);
  const target = principal.rosterThreads.find(
    (t) => t.id === input.threadId && projects.has(t.projectId) && !t.deletedAt,
  );
  if (!target) throw Error("Agent interrupt requires a native roster member");
  const metadata = store.db
    .prepare("SELECT * FROM turnless_agent_roster WHERE project_id=? AND native_thread_id=?")
    .get(target.projectId, target.id);
  if (!metadata) throw Error("Agent interrupt requires a roster member");
  if (
    !administrator &&
    (!isWorkerRole(metadata.role) || metadata.reports_to !== principal.nativeThreadId)
  )
    throw Error("Agent owners may interrupt only workers that report to them");
  install(store);
  const digest = hash(JSON.stringify(canonical(input)));
  return store.tx(() => {
    const prior = store.db
      .prepare("SELECT * FROM turnless_agent_interrupts WHERE actor=? AND key=?")
      .get(principal.nativeThreadId, input.key);
    if (prior) {
      if (prior.digest !== digest)
        throw Error("Agent interrupt idempotency conflict: key already used for another request");
      return view(prior);
    }
    const commandId = `turnless:agent-interrupt:${hash(`${principal.nativeThreadId}\0${input.key}`)}`;
    store.db
      .prepare(
        "INSERT INTO turnless_agent_interrupts(actor,key,digest,project_id,thread_id,turn_id,command_id,created_at,settled) VALUES(?,?,?,?,?,?,?,?,?)",
      )
      .run(
        principal.nativeThreadId,
        input.key,
        digest,
        target.projectId,
        target.id,
        turnId,
        commandId,
        store.now(),
        turnId ? 0 : 1,
      );
    return view(
      store.db
        .prepare("SELECT * FROM turnless_agent_interrupts WHERE actor=? AND key=?")
        .get(principal.nativeThreadId, input.key),
    );
  });
}
// Queue the caller's normal message first, so it rides with the next task.
export function readyAgentInterrupt(store, operation) {
  return store.tx(() => {
    const row = store.db
      .prepare("SELECT * FROM turnless_agent_interrupts WHERE actor=? AND key=?")
      .get(operation.actor, operation.key);
    if (row.ready || !row.turn_id) return;
    for (const delivery of startedDeliveries(store, row.project_id)) {
      if (
        delivery.threadId !== row.thread_id ||
        (delivery.turnId && delivery.turnId !== row.turn_id)
      )
        continue;
      endDelivery(store, delivery.eventId, {
        cause: "The owner interrupted the turn",
        counts: false,
        revivable: true,
      });
    }
    store.db
      .prepare("UPDATE turnless_agent_interrupts SET ready=1 WHERE actor=? AND key=?")
      .run(row.actor, row.key);
  });
}
export const INTERRUPT_STOP_MS = 2 * 60_000;
// Durable across restart; an old operation can never stop a new turn.
export async function settleAgentInterrupts(store, projectId, threads, now, dispatch) {
  install(store);
  for (const row of store.db
    .prepare("SELECT * FROM turnless_agent_interrupts WHERE project_id=? AND ready=1 AND settled=0")
    .all(projectId)) {
    const thread = threads.find((t) => t.id === row.thread_id);
    const running =
      thread?.session?.activeTurnId === row.turn_id ||
      (thread?.latestTurn?.turnId === row.turn_id && thread.latestTurn.state === "running");
    if (!running) {
      store.db
        .prepare("UPDATE turnless_agent_interrupts SET settled=1 WHERE actor=? AND key=?")
        .run(row.actor, row.key);
      continue;
    }
    await dispatch(
      now - Date.parse(row.created_at) >= INTERRUPT_STOP_MS
        ? "thread.session.stop"
        : "thread.turn.interrupt",
      view(row),
    );
  }
}
