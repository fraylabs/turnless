// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
/**
 * folder.plan, folder.apply and folder.run: make Turnless match the project's .turnless folder.
 * Every change goes through the ordinary Board commands (skills, issues, schedules, agent.run),
 * so the folder can do nothing a person couldn't do by hand.
 */
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

import { ProjectBoardFailure } from "../../ProjectBoardService.ts";
import {
  briefFor,
  checkFolder,
  commitFolder,
  compileSkill,
  compileWorkflow,
  FOLDER_NAME,
  folderVersion,
  inGit,
  isText,
  lineDiff,
  loadState,
  readFolder,
  RUN_DAY,
  saveState,
  scheduleId,
  sha256,
  uncommitted,
  workflowSkillName,
  type AppliedState,
  type Folder,
} from "../../../turnless/folder/turnlessFolder.ts";

export type FolderRequest =
  | { readonly command: "folder.plan" }
  | { readonly command: "folder.apply" }
  | { readonly command: "folder.run"; readonly workflow: string };

export type CallResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: string };
/** One Board command, run as the calling seat. Never fails: a refusal comes back as ok false. */
export type Call<R> = (request: Record<string, unknown>) => Effect.Effect<CallResult, never, R>;

type Change =
  | { kind: "skill.create"; name: string; files: Record<string, Buffer> }
  | { kind: "skill.update"; name: string; files: Record<string, Buffer>; remove: string[] }
  | { kind: "brief"; workflow: string }
  | { kind: "issue.open"; workflow: string }
  | { kind: "schedule.create"; id: string; fields: Record<string, string> }
  | {
      kind: "schedule.update";
      id: string;
      expectedVersion: unknown;
      fields: Record<string, string>;
    };

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};

const refuse = (detail: string) => new ProjectBoardFailure({ code: "query_failed", detail });

const sameBriefVersion = (brief: string) =>
  brief.replace(/from folder (?:commit|version) \S+\./, "from folder version <version>.");

export const macTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

const changeName = (change: Change) =>
  "name" in change ? change.name : "id" in change ? change.id : change.workflow;

function* refusals<R>(folder: Folder, call: Call<R>) {
  const wanted = new Set<string>();
  for (const name of folder.skills.keys()) wanted.add(name);
  for (const w of folder.workflows.values()) for (const step of w.steps) wanted.add(step.skill);
  for (const skill of folder.skills.values())
    if (skill.header.review) wanted.add(skill.header.review);
  const library = new Set<string>();
  for (const name of wanted)
    if (name && !folder.skills.has(name) && (yield* call({ command: "skills.read", id: name })).ok)
      library.add(name);
  return checkFolder(folder, library);
}

function* rosterMap<R>(call: Call<R>) {
  const result = yield* call({ command: "roster.list" });
  const names = new Map<string, string>();
  if (!result.ok) return names;
  const value = record(result.value);
  const members = (
    Array.isArray(value.members) ? value.members : Array.isArray(value.roster) ? value.roster : []
  ) as unknown[];
  for (const member of members.map(record)) {
    const id = String(member.threadId ?? member.id ?? "");
    if (!id) continue;
    for (const name of [member.title, ...(Array.isArray(member.aliases) ? member.aliases : [])])
      if (name) names.set(String(name).toLowerCase(), id);
  }
  return names;
}

function* compare<R>(
  folder: Folder,
  state: AppliedState,
  roster: Map<string, string>,
  call: Call<R>,
) {
  const want = new Map<string, Record<string, Buffer>>();
  for (const [name, skill] of folder.skills) want.set(name, compileSkill(name, skill, folder));
  for (const [name, w] of folder.workflows)
    want.set(workflowSkillName(name), compileWorkflow(name, w));
  const changes: Change[] = [];
  const lines: string[] = [];
  for (const [name, files] of want) {
    const current = yield* call({ command: "skills.read", id: name });
    if (!current.ok) {
      changes.push({ kind: "skill.create", name, files });
      lines.push(`+ skill ${name}: new, ${Object.keys(files).length} file(s)`);
      continue;
    }
    const value = record(current.value);
    const have = new Map<string, string>();
    for (const file of (Array.isArray(value.files) ? value.files : []).map(record))
      have.set(String(file.path), String(file.sha256));
    const changed = Object.keys(files).filter((path) => have.get(path) !== sha256(files[path]!));
    const removed = [...have.keys()].filter((path) => !(path in files));
    if (!changed.length && !removed.length) continue;
    changes.push({
      kind: "skill.update",
      name,
      files: Object.fromEntries(changed.map((path) => [path, files[path]!])),
      remove: removed,
    });
    lines.push(`~ skill ${name} (now version ${String(value.version ?? "?")}):`);
    for (const path of changed) {
      if (!have.has(path)) {
        lines.push(`    + file ${path}`);
        continue;
      }
      const old = yield* call({ command: "skills.read", id: name, path });
      const oldText = old.ok ? record(old.value).content : undefined;
      if (typeof oldText === "string" && isText(files[path]!))
        lines.push(
          `    ~ file ${path}:`,
          ...lineDiff(oldText, files[path]!.toString("utf8")).map((l) => `      ${l}`),
        );
      else lines.push(`    ~ file ${path}`);
    }
    lines.push(...removed.map((path) => `    - file ${path}`));
  }
  for (const [name, w] of folder.workflows) {
    const before = state.applied?.briefs?.[name];
    const after = briefFor(name, w, folder, "<version>");
    if (before === undefined || sameBriefVersion(before) !== after) {
      changes.push({ kind: "brief", workflow: name });
      if (before === undefined)
        lines.push(`+ workflow ${name}: new starter brief (product card and step settings)`);
      else
        lines.push(
          `~ workflow ${name}: what each run is handed (product card and step settings):`,
          ...lineDiff(sameBriefVersion(before), after).map((l) => `      ${l}`),
        );
    }
    if (!state.issues?.[name]) {
      changes.push({ kind: "issue.open", workflow: name });
      lines.push(`+ item for workflow ${name}: new (every run of it is recorded there)`);
    }
    if (!w.schedule) continue;
    const id = scheduleId(name);
    const timezone = w.timezone || macTimezone();
    const fields: Record<string, string> = {
      owner: roster.get(w.owner.toLowerCase()) ?? w.owner,
      title: `Workflow: ${name}`,
      body: `Workflow ${name} is due. Call the turnless tool with {"command":"folder.run","workflow":"${name}"}, then end your turn. Nothing else.`,
      timezone,
      cron: w.schedule,
    };
    const got = yield* call({ command: "schedule.get", id });
    const current = got.ok ? record(record(got.value).schedule ?? got.value) : undefined;
    if (!current || current.state === "cancelled" || current.state === "finished") {
      changes.push({ kind: "schedule.create", id, fields });
      lines.push(`+ schedule ${id}: new, cron ${w.schedule} (${timezone}), wakes ${w.owner}`);
      continue;
    }
    const differ = Object.fromEntries(
      Object.entries(fields).filter(
        ([key, wantValue]) =>
          String(current[key] ?? (key === "owner" ? current.ownerThreadId : undefined) ?? "") !==
          wantValue,
      ),
    );
    if (Object.keys(differ).length) {
      changes.push({
        kind: "schedule.update",
        id,
        expectedVersion: current.version,
        fields: differ,
      });
      for (const [key, wantValue] of Object.entries(differ))
        lines.push(
          `~ schedule ${id}: ${key} ${JSON.stringify(current[key] ?? null)} → ${JSON.stringify(wantValue)}`,
        );
    }
  }
  return { changes, lines };
}

function requestFor(
  change: Change,
  folder: Folder,
  key: string,
  version: string,
): Record<string, unknown> {
  switch (change.kind) {
    case "skill.create":
    case "skill.update": {
      const others = Object.entries(change.files)
        .filter(([path]) => path !== "SKILL.md")
        .map(([path, bytes]) =>
          isText(bytes)
            ? { path, text: bytes.toString("utf8") }
            : { path, base64: bytes.toString("base64") },
        );
      const text = change.files["SKILL.md"]?.toString("utf8");
      return {
        command: change.kind === "skill.create" ? "skills.create" : "skills.update",
        key,
        [change.kind === "skill.create" ? "name" : "skill"]: change.name,
        reason: `.turnless folder ${version}`,
        ...(text === undefined ? (change.kind === "skill.create" ? { text: "" } : {}) : { text }),
        ...(others.length ? { files: others } : {}),
        ...(change.kind === "skill.update" && change.remove.length
          ? { remove: change.remove }
          : {}),
      };
    }
    case "issue.open":
      return {
        command: "issue.open",
        key,
        title: `Workflow ${change.workflow}: every run of it`,
        body: `Each run of .turnless/workflows/${change.workflow}.yaml is recorded on this item. Change the file and call folder.apply, not this item.`,
        doneMeans:
          folder.workflows.get(change.workflow)!.done || "Each run's steps finished in order.",
      };
    case "schedule.create":
      return { command: "schedule.create", key, id: change.id, ...change.fields };
    case "schedule.update":
      return {
        command: "schedule.update",
        key,
        id: change.id,
        expectedVersion: change.expectedVersion,
        ...change.fields,
      };
    case "brief":
      return {};
  }
}

const issueNumber = (value: unknown) => {
  const result = record(value);
  return (result.number ?? record(result.issue).number ?? null) as number | null;
};

/** root: the project's folder; the .turnless folder sits directly inside it. */
export const folderCommand = <R>(root: string, request: FolderRequest, call: Call<R>) =>
  Effect.gen(function* () {
    const here = NodePath.join(root, FOLDER_NAME);
    const state = loadState(here);
    if (request.command === "folder.run") {
      const name = request.workflow;
      const brief = state.applied?.briefs?.[name];
      const issue = state.issues?.[name];
      if (!brief || !issue)
        return yield* refuse(`Workflow ${name} has not been applied. Call folder.apply first.`);
      const day = new Date().toISOString().slice(0, 10);
      const started = yield* call({
        command: "agent.run",
        skill: workflowSkillName(name),
        issue,
        brief: brief.replace(RUN_DAY, day),
      });
      if (!started.ok) return yield* refuse(`Turnless refused to start ${name}: ${started.error}`);
      const runId = record(started.value).runId;
      return {
        content: `Started ${name} on item #${issue}${runId ? `: run ${String(runId)}` : ""}.`,
      };
    }
    let folder: Folder;
    try {
      folder = readFolder(here);
    } catch (cause) {
      return yield* refuse((cause as Error).message);
    }
    if (!folder.skills.size && !folder.workflows.size && !folder.products.size)
      return yield* refuse(
        `There is no ${FOLDER_NAME} folder with skills or workflows in ${root}.`,
      );
    const bad = yield* refusals(folder, call);
    if (bad.length)
      return yield* refuse(
        [
          "Refused. The folder has these faults; nothing would change in Turnless:",
          ...bad.map((b) => `- ${b}`),
        ].join("\n"),
      );
    const useGit = inGit(root);
    const pending = useGit ? uncommitted(root, here) : [];
    const roster = yield* rosterMap(call);
    const { changes, lines } = yield* compare(folder, state, roster, call);
    if (request.command === "folder.plan") {
      const out: string[] = [];
      if (pending.length)
        out.push(`Files not yet committed (apply commits them first): ${pending.join(", ")}`);
      out.push(
        lines.length
          ? "Apply would make these changes in Turnless:"
          : "No changes: Turnless already matches the folder.",
      );
      return { content: [...out, ...lines].join("\n") };
    }
    if (pending.length) {
      const summary =
        lines
          .filter((l) => !l.startsWith(" "))
          .join("; ")
          .slice(0, 180) || "files changed";
      const failed = commitFolder(root, here, `.turnless: ${summary}`);
      if (failed) return yield* refuse(failed);
    }
    const version = folderVersion(root, here, useGit);
    const issues = { ...state.issues };
    const done: string[] = [];
    for (const change of changes) {
      const name = changeName(change);
      if (change.kind === "brief") {
        done.push(`brief ${name}`);
        continue;
      }
      const key = `folder-${version}-${change.kind}-${name}`.slice(0, 128);
      const result = yield* call(requestFor(change, folder, key, version));
      if (!result.ok) {
        saveState(here, { ...state, issues });
        return yield* refuse(
          `Stopped at ${change.kind} ${name}: ${result.error}\nDone before it: ${done.join(", ") || "nothing"}`,
        );
      }
      if (change.kind === "issue.open") issues[change.workflow] = issueNumber(result.value);
      done.push(`${change.kind} ${name}`);
    }
    saveState(here, {
      ...state,
      issues,
      applied: {
        commit: version,
        at: new Date().toISOString().slice(0, 19) + "Z",
        briefs: Object.fromEntries(
          [...folder.workflows].map(([name, w]) => [name, briefFor(name, w, folder, version)]),
        ),
      },
    });
    return {
      content:
        `Applied folder version ${version}.` +
        (done.length ? ` Changes: ${done.join("; ")}` : " Turnless already matched."),
    };
  });
