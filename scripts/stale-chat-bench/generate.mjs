#!/usr/bin/env node
// Synthetic data for the stale-chat bench. Lorem text only; no real data.
//
//   node generate.mjs state  --db <state.sqlite> --manifest <out.json> [--scale 1]
//     Appends orchestration events (projects, stale/fresh/filler threads) to a
//     freshly migrated state DB. Projections are left to the server's own
//     bootstrap on the next start, so they are built by the real projectors.
//
//   node generate.mjs boards --board-root <dir> --manifest <manifest.json> [--posts 19000]
//     After the server has created the company Board (startup reconcile), gives
//     every project its own copy of that Board and fills it with posts/tasks.
import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const command = args[0];
const opt = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? fallback : args[index + 1];
};

// Deterministic PRNG so runs are comparable.
let seed = Number(opt("seed", "20261028")) >>> 0;
const rand = () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const WORDS =
  "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua enim ad minim veniam quis nostrud exercitation ullamco laboris nisi aliquip ex ea commodo consequat duis aute irure in reprehenderit voluptate velit esse cillum fugiat nulla pariatur excepteur sint occaecat cupidatat non proident sunt culpa qui officia deserunt mollit anim id est laborum".split(
    " ",
  );
const LOREM = (() => {
  const parts = [];
  let size = 0;
  while (size < 1 << 20) {
    const word = WORDS[Math.floor(rand() * WORDS.length)];
    parts.push(word);
    size += word.length + 1;
  }
  return parts.join(" ");
})();
const lorem = (bytes) => {
  bytes = Math.max(1, Math.round(bytes));
  let out = "";
  while (out.length < bytes) {
    const take = Math.min(bytes - out.length, LOREM.length - 1);
    const start = Math.floor(rand() * (LOREM.length - take));
    out += LOREM.slice(start, start + take);
  }
  return out;
};
const uuid = () => crypto.randomUUID();
const iso = (ms) => new Date(ms).toISOString();
const DAY = 86_400_000;

function generateState() {
  const dbPath = opt("db");
  const manifestPath = opt("manifest");
  const scale = Number(opt("scale", "1"));
  if (!dbPath || !manifestPath) throw new Error("--db and --manifest are required");
  const now = Date.now();
  const cutoff = now - 4 * DAY;

  const projects = Array.from({ length: 17 }, (_, i) => ({
    id: `bench-project-${String(i + 1).padStart(2, "0")}`,
    title: `Bench project ${i + 1}`,
    createdAt: now - 90 * DAY + i * 60_000,
  }));

  // Each turn: user msg, turn-start, session running, activities, streaming
  // deltas, final assistant msg, diff, session ready.
  const threads = [];
  const mkThread = (spec) => {
    const thread = { ...spec, id: spec.id ?? `bench-thread-${uuid()}`, turns: [] };
    threads.push(thread);
    return thread;
  };
  const staleSpecs = [
    // Shapes of the three stale threads in the loaded pass on real state.
    { label: "stale-1", events: 30_000, payloadBytes: 100e6 },
    { label: "stale-2", events: 31_000, payloadBytes: 400e6 },
    { label: "stale-3", events: 35_000, payloadBytes: 40e6 },
  ];
  const ACT = 18;
  const DELTA = 12;
  const perTurn = 6 + ACT + DELTA;
  for (const [i, spec] of staleSpecs.entries()) {
    const turns = Math.round(spec.events / perTurn);
    const t = mkThread({
      id: `bench-${spec.label}`,
      label: spec.label,
      projectId: projects[i].id,
      title: `Stale agent ${i + 1}`,
      createdAt: now - 60 * DAY,
      activities: ACT,
      deltas: DELTA,
      activityBytes: (spec.payloadBytes * scale) / (turns * ACT),
    });
    // 70% of turns before the cutoff, 30% in the last 4 days.
    const before = Math.round(turns * 0.7);
    for (let k = 0; k < turns; k++) {
      const at =
        k < before
          ? t.createdAt + ((cutoff - t.createdAt - 3_600_000) * k) / before
          : cutoff + ((now - cutoff - 3_600_000) * (k - before)) / (turns - before);
      t.turns.push(at);
    }
  }
  const fresh = mkThread({
    id: "bench-fresh",
    label: "fresh",
    projectId: projects[3].id,
    title: "Fresh control agent",
    createdAt: now - 3 * 3_600_000,
    activities: 6,
    deltas: 6,
    activityBytes: 4_000,
  });
  for (let k = 0; k < 20; k++) fresh.turns.push(fresh.createdAt + k * 8 * 60_000);
  const filler = [];
  for (let i = 0; i < 300; i++) {
    const project = projects[i % projects.length];
    const created = now - (5 + rand() * 80) * DAY;
    const t = mkThread({
      projectId: project.id,
      title: `Filler agent ${i + 1}`,
      createdAt: created,
      activities: 2,
      deltas: 2,
      activityBytes: 1_500,
      archived: i % 3 === 0,
    });
    for (let k = 0; k < 3; k++) t.turns.push(created + k * 20 * 60_000);
    filler.push(t);
  }

  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=OFF;");
  const head = db.prepare("SELECT COALESCE(MAX(sequence),0) AS s FROM orchestration_events").get().s;
  if (head !== 0) throw new Error(`State DB already has ${head} events; generate into a fresh one`);
  const insert = db.prepare(`INSERT INTO orchestration_events
    (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, command_id,
     causation_event_id, correlation_id, actor_kind, payload_json, metadata_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  const versions = new Map();
  const stats = new Map();
  const append = (kind, streamId, type, atMs, actor, commandId, payload, metadata = {}) => {
    const key = `${kind}:${streamId}`;
    const version = versions.get(key) ?? 0;
    versions.set(key, version + 1);
    const payloadJson = JSON.stringify(payload);
    const r = insert.run(
      uuid(),
      kind,
      streamId,
      version,
      type,
      iso(atMs),
      commandId,
      null,
      commandId,
      actor,
      payloadJson,
      JSON.stringify(metadata),
    );
    const s = stats.get(streamId) ?? { events: 0, bytes: 0 };
    s.events += 1;
    s.bytes += payloadJson.length;
    stats.set(streamId, s);
    return Number(r.lastInsertRowid);
  };
  const model = { instanceId: "codex", model: "gpt-5-codex" };

  // Build a global, time-ordered list of steps so sequences interleave like real use.
  const steps = [];
  for (const p of projects) steps.push({ at: p.createdAt, kind: "project", p });
  for (const t of threads) {
    steps.push({ at: t.createdAt, kind: "thread", t });
    t.turns.forEach((at, index) => steps.push({ at, kind: "turn", t, index }));
    if (t.archived) steps.push({ at: t.turns.at(-1) + 3_600_000, kind: "archive", t });
  }
  steps.sort((a, b) => a.at - b.at);

  const messageSeqs = new Map(); // threadId -> [{seq, atMs}] for message-sent events
  const noteMessage = (threadId, seq, atMs) => {
    const list = messageSeqs.get(threadId) ?? [];
    list.push({ seq, atMs });
    messageSeqs.set(threadId, list);
  };
  db.exec("BEGIN");
  let written = 0;
  for (const step of steps) {
    if (step.kind === "project") {
      const p = step.p;
      append("project", p.id, "project.created", p.createdAt, "client", `cmd-${uuid()}`, {
        projectId: p.id,
        title: p.title,
        workspaceRoot: `/synthetic/${p.id}`,
        defaultModelSelection: model,
        scripts: [],
        createdAt: iso(p.createdAt),
        updatedAt: iso(p.createdAt),
      });
    } else if (step.kind === "thread") {
      const t = step.t;
      append("thread", t.id, "thread.created", t.createdAt, "client", `cmd-${uuid()}`, {
        threadId: t.id,
        projectId: t.projectId,
        title: t.title,
        modelSelection: model,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt: iso(t.createdAt),
        updatedAt: iso(t.createdAt),
      });
    } else if (step.kind === "archive") {
      const t = step.t;
      append("thread", t.id, "thread.archived", step.at, "client", `cmd-${uuid()}`, {
        threadId: t.id,
        archivedAt: iso(step.at),
        updatedAt: iso(step.at),
      });
    } else {
      const t = step.t;
      let at = step.at;
      const tick = () => (at += 1_000);
      const turnId = `turn-${uuid()}`;
      const userMessageId = `msg-${uuid()}`;
      const assistantMessageId = `msg-${uuid()}`;
      const userCmd = `cmd-${uuid()}`;
      noteMessage(
        t.id,
        append("thread", t.id, "thread.message-sent", at, "client", userCmd, {
          threadId: t.id,
          messageId: userMessageId,
          role: "user",
          text: lorem(300 + rand() * 1500),
          attachments: [],
          turnId: null,
          streaming: false,
          createdAt: iso(at),
          updatedAt: iso(at),
        }),
        at,
      );
      append("thread", t.id, "thread.turn-start-requested", tick(), "client", userCmd, {
        threadId: t.id,
        messageId: userMessageId,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdAt: iso(at),
      });
      const session = (status, activeTurnId) => ({
        threadId: t.id,
        session: {
          threadId: t.id,
          status,
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId,
          lastError: null,
          updatedAt: iso(at),
        },
      });
      append(
        "thread",
        t.id,
        "thread.session-set",
        tick(),
        "server",
        `server:provider-session-set:${uuid()}`,
        session("running", turnId),
      );
      const providerMeta = { providerTurnId: `provider-${turnId}`, adapterKey: "codex" };
      for (let a = 0; a < t.activities; a++) {
        const size = t.activityBytes * (0.5 + rand());
        append(
          "thread",
          t.id,
          "thread.activity-appended",
          tick(),
          "provider",
          `provider:${uuid()}`,
          {
            threadId: t.id,
            activity: {
              id: `act-${uuid()}`,
              tone: "tool",
              kind: "tool.completed",
              summary: "Ran command",
              payload: {
                itemType: "command_execution",
                status: "completed",
                title: "bash",
                detail: lorem(size),
              },
              turnId,
              createdAt: iso(at),
            },
          },
          { ...providerMeta, providerItemId: `item-${uuid()}` },
        );
      }
      for (let d = 0; d < t.deltas; d++) {
        const r = append(
          "thread",
          t.id,
          "thread.message-sent",
          tick(),
          "provider",
          `provider:${uuid()}`,
          {
            threadId: t.id,
            messageId: assistantMessageId,
            role: "assistant",
            text: lorem(150 + rand() * 300) + " ",
            turnId,
            streaming: true,
            createdAt: iso(step.at),
            updatedAt: iso(at),
          },
          providerMeta,
        );
        noteMessage(t.id, r, at);
      }
      noteMessage(
        t.id,
        append(
          "thread",
          t.id,
          "thread.message-sent",
          tick(),
          "provider",
          `provider:${uuid()}`,
          {
            threadId: t.id,
            messageId: assistantMessageId,
            role: "assistant",
            text: "",
            turnId,
            streaming: false,
            createdAt: iso(step.at),
            updatedAt: iso(at),
          },
          providerMeta,
        ),
        at,
      );
      append("thread", t.id, "thread.turn-diff-completed", tick(), "provider", `provider:${uuid()}`, {
        threadId: t.id,
        turnId,
        checkpointTurnCount: step.index + 1,
        checkpointRef: `refs/t3/checkpoints/${t.id}/turn/${step.index + 1}`,
        status: "ready",
        files: [{ path: `src/file-${step.index % 40}.ts`, kind: "modified", additions: 3, deletions: 1 }],
        assistantMessageId,
        completedAt: iso(at),
      });
      append(
        "thread",
        t.id,
        "thread.session-set",
        tick(),
        "server",
        `server:provider-session-set:${uuid()}`,
        session("ready", null),
      );
    }
    written += 1;
    if (written % 500 === 0) {
      db.exec("COMMIT");
      db.exec("BEGIN");
    }
  }
  db.exec("COMMIT");
  const totalHead = db.prepare("SELECT MAX(sequence) AS s FROM orchestration_events").get().s;
  db.close();

  const cases = [];
  for (const t of threads.filter((x) => x.label)) {
    const list = messageSeqs.get(t.id);
    const target = list.at(-1).seq;
    // Fresh control: last seen two turns ago (a small bounded replay).
    const seen = t.label === "fresh" ? list.at(-1 - 2 * (t.deltas + 2)) : list.filter((m) => m.atMs <= cutoff).at(-1);
    const afterSequence = seen.seq;
    const s = stats.get(t.id);
    cases.push({
      label: t.label,
      threadId: t.id,
      projectId: t.projectId,
      afterSequence,
      targetSequence: target,
      isFresh: t.label === "fresh",
      stalenessDays: t.label === "fresh" ? 0 : 4,
      threadEvents: s.events,
      threadPayloadBytes: s.bytes,
    });
  }
  const manifest = {
    generatedAt: iso(now),
    cutoff: iso(cutoff),
    scale,
    head: totalHead,
    projects: projects.map(({ id, title }) => ({ id, title })),
    agents: filler.filter((t) => !t.archived).map((t) => ({ threadId: t.id, projectId: t.projectId })),
    cases,
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(
    JSON.stringify({ head: totalHead, cases: cases.map(({ label, threadEvents, threadPayloadBytes, afterSequence, targetSequence }) => ({ label, threadEvents, threadPayloadBytes, afterSequence, targetSequence })) }),
  );
}

function generateBoards() {
  const root = opt("board-root");
  const manifest = JSON.parse(fs.readFileSync(opt("manifest"), "utf8"));
  const totalPosts = Number(opt("posts", "19000"));
  const profileFile = path.join(root, "board-view.json");
  const profile = JSON.parse(fs.readFileSync(profileFile, "utf8"));
  if (profile.version !== "turnless.board-view.v2" || profile.projects.length === 0)
    throw new Error("Expected the server to have created the company Board first");
  const template = profile.projects[0].database;
  const boards = path.dirname(template);
  // A clean template: an empty Board with the server's full schema.
  const templateCopy = path.join(boards, ".template.sqlite");
  {
    const db = new DatabaseSync(template);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    fs.copyFileSync(template, templateCopy);
  }
  const entries = [];
  const perProject = Math.ceil(totalPosts / manifest.projects.length);
  const now = Date.now();
  let posts = 0;
  for (const project of manifest.projects) {
    const file = path.join(boards, `${project.id}.sqlite`);
    if (file !== template) fs.copyFileSync(templateCopy, file);
    fs.chmodSync(file, 0o600);
    const db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
    db.exec("BEGIN");
    db.prepare("DELETE FROM turnless_task_projects").run();
    db.prepare("INSERT INTO turnless_task_projects VALUES(?,1)").run(project.id);
    const agents = manifest.agents.filter((a) => a.projectId === project.id).slice(0, 12);
    const actors = agents.map((a) => `agent-${a.threadId}`);
    const addRecipient = db.prepare("INSERT OR IGNORE INTO recipients VALUES(?,?,?,0)");
    addRecipient.run("human:desktop", "Fixture Owner", "human:desktop");
    for (const [i, a] of agents.entries()) {
      addRecipient.run(actors[i], `Agent ${i + 1}`, actors[i]);
      db.prepare("INSERT OR IGNORE INTO turnless_task_members VALUES(?,?,?)").run(project.id, actors[i], a.threadId);
      db.prepare("INSERT OR IGNORE INTO turnless_agent_roster VALUES(?,?,?,?,?,1)").run(
        project.id,
        a.threadId,
        i === 0 ? "Owner" : "Worker",
        i === 0 ? null : agents[0].threadId,
        "active",
      );
    }
    const msg = db.prepare("INSERT INTO messages VALUES(?,?,?,?,?,?,?,?,?,0,?,NULL,'{}')");
    const rev = db.prepare("INSERT INTO revisions VALUES(?,?,?,?,?,?)");
    const mr = db.prepare("INSERT INTO message_recipients VALUES(?,?,?)");
    const job = db.prepare("INSERT INTO jobs (id,message_id,revision,recipient_id,state,attempts,next_at) VALUES(?,?,?,?,?,1,0)");
    const coord = db.prepare("INSERT INTO turnless_coordination_messages VALUES(?,?,?,1)");
    const task = db.prepare(
      "INSERT INTO turnless_tasks (id,project_id,owner,state,version,question,result,summary,updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
    );
    const taskEvent = db.prepare("INSERT INTO turnless_task_events VALUES(?,?,?,?,?,?,NULL)");
    const hist = db.prepare("INSERT INTO history VALUES(?,?,?,?,?)");
    for (let n = 0; n < perProject && posts < totalPosts; n++, posts++) {
      const id = `post-${project.id}-${n}`;
      const at = iso(now - (perProject - n) * 600_000);
      const author = actors[n % actors.length];
      const recipient = actors[(n + 1) % actors.length];
      const isTask = n % 5 < 2;
      const title = lorem(30 + rand() * 50);
      const revisions = 1 + (n % 4 === 0 ? 1 : 0);
      msg.run(id, title, author, revisions, at, at, null, isTask ? recipient : null, isTask ? "done" : "open", isTask ? "assignment" : "message");
      for (let r = 1; r <= revisions; r++) rev.run(id, r, lorem(400 + rand() * 2500), title, at, author);
      mr.run(id, recipient, revisions);
      job.run(`job-${id}`, id, revisions, recipient, n % 2 ? "delivered" : "read");
      coord.run(id, revisions, project.id);
      if (isTask) {
        const waiting = n % 50 === 0;
        task.run(
          id,
          project.id,
          recipient,
          waiting ? "waiting" : "done",
          2,
          waiting ? JSON.stringify({ id: `question:${id}:2`, answerer: "human", text: lorem(120), blocked: { cause: "needs-input" } }) : null,
          waiting ? null : lorem(200 + rand() * 600),
          lorem(80),
          at,
        );
        taskEvent.run(`te-${id}-1`, id, 1, recipient, "assigned", "started");
        hist.run(`h-${id}-a`, id, "assigned", JSON.stringify({ owner: recipient }), at);
        if (n % 3 === 0)
          hist.run(`h-${id}-b`, id, "task-answer", JSON.stringify({ answer: lorem(150) }), at);
      }
    }
    db.exec("COMMIT");
    db.close();
    entries.push({ projectId: project.id, title: project.title, database: file });
  }
  fs.rmSync(templateCopy);
  const next = { ...profile, projects: entries };
  fs.writeFileSync(profileFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(profileFile, 0o600);
  console.log(JSON.stringify({ boards: entries.length, posts }));
}

if (command === "state") generateState();
else if (command === "boards") generateBoards();
else {
  console.error("usage: generate.mjs state|boards ...");
  process.exit(2);
}
