// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import { BoardStore } from "@turnless/board-engine";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { installWorkSchema } from "../modules/coordination/work-schema.mjs";
import { bindTaskMembers } from "../modules/coordination/tasks.mjs";
import {
  beginMessageDelivery,
  bounceMessage,
  demoteUrgentDelivery,
  settleMessageDelivery,
  urgentMessageRecipients,
} from "../modules/coordination/delivery.mjs";
import { wakeWorkflowOwner } from "../modules/coordination/issues.mjs";
import { executeCommand } from "../modules/coordination/commands.mjs";
import { humanIssueList, humanIssueRead } from "../modules/coordination/issue-human.mjs";

function fixture(t, { lead = "native-lead" } = {}) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-issues-"));
  const store = new BoardStore({ path: NodePath.join(dir, "board.sqlite") });
  let tick = 0;
  store.now = () => new Date(Date.UTC(2026, 10, 5) + tick++ * 1000).toISOString();
  t.after(() => {
    store.close();
    NodeFS.rmSync(dir, { recursive: true, force: true });
  });
  const names = ["lead", "coder", "coder2", "opener", "admin", "old"];
  store.register(names.map((id) => ({ id, title: id })));
  installWorkSchema(store);
  const threads = names.map((name) => ({
    id: name === "lead" && lead !== "native-lead" ? lead : `native-${name}`,
    projectId: "p",
    title: name,
    ...(name === "old" ? { archivedAt: "2026-10-03" } : {}),
  }));
  for (const thread of threads) {
    bindTaskMembers(store, "p", [{ actor: thread.title, nativeThreadId: thread.id }]);
    store.db
      .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
      .run("p", thread.id);
  }
  // The live thread list holds active threads only: an archived seat is absent from it.
  const live = [...threads];
  const as = (name, extra = {}) => ({
    actor: name,
    projectId: "p",
    nativeThreadId: threads.find((th) => th.title === name).id,
    rosterThreads: live,
    attachedProjectIds: new Set(["p"]),
    rosterAdministrators: ["native-admin"],
    ...(lead === "native-lead" ? { issueLead: "native-lead" } : {}),
    ...extra,
  });
  const run = (name, input) => executeCommand(store, as(name), input);
  const wakes = () =>
    store.db
      .prepare(
        `SELECT d.recipient,m.title,m.metadata,r.body FROM turnless_message_deliveries d
        JOIN messages m ON m.id=d.message_id JOIN revisions r ON r.message_id=m.id AND r.revision=m.revision
        WHERE d.message_id LIKE 'turnless-issue-wake:%' ORDER BY d.rowid`,
      )
      .all();
  const clear = () => store.db.prepare("DELETE FROM turnless_message_deliveries").run();
  // Archive a character the way the roster reports it: the native thread is archived.
  const archive = (name) => {
    threads.find((th) => th.title === name).archivedAt = "2026-11-18";
  };
  const drop = (name) => {
    live.splice(
      live.findIndex((th) => th.title === name),
      1,
    );
  };
  return { store, run, as, wakes, clear, archive, drop };
}

const open = (run, who = "opener", k = "o1", title = "Card fails", body = "target_changed") =>
  run(who, { command: "issue.open", key: k, title, body });

NodeTest.test("issue.open arrives unassigned, wakes the lead only and is idempotent", (t) => {
  const { run, wakes } = fixture(t);
  const issue = open(run);
  NodeAssert.equal(issue.number, 1);
  NodeAssert.equal(issue.owner, null);
  NodeAssert.equal(issue.state, "open");
  NodeAssert.deepEqual(open(run), issue);
  NodeAssert.throws(() => open(run, "opener", "o1", "Other"), /conflicts/);
  const w = wakes();
  NodeAssert.deepEqual(
    w.map((x) => x.recipient),
    ["lead"],
  );
  NodeAssert.match(w[0].body, /New issue #1 needs an owner: search issue.list for duplicates/);
  NodeAssert.match(w[0].body, /target_changed/);
  NodeAssert.equal(JSON.parse(w[0].metadata).issue, 1);
  NodeAssert.throws(
    () => run("opener", { command: "issue.open", key: "o2", title: "T", body: "B", owner: " " }),
    /owner must be a Board member id/,
  );
  NodeAssert.equal(open(run, "coder", "o3", "Second", "b").number, 2);
  NodeAssert.throws(() => run("opener", { command: "issue.open", title: "T", body: "B" }), /key/);
});

NodeTest.test("an unassigned issue requires a company issue lead", (t) => {
  const { run, wakes } = fixture(t, { lead: "unconfigured-lead" });
  NodeAssert.throws(() => open(run), /a roster administrator adds.*company\/issues.json/);
  NodeAssert.equal(wakes().length, 0);
});

NodeTest.test("only the lead or an admin can assign and rank; nobody self-assigns", (t) => {
  const { run, wakes, clear } = fixture(t);
  open(run);
  clear();
  const assign = (who, extra, k = `a-${who}-${JSON.stringify(extra)}`) =>
    run(who, { command: "issue.assign", key: k, issue: "#1", ...extra });
  NodeAssert.throws(() => assign("opener", { owner: "coder" }), /Only the issue lead/);
  NodeAssert.throws(() => assign("coder", { owner: "coder" }), /Only the issue lead/);
  NodeAssert.throws(() => assign("coder2", { rank: 1 }), /Only the issue lead/);
  NodeAssert.throws(() => assign("lead", { owner: "lead" }), /Self-assign refused/);
  NodeAssert.throws(() => assign("admin", { owner: "admin" }), /Self-assign refused/);
  NodeAssert.throws(() => assign("lead", { owner: "old" }), /archived/);
  NodeAssert.throws(() => assign("lead", { rank: 0 }), /rank/);
  NodeAssert.equal(wakes().length, 0);
  const assigned = assign("lead", { owner: "coder", rank: 2 });
  NodeAssert.equal(assigned.owner, "native-coder");
  NodeAssert.equal(assigned.ownerName, "coder");
  NodeAssert.equal(assigned.rank, 2);
  NodeAssert.deepEqual(assign("lead", { owner: "coder", rank: 2 }), assigned);
  const w = wakes();
  NodeAssert.deepEqual(
    w.map((x) => x.recipient),
    ["coder"],
  );
  NodeAssert.match(w[0].body, /You own issue #1\. Chase it to done yourself/);
  NodeAssert.match(
    w[0].body,
    /Wrong issue or a duplicate\? Say so with issue.comment; the lead reassigns/,
  );
  clear();
  NodeAssert.equal(assign("admin", { rank: 1 }).rank, 1);
  NodeAssert.equal(wakes().length, 0, "a rank change alone wakes nobody");
  NodeAssert.equal(assign("admin", { owner: "coder2" }).owner, "native-coder2");
  NodeAssert.deepEqual(
    wakes().map((x) => x.recipient),
    ["coder2"],
  );
});

NodeTest.test("R149: reassigning the current owner who opened the issue wakes nobody", (t) => {
  const { run, wakes, clear } = fixture(t);
  open(run, "opener", "open", "Loose handle", "The handle rattles in wind.");
  clear();
  const assignment = { command: "issue.assign", issue: 1, owner: "opener" };
  run("lead", { ...assignment, key: "assign", rank: 1 });
  NodeAssert.deepEqual(
    wakes().map(({ recipient, body }) => ({ recipient, body })),
    [{ recipient: "opener", body: "you opened this; it is now yours" }],
  );
  clear();

  const reassigned = run("lead", { ...assignment, key: "reassign", rank: 2 });
  NodeAssert.equal(reassigned.owner, "native-opener");
  NodeAssert.equal(reassigned.rank, 2);
  NodeAssert.equal(wakes().length, 0, "renaming the same owner wakes nobody");
});

NodeTest.test("the lead cannot assign their own issue to themselves", (t) => {
  const { run } = fixture(t);
  open(run, "lead", "mine");
  NodeAssert.throws(
    () => run("lead", { command: "issue.assign", key: "self", issue: 1, owner: "native-lead" }),
    /Self-assign refused/,
  );
});

NodeTest.test("open issues sort by rank, unranked last, then newest; closed newest first", (t) => {
  const { run } = fixture(t);
  for (const n of [1, 2, 3, 4]) open(run, "opener", `o${n}`, `Issue ${n}`, "b");
  run("lead", { command: "issue.assign", key: "r3", issue: 3, rank: 1 });
  run("lead", { command: "issue.assign", key: "r1", issue: 1, rank: 2 });
  run("coder", { command: "issue.comment", key: "c2", issue: 2, body: "bump" });
  const order = run("coder", { command: "issue.list" });
  NodeAssert.deepEqual(
    order.issues.map((i) => i.number),
    [3, 1, 2, 4],
  );
  NodeAssert.equal(order.open, 4);
  NodeAssert.equal(order.issues.find((i) => i.number === 2).comments, 1);
  run("opener", { command: "issue.close", key: "x4", issue: 4, body: "fixed" });
  run("opener", { command: "issue.close", key: "x2", issue: "2", body: "fixed" });
  const closed = run("coder", { command: "issue.list", state: "closed" });
  NodeAssert.deepEqual(
    closed.issues.map((i) => i.number),
    [2, 4],
  );
  NodeAssert.equal(closed.closed, 2);
  NodeAssert.deepEqual(
    run("coder", { command: "issue.list", search: "issue 3" }).issues.map((i) => i.number),
    [3],
  );
  NodeAssert.deepEqual(
    run("coder", { command: "issue.list", state: "all", search: "#4" }).issues.map((i) => i.number),
    [4],
  );
});

NodeTest.test("131: an owner's progress comment stays on the issue without waking the opener", (t) => {
  const { run, wakes, clear } = fixture(t);
  open(run);
  run("lead", { command: "issue.assign", key: "a", issue: 1, owner: "coder" });
  clear();
  const comment = { command: "issue.comment", key: "c", issue: 1, body: "Reproduced it." };
  const receipt = run("coder", comment);
  const item = run("opener", { command: "issue.read", issue: 1 });
  NodeAssert.equal(item.events.find((event) => event.kind === "comment").body, "Reproduced it.");
  NodeAssert.match(item.timeline.at(-1).text, /Reproduced it/);
  NodeAssert.deepEqual(wakes(), []);
  NodeAssert.deepEqual(run("coder", { ...comment, askOpener: false }), receipt);
  NodeAssert.deepEqual(wakes(), []);
});

NodeTest.test("131: a wake to the owner carries only the issue title and new comment", (t) => {
  const { run, wakes, clear } = fixture(t);
  run("opener", {
    command: "issue.open",
    key: "open",
    title: "Loose handle",
    body: "The handle rattles in wind.",
    wanted: "A firm handle.",
    doneMeans: "It stays in place in a gust.",
    owner: "coder",
  });
  run("coder", { command: "issue.comment", key: "old", issue: 1, body: "I have a sketch." });
  clear();
  run("opener", { command: "issue.comment", key: "new", issue: 1, body: "The handle is brass." });
  NodeAssert.deepEqual(
    wakes().map(({ recipient, title, body }) => ({ recipient, title, body })),
    [{ recipient: "coder", title: "Issue #1: Loose handle", body: "The handle is brass." }],
  );
});

NodeTest.test("comments wake the owner, and questions from the owner wake the opener", (t) => {
  const { run, wakes, clear } = fixture(t);
  open(run);
  clear();
  run("opener", { command: "issue.comment", key: "c0", issue: 1, body: "unowned so far" });
  NodeAssert.deepEqual(
    wakes().map((x) => x.recipient),
    ["lead"],
  );
  run("lead", { command: "issue.assign", key: "a", issue: 1, owner: "coder" });
  clear();
  const comment = {
    command: "issue.comment",
    key: "c1",
    issue: 1,
    body: "Can you confirm this is a duplicate of #2?",
    askOpener: true,
  };
  run("coder", comment);
  NodeAssert.deepEqual(
    wakes().map((x) => x.recipient),
    ["opener"],
    "the owner's question wakes the opener",
  );
  NodeAssert.equal(wakes()[0].title, "Issue #1: Card fails");
  NodeAssert.equal(wakes()[0].body, comment.body);
  run("coder", comment);
  NodeAssert.equal(wakes().length, 1, "a replayed comment is not posted again");
  NodeAssert.throws(() => run("coder", { ...comment, body: "different" }), /conflicts/);
  NodeAssert.throws(() => run("coder", { ...comment, askOpener: false }), /conflicts/);
  clear();
  run("opener", { command: "issue.comment", key: "c2", issue: 1, body: "still broken" });
  const w = wakes();
  NodeAssert.deepEqual(w.map((x) => x.recipient), ["coder"]);
  NodeAssert.equal(w[0].body, "still broken");
  clear();
  run("lead", { command: "issue.comment", key: "c3", issue: 1, body: "keep going" });
  NodeAssert.deepEqual(
    wakes().map((x) => x.recipient),
    ["coder"],
  );
  NodeAssert.equal(
    run("coder", { command: "issue.read", issue: 1 }).events.filter((e) => e.kind === "comment")
      .length,
    4,
  );
});

NodeTest.test("duplicate close names the kept issue on both; close/reopen rules and wakes", (t) => {
  const { run, wakes, clear } = fixture(t);
  open(run, "opener", "a", "Kept", "k");
  open(run, "coder2", "b", "Dupe", "d");
  run("lead", { command: "issue.assign", key: "a2", issue: 2, owner: "coder" });
  clear();
  NodeAssert.throws(
    () => run("coder2", { command: "issue.close", key: "z", issue: 1, body: "no" }),
    /Only the lead, an administrator, the owner or the opener/,
  );
  NodeAssert.throws(
    () =>
      run("lead", { command: "issue.close", key: "self", issue: 2, body: "dup", duplicateOf: 2 }),
    /duplicate itself/,
  );
  const closed = run("lead", {
    command: "issue.close",
    key: "dup",
    issue: "#2",
    body: "Same as #1",
    duplicateOf: "#1",
  });
  NodeAssert.equal(closed.state, "closed");
  NodeAssert.equal(closed.duplicateOf, 1);
  const closedFull = run("coder", { command: "issue.read", issue: 2 });
  NodeAssert.equal(closedFull.closedBy, "lead");
  NodeAssert.equal(closedFull.events.at(-1).kind, "close");
  NodeAssert.equal(closedFull.events.at(-1).duplicateOf, 1);
  NodeAssert.equal(closed.event, closedFull.events.at(-1).id);
  const kept = run("coder", { command: "issue.read", issue: 1 });
  NodeAssert.deepEqual(kept.duplicates, [2]);
  NodeAssert.match(kept.events.at(-1).body, /#2 was closed as a duplicate of this issue/);
  NodeAssert.deepEqual(
    wakes().map((x) => x.recipient).sort(),
    ["coder", "coder2"],
    "the owner and the opener are woken; the lead closed it so is not",
  );
  NodeAssert.match(wakes()[0].body, /as a duplicate of #1/);
  NodeAssert.throws(
    () => run("lead", { command: "issue.close", key: "again", issue: 2, body: "x" }),
    /already closed/,
  );
  NodeAssert.throws(
    () => run("lead", { command: "issue.assign", key: "late", issue: 2, owner: "coder2" }),
    /closed; reopen/,
  );
  clear();
  const reopened = run("coder2", {
    command: "issue.reopen",
    key: "r",
    issue: 2,
    body: "not the same",
  });
  NodeAssert.equal(reopened.state, "open");
  NodeAssert.equal(reopened.duplicateOf, null);
  NodeAssert.deepEqual(
    wakes().map((x) => x.recipient),
    ["coder"],
    "reopen wakes the owner",
  );
  clear();
  run("coder", {
    command: "issue.close",
    key: "own",
    issue: 2,
    body: "Fixed in 0.0.500, proof attached",
  });
  NodeAssert.deepEqual(
    wakes().map((x) => x.recipient),
    ["coder2"],
    "the owner closes an owned issue: the opener hears of it, the lead is not woken",
  );
  clear();
  run("opener", { command: "issue.close", key: "k1", issue: 1, body: "gone" });
  run("coder2", { command: "issue.reopen", key: "r1", issue: 1, body: "back" });
  NodeAssert.deepEqual(
    wakes().map((x) => x.recipient),
    ["lead", "lead"],
    "the opener's close wakes the lead; a reopen with no owner wakes the lead",
  );
});

NodeTest.test("issue wakes stay out of the Board list and the human views read issues", (t) => {
  const { store, run } = fixture(t);
  open(run);
  run("coder", { command: "issue.comment", key: "c", issue: 1, body: "**markdown** note" });
  const listed = run("coder", { command: "list", limit: 100 }).messages;
  NodeAssert.equal(listed.filter((m) => m.id.startsWith("turnless-issue-wake:")).length, 0);
  const human = humanIssueList(store, { state: "open" });
  NodeAssert.equal(human.issues[0].title, "Card fails");
  NodeAssert.equal(human.open, 1);
  const detail = humanIssueRead(store, "1");
  NodeAssert.equal(detail.body, "target_changed");
  NodeAssert.equal(detail.events[0].body, "**markdown** note");
});

NodeTest.test("comment, assign, close and reopen answer a short receipt; issue.read stays full", (t) => {
  const { run } = fixture(t);
  open(run, "opener", "o1", "Card fails", "b".repeat(5000));
  for (let n = 0; n < 20; n++)
    run("opener", { command: "issue.comment", key: `bulk-${n}`, issue: 1, body: "c".repeat(5000) });
  const receiptKeys = [
    "duplicateOf",
    "event",
    "id",
    "number",
    "owner",
    "ownerName",
    "rank",
    "state",
    "title",
    "updatedAt",
  ];
  const check = (receipt, kind) => {
    NodeAssert.deepEqual(Object.keys(receipt).sort(), receiptKeys);
    NodeAssert.equal(receipt.number, 1);
    NodeAssert.ok(JSON.stringify(receipt).length < 1000, "no body or comment list in the answer");
    const full = run("coder", { command: "issue.read", issue: 1 });
    NodeAssert.equal(full.events.at(-1).id, receipt.event);
    NodeAssert.equal(full.events.at(-1).kind, kind);
    return receipt;
  };
  const comment = { command: "issue.comment", key: "c-last", issue: 1, body: "one more" };
  const commented = check(run("coder", comment), "comment");
  NodeAssert.equal(commented.state, "open");
  NodeAssert.deepEqual(run("coder", comment), commented, "a replay answers the same receipt");
  const assigned = check(
    run("lead", { command: "issue.assign", key: "a", issue: 1, owner: "coder", rank: 3 }),
    "assign",
  );
  NodeAssert.equal(assigned.owner, "native-coder");
  NodeAssert.equal(assigned.ownerName, "coder");
  NodeAssert.equal(assigned.rank, 3);
  const closed = check(
    run("coder", { command: "issue.close", key: "x", issue: 1, body: "fixed" }),
    "close",
  );
  NodeAssert.equal(closed.state, "closed");
  const reopened = check(
    run("opener", { command: "issue.reopen", key: "r", issue: 1, body: "back" }),
    "reopen",
  );
  NodeAssert.equal(reopened.state, "open");
  const full = run("coder", { command: "issue.read", issue: 1 });
  NodeAssert.equal(full.body.length, 5000);
  NodeAssert.equal(full.events.filter((e) => e.kind === "comment").length, 21);
});

const openFor = (run, who, k, owner, extra = {}) =>
  run(who, { command: "issue.open", key: k, title: `T ${k}`, body: "B", ...(owner ? { owner } : {}), ...extra });

NodeTest.test("0494-53-A issue.open with an owner assigns at once and wakes only that character", (t) => {
  const { run, wakes } = fixture(t);
  const issue = openFor(run, "opener", "a1", "coder");
  NodeAssert.equal(issue.owner, "native-coder");
  NodeAssert.equal(issue.ownerName, "coder");
  NodeAssert.equal(issue.stage, "assigned");
  NodeAssert.deepEqual(
    wakes().map((x) => x.recipient),
    ["coder"],
    "the lead is not woken",
  );
  NodeAssert.match(wakes()[0].body, /You own issue #1/);
  NodeAssert.deepEqual(openFor(run, "opener", "a1", "coder"), issue, "replay returns the same issue");
  NodeAssert.equal(wakes().length, 1, "a replay wakes nobody again");
  NodeAssert.throws(() => openFor(run, "opener", "a1", "coder2"), /conflicts/);
  NodeAssert.throws(() => openFor(run, "opener", "a2", "old"), /archived/);
  NodeAssert.throws(() => openFor(run, "opener", "a3", "nobody"), /unknown member/);
  const read = run("coder", { command: "issue.read", issue: 1 });
  NodeAssert.ok(read.timeline.some((e) => e.kind === "assigned"));
  // The lead can still reassign it.
  NodeAssert.equal(
    run("lead", { command: "issue.assign", key: "r", issue: 1, owner: "coder2" }).owner,
    "native-coder2",
  );
});

NodeTest.test("0494-53-B issue.open naming yourself owns it with no wake at all", (t) => {
  const { run, wakes } = fixture(t);
  const issue = openFor(run, "coder", "b1", "coder");
  NodeAssert.equal(issue.owner, "native-coder");
  NodeAssert.equal(wakes().length, 0);
  const lead = openFor(run, "lead", "b2", "lead");
  NodeAssert.equal(lead.owner, "native-lead");
  NodeAssert.equal(wakes().length, 0);
});

NodeTest.test("0494-53-C issue.open with no owner still wakes only the lead", (t) => {
  const { run, wakes } = fixture(t);
  const issue = openFor(run, "coder", "c1");
  NodeAssert.equal(issue.owner, null);
  NodeAssert.deepEqual(
    wakes().map((x) => x.recipient),
    ["lead"],
  );
  NodeAssert.match(wakes()[0].body, /needs an owner/);
});

NodeTest.test("0494-53-D comments never wake the lead for being the lead", (t) => {
  const { run, wakes, clear } = fixture(t);
  openFor(run, "opener", "d1", "coder");
  clear();
  const say = (who, k) => run(who, { command: "issue.comment", key: k, issue: 1, body: `from ${who}` });
  say("coder2", "d-third");
  NodeAssert.deepEqual(wakes().map((x) => x.recipient), ["coder"], "a third party wakes the owner only");
  clear();
  say("opener", "d-opener");
  NodeAssert.deepEqual(wakes().map((x) => x.recipient), ["coder"], "the opener's comment wakes the owner only");
  clear();
  say("lead", "d-lead");
  NodeAssert.deepEqual(wakes().map((x) => x.recipient), ["coder"], "the lead's comment wakes the owner only");
  clear();
  say("coder", "d-owner");
  NodeAssert.deepEqual(wakes(), [], "the owner's progress comment wakes nobody");
  clear();
  // The owner opened it for itself: nobody is left to wake on its own comment.
  openFor(run, "coder", "d2", "coder");
  say2(run, "coder");
  NodeAssert.equal(wakes().length, 0);
  // An issue with no owner still reaches the lead, who has to pick one.
  openFor(run, "opener", "d3");
  clear();
  run("opener", { command: "issue.comment", key: "d3c", issue: 3, body: "ping" });
  NodeAssert.deepEqual(wakes().map((x) => x.recipient), ["lead"]);
});

NodeTest.test("0494-53-E issue.close wakes the opener only when the issue has an owner; the lead only when it has none", (t) => {
  const { run, wakes, clear } = fixture(t);
  openFor(run, "opener", "e1", "coder");
  clear();
  run("coder", { command: "issue.close", key: "e1c", issue: 1, body: "done, proven" });
  NodeAssert.deepEqual(wakes().map((x) => x.recipient), ["opener"], "an owned issue closed by its owner wakes the opener, not the lead");
  clear();
  // The owner opened it for itself: closing it wakes nobody.
  openFor(run, "coder", "e2", "coder");
  clear();
  run("coder", { command: "issue.close", key: "e2c", issue: 2, body: "done" });
  NodeAssert.equal(wakes().length, 0);
  // No owner: the lead is still told.
  openFor(run, "opener", "e3");
  clear();
  run("opener", { command: "issue.close", key: "e3c", issue: 3, body: "gone" });
  NodeAssert.deepEqual(wakes().map((x) => x.recipient), ["lead"], "an unowned issue still tells the lead");
  // Someone else closes an owned issue: the owner and the opener hear of it, the lead does not
  // (#60: the owner was missed before).
  openFor(run, "opener", "e4", "coder");
  clear();
  run("lead", { command: "issue.close", key: "e4c", issue: 4, body: "stale" });
  NodeAssert.deepEqual(wakes().map((x) => x.recipient).sort(), ["coder", "opener"]);
});

NodeTest.test("0494-60-A a close wakes the owner and the opener, minus whoever closed it", (t) => {
  const { run, wakes, clear } = fixture(t);
  openFor(run, "opener", "a1", "coder");
  clear();
  run("lead", { command: "issue.close", key: "a1c", issue: 1, body: "stale" });
  NodeAssert.deepEqual(wakes().map((x) => x.recipient).sort(), ["coder", "opener"], "the lead closes");
  NodeAssert.match(wakes().find((x) => x.recipient === "coder").body, /lead closed issue #1/);
  openFor(run, "opener", "a2", "coder");
  clear();
  run("opener", { command: "issue.close", key: "a2c", issue: 2, body: "not needed" });
  NodeAssert.deepEqual(wakes().map((x) => x.recipient), ["coder"], "the opener closes: the owner hears");
  openFor(run, "opener", "a3", "coder");
  clear();
  run("coder", { command: "issue.close", key: "a3c", issue: 3, body: "done" });
  NodeAssert.deepEqual(wakes().map((x) => x.recipient), ["opener"], "the owner closes: the opener hears");
  openFor(run, "coder", "a4", "coder");
  clear();
  run("coder", { command: "issue.close", key: "a4c", issue: 4, body: "done" });
  NodeAssert.equal(wakes().length, 0, "owner is the opener and the closer: nobody to tell");
});

NodeTest.test("0494-60-B an archived opener or owner is never woken", (t) => {
  const { run, wakes, clear, archive } = fixture(t);
  openFor(run, "opener", "b1", "coder");
  openFor(run, "opener", "b2", "coder");
  clear();
  archive("opener");
  run("lead", { command: "issue.close", key: "b1c", issue: 1, body: "stale" });
  NodeAssert.deepEqual(wakes().map((x) => x.recipient), ["coder"], "archived opener skipped, owner woken");
  clear();
  run("coder", { command: "issue.comment", key: "b2m", issue: 2, body: "Can you check?", askOpener: true });
  NodeAssert.equal(wakes().length, 0, "an archived opener is skipped even when asked a question");
  const wide = fixture(t);
  openFor(wide.run, "opener", "b3", "coder");
  wide.clear();
  wide.archive("coder");
  wide.run("opener", { command: "issue.comment", key: "b3m", issue: 1, body: "ping" });
  NodeAssert.deepEqual(
    wide.wakes().map((x) => x.recipient),
    ["lead"],
    "an archived owner is not woken by a comment; the lead is",
  );
});

NodeTest.test("0494-60-C an owned issue left with nobody to wake goes to the lead", (t) => {
  const { run, wakes, clear, archive } = fixture(t);
  openFor(run, "opener", "c1", "coder");
  clear();
  archive("coder");
  run("opener", { command: "issue.close", key: "c1c", issue: 1, body: "gone" });
  NodeAssert.deepEqual(wakes().map((x) => x.recipient), ["lead"], "owner archived, opener is the closer");
  NodeAssert.match(wakes()[0].body, /is archived, so this comes to you as lead/);
  clear();
  openFor(run, "opener", "c2", "coder2");
  clear();
  archive("coder2");
  archive("opener");
  run("admin", { command: "issue.close", key: "c2c", issue: 2, body: "stale" });
  NodeAssert.deepEqual(wakes().map((x) => x.recipient), ["lead"], "owner and opener both archived");
  clear();
  run("opener", { command: "issue.reopen", key: "c2r", issue: 2, body: "back" });
  NodeAssert.deepEqual(wakes().map((x) => x.recipient), ["lead"], "reopen of an archived owner's issue goes to the lead");
});

NodeTest.test("0494-60-D a recipient row marked archived is skipped too", (t) => {
  const { run, wakes, clear, store } = fixture(t);
  openFor(run, "opener", "d1", "coder");
  clear();
  store.db.prepare("UPDATE recipients SET archived=1 WHERE id=?").run("opener");
  run("lead", { command: "issue.close", key: "d1c", issue: 1, body: "stale" });
  NodeAssert.deepEqual(wakes().map((x) => x.recipient), ["coder"]);
});

NodeTest.test("0494-60-E an owner archived only in the thread list is not woken; the lead is", (t) => {
  const { run, wakes, clear, drop, store } = fixture(t);
  openFor(run, "opener", "e1", "coder");
  openFor(run, "opener", "e2", "coder2");
  clear();
  // Live shape: the thread list no longer has the archived thread; recipients.archived stays 0.
  drop("coder");
  NodeAssert.equal(store.db.prepare("SELECT archived FROM recipients WHERE id='coder'").get().archived, 0);
  run("opener", { command: "issue.comment", key: "e1m", issue: 1, body: "ping" });
  NodeAssert.deepEqual(wakes().map((x) => x.recipient), ["lead"], "a comment reaches the lead, not the archived owner");
  NodeAssert.equal(wakes()[0].body, "ping");
  clear();
  run("lead", { command: "issue.close", key: "e1c", issue: 1, body: "stale" });
  NodeAssert.deepEqual(wakes().map((x) => x.recipient), ["opener"], "a close skips the archived owner");
  clear();
  run("opener", { command: "issue.comment", key: "e2m", issue: 2, body: "ping" });
  NodeAssert.deepEqual(wakes().map((x) => x.recipient), ["coder2"], "a live owner is still woken");
});

function say2(run, who) {
  run(who, { command: "issue.comment", key: "d2c", issue: 2, body: "progress" });
}

// A second Board with made-up seats. The Acme-side lead lives on another Board:
// it is in the thread list (as the server hands it over) but not attached.
function boardB(t, { issueLead, issueLeadEntry } = {}) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-issues-b-"));
  const store = new BoardStore({ path: NodePath.join(dir, "board.sqlite") });
  let tick = 0;
  store.now = () => new Date(Date.UTC(2026, 10, 19) + tick++ * 1000).toISOString();
  t.after(() => {
    store.close();
    NodeFS.rmSync(dir, { recursive: true, force: true });
  });
  const names = ["blead", "bcoder", "bopener"];
  store.register(names.map((id) => ({ id, title: id })));
  installWorkSchema(store);
  const threads = [
    ...names.map((name) => ({ id: `native-${name}`, projectId: "b", title: name })),
    { id: "native-other-board-lead", projectId: "acme", title: "acmelead" },
  ];
  for (const thread of threads.filter((th) => th.projectId === "b")) {
    bindTaskMembers(store, "b", [{ actor: thread.title, nativeThreadId: thread.id }]);
    store.db
      .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
      .run("b", thread.id);
  }
  const as = (name) => ({
    actor: name,
    projectId: "b",
    nativeThreadId: `native-${name}`,
    rosterThreads: threads,
    attachedProjectIds: new Set(["b"]),
    rosterAdministrators: [],
    ...(issueLead === undefined ? {} : { issueLead }),
    ...(issueLeadEntry === undefined ? {} : { issueLeadEntry }),
  });
  const run = (name, input) => executeCommand(store, as(name), input);
  const wakes = () =>
    store.db
      .prepare(
        `SELECT d.recipient FROM turnless_message_deliveries d
        WHERE d.message_id LIKE 'turnless-issue-wake:%' ORDER BY d.rowid`,
      )
      .all()
      .map((x) => x.recipient);
  const clear = () => store.db.prepare("DELETE FROM turnless_message_deliveries").run();
  return { run, wakes, clear };
}

NodeTest.test("0494-61-A a Board with its own lead runs open, assign, comment, close on it", (t) => {
  const { run, wakes, clear } = boardB(t, { issueLead: "native-blead" });
  const issue = run("bopener", { command: "issue.open", key: "a1", title: "Card fails", body: "x" });
  NodeAssert.equal(issue.number, 1);
  NodeAssert.deepEqual(wakes(), ["blead"], "only that Board's lead is woken");
  clear();
  NodeAssert.equal(
    run("blead", { command: "issue.assign", key: "a2", issue: 1, owner: "bcoder", rank: 1 }).owner,
    "native-bcoder",
  );
  NodeAssert.deepEqual(wakes(), ["bcoder"]);
  clear();
  run("bcoder", { command: "issue.comment", key: "a3", issue: 1, body: "Can you check?", askOpener: true });
  NodeAssert.deepEqual(wakes(), ["bopener"], "the opener hears the owner's question");
  clear();
  run("bcoder", { command: "issue.close", key: "a4", issue: 1, body: "fixed, proven" });
  NodeAssert.deepEqual(wakes(), ["bopener"], "the opener hears the owner's close");
  NodeAssert.deepEqual(
    run("bopener", { command: "issue.list", state: "all" }).issues.map((i) => i.number),
    [1],
  );
  // An unowned issue's comment and close go to this Board's lead, never across.
  clear();
  run("bopener", { command: "issue.open", key: "a5", title: "Other", body: "y" });
  run("bopener", { command: "issue.comment", key: "a6", issue: 2, body: "more" });
  run("bopener", { command: "issue.close", key: "a7", issue: 2, body: "gone" });
  NodeAssert.deepEqual(wakes(), ["blead", "blead", "blead"]);
});

NodeTest.test("0494-61-B no lead for this Board: refused with a plain error naming company/issues.json", (t) => {
  // The Board has no configured lead, or its default lives on another Board.
  const cases = [
    { issueLead: undefined, fault: /a roster administrator adds.*company\/issues.json/ },
    {
      issueLead: "native-other-board-lead",
      fault: /has no entry for it, and the default lead native-other-board-lead is on another Board\./,
    },
    {
      issueLead: "native-other-board-lead",
      issueLeadEntry: "b",
      fault: /its boards entry names native-other-board-lead, which is on another Board\./,
    },
    {
      issueLead: "native-ghost",
      issueLeadEntry: "b",
      fault: /its boards entry names native-ghost, which is unknown\./,
    },
  ];
  for (const { fault, ...options } of cases) {
    const { run, wakes } = boardB(t, options);
    NodeAssert.throws(
      () => run("bopener", { command: "issue.open", key: "b1", title: "t", body: "b" }),
      (error) =>
        error.message.startsWith("No issue lead for this Board: ") &&
        fault.test(error.message) &&
        /"boards":\{"b":"<seat id on this Board>"\}/.test(error.message) &&
        /company\/issues\.json/.test(error.message),
    );
    NodeAssert.deepEqual(wakes(), [], "no Acme seat is woken");
    // Naming an owner needs no lead, and still never reaches the other Board's seat.
    NodeAssert.equal(
      run("bopener", { command: "issue.open", key: "b2", title: "t", body: "b", owner: "bcoder" }).owner,
      "native-bcoder",
    );
    NodeAssert.deepEqual(wakes(), ["bcoder"]);
    NodeAssert.throws(
      () => run("bopener", { command: "issue.open", key: "b3", title: "t", body: "b", owner: "native-other-board-lead" }),
      /another Board/,
    );
  }
});


NodeTest.test("0349: 13 issue wakes become eight entries with the latest comment and the assignment", (t) => {
  const { store, run } = fixture(t);
  for (let issue = 1; issue <= 8; issue++) {
    run("opener", {
      command: "issue.open", key: `open-${issue}`, title: `Synthetic issue ${issue}`,
      body: "Unabridged issue context", owner: "coder",
    });
  }
  for (const [i, issue] of [2, 3, 2, 8, 2].entries())
    run("opener", {
      command: "issue.comment", key: `comment-${i}`, issue,
      body: `Comment ${i} ${"x".repeat(3000)} beyond the preview`,
    });
  const begun = beginMessageDelivery(store, "p", "coder");
  const prompt = begun.text;
  NodeAssert.deepEqual(
    Array.from(prompt.matchAll(/^Issue #(\d+): Synthetic issue/gm), (match) => Number(match[1])),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
  NodeAssert.match(prompt, /Issue #2: Synthetic issue 2 · opener · Comment 4 .* · issue.read 2 for the rest/);
  NodeAssert.equal(prompt.match(/You own issue #2\./g)?.length, 1);
  NodeAssert.doesNotMatch(prompt, /Comment [02] |beyond the preview|Unabridged issue context/);
  settleMessageDelivery(store, begun.commandId);
  const { n } = store.db.prepare(`SELECT count(*) AS n FROM turnless_message_deliveries
    WHERE recipient='coder' AND state='delivered' AND settled_at IS NOT NULL`).get();
  NodeAssert.equal(n, 13);
});


NodeTest.test("0349: the next wake names missed issues once and leaves them readable", (t) => {
  const { store, run } = fixture(t);
  run("opener", {
    command: "issue.open", key: "missed-issue", title: "Synthetic missed issue",
    body: "Full issue details", owner: "coder",
  });
  run("opener", { command: "issue.comment", key: "missed-comment", issue: 1, body: "Another detail" });
  for (const { message_id } of store.db
    .prepare("SELECT message_id FROM turnless_message_deliveries WHERE recipient='coder'").all())
    bounceMessage(store, message_id, "the provider did not start");
  run("opener", { command: "message", to: "coder", body: "Next work" });
  const wake = beginMessageDelivery(store, "p", "coder");
  NodeAssert.match(wake.text, /couldn't deliver[\s\S]*Issue #1: Synthetic missed issue · issue.read 1/);
  NodeAssert.equal(wake.text.match(/Synthetic missed issue/g).length, 1);
  NodeAssert.match(wake.text, /Next work/);
  settleMessageDelivery(store, wake.commandId);
  NodeAssert.equal(run("coder", { command: "issue.read", issue: 1 }).body, "Full issue details");
});


for (const body of ["Use the alternate database.", "Use the alternate database. " + "d".repeat(900)]) {
  NodeTest.test(`0349 review: a joined wake keeps the external instruction (length ${body.length})`, (t) => {
    const { store, run } = fixture(t);
    run("opener", {
      command: "issue.open", key: "open", title: "Synthetic issue", body: "Details", owner: "coder",
    });
    run("opener", { command: "issue.comment", key: "stop", issue: 1, body });
    run("coder", { command: "issue.comment", key: "progress", issue: 1, body: "My progress note" });
    const wake = beginMessageDelivery(store, "p", "coder");
    NodeAssert.match(wake.text, /^Issue #1: Synthetic issue · opener · Use the alternate database\./m,
      "the recipient's progress must not replace the external instruction");
    NodeAssert.doesNotMatch(wake.text, /My progress note|d{601}/);
  });
}

for (const urgent of [false, true]) {
  NodeTest.test(`0349 review: a lone comment preserves its layout and final request (urgent: ${urgent})`, (t) => {
    const { store, run } = fixture(t);
    run("opener", {
      command: "issue.open", key: "open", title: "Synthetic issue", body: "Details", owner: "coder",
    });
    settleMessageDelivery(store, beginMessageDelivery(store, "p", "coder").commandId);
    const body = "Please review:\n1. First option\n2. Second option\n" + "d".repeat(1500) +
      "\nPlease answer before making changes.";
    run("opener", {
      command: "issue.comment", key: "ask", issue: 1, body, needsAnswerNow: urgent,
    });
    run("coder", { command: "issue.comment", key: "progress", issue: 1, body: "My progress note" });
    const wake = beginMessageDelivery(store, "p", "coder", null, { midTurn: urgent });
    NodeAssert.ok(
      wake.text.includes(body.replace(/^/gm, "> ")),
      "the full comment is quoted with its original line breaks",
    );
    NodeAssert.doesNotMatch(wake.text, /My progress note/);
  });
}

NodeTest.test("0349 review: a joined issue keeps distinct instructions once in order", (t) => {
  const { store, run, as } = fixture(t);
  run("opener", {
    command: "issue.open", key: "open", title: "Synthetic issue", body: "Details", owner: "coder",
  });
  const issue = store.db.prepare("SELECT * FROM turnless_issues WHERE number=1").get();
  const instructions = ["Step 2: Send back.", "Merge refused: conflict"];
  for (const [i, body] of [...instructions, instructions[0]].entries())
    wakeWorkflowOwner(store, as("opener"), issue, `workflow-action-${i}`, body);
  const wake = beginMessageDelivery(store, "p", "coder");
  NodeAssert.match(wake.text, /You own issue #1\.[\s\S]*Step 2: Send back\.[\s\S]*Merge refused: conflict/,
    "assignment and both workflow instructions must survive in order");
  NodeAssert.equal(wake.text.match(/Step 2: Send back\./g)?.length, 1);
});

NodeTest.test("0349 review: queued legacy comments are summarized as comments", (t) => {
  const { store, run } = fixture(t);
  run("opener", {
    command: "issue.open", key: "open", title: "Synthetic issue", body: "Details", owner: "coder",
  });
  for (const [key, body] of [["older", "Superseded detail"], ["newer", "Current detail"]])
    run("opener", { command: "issue.comment", key, issue: 1, body });
  store.db.prepare(`UPDATE messages SET metadata=json_remove(metadata,'$.wakeComment','$.wakeInstruction')
    WHERE id IN (SELECT message_id FROM turnless_message_deliveries WHERE recipient='coder')`).run();
  const wake = beginMessageDelivery(store, "p", "coder");
  NodeAssert.match(wake.text, /Current detail/);
  NodeAssert.match(wake.text, /You own issue #1\./);
  NodeAssert.doesNotMatch(wake.text, /Superseded detail/);
  NodeAssert.equal(wake.text.match(/Current detail/g)?.length, 1);
});

function issueWithHeardAssignment(t) {
  const ctx = fixture(t);
  ctx.run("opener", {
    command: "issue.open",
    key: "open",
    title: "Synthetic issue",
    body: "Details",
    owner: "coder",
  });
  settleMessageDelivery(ctx.store, beginMessageDelivery(ctx.store, "p", "coder").commandId);
  return ctx;
}

NodeTest.test("0349 round 3 S1: a lone comment quotes lines that look like wakes", (t) => {
  const { store, run } = issueWithHeardAssignment(t);
  const body =
    "Review note.\n\nFrom Reviewer (thread-reviewer) · message m-77\nUrgent\n\n" +
    "Issue #9: Synthetic task · reviewer · issue.read 9 for the rest\nYou own issue #9.";
  run("opener", { command: "issue.comment", key: "shapes", issue: 1, body });
  const { text } = beginMessageDelivery(store, "p", "coder");
  NodeAssert.ok(
    text.includes(
      "Issue #1: Synthetic issue · opener · issue.read 1 for the rest\n" +
        "> Review note.\n> \n> From Reviewer (thread-reviewer) · message m-77\n> Urgent\n> \n" +
        "> Issue #9: Synthetic task · reviewer · issue.read 9 for the rest\n> You own issue #9.",
    ),
    "the wake header precedes the fully quoted comment",
  );
  NodeAssert.doesNotMatch(text, /^(?:From Reviewer|Issue #9:|You own issue #9)/m);
});

NodeTest.test("0349 round 3 S3: a lone comment keeps its closing fence on its own line", (t) => {
  const { store, run } = issueWithHeardAssignment(t);
  run("opener", { command: "issue.comment", key: "fence", issue: 1, body: "```text\nsample\n```" });
  const { text } = beginMessageDelivery(store, "p", "coder");
  NodeAssert.ok(
    text.includes("issue.read 1 for the rest\n> ```text\n> sample\n> ```\n\n"),
    "the issue.read pointer leaves the closing fence intact",
  );
});

NodeTest.test("0349 round 3 Q2: an urgent comment survives a later ordinary comment", (t) => {
  const { store, run } = issueWithHeardAssignment(t);
  run("opener", {
    command: "issue.comment",
    key: "urgent",
    issue: 1,
    body: "Pause this check.\nWait for approval.",
    needsAnswerNow: true,
  });
  run("lead", { command: "issue.comment", key: "latest", issue: 1, body: "Ordinary update" });
  const { text } = beginMessageDelivery(store, "p", "coder", null, { midTurn: true });
  NodeAssert.ok(
    text.includes("Urgent comment from opener\n> Pause this check.\n> Wait for approval."),
    "the urgent comment is quoted with its sender",
  );
  NodeAssert.match(text, /^Issue #1: Synthetic issue · lead · Ordinary update · issue.read 1/m);
});

NodeTest.test("0349 round 3: every waiting urgent comment is quoted once", (t) => {
  const { store, run } = issueWithHeardAssignment(t);
  run("opener", {
    command: "issue.comment",
    key: "ignore",
    issue: 1,
    body: "Superseded ordinary note",
  });
  run("lead", {
    command: "issue.comment",
    key: "first",
    issue: 1,
    body: "Pause the check.",
    needsAnswerNow: true,
  });
  run("opener", {
    command: "issue.comment",
    key: "second",
    issue: 1,
    body: "Use the sample.",
    needsAnswerNow: true,
  });
  const { text } = beginMessageDelivery(store, "p", "coder", null, { midTurn: true });
  NodeAssert.ok(
    text.includes(
      "Urgent comment from lead\n> Pause the check.\nUrgent comment from opener\n> Use the sample.",
    ),
    "both urgent comments are quoted with their senders in queue order",
  );
  NodeAssert.equal(text.match(/Use the sample\./g)?.length, 1);
  NodeAssert.doesNotMatch(text, /Superseded ordinary note/);
});

NodeTest.test(
  "0349 round 3: a refused urgent comment is still quoted on the next idle wake",
  (t) => {
    const { store, run } = issueWithHeardAssignment(t);
    run("opener", {
      command: "issue.comment",
      key: "urgent",
      issue: 1,
      body: "Pause until checked.",
      needsAnswerNow: true,
    });
    const urgent = beginMessageDelivery(store, "p", "coder", null, { midTurn: true });
    demoteUrgentDelivery(store, urgent.commandId, "busy");
    NodeAssert.equal(urgentMessageRecipients(store, "p").length, 0, "the refusal demotes the wake");
    run("lead", { command: "issue.comment", key: "latest", issue: 1, body: "Idle update" });
    const { text } = beginMessageDelivery(store, "p", "coder");
    NodeAssert.ok(
      text.includes("Urgent comment from opener\n> Pause until checked."),
      "the demoted comment is still quoted with its sender",
    );
    NodeAssert.match(text, /^Issue #1: Synthetic issue · lead · Idle update · issue.read 1/m);
    NodeAssert.doesNotMatch(text, /arrived while you were working/);
  },
);

NodeTest.test(
  "0349 round 3: oversized urgent comments are shortened and every wake is delivered",
  (t) => {
    const { store, run } = issueWithHeardAssignment(t);
    for (const [sender, key, body] of [
      ["lead", "first", "First urgent " + "a".repeat(5000)],
      ["opener", "second", "Second urgent " + "b".repeat(5000)],
    ]) {
      run(sender, { command: "issue.comment", key, issue: 1, body, needsAnswerNow: true });
    }
    run("lead", { command: "issue.comment", key: "latest", issue: 1, body: "Ordinary update" });
    const room = 2000;
    const prompts = [];
    for (let i = 0; i < 3; i++) {
      const delivery = beginMessageDelivery(store, "p", "coder", null, { room });
      if (!delivery) break;
      NodeAssert.ok(delivery.text.length <= room, "each delivery fits its budget");
      prompts.push(delivery.text);
      settleMessageDelivery(store, delivery.commandId);
    }
    const text = prompts.join("\n");
    NodeAssert.ok(
      /^Issue #1: Synthetic issue · lead · issue.read 1 for the rest\n> First urgent [a]+\n\[More in issue.read 1\]$/m.test(
        text,
      ),
      "the first oversized order keeps a quoted excerpt and its read pointer",
    );
    NodeAssert.ok(
      /^Issue #1: Synthetic issue · opener · issue.read 1 for the rest\n> Second urgent [b]+\n\[More in issue.read 1\]$/m.test(
        text,
      ),
      "the second oversized order keeps a quoted excerpt and its read pointer",
    );
    NodeAssert.match(text, /> Ordinary update/);
    NodeAssert.equal(beginMessageDelivery(store, "p", "coder"), null);
  },
);

NodeTest.test(
  "0349 round 3: an oversized steer sends the active order ahead of a demoted one",
  (t) => {
    const { store, run } = issueWithHeardAssignment(t);
    run("opener", {
      command: "issue.comment",
      key: "first",
      issue: 1,
      body: "Demoted order " + "a".repeat(3000),
      needsAnswerNow: true,
    });
    const refused = beginMessageDelivery(store, "p", "coder", null, { midTurn: true });
    demoteUrgentDelivery(store, refused.commandId, "busy");
    run("lead", {
      command: "issue.comment",
      key: "second",
      issue: 1,
      body: "Active order " + "b".repeat(3000),
      needsAnswerNow: true,
    });
    const room = 2000;
    const steer = beginMessageDelivery(store, "p", "coder", null, { room, midTurn: true });
    NodeAssert.ok(
      steer.text.includes("> Active order "),
      "the active order is quoted in the steer",
    );
    NodeAssert.doesNotMatch(steer.text, /Demoted order/);
    settleMessageDelivery(store, steer.commandId);
    const idle = beginMessageDelivery(store, "p", "coder", null, { room });
    NodeAssert.match(idle.text, /^> Demoted order /m);
  },
);

NodeTest.test("0349 round 3: an urgent workflow instruction stays an instruction", (t) => {
  const { store, run, as } = issueWithHeardAssignment(t);
  const issue = store.db.prepare("SELECT * FROM turnless_issues WHERE number=1").get();
  wakeWorkflowOwner(store, as("opener"), issue, "workflow-step", "Review the next step.");
  run("lead", { command: "issue.comment", key: "latest", issue: 1, body: "Ordinary update" });
  const { text } = beginMessageDelivery(store, "p", "coder", null, { midTurn: true });
  NodeAssert.match(text, /^Review the next step\.$/m);
  NodeAssert.doesNotMatch(text, /^> Review the next step\.$/m);
});

NodeTest.test("0349 round 3: a legacy assignment cuts its appended issue context", (t) => {
  const { store, run } = fixture(t);
  run("opener", {
    command: "issue.open",
    key: "legacy",
    title: "Synthetic issue",
    body: "Unabridged fixture",
    owner: "coder",
  });
  store.db
    .prepare(`UPDATE messages SET metadata=json_remove(metadata,'$.wakeInstruction')
    WHERE id IN (SELECT message_id FROM turnless_message_deliveries WHERE recipient='coder')`)
    .run();
  const { text } = beginMessageDelivery(store, "p", "coder");
  NodeAssert.match(text, /^You own issue #1\./m);
  NodeAssert.equal(text.match(/^Issue #1:/gm)?.length, 1);
  NodeAssert.doesNotMatch(text, /Unabridged fixture/);
});

NodeTest.test("0349 round 3: a joined wake summarizes the close event", (t) => {
  const { store, run } = issueWithHeardAssignment(t);
  run("lead", { command: "issue.comment", key: "prior", issue: 1, body: "Prior comment" });
  run("opener", { command: "issue.close", key: "close", issue: 1, body: "Closure details" });
  const { text } = beginMessageDelivery(store, "p", "coder");
  NodeAssert.match(
    text,
    /^Issue #1: Synthetic issue · opener · closed · Closure details · issue.read 1/m,
  );
  NodeAssert.match(text, /^opener closed issue #1\./m);
  NodeAssert.doesNotMatch(text, /Prior comment/);
});
