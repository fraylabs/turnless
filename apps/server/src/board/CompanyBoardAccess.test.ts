// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - isolated local Board fixture.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { BoardStore } from "@turnless/board-engine";
import { expect, it } from "vite-plus/test";
import { recordEphemeralWorker } from "../../../../turnless/modules/coordination/ephemeral-workers.mjs";
import { installRosterSchema } from "../../../../turnless/modules/coordination/roster.mjs";
import { ensureProjectBoards } from "./AutoProjectBoards.ts";
import { isBoardCharacter, isBoardSeat } from "./CompanyBoardAccess.ts";

it("knows a Board seat from its active roster entry, and nothing else", () => {
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "seats-")));
  try {
    expect(isBoardSeat(root, "seat")).toBe(false);
    NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "test");
    ensureProjectBoards(root, [
      { id: "p", title: "Project" },
      { id: "q", title: "Other project" },
    ]);
    const profile = JSON.parse(NodeFS.readFileSync(NodePath.join(root, "board-view.json"), "utf8"));
    // A Board without a roster has no seats.
    expect(isBoardSeat(root, "seat")).toBe(false);
    const store = new BoardStore({ path: profile.projects[1].database });
    try {
      installRosterSchema(store);
      const entry = store.db.prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,?,1)");
      entry.run("q", "seat", "active");
      entry.run("q", "retired", "archived");
    } finally {
      store.close();
    }
    expect(isBoardSeat(root, "seat")).toBe(true);
    expect(isBoardSeat(root, "retired")).toBe(false);
    expect(isBoardSeat(root, "own-chat")).toBe(false);
    expect(isBoardSeat(undefined, "seat")).toBe(false);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

it("tells a character from a one-shot worker among the active seats", () => {
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "chars-")));
  try {
    NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "test");
    ensureProjectBoards(root, [{ id: "p", title: "Project" }]);
    const profile = JSON.parse(NodeFS.readFileSync(NodePath.join(root, "board-view.json"), "utf8"));
    const store = new BoardStore({ path: profile.projects[0].database });
    try {
      installRosterSchema(store);
      const entry = store.db.prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,?,1)");
      entry.run("p", "character", "active");
      entry.run("p", "worker", "active");
      entry.run("p", "stopped", "archived");
      // Before any one-shot worker was ever hired the table doesn't exist.
      expect(isBoardCharacter(root, "worker")).toBe(true);
      recordEphemeralWorker(store, {
        projectId: "p",
        threadId: "worker",
        owner: "character",
        briefTaskId: "t",
      });
    } finally {
      store.close();
    }
    expect(isBoardCharacter(root, "character")).toBe(true);
    expect(isBoardCharacter(root, "worker")).toBe(false);
    expect(isBoardSeat(root, "worker")).toBe(true);
    expect(isBoardCharacter(root, "stopped")).toBe(false);
    expect(isBoardCharacter(root, "own-chat")).toBe(false);
    expect(isBoardCharacter(undefined, "character")).toBe(false);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});
