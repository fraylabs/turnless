#!/usr/bin/env node
// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// A stand-in for `codex app-server`, for the workflow steps walk only. No model runs. It opens a
// session as Codex does (with the tool address and token the app hands it), writes down every turn
// the app sends and ends it after a moment. A turn whose text holds HOLD-TURN stays open until the
// walk writes ctl/end-<turn id>.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeCrypto from "node:crypto";
import * as NodeURL from "node:url";
import { Seat } from "./seat.mjs";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("codex-cli 0.145.0");
  process.exit(0);
}
const dir = process.env.WORKFLOW_WALK_DIR;
if (!dir) process.exit(1);
if (args[0] === "exec") {
  // The app asks for a pull request title and description before it asks GitHub; any words will do.
  const at = args.indexOf("--output-last-message");
  NodeFS.writeFileSync(
    args[at + 1],
    JSON.stringify({ title: "Made-up title", body: "Made-up body" }),
  );
  process.exit(0);
}
const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  NodeFS.readFileSync(
    NodePath.join(here, "../../apps/server/src/provider/testFixtures/codexMultiAgentWire.json"),
    "utf8",
  ),
).responses;
const log = (entry) =>
  NodeFS.appendFileSync(
    NodePath.join(dir, "peer.jsonl"),
    `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...entry })}\n`,
  );
const write = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const url = args.map((arg) => arg.match(/^mcp_servers\.t3-code\.url=(.+)$/)?.[1]).find(Boolean);
const token = process.env.T3_MCP_BEARER_TOKEN;
const seat = url && token ? new Seat(url, token) : null;
// The vault capability names the character the session acts as.
const character = process.env.TURNLESS_ACTAS_VAULT_TOKEN?.split(".")[0] ?? null;
let threadId = null;
let active = null;
const queue = [];

const opened = (params) => ({
  ...fixture.threadStart,
  cwd: params?.cwd ?? process.cwd(),
  sandbox: { type: "dangerFullAccess" },
  approvalPolicy: "never",
  thread: {
    ...fixture.threadStart.thread,
    id: threadId,
    sessionId: threadId,
    cwd: params?.cwd ?? process.cwd(),
  },
});
const finish = (status = "completed") => {
  if (!active) return;
  const { turn } = active;
  clearInterval(active.timer);
  active = null;
  log({ kind: "turn-end", threadId, turnId: turn.id, status });
  write({ method: "turn/completed", params: { threadId, turn: { ...turn, status } } });
  next();
};
const next = () => {
  if (active || !queue.length) return;
  const { turn, text } = queue.shift();
  write({ method: "turn/started", params: { threadId, turn } });
  const held = text.includes("HOLD-TURN");
  const startedAt = Date.now();
  const end = NodePath.join(dir, "ctl", `end-${turn.id}`);
  active = { turn };
  active.timer = setInterval(() => {
    if (NodeFS.existsSync(end) || (!held && Date.now() - startedAt > 1_500)) finish();
  }, 150);
};

NodeReadline.createInterface({ input: process.stdin }).on("line", async (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = message;
  if (id === undefined || method === undefined) return;
  const reply = (result) => write({ id, result });
  if (method === "initialize")
    return reply({
      userAgent: "codex_stand_in/0.145.0 (workflow walk)",
      codexHome: process.env.CODEX_HOME ?? dir,
      platformFamily: "unix",
      platformOs: "linux",
    });
  if (method === "account/read")
    return reply({ account: { type: "apiKey" }, requiresOpenaiAuth: false });
  if (method === "skills/list") return reply({ data: [] });
  if (method === "model/list")
    return reply({
      data: [
        {
          id: "gpt-5.6-sol",
          model: "gpt-5.6-sol",
          displayName: "Stand-in",
          description: "No model",
          hidden: false,
          isDefault: true,
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "medium" }],
        },
      ],
      nextCursor: null,
    });
  if (method === "thread/start" || method === "thread/resume") {
    threadId = params?.threadId ?? NodeCrypto.randomUUID();
    if (seat)
      await seat.tools().catch((error) => log({ kind: "tools-failed", detail: String(error) }));
    log({ kind: "session", method, threadId, url, token, character, cwd: params?.cwd ?? null });
    return reply(opened(params));
  }
  if (method === "mcpServerStatus/list") {
    const tools = seat ? await seat.tools().catch(() => []) : [];
    return reply({
      data: seat
        ? [
            {
              name: "t3-code",
              authStatus: "bearerToken",
              resources: [],
              resourceTemplates: [],
              tools: Object.fromEntries(tools.map((tool) => [tool.name, tool])),
            },
          ]
        : [],
      nextCursor: null,
    });
  }
  if (method === "turn/start") {
    const text = (params?.input ?? [])
      .filter((item) => item.type === "text")
      .map((item) => item.text)
      .join("\n");
    const turn = { ...fixture.turnStart.turn, id: NodeCrypto.randomUUID() };
    log({ kind: "turn", threadId, turnId: turn.id, character, text });
    reply({ ...fixture.turnStart, turn });
    queue.push({ turn, text });
    return next();
  }
  if (method === "turn/interrupt") {
    reply({});
    return finish("interrupted");
  }
  return reply({});
});
