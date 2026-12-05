#!/usr/bin/env node
// Work demo: a fictional company ("Harbor Bakery site") on the real built Turnless server,
// for recording the Work page headless. No model account, keys or provider turns.
//
//   node scripts/work-demo/work-demo.mjs up [--dir /tmp/work-demo] [--port 13900]
//   node scripts/work-demo/work-demo.mjs next [--dir /tmp/work-demo]
//   node scripts/work-demo/work-demo.mjs status [--dir /tmp/work-demo]
//
// `up` builds a fresh data directory, starts apps/server/dist/bin.mjs (build it first with
// TURNLESS_BUILD=1 TURNLESS_BRAND=public vp run --filter t3 build), seeds the chats and prints
// the pairing URL to open. It keeps running until Ctrl-C.
// `next` moves the task one step: assigned -> delegated -> worker done -> parent done.
// The Work page polls the server, so each step shows within about 10 seconds.
//
// Task and chat text is scripted; label the recording "Sample project · replayed run".
// The fictional seats have no Turnless task-member binding, so the server's delivery loop
// never starts a turn for them.
import { spawn, execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const serverEntry = path.join(repository, "apps/server/dist/bin.mjs");
const { BoardStore } = await import(
  pathToFileURL(path.join(repository, "apps/server/node_modules/@turnless/board-engine/src/index.mjs")).href
);
const { installWorkSchema } = await import(
  pathToFileURL(path.join(repository, "turnless/modules/coordination/work-schema.mjs")).href
);
const { setTaskProjectEnabled } = await import(
  pathToFileURL(path.join(repository, "turnless/modules/coordination/tasks.mjs")).href
);

const args = process.argv.slice(2);
const command = args[0];
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? fallback : args[index + 1];
};
// The server refuses Board paths that aren't canonical (macOS /tmp is a link to /private/tmp).
const requestedDir = path.resolve(option("dir", "/tmp/work-demo"));
fs.mkdirSync(requestedDir, { recursive: true });
const dir = fs.realpathSync(requestedDir);
const paths = {
  t3: path.join(dir, "t3"),
  home: path.join(dir, "home"),
  tmp: path.join(dir, "tmp"),
  root: path.join(dir, "turnless"),
  workspace: path.join(dir, "workspace/harbor-bakery-site"),
  state: path.join(dir, "t3/userdata/state.sqlite"),
  board: path.join(dir, "turnless/boards/harbor-bakery-site.sqlite"),
  step: path.join(dir, "step.json"),
};

const PROJECT = { id: "harbor-bakery-site", title: "Harbor Bakery site" };
const SEATS = {
  owner: { id: "site-owner", title: "Site Owner", threadId: "demo-site-owner" },
  worker: { id: "copy-writer", title: "Copy Writer", threadId: "demo-copy-writer" },
};
const PARENT = {
  id: "demo-spring-menu",
  title: "Draft the spring menu page",
  body: "Write the spring menu page for the site: six seasonal items, short descriptions, prices from the price sheet.",
};
const CHILD = {
  id: "demo-spring-menu-copy",
  title: "Write the spring menu descriptions",
  body: "One or two warm sentences for each of the six spring items. Plain text; no prices.",
};
const WORKER_RESULT = [
  "Wrote descriptions for all six spring items.",
  "Each is one or two sentences and names the main seasonal ingredient.",
  "Kept the tone warm and plain, matching the current site.",
  "Flagged the rhubarb tart: the price sheet lists it twice.",
].join("\n");
const PARENT_RESULT =
  "Spring menu page drafted: six items with descriptions from Copy Writer and prices from the sheet. Fixed the duplicate rhubarb tart price Copy Writer flagged; the till price is the right one.";
const MODEL_SELECTION = JSON.stringify({ instanceId: "claudeAgent", model: "claude-sonnet-5" });
const STEPS = ["assigned", "delegated", "worker done", "parent done"];

const log = (...parts) => console.error("[work-demo]", ...parts);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function serverEnv() {
  return [
    `PATH=${path.dirname(process.execPath)}:/usr/bin:/bin`,
    `HOME=${paths.home}`,
    `TMPDIR=${paths.tmp}`,
    `TURNLESS_EXPERIMENT_ROOT=${paths.root}`,
    "T3CODE_TELEMETRY_ENABLED=false",
    "NO_COLOR=1",
  ];
}

// --- Board -------------------------------------------------------------------------------

function openBoard() {
  return new BoardStore({ path: paths.board });
}

function createBoard() {
  fs.mkdirSync(path.dirname(paths.board), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(paths.root, ".turnless-experiment"), "");
  const store = openBoard();
  try {
    installWorkSchema(store);
    setTaskProjectEnabled(store, PROJECT.id, true);
    store.register([
      { id: SEATS.owner.id, title: SEATS.owner.title },
      { id: SEATS.worker.id, title: SEATS.worker.title },
    ]);
  } finally {
    store.close();
  }
  fs.chmodSync(paths.board, 0o600);
  const catalog = path.join(paths.root, "board-view.json");
  fs.writeFileSync(
    catalog,
    `${JSON.stringify(
      {
        version: "turnless.board-view.v2",
        projects: [{ projectId: PROJECT.id, title: PROJECT.title, database: paths.board }],
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  fs.chmodSync(catalog, 0o600);
}

// A task as the task model writes it (tasks.mjs assignTask), minus delivery.
function postTask(store, task, { author, owner, parentId = null }) {
  store.post({ id: task.id, title: task.title, body: task.body, author, recipients: [owner] });
  store.db.prepare("DELETE FROM jobs WHERE message_id=?").run(task.id);
  store.db.prepare("INSERT INTO turnless_coordination_messages VALUES(?,1,?,0)").run(task.id, PROJECT.id);
  store.db
    .prepare("UPDATE messages SET request_owner=?,request_status='open',kind='assignment' WHERE id=?")
    .run(owner, task.id);
  store.db
    .prepare(
      "INSERT INTO turnless_tasks (id,project_id,owner,state,version,summary,updated_at) VALUES(?,?,?,'queued',1,?,?)",
    )
    .run(task.id, PROJECT.id, owner, task.title, store.now());
  if (parentId)
    store.db.prepare("INSERT INTO turnless_task_links (child_id,parent_id) VALUES(?,?)").run(task.id, parentId);
  // The Work page orders the queue by these events. Inert: no seat has a delivery route.
  store.db
    .prepare("INSERT INTO turnless_task_events VALUES(?,?,1,?,'assigned','queued',NULL)")
    .run(`task:${task.id}:1`, task.id, owner);
}

function setTask(store, id, { state, result, summary, status }) {
  const { version } = store.db.prepare("SELECT version FROM turnless_tasks WHERE id=?").get(id);
  store.db
    .prepare(
      "UPDATE turnless_tasks SET state=?,version=?,result=coalesce(?,result),summary=coalesce(?,summary),next_action=NULL,question=NULL,updated_at=? WHERE id=?",
    )
    .run(state, version + 1, result ?? null, summary ?? null, store.now(), id);
  // Earlier delivery records stay inert; the server never sees a deliverable event.
  store.db.prepare("UPDATE turnless_task_events SET state='cancelled' WHERE task_id=?").run(id);
  store.db.prepare("UPDATE messages SET request_status=? WHERE id=?").run(status, id);
  return version + 1;
}

const applyStep = {
  assigned(store) {
    postTask(store, PARENT, { author: "human:desktop", owner: SEATS.owner.id });
  },
  delegated(store) {
    postTask(store, CHILD, { author: SEATS.owner.id, owner: SEATS.worker.id, parentId: PARENT.id });
    setTask(store, CHILD.id, { state: "working", status: "in_progress" });
    const version = setTask(store, PARENT.id, {
      state: "waiting",
      status: "in_progress",
      summary: "Waiting on Copy Writer for the menu descriptions",
    });
    store.db.prepare("INSERT INTO turnless_task_child_waits VALUES(?,?)").run(PARENT.id, version);
  },
  "worker done"(store) {
    setTask(store, CHILD.id, {
      state: "done",
      status: "done",
      result: WORKER_RESULT,
      summary: "Six spring descriptions written",
    });
    // The owner picks the result up at once, as delivery would after children-ready.
    store.db.prepare("DELETE FROM turnless_task_child_waits WHERE parent_id=?").run(PARENT.id);
    setTask(store, PARENT.id, {
      state: "working",
      status: "in_progress",
      summary: "Putting the menu page together",
    });
  },
  "parent done"(store) {
    setTask(store, PARENT.id, {
      state: "done",
      status: "done",
      result: PARENT_RESULT,
      summary: "Spring menu page drafted",
    });
  },
};

function readStep() {
  try {
    return JSON.parse(fs.readFileSync(paths.step, "utf8")).step;
  } catch {
    return -1;
  }
}

function advance() {
  const next = readStep() + 1;
  if (next >= STEPS.length) {
    log(`already at the last step (${STEPS.at(-1)}); run "up" again to start over`);
    return;
  }
  const store = openBoard();
  try {
    store.db.exec("PRAGMA busy_timeout=30000");
    store.tx(() => applyStep[STEPS[next]](store));
  } finally {
    store.close();
  }
  fs.writeFileSync(paths.step, JSON.stringify({ step: next, name: STEPS[next] }));
  log(`step ${next + 1}/${STEPS.length}: ${STEPS[next]} (shows on Work within ~10 s)`);
}

function status() {
  const store = openBoard();
  try {
    const rows = store.db
      .prepare("SELECT id,owner,state,version,summary FROM turnless_tasks ORDER BY rowid")
      .all();
    console.log(JSON.stringify({ step: STEPS[readStep()] ?? "none", tasks: rows }, null, 2));
  } finally {
    store.close();
  }
}

// --- Chats (state.sqlite projections, as scripts/mobile-showcase-environment.ts does) -----

const CHATS = [
  {
    seat: SEATS.owner,
    minutesAgo: 1,
    messages: [
      ["user", `Task: ${PARENT.title}\n\n${PARENT.body}`],
      [
        "assistant",
        "Handed the item descriptions to Copy Writer and took the prices from the sheet. Once the descriptions are back I'll assemble the page.",
      ],
      ["assistant", PARENT_RESULT],
    ],
  },
  {
    seat: SEATS.worker,
    minutesAgo: 3,
    messages: [
      ["user", `Task from Site Owner: ${CHILD.title}\n\n${CHILD.body}`],
      ["assistant", WORKER_RESULT],
    ],
  },
];

function hasSchema() {
  try {
    const db = new DatabaseSync(paths.state, { readOnly: true });
    try {
      const { n } = db
        .prepare(
          "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('projection_projects','projection_threads','projection_thread_messages','projection_turns','projection_thread_sessions')",
        )
        .get();
      return n === 5;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

function seedChats() {
  fs.mkdirSync(paths.workspace, { recursive: true });
  fs.writeFileSync(path.join(paths.workspace, "README.md"), "# Harbor Bakery site\n\nSample project.\n");
  const db = new DatabaseSync(paths.state, { timeout: 30_000 });
  try {
    db.exec("BEGIN IMMEDIATE");
    db.prepare(
      `INSERT OR REPLACE INTO projection_projects (project_id,title,workspace_root,default_model_selection_json,scripts_json,created_at,updated_at,deleted_at)
       VALUES (?,?,?,?,'[]',?,?,NULL)`,
    ).run(PROJECT.id, PROJECT.title, paths.workspace, MODEL_SELECTION, iso(86_400_000), iso(60_000));
    for (const chat of CHATS) {
      const { threadId, title } = chat.seat;
      const turnId = `${threadId}-turn`;
      const at = iso(chat.minutesAgo * 60_000);
      db.prepare(
        `INSERT OR REPLACE INTO projection_threads (thread_id,project_id,title,model_selection_json,runtime_mode,interaction_mode,branch,worktree_path,latest_turn_id,latest_user_message_at,pending_approval_count,pending_user_input_count,has_actionable_proposed_plan,created_at,updated_at,archived_at,deleted_at,settled_override,settled_at,snoozed_until,snoozed_at)
         VALUES (?,?,?,?,'full-access','default',NULL,NULL,?,?,0,0,0,?,?,NULL,NULL,NULL,NULL,NULL,NULL)`,
      ).run(threadId, PROJECT.id, title, MODEL_SELECTION, turnId, iso((chat.minutesAgo + 2) * 60_000), iso(86_400_000), at);
      db.prepare(
        `INSERT OR REPLACE INTO projection_turns (thread_id,turn_id,pending_message_id,assistant_message_id,state,requested_at,started_at,completed_at,checkpoint_turn_count,checkpoint_ref,checkpoint_status,checkpoint_files_json,source_proposed_plan_thread_id,source_proposed_plan_id)
         VALUES (?,?,NULL,?,'completed',?,?,?,NULL,NULL,NULL,'[]',NULL,NULL)`,
      ).run(threadId, turnId, `${threadId}-m${chat.messages.length - 1}`, iso((chat.minutesAgo + 2) * 60_000), iso((chat.minutesAgo + 2) * 60_000), at);
      db.prepare(
        `INSERT OR REPLACE INTO projection_thread_sessions (thread_id,status,provider_name,provider_instance_id,provider_session_id,provider_thread_id,runtime_mode,active_turn_id,last_error,updated_at)
         VALUES (?,'ready','Claude','claudeAgent',NULL,NULL,'full-access',NULL,NULL,?)`,
      ).run(threadId, at);
      chat.messages.forEach(([role, text], index) => {
        const created = iso((chat.minutesAgo + 2 - index * 0.5) * 60_000);
        db.prepare(
          `INSERT OR REPLACE INTO projection_thread_messages (message_id,thread_id,turn_id,role,text,is_streaming,attachments_json,created_at,updated_at)
           VALUES (?,?,?,?,?,0,NULL,?,?)`,
        ).run(`${threadId}-m${index}`, threadId, turnId, role, text, created, created);
      });
    }
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw error;
  } finally {
    db.close();
  }
}

// --- Server ------------------------------------------------------------------------------

async function up() {
  if (!fs.existsSync(serverEntry))
    throw Error(`Build the server first: ${serverEntry} is missing (see the header of this script).`);
  fs.rmSync(dir, { recursive: true, force: true });
  for (const directory of [paths.t3, paths.home, paths.tmp, paths.root])
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  createBoard();
  const port = Number(option("port", 0)) || (await freePort());
  const host = option("host", "127.0.0.1");
  const logFile = fs.openSync(path.join(dir, "server.log"), "a");
  const child = spawn(
    "/usr/bin/env",
    [
      "-i",
      ...serverEnv(),
      process.execPath,
      serverEntry,
      "serve",
      "--host",
      host,
      "--port",
      String(port),
      "--base-dir",
      paths.t3,
      "--no-browser",
    ],
    { cwd: dir, stdio: ["ignore", logFile, logFile] },
  );
  let exited = null;
  child.once("exit", (code, signal) => (exited = { code, signal }));
  const stop = () => child.kill("SIGTERM");
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const base = `http://${host}:${port}`;
  for (const started = Date.now(); ; ) {
    if (exited) throw Error(`server exited ${JSON.stringify(exited)}; see ${path.join(dir, "server.log")}`);
    try {
      if ((await fetch(`${base}/.well-known/t3/environment`, { signal: AbortSignal.timeout(3_000) })).ok) break;
    } catch {}
    if (Date.now() - started > 5 * 60_000) throw Error("server never became ready");
    await delay(250);
  }
  for (const started = Date.now(); !hasSchema(); ) {
    if (Date.now() - started > 60_000) throw Error("server never migrated state.sqlite");
    await delay(250);
  }
  seedChats();
  const store = openBoard();
  try {
    store.db.exec("PRAGMA busy_timeout=30000");
    store.tx(() => applyStep.assigned(store));
  } finally {
    store.close();
  }
  fs.writeFileSync(paths.step, JSON.stringify({ step: 0, name: STEPS[0] }));
  const pairing = JSON.parse(
    execFileSync(
      "/usr/bin/env",
      ["-i", ...serverEnv(), process.execPath, serverEntry, "auth", "pairing", "create", "--base-dir", paths.t3, "--base-url", base, "--json"],
      { encoding: "utf8" },
    ).replace(/^[^{]*/, ""),
  );
  const pairingUrl = pairing.pairUrl ?? pairing.pairingUrl ?? `${base}/pair#token=${encodeURIComponent(pairing.credential)}`;
  log(`ready: step 1/${STEPS.length} (${STEPS[0]})`);
  console.log(JSON.stringify({ base, pairingUrl, work: `${base}/work`, dir }));
  log("open pairingUrl once, then /work. Ctrl-C stops the server.");
  await new Promise((resolve) => child.once("exit", resolve));
}

if (command === "up") await up();
else if (command === "next") advance();
else if (command === "status") status();
else {
  console.error("usage: work-demo.mjs up|next|status [--dir DIR] [--port PORT] [--host HOST]");
  process.exitCode = 2;
}
