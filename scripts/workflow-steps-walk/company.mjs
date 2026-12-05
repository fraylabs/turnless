// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// The throwaway company for the workflow steps walk: the real source server in a temp folder, its
// seats on a stand-in Codex (no model), a stand-in vault, and the real web pages in a real Chrome.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";
import * as NodeSqlite from "node:sqlite";
import { Seat } from "./seat.mjs";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const repository = NodePath.resolve(here, "../..");
const serverEntry = NodePath.join(repository, "apps/server/src/bin.ts");
const load = (file) => import(NodeURL.pathToFileURL(NodePath.join(repository, file)).href);
export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(what, read, { timeout = 60_000, every = 300 } = {}) {
  let last;
  for (const started = Date.now(); Date.now() - started < timeout;) {
    try {
      last = await read();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await delay(every);
  }
  throw Error(
    `waited ${Math.round(timeout / 1000)} s for ${what}${last instanceof Error ? `: ${last.message}` : ""}`,
  );
}

export class Company {
  constructor({ dir, port, seats, administrators, remote, caFile, vault, panel, log }) {
    Object.assign(this, { dir, port, seats, administrators, remote, caFile, vault, panel, log });
    this.serverBase = `http://127.0.0.1:${port}`;
    this.base = process.env.WALK_RENDERER;
    this.root = NodePath.join(dir, "turnless");
    this.t3 = NodePath.join(dir, "t3");
    this.workspace = NodePath.join(dir, "workspace/refund-shop");
    this.project = { id: "refund-shop", title: "Refund shop" };
    this.peerLog = NodePath.join(dir, "peer.jsonl");
    this.brokerToken = NodeCrypto.randomBytes(24).toString("base64url");
    this.vaultReads = [];
  }

  async prepare() {
    for (const folder of [
      this.t3,
      NodePath.join(this.t3, "userdata"),
      this.root,
      NodePath.join(this.dir, "home"),
      NodePath.join(this.dir, "tmp"),
      NodePath.join(this.dir, "ctl"),
      NodePath.join(this.root, "boards"),
    ])
      NodeFS.mkdirSync(folder, { recursive: true, mode: 0o700 });
    NodeFS.writeFileSync(NodePath.join(this.root, ".turnless-experiment"), "");
    NodeFS.writeFileSync(
      NodePath.join(this.root, "roster-administrators.json"),
      JSON.stringify({ version: 1, administrators: this.administrators }),
      { mode: 0o600 },
    );
    // The Board's issue lead, as a company sets it.
    NodeFS.mkdirSync(NodePath.join(this.root, "company"), { mode: 0o700 });
    NodeFS.writeFileSync(
      NodePath.join(this.root, "company/issues.json"),
      JSON.stringify({ boards: { [this.project.id]: this.administrators[0] } }),
      { mode: 0o600 },
    );
    NodeFS.mkdirSync(this.workspace, { recursive: true });
    const git = (...args) =>
      NodeChildProcess.execFileSync("git", args, { cwd: this.workspace, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    NodeFS.writeFileSync(
      NodePath.join(this.workspace, "README.md"),
      "# Refund shop\n\nMade-up project.\n",
    );
    git("add", "-A");
    git("-c", "user.name=Walk", "-c", "user.email=walk@example.test", "commit", "-qm", "start");
    git("remote", "add", "origin", this.remote);
    // Pushes stay on this machine.
    const bare = NodePath.join(this.dir, "origin.git");
    NodeChildProcess.execFileSync("git", ["clone", "-q", "--bare", this.workspace, bare], {
      stdio: "pipe",
    });
    git("config", `url.${NodeURL.pathToFileURL(bare).href}.pushInsteadOf`, this.remote);
    const codex = NodePath.join(this.dir, "codex");
    NodeFS.writeFileSync(
      codex,
      `#!/usr/bin/env bash\nexec ${process.execPath} ${NodePath.join(here, "codex-peer.mjs")} "$@"\n`,
      { mode: 0o755 },
    );
    // The signed-in GitHub CLI the pull request buttons use. Its person is not the workflow's login.
    NodeFS.mkdirSync(NodePath.join(this.dir, "bin"));
    this.ghLog = NodePath.join(this.dir, "gh.log");
    NodeFS.writeFileSync(this.ghLog, "");
    NodeFS.writeFileSync(
      NodePath.join(this.dir, "bin/gh"),
      `#!/usr/bin/env bash\nexport NODE_EXTRA_CA_CERTS=${this.caFile} GH_WALK_LOG=${this.ghLog} GH_WALK_TOKEN=${this.panel.token} GH_WALK_LOGIN=${this.panel.login} GH_WALK_SLUG=${this.panel.slug}\nexec ${process.execPath} ${NodePath.join(here, "gh.mjs")} "$@"\n`,
      { mode: 0o755 },
    );
    NodeFS.writeFileSync(
      NodePath.join(this.t3, "userdata/settings.json"),
      JSON.stringify({
        textGenerationModelSelection: { instanceId: "codex", model: "gpt-5.6-sol" },
        providers: {
          codex: {
            enabled: true,
            binaryPath: codex,
            homePath: NodePath.join(this.dir, "codex-home"),
          },
          claudeAgent: { enabled: false },
          cursor: { enabled: false },
          grok: { enabled: false },
          opencode: { enabled: false },
        },
      }),
      { mode: 0o600 },
    );
    NodeFS.mkdirSync(NodePath.join(this.dir, "codex-home"), { recursive: true });
    await this.#startVault();
  }

  /** The vault the app asks with a seat's own capability. It knows made-up values only. */
  #startVault() {
    this.vaultServer = NodeHttp.createServer((request, reply) => {
      let text = "";
      request.on("data", (chunk) => (text += chunk));
      request.on("end", () => {
        const send = (status, body) => {
          reply.writeHead(status, { "content-type": "application/json" });
          reply.end(JSON.stringify(body));
        };
        let body = {};
        try {
          body = JSON.parse(text || "{}");
        } catch {}
        const token = (request.headers.authorization ?? "").replace(/^Bearer /, "");
        if (body.operation === "vault-availability")
          return send(200, { result: { connected: true } });
        const at = token.lastIndexOf(".");
        const seat = token.slice(0, at);
        const proof = NodeCrypto.createHmac("sha256", this.brokerToken)
          .update(`actas-vault-seat:${seat}`)
          .digest("base64url");
        if (at < 0 || token.slice(at + 1) !== proof) return send(403, { reasonCategory: "auth" });
        const value = this.vault[seat]?.[body.path];
        this.vaultReads.push({
          at: new Date().toISOString(),
          seat,
          path: body.path,
          given: value !== undefined,
        });
        if (body.operation !== "read" || value === undefined)
          return send(403, { reasonCategory: "host_grant" });
        return send(200, { result: { path: body.path, value } });
      });
    });
    return new Promise((resolve) =>
      this.vaultServer.listen(0, "127.0.0.1", () => {
        this.vaultUrl = `http://127.0.0.1:${this.vaultServer.address().port}`;
        resolve();
      }),
    );
  }

  env() {
    return [
      `PATH=${NodePath.join(this.dir, "bin")}:${NodePath.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
      `HOME=${NodePath.join(this.dir, "home")}`,
      `TMPDIR=${NodePath.join(this.dir, "tmp")}`,
      `TURNLESS_EXPERIMENT_ROOT=${this.root}`,
      `NODE_EXTRA_CA_CERTS=${this.caFile}`,
      `WORKFLOW_WALK_DIR=${this.dir}`,
      "TURNLESS_BUILD=1",
      "TURNLESS_BRAND=public",
      "T3CODE_TELEMETRY_ENABLED=false",
      "NO_COLOR=1",
    ];
  }

  async start() {
    const output = NodeFS.openSync(NodePath.join(this.dir, "server.log"), "a");
    this.server = NodeChildProcess.spawn(
      "/usr/bin/env",
      [
        "-i",
        ...this.env(),
        process.execPath,
        "--import",
        process.env.WALK_TSX,
        "--trace-exit",
        "--trace-uncaught",
        serverEntry,
        "serve",
        "--host",
        "127.0.0.1",
        "--port",
        String(this.port),
        "--dev-url",
        this.base,
        "--base-dir",
        this.t3,
        "--no-browser",
        "--bootstrap-fd",
        "3",
      ],
      { cwd: this.dir, stdio: ["ignore", output, output, "pipe"] },
    );
    this.server.stdio[3].end(
      `${JSON.stringify({
        mode: "desktop",
        noBrowser: true,
        port: this.port,
        t3Home: this.t3,
        host: "127.0.0.1",
        desktopBootstrapToken: NodeCrypto.randomBytes(24).toString("base64url"),
        actasCustody: { url: this.vaultUrl, vaultUrl: this.vaultUrl, token: this.brokerToken },
      })}\n`,
    );
    let exited = null;
    this.server.once("exit", (code, signal) => {
      exited = { code, signal };
      if (!this.stopping) this.log(`THE SERVER EXITED: ${JSON.stringify(exited)}`);
    });
    await until(
      "the server",
      async () => {
        if (exited) throw Error(`server exited ${JSON.stringify(exited)}`);
        return (
          await fetch(`${this.serverBase}/.well-known/t3/environment`, {
            signal: AbortSignal.timeout(3_000),
          })
        ).ok;
      },
      { timeout: 180_000 },
    );
    this.bearer = this.cli("auth", "session", "issue", "--base-dir", this.t3, "--token-only")
      .trim()
      .split("\n")
      .at(-1);
  }

  async stop() {
    if (!this.server || this.server.exitCode !== null || this.server.signalCode !== null) return;
    const server = this.server;
    this.stopping = true;
    const gone = new Promise((resolve) => server.once("exit", resolve));
    server.kill("SIGTERM");
    const hard = setTimeout(() => server.kill("SIGKILL"), 20_000);
    await gone;
    clearTimeout(hard);
    this.stopping = false;
  }

  cli(...args) {
    return NodeChildProcess.execFileSync(
      "/usr/bin/env",
      [
        "-i",
        ...this.env(),
        process.execPath,
        "--import",
        process.env.WALK_TSX,
        serverEntry,
        ...args,
      ],
      { encoding: "utf8" },
    );
  }

  async http(method, route, body) {
    const reply = await fetch(`${this.serverBase}${route}`, {
      method,
      headers: { authorization: `Bearer ${this.bearer}`, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await reply.text();
    if (!reply.ok) throw Error(`${route}: HTTP ${reply.status} ${text.slice(0, 400)}`);
    return text ? JSON.parse(text) : undefined;
  }

  dispatch(command) {
    return this.http("POST", "/api/orchestration/dispatch", {
      commandId: NodeCrypto.randomUUID(),
      ...command,
    });
  }

  /** The project and its conversations through the app's own door, then the roster on its Board. */
  async found() {
    const createdAt = new Date().toISOString();
    await this.dispatch({
      type: "project.create",
      projectId: this.project.id,
      title: this.project.title,
      workspaceRoot: this.workspace,
      createdAt,
    });
    for (const seat of this.seats)
      await this.dispatch({
        type: "thread.create",
        threadId: seat.id,
        projectId: this.project.id,
        title: seat.title,
        modelSelection: { instanceId: "codex", model: "gpt-5.6-sol" },
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      });
    await this.stop();
    const { BoardStore } = await load(
      "apps/server/node_modules/@turnless/board-engine/src/index.mjs",
    );
    const { installWorkSchema } = await load("turnless/modules/coordination/work-schema.mjs");
    const { setTaskProjectEnabled, bindTaskMembers } = await load(
      "turnless/modules/coordination/tasks.mjs",
    );
    const { installRosterSchema } = await load("turnless/modules/coordination/roster.mjs");
    const catalogFile = NodePath.join(this.root, "board-view.json");
    const catalog = NodeFS.existsSync(catalogFile)
      ? JSON.parse(NodeFS.readFileSync(catalogFile, "utf8"))
      : { version: "turnless.board-view.v2", projects: [] };
    let entry = catalog.projects.find(({ projectId }) => projectId === this.project.id);
    if (!entry) {
      entry = {
        projectId: this.project.id,
        title: this.project.title,
        database: NodePath.join(this.root, "boards", `${this.project.id}.sqlite`),
      };
      catalog.projects.push(entry);
      NodeFS.writeFileSync(catalogFile, `${JSON.stringify(catalog, null, 2)}\n`, { mode: 0o600 });
      this.log("the server had not made the Board yet; the walk wrote the catalog entry");
    }
    this.board = entry.database;
    const store = new BoardStore({ path: this.board });
    try {
      installWorkSchema(store);
      setTaskProjectEnabled(store, this.project.id, true);
      store.register(this.seats.map(({ id, title }) => ({ id, title })));
      bindTaskMembers(
        store,
        this.project.id,
        this.seats.map(({ id }) => ({ actor: id, nativeThreadId: id })),
      );
      installRosterSchema(store);
    } finally {
      store.close();
    }
    NodeFS.chmodSync(this.board, 0o600);
    await this.start();
  }

  read(sql, ...params) {
    const db = new NodeSqlite.DatabaseSync(this.board, { readOnly: true, timeout: 30_000 });
    try {
      return db.prepare(sql).all(...params);
    } finally {
      db.close();
    }
  }

  peer() {
    if (!NodeFS.existsSync(this.peerLog)) return [];
    return NodeFS.readFileSync(this.peerLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }

  /** Every turn the app handed to the stand-in Codex since `from` (a peer() length). */
  turns(from = 0) {
    return this.peer()
      .slice(from)
      .filter(({ kind }) => kind === "turn");
  }

  endTurn(turnId) {
    NodeFS.writeFileSync(NodePath.join(this.dir, "ctl", `end-${turnId}`), "");
  }

  /** Start the seat's own session with a first message, as a person writing in its chat does. */
  async wake(seatId, text = "Good morning. Nothing to do yet.") {
    await this.dispatch({
      type: "thread.turn.start",
      threadId: seatId,
      message: { messageId: NodeCrypto.randomUUID(), role: "user", text, attachments: [] },
      modelSelection: { instanceId: "codex", model: "gpt-5.6-sol" },
      runtimeMode: "full-access",
      interactionMode: "default",
      createdAt: new Date().toISOString(),
    });
  }

  /**
   * The seat's tool, with the token its own session was given. A run's session acts as the same
   * character, so each seat keeps the conversation its first session opened.
   */
  seat(seatId) {
    const sessions = this.peer().filter(({ kind, token }) => kind === "session" && token);
    this.own ??= {};
    this.own[seatId] ??= sessions.find(({ character }) => character === seatId)?.threadId;
    const session = sessions.findLast(({ threadId }) => threadId === this.own[seatId]);
    if (!session) throw Error(`no session for ${seatId} yet`);
    this.handles ??= {};
    if (this.handles[seatId]?.token !== session.token)
      this.handles[seatId] = new Seat(session.url, session.token);
    return this.handles[seatId];
  }

  pairingUrl() {
    const made = JSON.parse(
      this.cli(
        "auth",
        "pairing",
        "create",
        "--base-dir",
        this.t3,
        "--base-url",
        this.base,
        "--json",
      ).replace(/^[^{]*/, ""),
    );
    return (
      made.pairUrl ??
      made.pairingUrl ??
      `${this.base}/pair#token=${encodeURIComponent(made.credential)}`
    );
  }

  /** A pushed branch with one change, checked out in the project folder. */
  branch(name) {
    const git = (...args) =>
      NodeChildProcess.execFileSync(
        "git",
        ["-c", "user.name=Walk", "-c", "user.email=walk@example.test", ...args],
        { cwd: this.workspace, stdio: "pipe" },
      );
    git("checkout", "-qb", name, "main");
    NodeFS.writeFileSync(NodePath.join(this.workspace, `${name}.txt`), `${name}\n`);
    git("add", "-A");
    git("commit", "-qm", "Add refund");
    git("push", "-q", "-u", "origin", name);
  }

  /** The app's own request socket, as the page opens it. Used for what a button asks the server. */
  async rpc(tag, payload) {
    const { ticket } = await this.http("POST", "/api/auth/websocket-ticket", {});
    const socket = new WebSocket(
      `${this.serverBase.replace("http", "ws")}/ws?wsTicket=${encodeURIComponent(ticket)}`,
    );
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve);
      socket.addEventListener("error", () => reject(Error("the socket did not open")));
    });
    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error(`${tag}: no answer`)), 60_000);
        const chunks = [];
        socket.addEventListener("message", ({ data }) => {
          for (const message of [JSON.parse(data)].flat()) {
            if (message._tag === "Chunk") {
              chunks.push(...message.values);
              socket.send(JSON.stringify({ _tag: "Ack", requestId: message.requestId }));
            }
            if (message._tag === "Exit" || message._tag === "Defect") {
              clearTimeout(timer);
              resolve({ ...message, chunks });
            }
          }
        });
        socket.send(JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] }));
      });
    } finally {
      socket.close();
    }
  }
}

export async function openBrowser(executablePath) {
  const { chromium } = NodeModule.createRequire(
    NodePath.join(repository, "apps/desktop/package.json"),
  )("playwright-core");
  return chromium.launch({ executablePath, headless: false });
}
