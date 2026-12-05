// @effect-diagnostics nodeBuiltinImport:off - isolated local Board fixture.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { BoardStore } from "@turnless/board-engine";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { recordEphemeralWorker } from "../../../../turnless/modules/coordination/ephemeral-workers.mjs";
import { installRosterSchema } from "../../../../turnless/modules/coordination/roster.mjs";
import { isBoardCharacter, isBoardSeat } from "./CompanyBoardAccess.ts";
import {
  CHAT_CAN_START_AGENT,
  chatHomeFolder,
  chatMayStartAgent,
  conversationKind,
  conversationKindRecord,
  forgetConversationKinds,
  isNewChat,
  kindOf,
  rememberConversationKind,
  settleConversationKind,
  withConversationKinds,
} from "./ConversationKind.ts";
import { resolveThreadWorkspaceCwd } from "../checkpointing/Utils.ts";
import { ProjectId } from "@t3tools/contracts";

afterEach(() => forgetConversationKinds());

// Two synthetic companies on separate Boards.
const withRoot = (run: (root: string, database: (index: number) => string) => void) => {
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kinds-")));
  try {
    NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "test");
    NodeFS.mkdirSync(NodePath.join(root, "boards"));
    const projects = [
      { projectId: "p", title: "First", database: NodePath.join(root, "boards", "first.sqlite") },
      {
        projectId: "m",
        title: "Second",
        database: NodePath.join(root, "boards", "second.sqlite"),
      },
    ];
    NodeFS.writeFileSync(
      NodePath.join(root, "board-view.json"),
      JSON.stringify({ version: "turnless.board-view.v2", projects }),
    );
    run(root, (index) => projects[index]!.database);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
};

const roster = (database: string, rows: ReadonlyArray<[string, string, string]>) => {
  const store = new BoardStore({ path: database });
  try {
    store.register([...new Set(rows.map(([projectId]) => projectId))].map((id) => ({ id, title: id })));
    installRosterSchema(store);
    const entry = store.db.prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,?,1)");
    for (const [projectId, threadId, lifecycle] of rows) entry.run(projectId, threadId, lifecycle);
  } finally {
    store.close();
  }
};

describe("kindOf", () => {
  it("gives every conversation exactly one kind", () => {
    expect(kindOf("agent-run-1")).toBe("agent");
    expect(kindOf("hire", { rostered: true, active: true, ephemeral: true })).toBe("agent");
    expect(kindOf("seat", { rostered: true, active: true, ephemeral: false })).toBe("character");
    expect(kindOf("retired", { rostered: true, active: false, ephemeral: false })).toBe(
      "character",
    );
    expect(kindOf("own-chat")).toBe("chat");
    rememberConversationKind("made-character", { kind: "character", legacy: false });
    expect(kindOf("made-character")).toBe("character");
  });

  it("never turns an agent into a character", () => {
    rememberConversationKind("worker", { kind: "agent", legacy: false });
    expect(kindOf("worker", { rostered: true, active: true, ephemeral: false })).toBe("agent");
    // The first kind recorded stays.
    rememberConversationKind("worker", { kind: "character", legacy: false });
    expect(kindOf("worker")).toBe("agent");
  });
});

describe("conversationKind", () => {
  it("reads the roster, and treats anything unstored as legacy", () => {
    withRoot((root, database) => {
      roster(database(0), [
        ["p", "seat", "active"],
        ["p", "one-shot", "active"],
      ]);
      const store = new BoardStore({ path: database(0) });
      try {
        recordEphemeralWorker(store, {
          projectId: "p",
          threadId: "one-shot",
          owner: "seat",
          briefTaskId: "t",
        });
      } finally {
        store.close();
      }
      expect(conversationKind("seat", root)).toBe("character");
      expect(conversationKind("one-shot", root)).toBe("agent");
      expect(conversationKind("own-chat", root)).toBe("chat");
      expect(conversationKindRecord("own-chat", root)).toEqual({
        kind: "chat",
        legacy: true,
        seat: false,
      });
      // seatKind/isBoardCharacter read the kind.
      expect(isBoardSeat(root, "one-shot")).toBe(true);
      expect(isBoardCharacter(root, "one-shot")).toBe(false);
      expect(isBoardCharacter(root, "seat")).toBe(true);
    });
  });
});

describe("new chats", () => {
  it("restricts only a chat made after kinds, and not once it joins a roster", () => {
    withRoot((root, database) => {
      rememberConversationKind("old-chat", { kind: "chat", legacy: true });
      rememberConversationKind("new-chat", { kind: "chat", legacy: false });
      rememberConversationKind("hired", { kind: "chat", legacy: false });
      expect(isNewChat("unknown", root)).toBe(false);
      expect(isNewChat("old-chat", root)).toBe(false);
      expect(isNewChat("new-chat", root)).toBe(true);
      expect(isNewChat("hired", root)).toBe(true);
      roster(database(0), [["p", "hired", "active"]]);
      expect(isNewChat("hired", root)).toBe(false);
      expect(conversationKind("hired", root)).toBe("character");
    });
  });

  it("can't start an agent while the switch is off", () => {
    rememberConversationKind("new-chat", { kind: "chat", legacy: false });
    rememberConversationKind("old-chat", { kind: "chat", legacy: true });
    expect(CHAT_CAN_START_AGENT).toBe(false);
    expect(chatMayStartAgent("new-chat")).toBe(false);
    expect(chatMayStartAgent("old-chat")).toBe(true);
    expect(chatMayStartAgent("character")).toBe(true);
  });

  it("starts from root, the home folder; every other thread keeps its folder", () => {
    rememberConversationKind("new-chat", { kind: "chat", legacy: false });
    rememberConversationKind("old-chat", { kind: "chat", legacy: true });
    const projects = [{ id: ProjectId.make("p"), workspaceRoot: "/work/project" }];
    const thread = (id: string) => ({
      id,
      projectId: ProjectId.make("p"),
      worktreePath: null,
    });
    expect(resolveThreadWorkspaceCwd({ thread: thread("new-chat"), projects })).toBe(
      chatHomeFolder(),
    );
    expect(chatHomeFolder()).toBe(NodeOS.homedir());
    expect(resolveThreadWorkspaceCwd({ thread: thread("old-chat"), projects })).toBe(
      "/work/project",
    );
    expect(
      resolveThreadWorkspaceCwd({
        thread: { projectId: ProjectId.make("p"), worktreePath: null },
        projects,
      }),
    ).toBe("/work/project");
  });

  it("settles a backfilled thread's kind without touching its access", () => {
    rememberConversationKind("seat", { kind: "chat", legacy: true });
    settleConversationKind("seat", { kind: "character", legacy: true });
    expect(kindOf("seat")).toBe("character");
    expect(isNewChat("seat")).toBe(false);
  });
});

describe("withConversationKinds", () => {
  it("stamps each shell with its kind", () => {
    rememberConversationKind("agent-run-x", { kind: "agent", legacy: false });
    rememberConversationKind("seat", { kind: "character", legacy: false });
    const threads: ReadonlyArray<{ readonly id: string; readonly kind?: string }> = [
      { id: "own-chat" },
      { id: "seat" },
      { id: "agent-run-x" },
    ];
    expect(withConversationKinds({ threads }).threads.map((thread) => thread.kind)).toEqual([
      "chat",
      "character",
      "agent",
    ]);
  });
});
