// Minimal codex app-server stand-in for runtime-level collab tests.
// Speaks just enough of the protocol for CodexSessionRuntime to start a
// session, using REAL captured responses (codexMultiAgentWire.json), then
// replays a scripted multi-agent notification sequence read from the
// T3_CODEX_COLLAB_SCRIPT env var (a JSON file path) when the first turn
// starts. Runs as a plain Node process — stdlib only.
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  NodeFS.readFileSync(NodePath.join(here, "codexMultiAgentWire.json"), "utf8"),
);
const script = JSON.parse(NodeFS.readFileSync(process.env.T3_CODEX_COLLAB_SCRIPT, "utf8"));
if (script.recordPid)
  NodeFS.writeFileSync(`${process.env.T3_CODEX_COLLAB_SCRIPT}.pid`, String(process.pid));

const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
let turnStartCount = 0;
let activeTurn;

const rl = NodeReadline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method } = message;
  if (method === undefined && script.serverRequests?.some((request) => request.id === id)) {
    NodeFS.appendFileSync(
      `${process.env.T3_CODEX_COLLAB_SCRIPT}.responses`,
      `${JSON.stringify({ id, result: message.result, error: message.error })}\n`,
    );
    if (script.completeTurnOnServerResponse && activeTurn) {
      write({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: {
          threadId: script.rootThreadId,
          turn: {
            ...activeTurn,
            status: message.result?.decision === "cancel" ? "interrupted" : "completed",
          },
        },
      });
    }
    return;
  }
  if (method === "initialize") {
    write({
      id,
      result: {
        userAgent: "t3-collab-mock/0.0.0",
        codexHome: "/tmp",
        platformFamily: "unix",
        platformOs: "linux",
      },
    });
    return;
  }
  if (method === "account/read") {
    write({ id, result: { account: { type: "apiKey" }, requiresOpenaiAuth: false } });
    return;
  }
  if (method === "skills/list") {
    write({ id, result: { data: script.skills ?? [] } });
    return;
  }
  if (method === "model/list") {
    write({ id, result: { data: [] } });
    return;
  }
  if ((method === "thread/start" || method === "thread/resume") && script.recordThreadOpens) {
    NodeFS.appendFileSync(
      `${process.env.T3_CODEX_COLLAB_SCRIPT}.opens`,
      `${JSON.stringify({ method, params: message.params })}\n`,
    );
  }
  if (method === "thread/start") {
    write({
      id,
      result: {
        ...fixture.responses.threadStart,
        cwd: script.threadStartCwd ?? fixture.responses.threadStart.cwd,
      },
    });
    return;
  }
  if (method === "thread/resume") {
    if (script.recordRequests) {
      NodeFS.appendFileSync(
        `${process.env.T3_CODEX_COLLAB_SCRIPT}.requests`,
        `${JSON.stringify({ method, params: message.params })}\n`,
      );
    }
    const threadId = message.params?.threadId;
    const childSnapshot = script.childResumeSnapshots?.[threadId];
    if (script.resumeRequestMarker) {
      write({
        jsonrpc: "2.0",
        method: "serverRequest/resolved",
        params: {
          threadId: script.rootThreadId,
          requestId: script.resumeRequestMarker,
        },
      });
    }
    if (childSnapshot?.hang) {
      return;
    }
    if (childSnapshot?.error) {
      write({ id, error: { code: -32000, message: childSnapshot.error } });
      return;
    }
    if (childSnapshot) {
      write({
        id,
        result: {
          ...fixture.responses.threadStart,
          model: childSnapshot.model,
          reasoningEffort: childSnapshot.reasoningEffort,
          thread: {
            ...fixture.responses.threadStart.thread,
            id: threadId,
            sessionId: threadId,
          },
        },
      });
      for (const notification of childSnapshot.notifications ?? []) {
        write({ jsonrpc: "2.0", method: notification.method, params: notification.params });
      }
      return;
    }
    write({
      id,
      result: {
        ...fixture.responses.threadStart,
        sandbox: script.resumedSandbox ?? fixture.responses.threadStart.sandbox,
      },
    });
    return;
  }
  if (script.recordMethods && (method === "thread/compact/start" || method === "turn/start")) {
    NodeFS.appendFileSync(`${process.env.T3_CODEX_COLLAB_SCRIPT}.methods`, `${method}\n`);
  }
  if (method === "thread/compact/start") {
    // Codex runs a manual compaction as a turn of its own.
    const threadId = message.params?.threadId;
    const turn = { ...fixture.responses.turnStart.turn, id: "compaction-turn" };
    write({ id, result: {} });
    const finish = () => {
      write({ jsonrpc: "2.0", method: "turn/started", params: { threadId, turn } });
      write({ jsonrpc: "2.0", method: "thread/compacted", params: { threadId, turnId: turn.id } });
      if (script.recordMethods)
        NodeFS.appendFileSync(`${process.env.T3_CODEX_COLLAB_SCRIPT}.methods`, "compacted\n");
      write({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId, turn: { ...turn, status: "completed" } },
      });
    };
    // A long compaction: Codex accepts the request at once and finishes later.
    if (script.compactionDelayMs) setTimeout(finish, script.compactionDelayMs);
    else finish();
    return;
  }
  if (method === "turn/start") {
    if (script.recordSecondTurnInput && turnStartCount === 1) {
      const text = message.params.input.find((item) => item.type === "text")?.text ?? "";
      NodeFS.writeFileSync(`${process.env.T3_CODEX_COLLAB_SCRIPT}.second-turn-input`, text);
    }
    const turnId = script.turnIds?.[turnStartCount];
    const turn = turnId
      ? { ...fixture.responses.turnStart.turn, id: turnId }
      : fixture.responses.turnStart.turn;
    activeTurn = turn;
    turnStartCount += 1;
    write({ id, result: { ...fixture.responses.turnStart, turn } });
    const rootThreadId = script.rootThreadId;
    if (script.onlyFirstTurnStarts !== true || turnStartCount === 1) {
      write({
        jsonrpc: "2.0",
        method: "turn/started",
        params: { threadId: rootThreadId, turn },
      });
    }
    for (const notification of script.notifications) {
      write({ jsonrpc: "2.0", method: notification.method, params: notification.params });
    }
    const sendRequests = () => {
      for (const request of script.serverRequests ?? []) {
        write({ jsonrpc: "2.0", id: request.id, method: request.method, params: request.params });
      }
    };
    if (!script.deferFirstTurnRequests) {
      sendRequests();
    } else if (turnStartCount === 1) {
      const release = `${process.env.T3_CODEX_COLLAB_SCRIPT}.release-requests`;
      NodeFS.watchFile(release, { persistent: false, interval: 20 }, () => {
        if (!NodeFS.existsSync(release)) return;
        NodeFS.unwatchFile(release);
        sendRequests();
      });
    }
    if (script.holdTurnOpen !== true) {
      write({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: {
          threadId: rootThreadId,
          turn: { ...turn, status: "completed" },
        },
      });
    }
    return;
  }
  if (method === "turn/interrupt") {
    // Record which thread/turn was interrupted (append-only sidecar file the
    // test reads) so Stop coverage can assert every live child was reached.
    // failInterruptFor simulates a dead child whose interrupt errors.
    const target = message.params?.threadId;
    NodeFS.appendFileSync(
      `${process.env.T3_CODEX_COLLAB_SCRIPT}.interrupts`,
      `${JSON.stringify({ threadId: target, turnId: message.params?.turnId })}\n`,
    );
    if (
      script.expectedActiveTurnId &&
      message.params?.threadId === script.rootThreadId &&
      message.params?.turnId !== script.expectedActiveTurnId
    ) {
      write({
        id,
        error: {
          code: -32000,
          message: `expected active turn id ${message.params?.turnId} but found ${script.expectedActiveTurnId}`,
        },
      });
      return;
    }
    if (script.failInterruptFor && script.failInterruptFor === target) {
      write({ id, error: { code: -32000, message: "thread already closed" } });
      return;
    }
    if (script.hangInterruptFor && script.hangInterruptFor === target) {
      // Never respond: simulates a wedged child whose RPC neither resolves
      // nor rejects. The runtime's bounded deadline must move on.
      return;
    }
    write({ id, result: {} });
    return;
  }
  if (id !== undefined) {
    write({ id, result: {} });
  }
});
