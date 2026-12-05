// @effect-diagnostics nodeBuiltinImport:off - Synthetic Board and private config fixtures.
import { test, expect } from "vite-plus/test";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { BoardStore } from "@turnless/board-engine";
import { installCoordinationSource } from "../../../../turnless/modules/coordination/source-schema.mjs";
import {
  bindTaskMembers,
  installTaskSchema,
} from "../../../../turnless/modules/coordination/tasks.mjs";
import {
  installMeetingSchema,
  createMeeting,
  appendMeetingLine,
} from "../../../../turnless/modules/coordination/meetings.mjs";
import { relayMeetingOutbox, meetingLinkForBoard } from "./MeetingLinkRelay.ts";

test("the configured link drains meeting outbox once and leaves unrelated peers alone", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "meeting-relay-"));
  const a = NodePath.join(dir, "a.sqlite");
  const b = NodePath.join(dir, "b.sqlite");
  const local = new BoardStore({ path: a });
  const remote = new BoardStore({ path: b });
  try {
    local.register([
      { id: "operator", title: "Operator" },
      { id: "human:desktop", title: "Human" },
    ]);
    remote.register([{ id: "cos", title: "CoS" }]);
    for (const store of [local, remote]) {
      installCoordinationSource(store);
      installTaskSchema(store);
    }
    installMeetingSchema(local);
    bindTaskMembers(local, "p", [{ actor: "operator", nativeThreadId: "local-thread" }]);
    bindTaskMembers(remote, "q", [{ actor: "cos", nativeThreadId: "remote-thread" }]);
    createMeeting(
      local,
      { actor: "operator", projectId: "p" },
      {
        id: "room",
        title: "Planning",
        members: [
          {
            actor: "human:desktop",
            kind: "human",
            projectId: "p",
            name: "Human",
            aliases: ["alex"],
          },
          {
            actor: "operator",
            kind: "seat",
            projectId: "p",
            name: "Operator",
            aliases: ["operator"],
          },
          {
            actor: "turnless-link:cos",
            kind: "link",
            projectId: "p",
            name: "CoS",
            aliases: ["cos"],
          },
        ],
      },
    );
    // A corrupt earlier row must not stop later meetings from reaching the peer.
    local.db
      .prepare(
        "INSERT INTO turnless_meeting_link_outbox(meeting_id,message_id,actor,state) VALUES(?,?,?,'queued')",
      )
      .run("missing-room", "bad-line", "turnless-link:cos");
    appendMeetingLine(
      local,
      { actor: "operator", projectId: "p" },
      { meeting: "room", messageId: "line", body: "@cos thoughts?" },
    );
  } finally {
    local.close();
    remote.close();
  }
  try {
    NodeFS.writeFileSync(
      NodePath.join(dir, "message-link.json"),
      JSON.stringify({
        version: 1,
        seats: [
          { threadId: "local-thread", title: "Operator", alias: "operator" },
          { threadId: "remote-thread", title: "CoS", alias: "cos" },
        ],
      }),
      { mode: 0o600 },
    );
    const boards = [
      { projectId: "p", database: a },
      { projectId: "q", database: b },
    ];
    const threads = [
      { id: "local-thread", projectId: "p", archivedAt: null },
      { id: "remote-thread", projectId: "q", archivedAt: null },
    ];
    expect(meetingLinkForBoard(dir, "p", boards, threads)).toEqual({
      alias: "cos",
      actor: "turnless-link:cos",
      title: "CoS",
    });
    expect(
      meetingLinkForBoard(
        dir,
        "p",
        boards,
        threads.filter((t) => t.id !== "remote-thread"),
      ),
    ).toBeUndefined();
    relayMeetingOutbox(dir, boards, threads);
    relayMeetingOutbox(dir, boards, threads);
    const peer = new BoardStore({ path: b });
    try {
      expect(
        peer.db
          .prepare("SELECT count(*) AS n FROM turnless_message_deliveries WHERE recipient='cos'")
          .get(),
      ).toMatchObject({ n: 1 });
    } finally {
      peer.close();
    }
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});
