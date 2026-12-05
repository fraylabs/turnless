import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import guide from "../../../skills/guide.ts";
import { guideForBoat } from "../../../coordination/BoatAvailability.ts";
import {
  HELP_GROUPS,
  HELP_GROUP_COMMANDS,
  helpGroup,
  helpIndex,
  splitGuide,
} from "../../../skills/turnlessHelp.ts";
import {
  findMissingMcpInputProperties,
  findUnknownMcpInputProperty,
} from "../../StrictMcpInput.ts";
import {
  TURNLESS_FREQUENT_SIGNATURES,
  TURNLESS_TOOL_DESCRIPTION,
  TurnlessTool,
} from "./tools.ts";
import {
  FULL_TURNLESS_INPUT_SCHEMA,
  TURNLESS_COMMANDS,
  commandFields,
  commandSignatureLines,
  turnlessRequestRefusal,
} from "./turnlessRequest.ts";

import { agentRunMayCall, AGENT_RUN_ALLOWED_COMMANDS, AGENT_RUN_REFUSED_COMMANDS } from "./agentRunCommands.ts";

it("S5: classifies every Board command with an explicit agent-run decision", () => {
  expect([...AGENT_RUN_ALLOWED_COMMANDS, ...AGENT_RUN_REFUSED_COMMANDS].toSorted())
    .toEqual(TURNLESS_COMMANDS.toSorted());
  for (const command of ["actas.connect", "issue.comment", "skills.propose", "remote.run", "browser.close"])
    expect(agentRunMayCall({ command })).toBe(true);
  const receipt = { command: "computerUse.receipt.reconcile", key: "synthetic-step" };
  expect(agentRunMayCall(receipt)).toBe(true);
  expect(agentRunMayCall({ command: receipt.command })).toBe(false);
  expect(agentRunMayCall({ command: "unknown" })).toBe(false);
  for (const command of ["task.cancel", "task.reassign", "issue.assign", "schedule.create",
    "agent.interrupt", "thread.model.set", "company.write", "todo.create", "review.run"])
    expect(agentRunMayCall({ command })).toBe(false);
});

const decode = Schema.decodeUnknownExit(TurnlessTool.parametersSchema);
/** What the tool accepted before: the strict field checks, then the full decode. */
const acceptedBefore = (payload: unknown) =>
  findUnknownMcpInputProperty(FULL_TURNLESS_INPUT_SCHEMA, payload) === undefined &&
  findMissingMcpInputProperties(FULL_TURNLESS_INPUT_SCHEMA, payload).length === 0 &&
  Exit.isSuccess(decode(payload));

/** `name {a, b?, c?: "x"|"y"}` from the description, as name and fields. */
const parseSignature = (line: string) => {
  const [, name, body] = /^(\S+) \{(.*)\}$/.exec(line)!;
  const fields = body!
    .split(", ")
    .filter(Boolean)
    .map((field) => {
      const [, fieldName, optional] = /^([A-Za-z]+)(\?)?/.exec(field)!;
      return { name: fieldName!, optional: optional === "?" };
    });
  return { name: name!, fields };
};

/** Calls written only from the description's signatures. */
const FREQUENT_CALLS: ReadonlyArray<Record<string, unknown>> = [
  { command: "message", body: "The build is green.", to: "thread-owner" },
  { command: "message", body: "Thanks.", parentId: "msg-1", urgency: "fyi", title: "Re", key: "k-1" },
  {
    command: "task.assign",
    key: "assign-1",
    id: "task-1",
    title: "Fix the login",
    body: "Reproduce and fix it.",
    owner: "thread-owner",
    summary: "Fix the login page.",
    parentId: "task-0",
  },
  { command: "task.get", id: "task-1" },
  { command: "task.dispose", id: "task-1", outcome: "done", result: "Fixed and installed." },
  {
    command: "task.dispose",
    id: "task-1",
    outcome: "waiting",
    waitingOn: { tasks: "children" },
    then: "Merge when they finish.",
    summary: "Waiting on the fixes.",
    key: "dispose-1",
    expectedVersion: 2,
  },
  { command: "task.dispose", id: "task-1", outcome: "working", then: "Run the tests." },
  {
    command: "todo.create",
    key: "todo-1",
    id: "todo-1",
    title: "Approve the domain",
    ask: "May we buy the domain?",
    kind: "decision",
    recommendation: "Buy it.",
    why: "Launch needs it.",
    where: "Cloudflare",
    userOnly: true,
  },
  { command: "notes.add", line: "Boat slot is to-slim-tool." },
  { command: "roster.list" },
  { command: "roster.list", includeArchived: true },
];

describe("the turnless tool description", () => {
  const signatures = TURNLESS_FREQUENT_SIGNATURES.map(parseSignature);

  it("names the seven frequent commands with their real fields and optional marks", () => {
    expect(signatures.map(({ name }) => name)).toEqual([
      "message",
      "task.assign",
      "task.get",
      "task.dispose",
      "todo.create",
      "notes.add",
      "roster.list",
    ]);
    for (const { name, fields } of signatures) {
      const real = commandFields(name);
      for (const field of fields)
        expect({ command: name, ...field }).toEqual({
          command: name,
          ...real.find((entry) => entry.name === field.name),
        });
      // Every required field is listed.
      for (const field of real.filter(({ optional }) => !optional))
        expect(fields.map(({ name }) => name)).toContain(field.name);
    }
    for (const line of TURNLESS_FREQUENT_SIGNATURES)
      expect(TURNLESS_TOOL_DESCRIPTION).toContain(line);
    expect(TURNLESS_TOOL_DESCRIPTION).toContain('{request:{command:"help"}}');
    expect(TURNLESS_TOOL_DESCRIPTION).toContain('{request:{command:"help",group:"<name>"}}');
    expect(TURNLESS_TOOL_DESCRIPTION.length).toBeLessThanOrEqual(1700);
  });

  it("decodes each frequent command written from its signature alone", () => {
    for (const request of FREQUENT_CALLS) {
      const signature = signatures.find(({ name }) => name === request.command)!;
      for (const key of Object.keys(request).filter((key) => key !== "command"))
        expect(signature.fields.map(({ name }) => name)).toContain(key);
      expect(turnlessRequestRefusal({ request })).toBeUndefined();
      expect(Exit.isSuccess(decode({ request }))).toBe(true);
    }
    expect(new Set(FREQUENT_CALLS.map(({ command }) => command)).size).toBe(7);
  });
});

describe("turnless refusals", () => {
  const refuse = (request: unknown) => turnlessRequestRefusal({ request });

  it("say in one line which field was wrong and what the command expects", () => {
    expect(refuse({ command: "message", to: "thread-a", text: "hi" })).toBe(
      "message: unknown field 'text'; expected {body, id?, key?, to?, title?, parentId?, urgency?, notify?}",
    );
    expect(refuse({ command: "task.get" })).toBe("task.get: missing field 'id'; expected {id}");
    expect(refuse({ command: "task.assign", id: "t", title: "T", body: "B" })).toBe(
      "task.assign: missing fields 'key', 'owner', 'summary'; expected {key, id, title, body, owner, summary, parentId?, issue?}",
    );
    expect(refuse({ command: "message", body: "x", urgency: "loud" })).toBe(
      `message: invalid field 'urgency' ('urgency' is one of "now", "normal", "fyi"); expected {body, id?, key?, to?, title?, parentId?, urgency?, notify?}`,
    );
    expect(refuse({ command: "notes.add", line: 7 })).toBe(
      "notes.add: invalid field 'line'; expected {line}",
    );
    expect(
      refuse({ command: "task.dispose", id: "t", outcome: "waiting", waitingOn: { wait: "x" } }),
    ).toMatch(/^task\.dispose: (unknown|invalid) field 'waitingOn(\.wait)?'; expected \{id, /);
    expect(refuse({ command: "help", group: "everything" })).toMatch(
      /^help: invalid field 'group' \('group' is one of "work", "todo", .*"computer"\); expected \{group\?\}$/,
    );
  });

  it("say an unknown command is unknown and point to help", () => {
    expect(refuse({ command: "task.done" })).toBe(
      'Unknown command \'task.done\'. Call {request:{command:"help"}} for the groups.',
    );
    expect(refuse({ command: "rm -rf /; echo secret" })).toBe(
      'Unknown command. Call {request:{command:"help"}} for the groups.',
    );
    expect(refuse({ body: "x" })).toBe(
      'turnless: missing field \'command\'. Call {request:{command:"help"}} for the groups.',
    );
    expect(turnlessRequestRefusal({ command: "message", body: "x" })).toMatch(
      /^turnless: send \{request:\{command:"<name>", \.\.\.fields\}\}\./,
    );
  });

  it("never echo a value and never dump the union", () => {
    const secret = "sk_live_SECRET_VALUE_123";
    for (const request of [
      { command: "notes.add", line: secret, extra: secret },
      { command: "message", body: secret, urgency: secret },
      { command: "task.get", id: { secret } },
      { command: secret },
    ]) {
      const refusal = refuse(request)!;
      expect(refusal).not.toContain(secret);
      expect(refusal).not.toContain("\n");
      expect(refusal).not.toContain("Expected");
      expect(refusal.length).toBeLessThan(700);
    }
  });

  it("accept exactly what the tool accepted before, for every command", () => {
    expect(TURNLESS_COMMANDS.length).toBeGreaterThan(80);
    const samples: unknown[] = [
      undefined,
      null,
      {},
      { request: null },
      { request: [] },
      { request: {}, extra: 1 },
      ...FREQUENT_CALLS.map((request) => ({ request })),
      ...FREQUENT_CALLS.map((request) => ({ request: { ...request, unknownField: 1 } })),
      { request: { command: "help" } },
      { request: { command: "help", group: "work" } },
      { request: { command: "list", limit: 5 } },
      { request: { command: "read", id: "t" } },
      { request: { command: "notes.read" } },
      { request: { command: "inbox" } },
      { request: { command: "remote.get", jobId: "rj-abc" } },
      { request: { command: "actas.seatBearer.custody", action: "issue" } },
      { request: { command: "actas.seatBearer.custody", action: "rotate", path: "/p" } },
      { request: { command: "actas.seatBearer.custody", action: "issue", path: "/p" } },
      { request: { command: "meeting.read", meeting: "m-1" } },
    ];
    for (const command of TURNLESS_COMMANDS)
      samples.push(
        { request: { command } },
        { request: { command, notAField: true } },
        { request: { command, id: "x", key: "k", body: "b", title: "t" } },
      );
    for (const payload of samples) {
      const refusal = turnlessRequestRefusal(payload);
      expect({ payload, accepted: refusal === undefined }).toEqual({
        payload,
        accepted: acceptedBefore(payload),
      });
      if (refusal !== undefined) expect(refusal).not.toContain("\n");
    }
  });
});

describe("turnless help by group", () => {
  const available = guideForBoat(guide, { available: true, reason: "" }, true, true);

  it("puts every command except help in exactly one group, each with a guide section", () => {
    const grouped = HELP_GROUPS.flatMap((group) => HELP_GROUP_COMMANDS[group]);
    expect([...grouped].sort()).toEqual(
      TURNLESS_COMMANDS.filter((command) => command !== "help").sort(),
    );
    expect(new Set(grouped).size).toBe(grouped.length);
    expect(splitGuide(guide).sections.map(({ group }) => group)).toEqual([...HELP_GROUPS]);
  });

  it("lists the groups in plain help, in a few lines", () => {
    const index = helpIndex(available, (group) => HELP_GROUP_COMMANDS[group]);
    for (const group of HELP_GROUPS) expect(index).toContain(`- ${group} (`);
    expect(index).toContain("task.assign");
    expect(index).not.toContain("## work:");
    expect(index.length).toBeLessThan(4500);
  });

  it("returns only that group's commands, fields and rules", () => {
    const work = helpGroup(
      available,
      "work",
      commandSignatureLines(HELP_GROUP_COMMANDS.work),
    );
    expect(work).toContain(
      "task.assign {key, id, title, body, owner, summary, parentId?, issue?}",
    );
    expect(work).toContain("## work: ");
    expect(work).toContain("Roster administrators also");
    expect(work).not.toContain("## people:");
    expect(work).not.toContain("agent.create {");
    const todo = helpGroup(available, "todo", commandSignatureLines(HELP_GROUP_COMMANDS.todo));
    expect(todo).toContain("todo.create {key, id, title, ask,");
    expect(todo).toContain("userOnly");
    expect(todo).not.toContain("## work:");
    const boatOff = helpGroup(
      guideForBoat(guide, { available: false, reason: "Boat is off here." }),
      "boat",
      [],
    );
    expect(boatOff).toContain("needs a connected remote account");
    expect(boatOff).not.toContain("remote.run");
    // Each group's text is shorter than the whole guide, so a seat reads what it needs.
    for (const group of HELP_GROUPS)
      expect(
        helpGroup(available, group, commandSignatureLines(HELP_GROUP_COMMANDS[group])).length,
      ).toBeLessThan(available.length / 2);
  });

  it("86-E: says the staying-run budget counts cached input, and lists agent.budget with its fields", () => {
    const people = helpGroup(available, "people", commandSignatureLines(HELP_GROUP_COMMANDS.people));
    expect(HELP_GROUP_COMMANDS.people).toContain("agent.budget");
    expect(people).toContain("including cached input");
    expect(people).toContain("agent.budget {run, tokens?, turns?, clear?}");
    expect(
      Exit.isSuccess(decode({ request: { command: "agent.budget", run: "agent-run-1", tokens: 20_000_000 } })),
    ).toBe(true);
    expect(Exit.isSuccess(decode({ request: { command: "agent.budget", run: "agent-run-1", clear: true } }))).toBe(true);
    expect(Exit.isSuccess(decode({ request: { command: "agent.budget", run: "agent-run-1", tokens: "many" } }))).toBe(false);
  });

  it("keeps every rule: the group sections together are the whole guide body", () => {
    const { intro, sections } = splitGuide(guide);
    expect(`${intro}\n\n${sections.map(({ text }) => text).join("\n\n")}\n`).toBe(guide);
  });
});

it("#187 disconnected help only offers account requirements", () => {
  const rendered = guideForBoat(guide, { available: false, reason: "unavailable" }, false, true);
  const missing = [
    rendered.includes("needs a connected vault account"),
    rendered.includes("needs a connected remote account"),
    !rendered.includes("computer_chrome_secret_create"),
    !rendered.includes("browser_secret_create"),
    !rendered.includes("computer_start"),
    !rendered.includes("remote.run"),
  ];
  expect(missing).toEqual([true, true, true, true, true, true]);
});


it("#187 connected help retains every service command group and its tools", () => {
  const rendered = guideForBoat(guide, { available: true, reason: "connected" }, true, true);
  expect(rendered.includes("needs a connected")).toBe(false);
  for (const tool of ["actas.connect", "remote.run", "computer_start", "computer_chrome_secret_create", "browser_secret_create"])
    expect(rendered.includes(tool)).toBe(true);
});
