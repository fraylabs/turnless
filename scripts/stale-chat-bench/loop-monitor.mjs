// Preloaded into the server with `node --import <this> ...` by the bench only.
// Records event-loop delay and every main-thread stall over STALL_MS, and
// (optionally) a CPU profile so stalls can be pinned to functions.
//
// Env:
//   STALE_BENCH_LOOP_OUT   ndjson file to append records to (required to enable)
//   STALE_BENCH_STALL_MS   stall threshold, default 50
//   STALE_BENCH_PROFILE    directory: start the V8 CPU profiler; SIGUSR2 writes
//                          <dir>/cpu-<n>.cpuprofile and restarts it
//   STALE_BENCH_OP_MS      record every synchronous node:sqlite call and large
//                          JSON.parse/stringify that holds the thread this long
//                          (default 20), with SQL text, rows, bytes and call site
import fs from "node:fs";
import * as nodeSqlite from "node:sqlite";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import inspector from "node:inspector";

const out = process.env.STALE_BENCH_LOOP_OUT;
if (out) {
  const stallMs = Number(process.env.STALE_BENCH_STALL_MS ?? 50);
  const tickMs = 10;
  const write = (record) => {
    try {
      fs.appendFileSync(out, `${JSON.stringify({ pid: process.pid, ...record })}\n`);
    } catch {}
  };
  // Wall clock and V8 monotonic micros, so stalls align with trace spans and profiles.
  const nowUs = () => Number(process.hrtime.bigint() / 1000n);
  write({ type: "start", pid: process.pid, wallMs: Date.now(), monoUs: nowUs(), timeOrigin: performance.timeOrigin });

  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const lag = now - last - tickMs;
    if (lag >= stallMs) {
      const endWall = Date.now();
      write({
        type: "stall",
        ms: Math.round(lag),
        startWallMs: Math.round(endWall - lag),
        endWallMs: endWall,
        endMonoUs: nowUs(),
      });
    }
    last = now;
  }, tickMs);
  timer.unref();
  // Synchronous work that holds the main thread: every node:sqlite statement
  // and big JSON calls. Only slow ones are written; all are summed per window.
  const opMs = Number(process.env.STALE_BENCH_OP_MS ?? 20);
  const acc = { sqliteMs: 0, sqliteCalls: 0, jsonMs: 0 };
  const callSite = () => {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 40;
    const stack = new Error().stack ?? "";
    Error.stackTraceLimit = limit;
    return stack
      .split("\n")
      .slice(1)
      .map((l) => l.trim().replace(/^at /, ""))
      .filter((l) => !l.includes("loop-monitor.mjs") && !l.includes("node_modules/effect/") && !l.includes("(node:"))
      .slice(0, 8)
      .map((l) => l.replace(/\(?(?:file:\/\/)?[^()]*\/(apps|packages|turnless|node_modules)\//, "($1/"));
  };
  const sizeOf = (value, budget = 50_000_000) => {
    let bytes = 0;
    const visit = (v) => {
      if (bytes > budget || v == null) return;
      if (typeof v === "string") bytes += v.length;
      else if (v instanceof Uint8Array) bytes += v.byteLength;
      else if (typeof v === "number" || typeof v === "bigint" || typeof v === "boolean") bytes += 8;
      else if (Array.isArray(v)) for (const x of v) visit(x);
      else if (typeof v === "object") for (const k in v) visit(v[k]);
    };
    visit(value);
    return bytes;
  };
  const statementDb = new WeakMap();
  const dbName = new WeakMap();
  const DatabaseSync = nodeSqlite.DatabaseSync;
  const StatementSync = nodeSqlite.StatementSync;
  const sqlText = (sql) => String(sql ?? "").replace(/\s+/g, " ").trim().slice(0, 400);
  const recordSql = (method, sql, db, startedAt, ms, extra) => {
    write({
      type: "op",
      op: "sqlite",
      method,
      sql: sqlText(sql),
      db: db ? dbName.get(db) : undefined,
      ms: Math.round(ms * 10) / 10,
      startWallMs: Math.round(performance.timeOrigin + startedAt),
      ...extra,
      stack: callSite(),
    });
  };
  // Slow statements: record full SQL, the query plan and param shapes once
  // (synthetic data only; param values are summarised, not written).
  const explained = new Set();
  const explainOnce = (statement, params) => {
    const sql = String(statement.sourceSQL ?? "");
    const db = statementDb.get(statement);
    if (!db || explained.has(sql)) return;
    explained.add(sql);
    let plan;
    try {
      plan = prepare.call(db, `EXPLAIN QUERY PLAN ${sql}`).all(...params).map((r) => `${r.id}<${r.parent} ${r.detail}`);
    } catch (e) {
      plan = [`explain failed: ${e.message}`];
    }
    write({
      type: "plan",
      sql,
      plan,
      params: params.map((v) => {
        if (typeof v !== "string") return typeof v;
        let n;
        try {
          const parsed = JSON.parse(v);
          if (Array.isArray(parsed)) n = parsed.length;
        } catch {}
        return n === undefined ? `string(${v.length})` : `jsonArray(${n})`;
      }),
    });
  };
  const prepare = DatabaseSync?.prototype.prepare;
  if (DatabaseSync && StatementSync) {
    const OriginalDatabase = DatabaseSync;
    OriginalDatabase.prototype.prepare = function (sql, ...rest) {
      if (!dbName.has(this)) {
        let name;
        try {
          name = this.location?.() ?? undefined;
        } catch {}
        dbName.set(this, name ? path.basename(name) : ":memory:");
      }
      const t0 = performance.now();
      const statement = prepare.call(this, sql, ...rest);
      const ms = performance.now() - t0;
      acc.sqliteMs += ms;
      statementDb.set(statement, this);
      if (ms >= opMs) recordSql("prepare", sql, this, t0, ms, {});
      return statement;
    };
    const exec = OriginalDatabase.prototype.exec;
    OriginalDatabase.prototype.exec = function (sql) {
      if (!dbName.has(this)) {
        let name;
        try {
          name = this.location?.() ?? undefined;
        } catch {}
        dbName.set(this, name ? path.basename(name) : ":memory:");
      }
      const t0 = performance.now();
      try {
        return exec.call(this, sql);
      } finally {
        const ms = performance.now() - t0;
        acc.sqliteMs += ms;
        acc.sqliteCalls += 1;
        if (ms >= opMs) recordSql("exec", sql, this, t0, ms, {});
      }
    };
    for (const method of ["all", "get", "run"]) {
      const original = StatementSync.prototype[method];
      StatementSync.prototype[method] = function (...params) {
        const t0 = performance.now();
        const result = original.apply(this, params);
        const ms = performance.now() - t0;
        acc.sqliteMs += ms;
        acc.sqliteCalls += 1;
        if (ms >= 1000) explainOnce(this, params);
        if (ms >= opMs)
          recordSql(method, this.sourceSQL, statementDb.get(this), t0, ms, {
            rows: method === "all" ? result.length : method === "get" ? (result ? 1 : 0) : Number(result?.changes ?? 0),
            bytes: method === "run" ? undefined : sizeOf(result),
          });
        return result;
      };
    }
    const iterate = StatementSync.prototype.iterate;
    StatementSync.prototype.iterate = function (...params) {
      const self = this;
      const t0 = performance.now();
      const inner = iterate.apply(this, params);
      let busy = performance.now() - t0;
      let rows = 0;
      let bytes = 0;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        acc.sqliteMs += busy;
        acc.sqliteCalls += 1;
        if (busy >= opMs) recordSql("iterate", self.sourceSQL, statementDb.get(self), t0, busy, { rows, bytes, spanMs: Math.round(performance.now() - t0) });
      };
      return {
        [Symbol.iterator]() {
          return this;
        },
        next() {
          const s = performance.now();
          const r = inner.next();
          busy += performance.now() - s;
          if (r.done) finish();
          else {
            rows += 1;
            if (bytes < 50_000_000) bytes += sizeOf(r.value);
          }
          return r;
        },
        return(value) {
          finish();
          return inner.return ? inner.return(value) : { done: true, value };
        },
      };
    };
  }
  const parse = JSON.parse;
  JSON.parse = function (text, reviver) {
    if (typeof text !== "string" || text.length < 65_536) return parse(text, reviver);
    const t0 = performance.now();
    try {
      return parse(text, reviver);
    } finally {
      const ms = performance.now() - t0;
      acc.jsonMs += ms;
      if (ms >= opMs)
        write({ type: "op", op: "json.parse", ms: Math.round(ms * 10) / 10, bytes: text.length, startWallMs: Math.round(performance.timeOrigin + t0), stack: callSite() });
    }
  };
  const stringify = JSON.stringify;
  JSON.stringify = function (value, replacer, space) {
    const t0 = performance.now();
    const out = stringify(value, replacer, space);
    const ms = performance.now() - t0;
    if (ms >= 1) acc.jsonMs += ms;
    if (ms >= opMs)
      write({ type: "op", op: "json.stringify", ms: Math.round(ms * 10) / 10, bytes: out?.length ?? 0, startWallMs: Math.round(performance.timeOrigin + t0), stack: callSite() });
    return out;
  };

  const window = setInterval(() => {
    const busy = { sqliteMs: Math.round(acc.sqliteMs), sqliteCalls: acc.sqliteCalls, jsonMs: Math.round(acc.jsonMs) };
    acc.sqliteMs = 0;
    acc.sqliteCalls = 0;
    acc.jsonMs = 0;
    write({
      type: "window",
      ...busy,
      wallMs: Date.now(),
      p50: histogram.percentile(50) / 1e6,
      p99: histogram.percentile(99) / 1e6,
      max: histogram.max / 1e6,
      mean: histogram.mean / 1e6,
    });
    histogram.reset();
  }, 1_000);
  window.unref();

  const profileDir = process.env.STALE_BENCH_PROFILE;
  if (profileDir) {
    fs.mkdirSync(profileDir, { recursive: true });
    const session = new inspector.Session();
    session.connect();
    let n = 0;
    const post = (method, params) =>
      new Promise((resolve, reject) =>
        session.post(method, params ?? {}, (error, result) => (error ? reject(error) : resolve(result))),
      );
    const start = async () => {
      await post("Profiler.enable");
      await post("Profiler.setSamplingInterval", { interval: 1000 });
      await post("Profiler.start");
      write({ type: "profile-start", wallMs: Date.now(), monoUs: nowUs() });
    };
    void start();
    process.on("SIGUSR2", async () => {
      try {
        const { profile } = await post("Profiler.stop");
        const file = path.join(profileDir, `cpu-${++n}.cpuprofile`);
        fs.writeFileSync(file, JSON.stringify(profile));
        write({ type: "profile-written", file, wallMs: Date.now(), monoUs: nowUs() });
        await post("Profiler.start");
        write({ type: "profile-start", wallMs: Date.now(), monoUs: nowUs() });
      } catch (error) {
        write({ type: "profile-error", message: String(error) });
      }
    });
  }
}
