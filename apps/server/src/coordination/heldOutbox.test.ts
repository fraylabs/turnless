// @effect-diagnostics nodeBuiltinImport:off - disposable outbox folder.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";
import { type HeldMessage, sendHeldOutbox } from "./heldOutbox.ts";

const setup = () => {
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "held-outbox-")));
  const held = NodePath.join(root, "held-seats");
  const folder = NodePath.join(held, "seat.outbox");
  NodeFS.mkdirSync(folder, { recursive: true });
  const marker = NodePath.join(held, "seat");
  NodeFS.writeFileSync(marker, "");
  const sent: HeldMessage[] = [];
  return {
    root,
    folder,
    marker,
    sent,
    put: (name: string, value: unknown) =>
      NodeFS.writeFileSync(NodePath.join(folder, name), typeof value === "string" ? value : JSON.stringify(value)),
    read: (name: string) => JSON.parse(NodeFS.readFileSync(NodePath.join(folder, name), "utf8")) as unknown,
    run: (send = async (message: HeldMessage) => (sent.push(message), `m-${message.id}`)) =>
      sendHeldOutbox(root, "seat", (to) => to === "far", send),
    done: () => NodeFS.rmSync(root, { recursive: true, force: true }),
  };
};

it("sends each outbox file of a held seat once and leaves the answer beside it", async () => {
  const s = setup();
  try {
    s.put("a1.json", { to: "far", body: "Hello", parentId: "p", urgency: "now" });
    s.put("a2.json.part", { to: "far", body: "Not finished yet" });
    expect(await s.run()).toEqual({ sent: 1, refused: 0 });
    expect(s.sent).toEqual([{ id: "a1", to: "far", body: "Hello", parentId: "p", urgency: "now" }]);
    expect(s.read("a1.sent.json")).toEqual({ id: "m-a1" });
    expect(await s.run()).toEqual({ sent: 0, refused: 0 });
    expect(s.sent).toHaveLength(1);
  } finally {
    s.done();
  }
});

it.each([
  ["a list", { to: ["far"], body: "x" }],
  ["the team", { to: "team", body: "x" }],
  ["a seat of its own Board", { to: "near", body: "x" }],
  ["no text", { to: "far", body: " " }],
  ["fyi", { to: "far", body: "x", urgency: "fyi" }],
  ["another field", { to: "far", body: "x", from: "someone" }],
  ["broken JSON", "{"],
])("refuses %s and says so", async (_name, value) => {
  const s = setup();
  try {
    s.put("b1.json", value);
    expect(await s.run()).toEqual({ sent: 0, refused: 1 });
    expect(s.sent).toEqual([]);
    expect(s.read("b1.refused.json")).toEqual({ error: expect.any(String) });
  } finally {
    s.done();
  }
});

it("sends nothing for a seat that is not held, and stops when it is given back", async () => {
  const s = setup();
  try {
    s.put("c1.json", { to: "far", body: "one" });
    s.put("c2.json", { to: "far", body: "two" });
    const first = await s.run(async (message) => {
      NodeFS.rmSync(s.marker);
      return `m-${message.id}`;
    });
    expect(first).toEqual({ sent: 1, refused: 0 });
    expect(await s.run()).toEqual({ sent: 0, refused: 0 });
    expect(s.sent).toEqual([]);
  } finally {
    s.done();
  }
});

it("keeps a refusal from the message command as the answer", async () => {
  const s = setup();
  try {
    s.put("d1.json", { to: "far", body: "x" });
    expect(await s.run(async () => Promise.reject(Error("Message refused: gone")))).toEqual({ sent: 0, refused: 1 });
    expect(s.read("d1.refused.json")).toEqual({ error: "Message refused: gone" });
  } finally {
    s.done();
  }
});
