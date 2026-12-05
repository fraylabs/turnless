// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { BoardStore } from "@turnless/board-engine";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import { describe, expect, it } from "vite-plus/test";

import {
  beginDelivery,
  nextDeliveries,
  settleMessageDelivery,
} from "../../../../turnless/modules/coordination/delivery.mjs";
import { queueMessage } from "../../../../turnless/modules/coordination/messages.mjs";
import { whereYouAreView } from "../../../../turnless/modules/coordination/records.mjs";
import { executeCommand } from "../../../../turnless/modules/coordination/commands.mjs";
import { installWorkSchema } from "../../../../turnless/modules/coordination/work-schema.mjs";
import { installRosterSchema } from "../../../../turnless/modules/coordination/roster.mjs";
import { installCoordinationSource } from "../../../../turnless/modules/coordination/source-schema.mjs";
import {
  assignTask,
  bindTaskMembers,
  installTaskSchema,
  setTaskProjectEnabled,
} from "../../../../turnless/modules/coordination/tasks.mjs";
import { historyTreeResume } from "../turnless/historyTree.ts";
import {
  DELIVERY_INPUT_CAP, finishDeliveryInput, finishDeliveryNotes, fitLongMemory, prepareDeliveryInput,
} from "./TaskDelivery.ts";

describe("delivery input cap", () => {
  it("fits an oversized fresh-session delivery under the cap, cutting the oldest history first", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-input-cap-"));
    const store = new BoardStore({ path: NodePath.join(dir, "board.sqlite") });
    try {
      const seat = "f0000007-0000-8000-b000-000000000007";
      NodeFS.writeFileSync(NodePath.join(dir, "history-tree-seats.json"), JSON.stringify([seat]));
      store.register(["author", "operator"].map((id) => ({ id, title: id })));
      installCoordinationSource(store);
      installTaskSchema(store);
      installRosterSchema(store);
      setTaskProjectEnabled(store, "p", true);
      bindTaskMembers(store, "p", [
        { actor: "author", nativeThreadId: "thread-author" },
        { actor: "operator", nativeThreadId: seat! },
      ]);
      const body = `Run the heartbeat. ${"b".repeat(20_000)} End of the task body.`;
      assignTask(
        store,
        { actor: "author", projectId: "p", memberIds: ["author", "operator"] },
        { key: "heartbeat", id: "heartbeat", owner: "operator", title: "Heartbeat", body },
      );
      // A long memory of 2,000 lines, about 150 KB on its own.
      const tree = NodePath.join(dir, "history-tree");
      NodeFS.mkdirSync(tree);
      const count = 2_000;
      const leaves = Array.from({ length: count }, (_, i) => ({
        src: `m:${i}`,
        at: "2026-11-02T01:00:00Z",
        kind: "agent",
      }));
      NodeFS.writeFileSync(
        NodePath.join(tree, `${seat}.v2.json`),
        JSON.stringify({
          version: 2,
          leaves,
          view: { parts: leaves.map((_, i) => [0, i]), batch: false },
          seen: { parts: [], batch: false },
        }),
      );
      NodeFS.writeFileSync(
        NodePath.join(tree, `${seat}.v3.lines.jsonl`),
        leaves
          .map(
            (_, i) =>
              `${JSON.stringify({ l: 0, i, text: `agent: line ${i} ${"h".repeat(60)}` })}\n`,
          )
          .join(""),
      );
      const notes = "n".repeat(16_000);
      const next = nextDeliveries(store, "p")[0]!;
      const task = beginDelivery(store, next.eventId)!;
      const batch = prepareDeliveryInput(store, {
        mode: "task", projectId: "p", owner: "operator", task: { ...task, notes },
      })!;
      expect(batch.fixed + historyTreeResume(dir, seat!).length).toBeGreaterThan(DELIVERY_INPUT_CAP);

      const who = { actor: "operator", nativeThreadId: seat!, projectId: "p" };
      const { longMemory } = fitLongMemory(
        batch.fixed,
        (room) => whereYouAreView(store, who, undefined, room),
        (room) => historyTreeResume(dir, seat!, room),
      );
      const input = finishDeliveryInput(store, batch, { longMemory });
      expect(input.length).toBeLessThan(DELIVERY_INPUT_CAP);
      expect(input).toContain(body);
      expect(input).toContain("Your open tasks:");
      expect(input).toContain(`agent: line ${count - 1} `);
      expect(input).not.toContain("agent: line 0 ");
      expect(input).toContain("older lines were cut to fit this delivery; use history.search for omitted history");
      expect(input).toContain("history.view shows this view again");
    } finally {
      store.close();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["citations", "history"] as const)(
    "0349 review: the final message delivery budgets %s and only acknowledges delivered context",
    (kind) => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-context-cap-"));
      const store = new BoardStore({ path: NodePath.join(dir, "board.sqlite") });
      try {
        store.register(["author", "operator"].map((id) => ({ id, title: id })));
        installWorkSchema(store);
        const citations = Array.from({ length: 500 }, (_, i) =>
          serializeAssistantCitation({
            version: 1,
            environmentId: EnvironmentId.make("test-env"),
            threadId: ThreadId.make("test-thread"),
            messageId: MessageId.make(`sample-${i}`),
            text: "Sample reference",
            start: 0,
            end: 16,
            prefix: "",
            suffix: "",
          }),
        ).join("\n");
        const large = citations.padEnd(108_000, "x") + "\nEnd of large context";
        expect(large.length).toBeLessThan(DELIVERY_INPUT_CAP);
        expect(expandAssistantCitationsForProvider(large).length).toBeGreaterThan(DELIVERY_INPUT_CAP);
        queueMessage(store, {
          id: "report",
          author: "author",
          recipient: "operator",
          projectId: "p",
          senderProjectId: "p",
          title: "Report",
          body: kind === "citations" ? large : "Small update",
        });
        const before = { text: "Seat instructions\n\n", key: "instructions", hash: "seen" };
        const input = prepareDeliveryInput(store, {
          mode: "message", projectId: "p", owner: "operator", before: [before],
        })!;
        const text = finishDeliveryInput(store, input, kind === "citations" ? {} : {
          longMemory: large,
          shown: { text: "", key: "view", hash: "seen" },
          treeShown: { text: "", key: "tree", hash: "seen" },
        });
        expect(expandAssistantCitationsForProvider(text).length).toBeLessThan(DELIVERY_INPUT_CAP);
        expect(text.includes("End of large context")).toBe(false);
        expect(text.includes("Seat instructions")).toBe(true);
        expect(text.includes("No task.dispose is needed")).toBe(true);
        if (kind === "citations") {
          expect(text.includes('Message shortened. Read the full message with read {id: "report"')).toBe(true);
          expect(store.get("report").body.length).toBe(large.length);
        } else {
          expect(text.includes("Small update")).toBe(true);
          finishDeliveryNotes(store, input.commandId, true);
          expect(store.db.prepare("SELECT key FROM turnless_delivery_meta ORDER BY key").all())
            .toEqual([{ key: "instructions" }]);
        }
      } finally {
        store.close();
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("0349: fits thirteen issue wakes, a long assignment, notes and seat instructions in one turn", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-bundle-cap-"));
    const store = new BoardStore({ path: NodePath.join(dir, "board.sqlite") });
    try {
      const names = ["sender", "recipient", "lead"];
      const rosterThreads = names.map((title) => ({ id: `thread-${title}`, projectId: "p", title }));
      store.register(names.map((id) => ({ id, title: id })));
      installWorkSchema(store);
      setTaskProjectEnabled(store, "p", true);
      bindTaskMembers(store, "p", rosterThreads.map(({ id, title }) => ({ actor: title, nativeThreadId: id })));
      for (const { id } of rosterThreads)
        store.db.prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)").run("p", id);
      const principal = {
        actor: "sender", nativeThreadId: "thread-sender", projectId: "p",
        memberIds: names, rosterThreads, attachedProjectIds: new Set(["p"]),
        issueLead: "thread-lead",
      };
      for (let issue = 1; issue <= 8; issue++)
        executeCommand(store, principal, {
          command: "issue.open", key: `issue-${issue}`, title: `Synthetic issue ${issue}`,
          body: "Full description " + "d".repeat(8_000), owner: "recipient",
        });
      for (const [i, issue] of [2, 2, 4, 4, 8].entries())
        executeCommand(store, principal, {
          command: "issue.comment", key: `comment-${i}`, issue,
          body: `Synthetic comment ${i} ${"c".repeat(1_000)}`,
        });
      const body = "Beginning of task " + "t".repeat(70_000) + " end of task";
      assignTask(store, principal, {
        key: "long-task", id: "long-task", owner: "recipient", title: "Long task", body,
      });
      const notes = "Beginning of notes " + "n".repeat(16_000) + " end of notes";
      const before = [{ text: "Synthetic seat instructions\n\n" + "s".repeat(3_000) + "\n\n", key: "instructions", hash: "test" }];
      const next = nextDeliveries(store, "p")[0]!;
      const begun = beginDelivery(store, next.eventId)!;
      const batch = prepareDeliveryInput(store, {
        mode: "task", projectId: "p", owner: "recipient", task: { ...begun, notes }, before,
      })!;
      const { longMemory } = fitLongMemory(batch.fixed, null, (room) => "h".repeat(room));
      const input = finishDeliveryInput(store, batch, { longMemory });
      expect(input.length).toBeLessThan(DELIVERY_INPUT_CAP);
      expect(input).toContain(body);
      expect(input).toContain(notes);
      expect(input).toContain("Synthetic seat instructions");
      expect(longMemory.length).toBeGreaterThan(0);
      expect(input).toContain(longMemory);
      expect(Array.from(input.matchAll(/^Issue #(\d+): Synthetic issue/gm), (match) => Number(match[1])))
        .toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      expect(input).toContain("Synthetic comment 4");
      expect(input).not.toContain("Full description");
      settleMessageDelivery(store, batch.commandId);
      expect(store.db.prepare(`SELECT count(*) AS n FROM turnless_message_deliveries
        WHERE recipient='recipient' AND settled_at IS NOT NULL`).get()).toMatchObject({ n: 13 });
    } finally {
      store.close();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
