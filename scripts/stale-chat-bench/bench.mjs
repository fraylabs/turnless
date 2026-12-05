#!/usr/bin/env node
// Stale-chat open bench. Builds a synthetic Turnless state (no real data), runs
// the built server under `env -i` with an event-loop monitor preloaded, opens
// stale and fresh threads the way the phone and desktop do, with and without
// Board-view + human.snapshot background load, and exits 1 if any thread's
// latest message takes longer than --threshold-ms (default 2000) to show.
//
//   node scripts/stale-chat-bench/bench.mjs --server-dir apps/server --work /tmp/stale-bench
//
// Options: --scale <f> (payload size factor, default 1) --posts <n> (Board posts,
// default 19000) --modes idle,loaded --threshold-ms 2000 --profile (CPU profile
// per mode) --out <results.json> --surfaces phone,desktop,desktop-cold
// --cases stale-1,stale-2,stale-3,fresh --entry dist/bin.mjs
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RpcSocket } from "./rpc.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const flag = (name) => args.includes(`--${name}`);

const serverDir = path.resolve(opt("server-dir", path.join(here, "../../apps/server")));
// The packed server bundle (turnless/modules only resolve inside the bundle).
const entry = path.resolve(serverDir, opt("entry", "dist/bin.mjs"));
const work = path.resolve(opt("work", "/tmp/stale-chat-bench"));
const scale = opt("scale", "1");
const posts = opt("posts", "19000");
const modes = opt("modes", "idle,loaded").split(",");
const surfaces = opt("surfaces", "phone,desktop,desktop-cold").split(",");
const caseFilter = opt("cases", "")
  .split(",")
  .filter(Boolean);
const thresholdMs = Number(opt("threshold-ms", "2000"));
const caseTimeoutMs = Number(opt("case-timeout-ms", "60000"));
const warmupMs = Number(opt("warmup-ms", "10000"));
const profile = flag("profile");
const outFile = path.resolve(opt("out", path.join(work, "results.json")));
const TOKEN = "stale-bench-bootstrap-token-000000000000000";

const log = (...parts) => console.error(`[bench ${new Date().toISOString().slice(11, 19)}]`, ...parts);
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const paths = (base) => ({
  base,
  t3: path.join(base, "t3"),
  home: path.join(base, "home"),
  tmp: path.join(base, "tmp"),
  board: path.join(base, "board"),
  state: path.join(base, "t3/userdata/state.sqlite"),
  logs: path.join(base, "t3/userdata/logs"),
});

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function startServer(p, label, extraEnv = {}) {
  for (const d of [p.t3, p.home, p.tmp, p.board]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(p.board, ".turnless-experiment"), "");
  const port = await freePort();
  const logFile = fs.openSync(path.join(p.base, `server-${label}.log`), "a");
  const env = [
    `PATH=${path.dirname(process.execPath)}:/usr/bin:/bin`,
    `HOME=${p.home}`,
    `TMPDIR=${p.tmp}`,
    `TURNLESS_EXPERIMENT_ROOT=${p.board}`,
    "T3_TRACE_VERBOSE=1",
    ...Object.entries(extraEnv).map(([k, v]) => `${k}=${v}`),
  ];
  const child = spawn(
    "/usr/bin/env",
    [
      "-i",
      ...env,
      process.execPath,
      "--import",
      pathToFileURL(path.join(here, "loop-monitor.mjs")).href,
      entry,
      "serve",
      "--bootstrap-fd",
      "3",
      "--mode",
      "desktop",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--base-dir",
      p.t3,
      "--no-browser",
    ],
    { cwd: p.base, stdio: ["ignore", logFile, logFile, "pipe"] },
  );
  child.stdio[3].on("error", () => {});
  child.stdio[3].end(
    `${JSON.stringify({
      mode: "desktop",
      noBrowser: true,
      port,
      t3Home: p.t3,
      host: "127.0.0.1",
      desktopBootstrapToken: TOKEN,
    })}\n`,
  );
  let exited = null;
  child.once("exit", (code, signal) => (exited = { code, signal }));
  const httpBase = `http://127.0.0.1:${port}`;
  const startedAt = performance.now();
  for (;;) {
    if (exited) throw new Error(`server ${label} exited early ${JSON.stringify(exited)}; see server-${label}.log`);
    try {
      const r = await fetch(`${httpBase}/.well-known/t3/environment`, { signal: AbortSignal.timeout(3_000) });
      if (r.ok) break;
    } catch {}
    if (performance.now() - startedAt > 90 * 60_000) throw new Error(`server ${label} never became ready`);
    await delay(250);
  }
  const readyMs = Math.round(performance.now() - startedAt);
  log(`server ${label} ready in ${readyMs} ms on ${port}`);
  return {
    child,
    httpBase,
    readyMs,
    stop: async () => {
      if (exited) return;
      const done = new Promise((r) => child.once("exit", r));
      child.kill("SIGTERM");
      const t = setTimeout(() => child.kill("SIGKILL"), 20_000);
      await done;
      clearTimeout(t);
    },
  };
}

function run(cmd, argv) {
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, argv, { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.once("exit", (code) => (code === 0 ? resolve(out) : reject(new Error(`${argv[0]} exited ${code}`))));
  });
}

async function waitFor(what, check, timeoutMs) {
  const startedAt = performance.now();
  for (;;) {
    const value = check();
    if (value) return Math.round(performance.now() - startedAt);
    if (performance.now() - startedAt > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await delay(1_000);
  }
}

async function prepare() {
  const p = paths(path.join(work, "data"));
  const marker = path.join(work, "prepared.json");
  const params = { scale, posts, generator: fs.statSync(path.join(here, "generate.mjs")).size };
  if (fs.existsSync(marker)) {
    const prepared = JSON.parse(fs.readFileSync(marker, "utf8"));
    if (JSON.stringify(prepared.params) === JSON.stringify(params)) return { p, prepared };
  }
  fs.rmSync(marker, { force: true });
  fs.rmSync(path.join(work, "data"), { recursive: true, force: true });
  fs.mkdirSync(p.base, { recursive: true });
  const timings = {};
  let t = performance.now();
  let server = await startServer(p, "migrate");
  await server.stop();
  timings.migrateMs = Math.round(performance.now() - t);
  t = performance.now();
  const manifestFile = path.join(work, "manifest.json");
  log(await run(process.execPath, [path.join(here, "generate.mjs"), "state", "--db", p.state, "--manifest", manifestFile, "--scale", scale]));
  timings.generateStateMs = Math.round(performance.now() - t);
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  // Projections are built by the server's own bootstrap on this start.
  t = performance.now();
  server = await startServer(p, "bootstrap");
  timings.bootstrapReadyMs = server.readyMs;
  const db = new DatabaseSync(p.state, { readOnly: true });
  const projectorCount = () => db.prepare("SELECT COUNT(*) AS n, MIN(last_applied_sequence) AS lo FROM projection_state").get();
  await waitFor("projections", () => {
    const { n, lo } = projectorCount();
    return n >= 9 && lo >= manifest.head;
  }, 60 * 60_000).catch((e) => {
    log("projection_state:", JSON.stringify(db.prepare("SELECT * FROM projection_state").all()));
    throw e;
  });
  db.close();
  timings.projectionsMs = Math.round(performance.now() - t);
  const profileFile = path.join(p.board, "board-view.json");
  await waitFor("company Board", () => {
    try {
      return JSON.parse(fs.readFileSync(profileFile, "utf8")).projects.length >= manifest.projects.length;
    } catch {
      return false;
    }
  }, 5 * 60_000);
  await server.stop();
  t = performance.now();
  log(await run(process.execPath, [path.join(here, "generate.mjs"), "boards", "--board-root", p.board, "--manifest", manifestFile, "--posts", posts]));
  timings.generateBoardsMs = Math.round(performance.now() - t);
  const sizes = {
    stateBytes: fs.statSync(p.state).size,
    boardBytes: fs.readdirSync(path.join(p.board, "boards")).reduce((n, f) => n + fs.statSync(path.join(p.board, "boards", f)).size, 0),
  };
  const prepared = { params, timings, sizes, manifest };
  fs.writeFileSync(marker, JSON.stringify(prepared, null, 2));
  log("prepared", JSON.stringify({ timings, sizes }));
  return { p, prepared };
}

async function exchangeToken(httpBase, surface) {
  const isMobile = surface === "phone";
  const tokenResponse = await fetch(`${httpBase}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: TOKEN,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      scope: "orchestration:read",
      client_label: `Stale bench ${surface}`,
      client_device_type: isMobile ? "mobile" : "desktop",
      client_os: isMobile ? "iOS" : "macOS",
    }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!tokenResponse.ok) throw new Error(`token exchange HTTP ${tokenResponse.status}: ${(await tokenResponse.text()).slice(0, 300)}`);
  return (await tokenResponse.json()).access_token;
}

async function connect(httpBase, surface) {
  const isMobile = surface === "phone";
  const startedAt = performance.now();
  // The background Board poller re-exchanges the phone token, which can retire the one
  // we just got; on a 401, exchange once more instead of failing the case.
  let accessToken;
  const requestTicket = async () => {
    accessToken = await exchangeToken(httpBase, surface);
    return fetch(`${httpBase}/api/auth/websocket-ticket`, {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(120_000),
    });
  };
  let ticketResponse = await requestTicket();
  if (ticketResponse.status === 401) ticketResponse = await requestTicket();
  if (!ticketResponse.ok) throw new Error(`ws ticket HTTP ${ticketResponse.status}`);
  const ticket = (await ticketResponse.json()).ticket;
  const url = new URL("/ws", httpBase.replace("http", "ws"));
  url.searchParams.set("wsTicket", ticket);
  url.searchParams.set("clientSurface", isMobile ? "mobile" : "web");
  url.searchParams.set("clientAppVersion", "7");
  url.searchParams.set("clientDeviceType", isMobile ? "phone" : "desktop");
  url.searchParams.set("clientOs", isMobile ? "iOS" : "macOS");
  if (isMobile) url.searchParams.set("clientOsMajorVersion", "26");
  else {
    url.searchParams.set("clientWebDeployment", "desktop");
    url.searchParams.set("clientBrowser", "Electron");
  }
  url.searchParams.set("connectionMethod", "direct");
  const authMs = Math.round(performance.now() - startedAt);
  const socket = new RpcSocket(url.toString(), { label: surface });
  await socket.opened;
  return { socket, accessToken, authMs };
}

/** Opens one thread like the client, returning when the latest message is visible + synchronized. */
async function openThread(httpBase, testCase, surface) {
  const startedWall = Date.now();
  const startedAt = performance.now();
  const { socket, accessToken, authMs } = await connect(httpBase, surface);
  const result = { label: testCase.label, surface, authMs, startedWallMs: startedWall };
  const since = () => Math.round(performance.now() - opStart);
  let opStart = performance.now();
  let afterSequence = testCase.afterSequence;
  if (surface === "desktop-cold") {
    // No local cache: HTTP snapshot of the last 10 turns, then subscribe from it.
    const r = await fetch(`${httpBase}/api/orchestration/threads/${encodeURIComponent(testCase.threadId)}?turnLimit=10`, {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(caseTimeoutMs),
    }).catch((e) => ({ ok: false, status: String(e.name) }));
    const body = r.ok ? await r.text() : "";
    result.httpSnapshotMs = since();
    result.httpSnapshotBytes = Buffer.byteLength(body);
    result.httpStatus = r.status;
    if (r.ok) {
      const snap = JSON.parse(body);
      afterSequence = snap.snapshotSequence;
      if (snap.snapshotSequence >= testCase.targetSequence) result.latestVisibleMs = result.httpSnapshotMs;
    }
  }
  await new Promise((resolve) => {
    let first = true;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.interrupt(id);
      resolve();
    };
    const timer = setTimeout(() => {
      result.timedOut = true;
      finish();
    }, caseTimeoutMs);
    result.replayedEvents = 0;
    result.bytesTotal = 0;
    const id = socket.request(
      "orchestration.subscribeThread",
      { threadId: testCase.threadId, afterSequence, turnLimit: 10, requestCompletionMarker: true },
      {
        onChunk: (values, meta) => {
          const ms = since();
          result.bytesTotal += meta.bytes ?? 0;
          for (const item of values) {
            if (first) {
              first = false;
              result.firstFrameMs = ms;
              result.firstKind = item.kind;
              result.firstFrameBytes = meta.bytes;
              if (item.kind === "snapshot") {
                const s = item.snapshot;
                result.snapshot = {
                  messages: s.thread?.messages?.length,
                  activities: s.thread?.activities?.length,
                  turns: s.thread?.turns?.length ?? s.thread?.checkpoints?.length,
                  hasMore: s.page?.hasMore,
                };
              }
            }
            if (item.kind === "event") result.replayedEvents += 1;
            const visible =
              (item.kind === "snapshot" && item.snapshot.snapshotSequence >= testCase.targetSequence) ||
              (item.kind === "event" && item.event.sequence >= testCase.targetSequence) ||
              (item.kind === "synchronized" && afterSequence >= testCase.targetSequence);
            if (visible && result.latestVisibleMs === undefined) result.latestVisibleMs = ms;
            if (item.kind === "synchronized") {
              result.synchronizedMs = ms;
              finish();
            }
          }
        },
        onExit: (exit) => {
          result.exit = exit._tag === "Success" ? "success" : JSON.stringify(exit.cause).slice(0, 300);
          finish();
        },
        onClose: (code) => {
          result.closed = code;
          finish();
        },
      },
    );
  });
  result.totalMs = Math.round(performance.now() - startedAt);
  result.endedWallMs = Date.now();
  result.socketEvents = socket.events.filter((e) => e.kind !== "open");
  socket.close();
  result.serverPath =
    result.firstKind === "snapshot" ? "windowed-snapshot" : result.firstKind === "event" ? "event-replay" : result.firstKind;
  return result;
}

/** Phone-style background: shell subscriptions + Board views every 2 s + human.snapshot every 3 s. */
async function startBackground(httpBase, projects) {
  const connected = await connect(httpBase, "phone");
  const { socket } = connected;
  // Access tokens expire during long runs; re-exchange once per 401 so Board load stays real.
  let accessToken = connected.accessToken;
  let refreshing = null;
  const refreshToken = () =>
    (refreshing ??= exchangeToken(httpBase, "phone")
      .then((token) => {
        accessToken = token;
        samples.tokenRefreshes += 1;
      })
      .finally(() => (refreshing = null)));
  const samples = { boardView: [], humanSnapshot: [], catalog: null, coalesced: 0, tokenRefreshes: 0 };
  const streams = {};
  for (const [name, tag] of [
    ["serverConfig", "subscribeServerConfig"],
    ["shell", "orchestration.subscribeShell"],
    ["humanEvents", "turnless.human.events"],
  ]) {
    const startedAt = performance.now();
    streams[name] = { chunks: 0, bytes: 0 };
    socket.request(tag, tag === "turnless.human.events" ? { view: "summary" } : {}, {
      onChunk: (_values, meta) => {
        const s = streams[name];
        if (s.firstMs === undefined) s.firstMs = Math.round(performance.now() - startedAt);
        s.chunks += 1;
        s.bytes += meta.bytes ?? 0;
      },
      onExit: (exit) => (streams[name].exit = exit._tag),
    });
  }
  const c0 = performance.now();
  const catalog = await fetch(`${httpBase}/api/board/catalog`, {
    headers: { authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(120_000),
  });
  const catalogText = await catalog.text();
  samples.catalog = { ms: Math.round(performance.now() - c0), status: catalog.status, bytes: catalogText.length };
  let boardProjectIds = [];
  try {
    boardProjectIds = (JSON.parse(catalogText).projects ?? []).map((p) => p.projectId);
  } catch {}
  samples.catalog.projects = boardProjectIds.length;
  if (boardProjectIds.length === 0) boardProjectIds = projects.map((p) => p.id);
  let stopped = false;
  let index = 0;
  const boardTimer = setInterval(() => {
    if (stopped) return;
    const projectId = boardProjectIds[index++ % boardProjectIds.length];
    const t = performance.now();
    const wall = Date.now();
    fetch(`${httpBase}/api/board/snapshot?projectId=${encodeURIComponent(projectId)}&limit=50`, {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(150_000),
    })
      .then(async (r) => {
        const text = await r.text();
        if (r.status === 401) {
          samples.boardAuthExpired = (samples.boardAuthExpired ?? 0) + 1;
          refreshToken().catch(() => {});
          return;
        }
        samples.boardView.push({ wallMs: wall, ms: Math.round(performance.now() - t), status: r.status, bytes: text.length });
        if (r.status !== 200 && !samples.boardErrorBody) samples.boardErrorBody = text.slice(0, 400);
      })
      .catch((e) => samples.boardView.push({ wallMs: wall, ms: Math.round(performance.now() - t), error: e.name }));
  }, 2_000);
  let inFlight = false;
  const snapshotTimer = setInterval(() => {
    if (stopped) return;
    if (inFlight) {
      samples.coalesced += 1;
      return;
    }
    inFlight = true;
    const wall = Date.now();
    socket.call("turnless.human.snapshot", { view: "summary" }, 150_000).then((r) => {
      inFlight = false;
      samples.humanSnapshot.push({ wallMs: wall, ms: r.ms, ok: r.ok, bytes: r.bytes, timedOut: r.timedOut, closed: r.closed });
    });
  }, 3_000);
  return {
    samples,
    streams,
    socket,
    stop: () => {
      stopped = true;
      clearInterval(boardTimer);
      clearInterval(snapshotTimer);
      const events = socket.events;
      const pongs = socket.pongs;
      socket.close();
      return { ...samples, streams, socketEvents: events, pongMs: summarize(pongs) };
    },
  };
}

function percentile(values, q) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}
function summarize(values) {
  if (!values.length) return { n: 0 };
  return { n: values.length, p50: percentile(values, 0.5), p95: percentile(values, 0.95), max: Math.max(...values) };
}

function readNdjson(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function readSpans(logsDir, fromWall, toWall) {
  const spans = [];
  if (!fs.existsSync(logsDir)) return spans;
  for (const f of fs.readdirSync(logsDir).filter((f) => f.startsWith("server.trace.ndjson"))) {
    for (const r of readNdjson(path.join(logsDir, f))) {
      if (r.type !== "effect-span") continue;
      const start = Number(BigInt(r.startTimeUnixNano) / 1_000_000n);
      const end = Number(BigInt(r.endTimeUnixNano) / 1_000_000n);
      if (end < fromWall || start > toWall) continue;
      spans.push({
        name: r.name,
        start,
        end,
        ms: r.durationMs,
        failed: r.exit?._tag === "Failure",
        attrs: r.attributes,
      });
    }
  }
  return spans;
}

/** Heaviest JS stacks in a CPU profile for each stall window. */
function profileAttribution(profiles, stalls) {
  const out = [];
  const inclusive = new Map();
  let windowSamples = 0;
  for (const prof of profiles) {
    const byId = new Map(prof.nodes.map((n) => [n.id, n]));
    const parent = new Map();
    for (const n of prof.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
    const label = (n) => {
      const cf = n.callFrame;
      const file = cf.url ? path.basename(cf.url) : "";
      return `${cf.functionName || "(anon)"}${file ? `@${file}:${cf.lineNumber + 1}` : ""}`;
    };
    const times = [];
    let t = prof.startTime;
    for (let i = 0; i < prof.samples.length; i++) {
      t += prof.timeDeltas[i];
      times.push(t);
    }
    for (const stall of stalls) {
      const from = stall.endMonoUs - stall.ms * 1000;
      const to = stall.endMonoUs;
      const stacks = new Map();
      let n = 0;
      for (let i = 0; i < times.length; i++) {
        if (times[i] < from || times[i] > to) continue;
        n++;
        const frames = [];
        let id = prof.samples[i];
        while (id !== undefined) {
          const node = byId.get(id);
          const name = node.callFrame.functionName;
          if (name !== "(root)" && name !== "(program)" && name !== "(idle)") frames.push(node);
          id = parent.get(id);
        }
        const leaf = frames[0] ? label(frames[0]) : "(program)";
        const js = frames.filter((f) => f.callFrame.url && !f.callFrame.url.startsWith("node:"));
        const sig = [leaf, ...js.slice(0, 8).map(label)].filter((v, i, a) => a.indexOf(v) === i).join(" < ");
        stacks.set(sig, (stacks.get(sig) ?? 0) + 1);
        const seen = new Set(js.map(label));
        for (const s of seen) inclusive.set(s, (inclusive.get(s) ?? 0) + 1);
        windowSamples++;
      }
      if (n === 0) continue;
      out.push({
        stallMs: stall.ms,
        startWallMs: stall.startWallMs,
        samples: n,
        top: [...stacks.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([stack, count]) => ({ count, stack })),
      });
    }
  }
  const top = [...inclusive.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 40)
    .map(([fn, count]) => ({ fn, share: windowSamples ? Math.round((count / windowSamples) * 1000) / 10 : 0 }));
  return { perStall: out, inclusiveInStalls: top, windowSamples };
}

const opKey = (o) => (o.op === "sqlite" ? `sqlite.${o.method} [${o.db ?? "?"}] ${o.sql}` : o.op);
const opsIn = (ops, from, to) => ops.filter((o) => o.startWallMs <= to && o.startWallMs + o.ms >= from);
const shortOp = (o) =>
  `${o.op === "sqlite" ? `${o.method} ${o.db ?? ""}: ${o.sql.slice(0, 140)}` : o.op} (${Math.round(o.ms)} ms${o.rows !== undefined ? `, ${o.rows} rows` : ""}${o.bytes !== undefined ? `, ${o.bytes} B` : ""})`;

/** Synchronous calls grouped by statement: how long they held the main thread. */
function summarizeOps(ops, n = 15) {
  const by = new Map();
  for (const o of ops) {
    const key = opKey(o);
    const e = by.get(key) ?? { key, count: 0, totalMs: 0, maxMs: 0, maxRows: 0, maxBytes: 0, stack: undefined };
    e.count++;
    e.totalMs += o.ms;
    if (o.ms > e.maxMs) {
      e.maxMs = o.ms;
      e.stack = o.stack;
    }
    e.maxRows = Math.max(e.maxRows, o.rows ?? 0);
    e.maxBytes = Math.max(e.maxBytes, o.bytes ?? 0);
    by.set(key, e);
  }
  return [...by.values()]
    .sort((a, b) => b.totalMs - a.totalMs)
    .slice(0, n)
    .map((e) => ({ ...e, totalMs: Math.round(e.totalMs), maxMs: Math.round(e.maxMs) }));
}

function attributeStalls(stalls, spans, ops = []) {
  return stalls.map((s) => {
    const overlapping = spans
      .filter((sp) => sp.start <= s.endWallMs && sp.end >= s.startWallMs && sp.ms >= s.ms * 0.5)
      .sort((a, b) => a.ms - b.ms)
      .slice(0, 4)
      .map((sp) => `${sp.name} (${Math.round(sp.ms)} ms)`);
    const syncOps = opsIn(ops, s.startWallMs - 5, s.endWallMs + 5).sort((a, b) => b.ms - a.ms);
    return {
      ms: s.ms,
      atWallMs: s.startWallMs,
      syncMs: Math.round(syncOps.reduce((n, o) => n + o.ms, 0)),
      ops: syncOps.slice(0, 3).map(shortOp),
      opStack: syncOps[0]?.stack?.slice(0, 5),
      spans: overlapping,
    };
  });
}

function loopStats(records, fromWall, toWall) {
  const windows = records.filter((r) => r.type === "window" && r.wallMs >= fromWall && r.wallMs <= toWall + 1000);
  const stalls = records.filter((r) => r.type === "stall" && r.endWallMs >= fromWall && r.startWallMs <= toWall);
  return {
    p50: percentile(windows.map((w) => w.p50), 0.5),
    p99: percentile(windows.map((w) => w.p99), 0.99),
    max: windows.length ? Math.round(Math.max(...windows.map((w) => w.max))) : null,
    stallsOver100: stalls.filter((s) => s.ms >= 100).length,
    stallMsTotal: stalls.reduce((n, s) => n + s.ms, 0),
    stalls,
  };
}

function topSpans(spans, n = 10) {
  const by = new Map();
  for (const s of spans) {
    const e = by.get(s.name) ?? { name: s.name, count: 0, totalMs: 0, maxMs: 0, failures: 0 };
    e.count++;
    e.totalMs += s.ms;
    e.maxMs = Math.max(e.maxMs, s.ms);
    if (s.failed) e.failures++;
    by.set(s.name, e);
  }
  return [...by.values()]
    .sort((a, b) => b.maxMs - a.maxMs)
    .slice(0, n)
    .map((e) => ({ ...e, totalMs: Math.round(e.totalMs), maxMs: Math.round(e.maxMs) }));
}

async function runMode(p, prepared, mode) {
  const loopOut = path.join(work, `loop-${mode}.ndjson`);
  const profileDir = path.join(work, `profile-${mode}`);
  fs.rmSync(loopOut, { force: true });
  fs.rmSync(profileDir, { recursive: true, force: true });
  // Fresh traces per mode.
  if (fs.existsSync(p.logs))
    for (const f of fs.readdirSync(p.logs).filter((f) => f.startsWith("server.trace.ndjson")))
      fs.rmSync(path.join(p.logs, f));
  const server = await startServer(p, mode, {
    STALE_BENCH_LOOP_OUT: loopOut,
    STALE_BENCH_STALL_MS: "50",
    ...(profile ? { STALE_BENCH_PROFILE: profileDir } : {}),
  });
  const modeStart = Date.now();
  // Let startup work (delivery ticks, Board reconcile) settle before measuring.
  await delay(5_000);
  let background;
  if (mode === "loaded") {
    background = await startBackground(server.httpBase, prepared.manifest.projects);
    await delay(warmupMs);
  }
  const cases = [];
  for (const testCase of prepared.manifest.cases.filter((c) => caseFilter.length === 0 || caseFilter.includes(c.label))) {
    for (const surface of surfaces) {
      log(`${mode}: open ${testCase.label} as ${surface}`);
      const r = await openThread(server.httpBase, testCase, surface).catch((e) => ({
        label: testCase.label,
        surface,
        error: String(e?.message ?? e),
        startedWallMs: Date.now(),
        endedWallMs: Date.now(),
      }));
      log(`  first ${r.firstFrameMs} ms (${r.firstKind}, ${r.firstFrameBytes} B) latest ${r.latestVisibleMs} ms sync ${r.synchronizedMs} ms${r.error ? ` error ${r.error}` : ""}`);
      cases.push(r);
      await delay(1_000);
    }
  }
  if (background) await delay(3_000);
  const backgroundResult = background?.stop();
  if (profile) {
    server.child.kill("SIGUSR2");
    await delay(5_000);
  }
  const modeEnd = Date.now();
  await server.stop();
  const records = readNdjson(loopOut);
  // env -i execs node in place, so the server keeps the child's pid; take the
  // first monitored process either way (helpers spawned by the server also load it).
  const monitoredPid = records.find((r) => r.type === "start" && r.pid === server.child.pid)?.pid ?? records.find((r) => r.type === "start")?.pid;
  const own = records.filter((r) => r.pid === monitoredPid);
  const ops = own.filter((r) => r.type === "op");
  const spans = readSpans(p.logs, modeStart, modeEnd);
  for (const c of cases) {
    const caseSpans = spans.filter((s) => s.start >= c.startedWallMs - 50 && s.start <= c.endedWallMs);
    c.topSpans = topSpans(caseSpans, 8);
    const ls = loopStats(own, c.startedWallMs, c.endedWallMs);
    c.loop = { p50: ls.p50, p99: ls.p99, max: ls.max, stallsOver100: ls.stallsOver100, stallMsTotal: ls.stallMsTotal };
    c.blockers = attributeStalls(
      ls.stalls.sort((a, b) => b.ms - a.ms).slice(0, 5),
      spans,
      ops,
    );
    c.syncOps = summarizeOps(opsIn(ops, c.startedWallMs, c.endedWallMs), 8);
  }
  const all = loopStats(own, modeStart, modeEnd);
  const bigStalls = [...all.stalls].sort((a, b) => b.ms - a.ms);
  let profileResult;
  if (profile && fs.existsSync(profileDir)) {
    const files = fs.readdirSync(profileDir).filter((f) => f.endsWith(".cpuprofile"));
    const profiles = files.map((f) => JSON.parse(fs.readFileSync(path.join(profileDir, f), "utf8")));
    profileResult = profileAttribution(profiles, bigStalls.filter((s) => s.ms >= 100).slice(0, 25));
    const startRec = own.find((r) => r.type === "profile-start");
    if (profiles[0] && startRec) profileResult.clockSkewUs = profiles[0].startTime - startRec.monoUs;
  }
  // Which spans overlapped the main-thread stalls, summed over the whole mode.
  const blame = new Map();
  const opBlame = new Map();
  for (const s of bigStalls.filter((x) => x.ms >= 100)) {
    const top = opsIn(ops, s.startWallMs - 5, s.endWallMs + 5).sort((a, b) => b.ms - a.ms)[0];
    const key = top ? opKey(top) : "(no sync sqlite/json op >= threshold)";
    const e = opBlame.get(key) ?? { op: key, stalls: 0, stallMs: 0, maxMs: 0, stack: top?.stack?.slice(0, 6) };
    e.stalls++;
    e.stallMs += s.ms;
    e.maxMs = Math.max(e.maxMs, s.ms);
    opBlame.set(key, e);
  }
  const windows = own.filter((r) => r.type === "window" && r.wallMs >= modeStart && r.wallMs <= modeEnd);
  const busy = {
    seconds: windows.length,
    sqliteMs: windows.reduce((n, w) => n + (w.sqliteMs ?? 0), 0),
    jsonMs: windows.reduce((n, w) => n + (w.jsonMs ?? 0), 0),
    sqliteCalls: windows.reduce((n, w) => n + (w.sqliteCalls ?? 0), 0),
    maxSqliteMsInOneSecond: windows.length ? Math.max(...windows.map((w) => w.sqliteMs ?? 0)) : 0,
  };
  for (const a of attributeStalls(bigStalls.filter((s) => s.ms >= 100), spans)) {
    const key = a.spans[0]?.replace(/ \(\d+ ms\)$/, "") ?? "(no span)";
    const e = blame.get(key) ?? { span: key, stalls: 0, stallMs: 0, maxMs: 0 };
    e.stalls++;
    e.stallMs += a.ms;
    e.maxMs = Math.max(e.maxMs, a.ms);
    blame.set(key, e);
  }
  return {
    mode,
    serverReadyMs: server.readyMs,
    cases,
    loop: { p50: all.p50, p99: all.p99, max: all.max, stallsOver100: all.stallsOver100, stallMsTotal: all.stallMsTotal },
    biggestStalls: attributeStalls(bigStalls.slice(0, 15), spans, ops),
    stallBlame: [...blame.values()].sort((a, b) => b.stallMs - a.stallMs).slice(0, 15),
    stallOpBlame: [...opBlame.values()].sort((a, b) => b.stallMs - a.stallMs).slice(0, 15),
    syncBusy: busy,
    syncOps: summarizeOps(ops, 25),
    modeTopSpans: topSpans(spans, 25),
    background: backgroundResult && {
      catalog: backgroundResult.catalog,
      boardView: { ...summarize(backgroundResult.boardView.map((s) => s.ms)), bytes: summarize(backgroundResult.boardView.map((s) => s.bytes ?? 0)), errors: backgroundResult.boardView.filter((s) => s.error || s.status !== 200).length, firstErrorBody: backgroundResult.boardErrorBody, authExpired: backgroundResult.boardAuthExpired ?? 0, tokenRefreshes: backgroundResult.tokenRefreshes },
      humanSnapshot: { ...summarize(backgroundResult.humanSnapshot.map((s) => s.ms)), bytes: summarize(backgroundResult.humanSnapshot.map((s) => s.bytes ?? 0)), over15s: backgroundResult.humanSnapshot.filter((s) => s.ms > 15_000).length, failed: backgroundResult.humanSnapshot.filter((s) => !s.ok).length, coalesced: backgroundResult.coalesced },
      streams: backgroundResult.streams,
      socketEvents: backgroundResult.socketEvents,
      pongMs: backgroundResult.pongMs,
    },
    profile: profileResult,
  };
}

function table(results) {
  const rows = [
    "| mode | case | surface | path | first ms | latest ms | sync ms | first frame B | replayed | socket | loop max ms | stalls>100 | top blocker |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
  ];
  for (const m of results.modes)
    for (const c of m.cases)
      rows.push(
        `| ${m.mode} | ${c.label} | ${c.surface} | ${c.serverPath ?? "-"} | ${c.firstFrameMs ?? (c.httpSnapshotMs !== undefined ? `http ${c.httpSnapshotMs}` : "-")} | ${c.latestVisibleMs ?? "NONE"} | ${c.synchronizedMs ?? "-"} | ${c.firstFrameBytes ?? c.httpSnapshotBytes ?? "-"} | ${c.replayedEvents ?? "-"} | ${c.error ?? ((c.socketEvents ?? []).map((e) => e.kind + (e.code ? `:${e.code}` : "")).join(",") || "ok")} | ${c.loop?.max ?? "-"} | ${c.loop?.stallsOver100 ?? "-"} | ${c.blockers?.[0] ? `${c.blockers[0].ms} ms ${c.blockers[0].ops[0] ?? c.blockers[0].spans[0] ?? "(no span)"}` : "-"} |`,
      );
  return rows.join("\n");
}

const { p, prepared } = await prepare();
const results = { startedAt: new Date().toISOString(), node: process.version, thresholdMs, prepared: { timings: prepared.timings, sizes: prepared.sizes, cases: prepared.manifest.cases }, modes: [] };
for (const mode of modes) {
  log(`mode ${mode}`);
  results.modes.push(await runMode(p, prepared, mode));
  fs.writeFileSync(outFile, JSON.stringify(results, null, 2));
}
const failures = [];
for (const m of results.modes)
  for (const c of m.cases) {
    const bad =
      c.error ||
      c.latestVisibleMs === undefined ||
      c.latestVisibleMs > thresholdMs ||
      (c.socketEvents ?? []).some((e) => e.kind === "close" || e.kind === "ping-timeout" || e.kind === "error");
    if (bad) failures.push(`${m.mode}/${c.label}/${c.surface}: latest ${c.latestVisibleMs ?? "never"} ms${c.error ? ` (${c.error})` : ""}`);
  }
results.pass = failures.length === 0;
results.failures = failures;
fs.writeFileSync(outFile, JSON.stringify(results, null, 2));
console.log(table(results));
for (const m of results.modes) {
  console.log(`\n## ${m.mode}: loop p50 ${m.loop.p50?.toFixed?.(1)} ms p99 ${m.loop.p99?.toFixed?.(1)} ms max ${m.loop.max} ms, stalls>100ms ${m.loop.stallsOver100} (${m.loop.stallMsTotal} ms total)`);
  console.log("stall blame (spans):", JSON.stringify(m.stallBlame));
  console.log("stall blame (sync ops):", JSON.stringify(m.stallOpBlame.map(({ stack, ...e }) => e)));
  console.log("sync busy:", JSON.stringify(m.syncBusy));
  console.log("top sync ops:", JSON.stringify(m.syncOps.slice(0, 12).map(({ stack, ...e }) => e)));
  if (m.background) console.log("background:", JSON.stringify({ catalog: m.background.catalog, boardView: m.background.boardView, humanSnapshot: m.background.humanSnapshot, pongMs: m.background.pongMs, socketEvents: m.background.socketEvents }));
  if (m.profile) console.log("profile (inclusive share of stall samples):", JSON.stringify(m.profile.inclusiveInStalls.slice(0, 25)));
}
console.log(`\n${results.pass ? "PASS" : "FAIL"} (threshold ${thresholdMs} ms)${failures.length ? `\n${failures.join("\n")}` : ""}`);
console.log(`results: ${outFile}`);
process.exit(results.pass ? 0 : 1);
