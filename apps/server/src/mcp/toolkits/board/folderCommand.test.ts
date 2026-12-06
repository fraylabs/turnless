import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it } from "@effect/vitest";

import { folderCommand, type CallResult, type FolderRequest } from "./folderCommand.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

function company(files: Record<string, string>) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-folder-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    const at = NodePath.join(root, ".turnless", path);
    NodeFS.mkdirSync(NodePath.dirname(at), { recursive: true });
    NodeFS.writeFileSync(at, text);
  }
  return root;
}

const STARTER = {
  models: "fast anthropic/claude-haiku-5-5\nbest anthropic/claude-opus-5-5 effort=high\n",
  "products/acme.md": "---\nname: acme\nsides: buyers, sellers\n---\n# Acme\n\n## Voice\nPlain.\n",
  "prompts/style.md": "Write short sentences.\n",
  "skills/write-note/SKILL.md":
    "---\nname: write-note\ndescription: Writes one note.\nmodel: best\nneeds: voice\nuses: style\n---\n\nWrite the note.\n",
  "workflows/daily-note.yaml":
    "name: daily-note\nproduct: acme\nside: buyers\nowner: Lead\nschedule: 0 10 * * *\ntimezone: Asia/Singapore\nsteps:\n  - skill: write-note\n    with: {length: short}\nstop_and_ask_if: [money is involved]\ndone: One note is in the run folder.\n",
};

/** A Board that keeps skills, items and schedules in memory, like the real commands. */
function fakeBoard() {
  const skills = new Map<string, { version: number; files: Map<string, string> }>();
  const schedules = new Map<string, Record<string, unknown>>();
  const sent: Array<Record<string, unknown>> = [];
  let issues = 0;
  const sha = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
  const call = (request: Record<string, unknown>): Effect.Effect<CallResult> =>
    Effect.sync(() => {
      sent.push(request);
      switch (request.command) {
        case "roster.list":
          return { ok: true, value: { members: [{ threadId: "thread-lead", title: "Lead" }] } };
        case "skills.read": {
          const skill = skills.get(String(request.id));
          if (!skill) return { ok: false, error: `No skill ${String(request.id)}.` };
          if (request.path)
            return { ok: true, value: { content: skill.files.get(String(request.path)) } };
          return {
            ok: true,
            value: {
              version: skill.version,
              files: [...skill.files].map(([path, text]) => ({ path, sha256: sha(text) })),
            },
          };
        }
        case "skills.create":
        case "skills.update": {
          const name = String(request.name ?? request.skill);
          const skill = skills.get(name) ?? { version: 0, files: new Map<string, string>() };
          if (request.text !== undefined) skill.files.set("SKILL.md", String(request.text));
          for (const file of (request.files ?? []) as Array<{ path: string; text: string }>)
            skill.files.set(file.path, file.text);
          for (const path of (request.remove ?? []) as string[]) skill.files.delete(path);
          skill.version += 1;
          skills.set(name, skill);
          return { ok: true, value: { version: skill.version } };
        }
        case "issue.open":
          issues += 1;
          return { ok: true, value: { number: 40 + issues } };
        case "schedule.get": {
          const schedule = schedules.get(String(request.id));
          return schedule
            ? { ok: true, value: { schedule } }
            : { ok: false, error: "No such schedule." };
        }
        case "schedule.create": {
          const { command: _command, key: _key, ...fields } = request;
          schedules.set(String(request.id), { ...fields, state: "active", version: 1 });
          return { ok: true, value: {} };
        }
        case "schedule.update": {
          const current = schedules.get(String(request.id))!;
          const { command: _command, key: _key, expectedVersion: _v, ...fields } = request;
          schedules.set(String(request.id), {
            ...current,
            ...fields,
            version: Number(current.version) + 1,
          });
          return { ok: true, value: {} };
        }
        case "agent.run":
          return { ok: true, value: { runId: "run-1" } };
        default:
          return { ok: false, error: `unexpected ${String(request.command)}` };
      }
    });
  return { call, skills, schedules, sent };
}

const run = (root: string, request: FolderRequest, call: ReturnType<typeof fakeBoard>["call"]) =>
  Effect.result(folderCommand(root, request, call)).pipe(
    Effect.map((result) =>
      result._tag === "Failure"
        ? { refused: result.failure.detail, content: undefined }
        : { refused: undefined, content: (result.success as { content: string }).content },
    ),
  );

describe("the .turnless folder commands", () => {
  it.effect("plans, applies, then finds nothing left to change", () =>
    Effect.gen(function* () {
      const root = company(STARTER);
      const board = fakeBoard();

      const plan = yield* run(root, { command: "folder.plan" }, board.call);
      expect(plan.content).toContain("+ skill write-note: new, 2 file(s)");
      expect(plan.content).toContain("+ skill wf-daily-note: new");
      expect(plan.content).toContain("+ item for workflow daily-note");
      expect(plan.content).toContain(
        "+ schedule wf-daily-note: new, cron 0 10 * * * (Asia/Singapore), wakes Lead",
      );
      expect(board.skills.size).toBe(0);

      const applied = yield* run(root, { command: "folder.apply" }, board.call);
      expect(applied.content).toMatch(/^Applied folder version [0-9a-f]{9}\./);
      const skill = board.skills.get("write-note")!.files.get("SKILL.md")!;
      expect(skill).toContain("model: anthropic/claude-opus-5-5\nmodel-options: effort=high");
      expect(skill).toContain("source: .turnless/skills/write-note");
      expect(board.skills.get("write-note")!.files.get("prompts/style.md")).toBe(
        "Write short sentences.\n",
      );
      expect(board.schedules.get("wf-daily-note")).toMatchObject({
        owner: "thread-lead",
        timezone: "Asia/Singapore",
      });
      expect(String(board.schedules.get("wf-daily-note")!.body)).toContain(
        '"command":"folder.run","workflow":"daily-note"',
      );
      const state = JSON.parse(
        NodeFS.readFileSync(NodePath.join(root, ".turnless/state/applied.json"), "utf8"),
      );
      expect(state.issues).toEqual({ "daily-note": 41 });
      expect(state.applied.briefs["daily-note"]).toContain("- write-note: length short");

      const again = yield* run(root, { command: "folder.plan" }, board.call);
      expect(again.content).toBe("No changes: Turnless already matches the folder.");
    }),
  );

  it.effect("shows changed lines and updates only what changed", () =>
    Effect.gen(function* () {
      const root = company(STARTER);
      const board = fakeBoard();
      yield* run(root, { command: "folder.apply" }, board.call);
      NodeFS.writeFileSync(
        NodePath.join(root, ".turnless/prompts/style.md"),
        "Write very short sentences.\n",
      );
      NodeFS.writeFileSync(
        NodePath.join(root, ".turnless/workflows/daily-note.yaml"),
        STARTER["workflows/daily-note.yaml"].replace("0 10 * * *", "0 9 * * 1"),
      );

      const plan = yield* run(root, { command: "folder.plan" }, board.call);
      expect(plan.content).toContain("~ skill write-note (now version 1):");
      expect(plan.content).toContain("-Write short sentences.");
      expect(plan.content).toContain("+Write very short sentences.");
      expect(plan.content).toContain('~ schedule wf-daily-note: cron "0 10 * * *" → "0 9 * * 1"');

      yield* run(root, { command: "folder.apply" }, board.call);
      expect(board.skills.get("write-note")!.version).toBe(2);
      expect(board.schedules.get("wf-daily-note")!.cron).toBe("0 9 * * 1");
      expect(board.sent.filter((r) => r.command === "issue.open")).toHaveLength(1);
    }),
  );

  it.effect("refuses a folder with faults and changes nothing", () =>
    Effect.gen(function* () {
      const root = company({
        ...STARTER,
        "skills/write-note/SKILL.md": STARTER["skills/write-note/SKILL.md"].replace(
          "model: best",
          "model: huge",
        ),
        "workflows/daily-note.yaml": STARTER["workflows/daily-note.yaml"].replace(
          "skill: write-note",
          "skill: post-it",
        ),
      });
      const board = fakeBoard();
      board.skills.set("post-it", { version: 1, files: new Map([["SKILL.md", "x"]]) });

      const result = yield* run(root, { command: "folder.apply" }, board.call);
      expect(result.refused).toContain(
        'names model "huge", which isn\'t in the models file. Models: fast, best.',
      );
      expect(result.refused).toContain(
        "It exists in Turnless but not in this folder; add skills/post-it/ first.",
      );
      expect(board.sent.some((r) => String(r.command).endsWith(".create"))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(root, ".turnless/state/applied.json"))).toBe(false);
    }),
  );

  it.effect("starts a run with today's date, and refuses before apply", () =>
    Effect.gen(function* () {
      const root = company(STARTER);
      const board = fakeBoard();
      const early = yield* run(root, { command: "folder.run", workflow: "daily-note" }, board.call);
      expect(early.refused).toBe(
        "Workflow daily-note has not been applied. Call folder.apply first.",
      );

      yield* run(root, { command: "folder.apply" }, board.call);
      const started = yield* run(
        root,
        { command: "folder.run", workflow: "daily-note" },
        board.call,
      );
      expect(started.content).toBe("Started daily-note on item #41: run run-1.");
      const request = board.sent.find((r) => r.command === "agent.run")!;
      expect(request).toMatchObject({ skill: "wf-daily-note", issue: 41 });
      expect(String(request.brief)).toContain(
        `.turnless/state/runs/daily-note/${new Date().toISOString().slice(0, 10)}`,
      );
    }),
  );

  it.effect("commits the folder first when it is in git", () =>
    Effect.gen(function* () {
      const root = company(STARTER);
      const git = (...args: string[]) =>
        NodeChildProcess.execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
      git("init", "-q");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      git("commit", "-q", "--allow-empty", "-m", "start");
      const board = fakeBoard();

      const plan = yield* run(root, { command: "folder.plan" }, board.call);
      expect(plan.content).toContain("Files not yet committed (apply commits them first):");

      const applied = yield* run(root, { command: "folder.apply" }, board.call);
      expect(applied.content).toContain(
        `Applied folder version ${git("rev-parse", "--short=9", "HEAD")}.`,
      );
      expect(git("log", "-1", "--format=%s")).toMatch(/^\.turnless: \+ skill write-note/);
      expect(git("status", "--porcelain", "--", ".turnless/skills")).toBe("");
    }),
  );
});
