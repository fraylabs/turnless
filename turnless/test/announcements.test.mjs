// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardStore } from "@turnless/board-engine";
import { installCoordinationSource } from "../modules/coordination/source-schema.mjs";
import {
  assignTask,
  bindTaskMembers,
  installTaskSchema,
  setTaskProjectEnabled,
} from "../modules/coordination/tasks.mjs";
import { installRosterSchema } from "../modules/coordination/roster.mjs";
import { executeCommand } from "../modules/coordination/commands.mjs";
import {
  beginDelivery,
  beginMessageDelivery,
  bounceMessage,
  deliveryPrompt,
  nextDeliveries,
  nextMessageDeliveries,
  settleMessageDelivery,
  urgentMessageRecipients,
  demoteUrgentDelivery,
  failMessageDelivery,
} from "../modules/coordination/delivery.mjs";
import { recentAnnouncements, withAnnouncements } from "../modules/coordination/announcements.mjs";
import { queueMessage } from "../modules/coordination/messages.mjs";
import { whereYouAre } from "../modules/coordination/records.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "turnless-announce-"));
  let time = Date.parse("2026-10-05T00:00:00.000Z");
  const store = new BoardStore({ path: join(dir, "board.sqlite"), clock: () => time });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true });
  });
  const actors = ["operator", "owner", "service", "worker"];
  store.register(actors.map((id) => ({ id, title: `${id} seat` })));
  installCoordinationSource(store);
  installTaskSchema(store);
  setTaskProjectEnabled(store, "p", true);
  bindTaskMembers(
    store,
    "p",
    actors.map((actor) => ({ actor, nativeThreadId: `thread-${actor}` })),
  );
  installRosterSchema(store);
  const seat = store.db.prepare(
    "INSERT OR REPLACE INTO turnless_agent_roster VALUES('p',?,?,?,'active',1)",
  );
  seat.run("thread-operator", "Operator", "owner");
  seat.run("thread-owner", "owner", "thread-operator");
  seat.run("thread-service", "Infrastructure service", "thread-operator");
  seat.run("thread-worker", "worker", "thread-owner");
  const rosterThreads = actors.map((actor) => ({
    id: `thread-${actor}`,
    projectId: "p",
    title: `${actor} seat`,
  }));
  const principal = (actor, admin = false) => ({
    actor,
    projectId: "p",
    memberIds: actors,
    nativeThreadId: `thread-${actor}`,
    rosterThreads,
    rosterAdministrators: admin ? [`thread-${actor}`] : [],
  });
  const advance = (ms) => {
    time += ms;
  };
  return { store, principal, advance };
}

test("announce reaches every active owner and service once, workers only when asked", (t) => {
  const { store, principal } = fixture(t);
  const input = { command: "announce", key: "a1", body: "New rule: batch restarts." };
  assert.throws(
    () => executeCommand(store, principal("owner"), input),
    /Only company administrators/,
  );
  const sent = executeCommand(store, principal("operator", true), input);
  assert.deepEqual(sent, {
    id: "turnless-announcement:a1",
    recipients: 2,
    to: "team",
    urgency: "normal",
  });
  assert.deepEqual(
    store.db
      .prepare("SELECT recipient FROM turnless_message_deliveries WHERE state='queued'")
      .all()
      .map((row) => row.recipient)
      .sort(),
    ["owner", "service"],
  );
  // Identical retries change nothing; a different body under the same key is refused.
  assert.deepEqual(executeCommand(store, principal("operator", true), input), sent);
  assert.throws(
    () => executeCommand(store, principal("operator", true), { ...input, body: "Other" }),
    /conflicts/,
  );
  const withWorkers = executeCommand(store, principal("operator", true), {
    command: "announce",
    key: "a2",
    body: "Everyone, including workers.",
    includeWorkers: true,
  });
  assert.equal(withWorkers.recipients, 3);
  // The Board lists each announcement once, not once per recipient.
  const listed = executeCommand(store, principal("owner"), { command: "list" }).messages.map(
    (m) => m.id,
  );
  assert.deepEqual(listed, ["turnless-announcement:a2", "turnless-announcement:a1"]);
  const recent = recentAnnouncements(store, 3);
  assert.deepEqual(
    recent.map((a) => a.body),
    ["Everyone, including workers.", "New rule: batch restarts."],
  );
  assert.match(withAnnouncements("Be kind.", recent), /^Be kind\.\n\nRecent announcements:\n- /);
  assert.equal(withAnnouncements("Be kind.", []), "Be kind.");
});

test("a team message wakes idle seats, fyi waits in their digest, now goes mid-turn", (t) => {
  const { store, principal, advance } = fixture(t);
  const admin = principal("operator", true);
  // Only administrators reach the team or everyone, whatever the command.
  assert.throws(
    () => executeCommand(store, principal("owner"), { command: "message", to: "team", body: "Hi" }),
    /Only company administrators/,
  );
  const fyi = executeCommand(store, admin, {
    command: "message",
    to: "team",
    urgency: "fyi",
    body: "Releases ship Fridays.",
  });
  assert.deepEqual([fyi.recipients, fyi.to, fyi.urgency], [2, "team", "fyi"]);
  // fyi wakes nobody and queues no delivery: it waits in each digest.
  assert.deepEqual(nextMessageDeliveries(store, "p"), []);
  const digest = executeCommand(store, principal("owner"), { command: "digest" });
  assert.match(digest.groups[0].updates[0].body, /^Releases ship Fridays\./);
  // A new or compacted conversation lists the week's team messages, fyi included.
  const view = (actor) =>
    whereYouAre(store, { actor, nativeThreadId: `thread-${actor}`, projectId: "p" });
  assert.match(
    view("service"),
    /Announcements to you this past week:\n- 2026-10-05: Releases ship Fridays\.\n\n/,
  );
  // The older announce is a normal team message: it wakes each idle seat once.
  advance(1000);
  executeCommand(store, admin, { command: "announce", key: "freeze", body: "Freeze is on." });
  assert.deepEqual(
    nextMessageDeliveries(store, "p").map((row) => row.owner),
    ["owner", "service"],
  );
  const batch = beginMessageDelivery(store, "p", "service", null, { messageOnly: true });
  assert.match(
    batch.text,
    /> Freeze is on\.\n> \n> \(Message to the whole team; no reply needed\.\)/,
  );
  settleMessageDelivery(store, batch.commandId);
  assert.match(view("service"), /- 2026-10-05: Freeze is on\./);
  // The owner is busy with a task: the team message goes in with it.
  assignTask(store, admin, { key: "w", id: "w", owner: "owner", title: "Work", body: "Do it" });
  const task = nextDeliveries(store, "p")[0];
  assert.equal(task.owner, "owner");
  const begun = beginDelivery(store, task.eventId);
  const bundled = beginMessageDelivery(store, "p", "owner", begun.commandId);
  assert.match(bundled.text + deliveryPrompt(store, task.eventId), /Freeze is on\.[\s\S]*Do it/);
  settleMessageDelivery(store, begun.commandId);
  advance(8 * 86_400_000);
  assert.doesNotMatch(view("owner"), /Announcements to you/);
  // urgency now (or the older urgent:true) is offered to everyone at once. The owner's
  // task turn is still running, so the server sends it mid-turn; the idle service wakes.
  executeCommand(store, admin, { command: "announce", key: "now", body: "Stop.", urgent: true });
  assert.deepEqual(
    nextMessageDeliveries(store, "p").map((row) => row.owner),
    ["owner", "service"],
  );
  assert.deepEqual(
    urgentMessageRecipients(store, "p")
      .map((row) => row.owner)
      .sort(),
    ["owner", "service"],
  );
  // everyone includes workers; the Board shows each with its audience and urgency.
  const all = executeCommand(store, admin, {
    command: "message",
    to: "everyone",
    urgency: "now",
    body: "Stop all Boat jobs.",
  });
  assert.equal(all.recipients, 3);
  const listed = executeCommand(store, principal("owner"), { command: "list" }).messages;
  assert.deepEqual(
    listed.map((m) => [m.body.slice(0, 10), m.audience, m.urgency]),
    [
      ["Stop all B", "everyone", "now"],
      ["Stop.", "team", "now"],
      ["Do it", undefined, undefined],
      ["Freeze is ", "team", "normal"],
      ["Releases s", "team", "fyi"],
    ],
  );
});

test("a team or everyone message never wakes a task waiting on its sender", (t) => {
  const { store, principal } = fixture(t);
  const admin = principal("operator", true);
  assignTask(store, admin, { key: "w", id: "w", owner: "owner", title: "Work", body: "Do it" });
  const task = nextDeliveries(store, "p")[0];
  const begun = beginDelivery(store, task.eventId);
  settleMessageDelivery(store, begun.commandId);
  executeCommand(store, principal("owner"), {
    command: "task.dispose",
    key: "park",
    id: "w",
    expectedVersion: 1,
    disposition: "waiting",
    waitForMessageFrom: "operator",
    nextAction: "Resume when the Operator says so.",
  });
  assert.equal(
    executeCommand(store, principal("owner"), { command: "task.get", id: "w" }).state,
    "waiting",
  );
  executeCommand(store, admin, { command: "message", to: "team", body: "Resume work." });
  executeCommand(store, admin, { command: "message", to: "everyone", body: "Freeze lifted." });
  executeCommand(store, admin, { command: "announce", key: "a", body: "Releases ship Fridays." });
  assert.equal(
    executeCommand(store, principal("owner"), { command: "task.get", id: "w" }).state,
    "waiting",
  );
  executeCommand(store, admin, { command: "message", to: "owner", body: "Resume work." });
  assert.equal(
    executeCommand(store, principal("owner"), { command: "task.get", id: "w" }).state,
    "queued",
  );
});

const bounceNotices = (store) =>
  store.db
    .prepare(
      "SELECT message_id FROM turnless_message_deliveries WHERE recipient='operator' AND state='queued'",
    )
    .all()
    .map((row) => row.message_id);

test("a copy waiting for a seat that is archived first doesn't wake the announcer", (t) => {
  const { store, principal } = fixture(t);
  const admin = principal("operator", true);
  executeCommand(store, admin, { command: "announce", key: "fyi", body: "Releases ship Fridays." });
  executeCommand(store, admin, { command: "announce", key: "stop", body: "Stop.", urgent: true });
  const sent = executeCommand(store, principal("operator"), {
    command: "message",
    to: "thread-owner",
    body: "Can you check the release?",
  });
  for (const row of store.db
    .prepare("SELECT message_id FROM turnless_message_deliveries WHERE recipient='owner'")
    .all())
    bounceMessage(store, row.message_id, "the recipient's thread is gone or archived", {
      recipientGone: true,
    });
  // Only the real message comes back to its sender.
  assert.deepEqual(bounceNotices(store), [`turnless-message-bounce:${sent.id}`]);
});

test("a copy that uses up its delivery attempts on a live seat tells the announcer", (t) => {
  const { store, principal } = fixture(t);
  const admin = principal("operator", true);
  executeCommand(store, admin, { command: "announce", key: "stop", body: "Stop.", urgent: true });
  executeCommand(store, admin, { command: "announce", key: "fyi", body: "Releases ship Fridays." });
  const sent = executeCommand(store, principal("operator"), {
    command: "message",
    to: "thread-owner",
    body: "Can you check the release?",
  });
  // The urgent copies go out at once; the waiting ones ride along. Each start
  // fails after sending began.
  for (let attempt = 0; attempt < 3; attempt++)
    for (const seat of ["service", "owner"]) {
      const begun = beginMessageDelivery(store, "p", seat);
      failMessageDelivery(store, begun.commandId, { cause: "Claude process exited" });
      store.db.prepare("UPDATE turnless_message_deliveries SET retry_at=NULL").run();
    }
  assert.deepEqual(bounceNotices(store).sort(), [
    "turnless-message-bounce:turnless-announcement-copy:fyi:owner",
    "turnless-message-bounce:turnless-announcement-copy:fyi:service",
    "turnless-message-bounce:turnless-announcement-copy:stop:owner",
    "turnless-message-bounce:turnless-announcement-copy:stop:service",
    `turnless-message-bounce:${sent.id}`,
  ]);
});

test("urgent announcements are offered for busy recipients' running turns", (t) => {
  const { store, principal } = fixture(t);
  const admin = principal("operator", true);
  executeCommand(store, admin, { command: "announce", key: "calm", body: "FYI." });
  assert.deepEqual(urgentMessageRecipients(store, "p"), []);
  executeCommand(store, admin, {
    command: "announce",
    key: "stop",
    body: "Stop using the automated Chrome.",
    urgent: true,
  });
  // Task state doesn't hold these back; the delivery loop checks the turn is running.
  assert.deepEqual(
    urgentMessageRecipients(store, "p")
      .map((row) => row.owner)
      .sort(),
    ["owner", "service"],
  );
  const begun = beginMessageDelivery(store, "p", "owner", null, { midTurn: true });
  const prompt = begun.text;
  // Both queued messages travel together, and the prompt says why it arrived mid-turn.
  assert.match(prompt, /FYI\./);
  assert.match(prompt, /Stop using the automated Chrome\./);
  assert.match(prompt, /arrived while you were working because it's urgent/);
  assert.doesNotMatch(prompt, /message-only turn/);
  // Delivered and not yet settled: not offered again.
  assert.deepEqual(
    urgentMessageRecipients(store, "p").map((row) => row.owner),
    ["service"],
  );
  // A refused mid-turn send falls back to the next idle turn, never a tight retry,
  // and still wakes the recipient, with the calm announcement riding along.
  demoteUrgentDelivery(store, begun.commandId, "refused");
  assert.deepEqual(
    urgentMessageRecipients(store, "p").map((row) => row.owner),
    ["service"],
  );
  assert.ok(nextMessageDeliveries(store, "p").some((row) => row.owner === "owner"));
  const idle = beginMessageDelivery(store, "p", "owner");
  assert.match(idle.text, /FYI\.[\s\S]*Stop using/);
});

test("notify:false messages wait in the recipient's digest instead of waking them", (t) => {
  const { store, principal, advance } = fixture(t);
  const quiet = executeCommand(store, principal("owner"), {
    command: "message",
    to: "thread-operator",
    body: "Release 1.2 is live.",
    notify: false,
  });
  assert.equal(quiet.delivery, "digest");
  assert.deepEqual(nextMessageDeliveries(store, "p"), []);
  // Identical retries are accepted; a waking resend of the same text is a different message.
  assert.deepEqual(
    executeCommand(store, principal("owner"), {
      command: "message",
      to: "thread-operator",
      body: "Release 1.2 is live.",
      notify: false,
    }),
    quiet,
  );
  advance(1000);
  executeCommand(store, principal("service"), {
    command: "message",
    to: "thread-operator",
    body: "Backups verified.",
    notify: false,
  });
  executeCommand(store, principal("owner"), {
    command: "message",
    to: "thread-service",
    body: "Not for the operator.",
    notify: false,
  });
  const digest = executeCommand(store, principal("operator"), { command: "digest" });
  assert.deepEqual(
    digest.groups.map((g) => [g.from, g.name, g.updates.map((u) => u.body)]),
    [
      ["thread-owner", "owner seat", ["Release 1.2 is live."]],
      ["thread-service", "service seat", ["Backups verified."]],
    ],
  );
  assert.equal(digest.more, false);
  // Read once: the next digest has only what arrived since.
  assert.deepEqual(executeCommand(store, principal("operator"), { command: "digest" }).groups, []);
  advance(1000);
  executeCommand(store, principal("owner"), {
    command: "message",
    to: "thread-operator",
    body: "Release 1.3 is live.",
    notify: false,
  });
  const next = executeCommand(store, principal("operator"), { command: "digest" });
  assert.deepEqual(
    next.groups.map((g) => g.updates.map((u) => u.body)),
    [["Release 1.3 is live."]],
  );
  // An explicit since rereads without moving the read marker.
  const since = executeCommand(store, principal("operator"), {
    command: "digest",
    since: "2026-10-05T00:00:00.000Z",
  });
  assert.equal(since.groups.flatMap((g) => g.updates).length, 2);
  assert.throws(
    () => executeCommand(store, principal("operator"), { command: "digest", since: "soon" }),
    /ISO date-time/,
  );
  // Waking messages are unchanged.
  executeCommand(store, principal("owner"), {
    command: "message",
    to: "thread-operator",
    body: "Need your decision.",
  });
  assert.deepEqual(
    nextMessageDeliveries(store, "p").map((row) => row.owner),
    ["operator"],
  );
});

test("a message to seats follows its urgency, and every reply reaches and wakes", (t) => {
  const { store, principal } = fixture(t);
  const send = (who, input) =>
    executeCommand(store, principal(who), { command: "message", ...input });
  const queued = () =>
    nextMessageDeliveries(store, "p")
      .map((row) => row.owner)
      .sort();
  // Several seats at once, each its own message; anyone may send to seats.
  const both = send("owner", { to: ["thread-service", "thread-operator"], body: "Backups ok?" });
  assert.deepEqual(
    [both.ids.length, both.to, both.urgency],
    [2, ["thread-service", "thread-operator"], "normal"],
  );
  assert.deepEqual(queued(), ["operator", "service"]);
  for (const owner of ["operator", "service"])
    settleMessageDelivery(store, beginMessageDelivery(store, "p", owner).commandId);
  // now is offered mid-turn as well; fyi queues nothing.
  const stop = send("operator", { to: "thread-owner", urgency: "now", body: "Stop the build." });
  assert.deepEqual(
    urgentMessageRecipients(store, "p").map((row) => row.owner),
    ["owner"],
  );
  settleMessageDelivery(store, beginMessageDelivery(store, "p", "owner").commandId);
  const note = send("service", { to: "thread-owner", urgency: "fyi", body: "Disk at 60%." });
  assert.equal(note.delivery, "digest");
  assert.deepEqual(queued(), []);
  // The older notify:false is fyi; mixing the two forms, or bad values, is refused.
  assert.equal(
    send("service", { to: "thread-owner", notify: false, body: "Disk 61%." }).urgency,
    "fyi",
  );
  assert.throws(
    () => send("service", { to: "thread-owner", notify: false, urgency: "fyi", body: "x" }),
    /give urgency only/,
  );
  assert.throws(
    () => send("service", { to: "thread-owner", urgency: "soon", body: "x" }),
    /now, normal or fyi/,
  );
  assert.throws(() => send("service", { to: ["team"], body: "x" }), /on their own/);
  // The same short reply under two different messages is two replies, and each wakes
  // the idle seat it answers, with or without 'to'.
  const first = send("service", { parentId: both.ids[0], body: "Done." });
  settleMessageDelivery(store, beginMessageDelivery(store, "p", "owner").commandId);
  const second = send("service", { parentId: stop.id, to: "thread-operator", body: "Done." });
  assert.notEqual(first.id, second.id);
  assert.deepEqual([first.to, second.to], ["thread-owner", "thread-operator"]);
  assert.deepEqual(queued(), ["operator"]);
  // The Board shows each with its audience and urgency.
  const badges = Object.fromEntries(
    executeCommand(store, principal("owner"), { command: "list" }).messages.map((m) => [
      m.body,
      `${m.audience}/${m.urgency}`,
    ]),
  );
  assert.equal(badges["Backups ok?"], "seats/normal");
  assert.equal(badges["Stop the build."], "seat/now");
  assert.equal(badges["Disk at 60%."], "seat/fyi");
  assert.equal(badges["Done."], "seat/normal");
});

test("messages from before badges get them from how they were queued", (t) => {
  const { store, principal } = fixture(t);
  const old = { author: "operator", recipient: "owner", projectId: "p", senderProjectId: "p" };
  queueMessage(store, { ...old, id: "old-urgent", title: "Old", body: "Old urgent", urgent: true });
  queueMessage(store, { ...old, id: "old-plain", title: "Old", body: "Old plain" });
  const listed = executeCommand(store, principal("owner"), { command: "list" }).messages;
  assert.deepEqual(
    listed.map((m) => [m.id, m.audience, m.urgency]),
    [
      ["old-plain", "seat", "normal"],
      ["old-urgent", "seat", "now"],
    ],
  );
});
