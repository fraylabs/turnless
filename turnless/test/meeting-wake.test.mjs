// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { test } from "node:test";
import assert from "node:assert/strict";
import { meetingWakeMembers } from "../modules/coordination/meeting-wake.mjs";

const members = [
  { actor: "human:desktop", kind: "human", aliases: ["alex"] },
  { actor: "operator", kind: "seat", aliases: ["ops"] },
  { actor: "owner", kind: "seat", aliases: ["product-owner"] },
  { actor: "turnless-link:northwind-cos", kind: "link", aliases: ["northwind-cos"] },
];
const woke = (author, body, replyAuthor) =>
  meetingWakeMembers({ members, author, body, replyAuthor }).map((m) => m.actor);

test("mentions wake only named members, including a link, case-insensitively", () => {
  assert.deepEqual(woke("operator", "Ask @Product-Owner and @northwind-cos"), [
    "owner",
    "turnless-link:northwind-cos",
  ]);
  assert.deepEqual(woke("operator", "@product-owner-extra"), []);
});

test("an agent reply does not wake its author without a mention", () => {
  assert.deepEqual(woke("operator", "Here is a risk.", "owner"), []);
  assert.deepEqual(woke("operator", "@product-owner please respond", "owner"), ["owner"]);
});

test("human replies wake their author; a line with no mention wakes all agents", () => {
  assert.deepEqual(woke("human:desktop", "@ops and this reply", "owner"), ["operator", "owner"]);
  assert.deepEqual(woke("human:desktop", "Please weigh in"), [
    "operator",
    "owner",
    "turnless-link:northwind-cos",
  ]);
  assert.deepEqual(woke("human:desktop", "@nobody"), [
    "operator",
    "owner",
    "turnless-link:northwind-cos",
  ]);
  assert.deepEqual(woke("human:desktop", "Email person@example.com or meet @ 3pm", "owner"), [
    "owner",
  ]);
  assert.deepEqual(woke("human:desktop", "Email person@example.com or meet @ 3pm"), [
    "operator",
    "owner",
    "turnless-link:northwind-cos",
  ]);
});

test("a sender never wakes itself", () => {
  assert.deepEqual(woke("owner", "@product-owner @ops"), ["operator"]);
});

test("a unique visible single-word name is mentionable; an ambiguous one wakes nobody", () => {
  const seats = [
    { actor: "id-1", kind: "seat", display_name: "Alex", aliases: [] },
    { actor: "id-2", kind: "seat", display_name: "Builder", aliases: [] },
  ];
  assert.deepEqual(
    meetingWakeMembers({ members: seats, author: "human:desktop", body: "@Alex" }).map(
      (m) => m.actor,
    ),
    ["id-1"],
  );
  assert.deepEqual(
    meetingWakeMembers({
      members: [...seats, { actor: "id-3", kind: "seat", display_name: "ALEX", aliases: [] }],
      author: "human:desktop",
      body: "@Alex",
    }).map((m) => m.actor),
    ["id-1", "id-2", "id-3"],
  );
});
