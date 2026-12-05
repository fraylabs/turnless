// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// 0491-A: skills with versions. Each version is the whole skill folder, one
// commit in the company's skills repo; the Board keeps names, owners, versions,
// proposals and the exact version each agent run was handed.
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import { BoardStore } from "@turnless/board-engine";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import { installWorkSchema } from "../modules/coordination/work-schema.mjs";
import { bindTaskMembers, setTaskProjectEnabled } from "../modules/coordination/tasks.mjs";
import {
  endAgentRun,
  recordAgentRun,
  recordAgentRunTokens,
} from "../modules/coordination/ephemeral-workers.mjs";
import {
  DEFAULT_SKILL_REPO,
  SKILL_COMMANDS,
  SKILL_OWNER_COMMANDS,
  executeSkillCommand,
  listSkills,
  readSkill,
  skillForRun,
  skillNamed,
  skillRepoPath,
  skillWriteBack,
} from "../modules/coordination/skills.mjs";

const names = ["lead", "coder", "admin"];

function fixture(t, tmpdir = NodeOS.tmpdir()) {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(tmpdir, "turnless-skills-")));
  const store = new BoardStore({ path: NodePath.join(dir, "board.sqlite") });
  let open = true;
  const close = () => {
    if (open) store.close();
    open = false;
  };
  let tick = 0;
  store.now = () => new Date(Date.UTC(2026, 10, 19) + tick++ * 1000).toISOString();
  t.after(() => {
    close();
    NodeFS.rmSync(dir, { recursive: true, force: true });
  });
  store.register(names.map((id) => ({ id, title: id })));
  installWorkSchema(store);
  setTaskProjectEnabled(store, "p", true);
  const threads = names.map((name) => ({ id: `native-${name}`, projectId: "p", title: name }));
  for (const thread of threads) {
    bindTaskMembers(store, "p", [{ actor: thread.title, nativeThreadId: thread.id }]);
    store.db
      .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
      .run("p", thread.id);
  }
  const repo = NodePath.join(dir, ...DEFAULT_SKILL_REPO);
  const as = (name, extra = {}) => ({
    actor: name,
    projectId: "p",
    nativeThreadId: `native-${name}`,
    rosterThreads: threads,
    attachedProjectIds: new Set(["p"]),
    memberIds: names,
    rosterAdministrators: ["native-admin"],
    ...extra,
  });
  const run = (name, input, extra) => executeSkillCommand(store, as(name, extra), input, repo);
  const git = (...args) =>
    NodeChildProcess.execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, GIT_CONFIG_NOSYSTEM: "1" },
    });
  const wakes = () =>
    store.db
      .prepare(
        `SELECT d.recipient,m.id,m.title,m.metadata FROM turnless_message_deliveries d JOIN messages m ON m.id=d.message_id
        WHERE d.message_id LIKE 'turnless-issue-wake:%' ORDER BY d.rowid`,
      )
      .all();
  const table = (name) =>
    Boolean(store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
  return { dir, store, repo, as, run, git, wakes, table, close };
}

const SKILL = "---\nname: film\nmodel: codex/gpt-5.5\n---\nEvery shot has a gag.\nRun scripts/cut.sh.\n";
const CUT_V1 = "#!/bin/sh\necho cut v1\n";
const CUT_V2 = "#!/bin/sh\necho cut v2\n";
const create = (f, key = "c") =>
  f.run("lead", {
    command: "skills.create",
    key,
    name: "film",
    text: SKILL,
    files: [{ path: "scripts/cut.sh", text: CUT_V1, executable: true }],
  });
const fileOf = (handed, path) => handed.files.find((file) => file.path === path);

NodeTest.test("0491-A: the commands, named skill everywhere", () => {
  NodeAssert.deepEqual([...SKILL_COMMANDS].sort(), [
    "skills.accept",
    "skills.create",
    "skills.decline",
    "skills.import",
    "skills.proposal",
    "skills.propose",
    "skills.revert",
    "skills.runs",
    "skills.update",
  ]);
  NodeAssert.deepEqual([...SKILL_OWNER_COMMANDS].sort(), [
    "skills.accept",
    "skills.create",
    "skills.decline",
    "skills.import",
    "skills.revert",
    "skills.update",
  ]);
  NodeAssert.doesNotMatch(skillWriteBack("film", true), /triangle/i);
});

NodeTest.test("0491-A: reading an empty Board writes nothing, not even the tables", (t) => {
  const f = fixture(t);
  NodeAssert.deepEqual(listSkills(f.store), { skills: [] });
  NodeAssert.equal(skillNamed(f.store, "film"), null);
  NodeAssert.throws(() => f.run("coder", { command: "skills.runs", skill: "film" }), /No skill "film"/);
  NodeAssert.throws(() => f.run("lead", { command: "skills.proposal", proposal: 1 }), /No skill proposal 1/);
  NodeAssert.equal(f.table("turnless_skill_proposals"), false);
  NodeAssert.equal(f.table("turnless_skills"), false);
  NodeAssert.equal(NodeFS.existsSync(f.repo), false);
});

NodeTest.test("0491-A: create makes version 1, the whole folder as one commit in a local repo with no remote", (t) => {
  const f = fixture(t);
  NodeAssert.throws(
    () => f.run("lead", { command: "skills.create", key: "k0", name: "Film!", text: SKILL }),
    /lowercase letters/,
  );
  NodeAssert.throws(
    () => f.run("lead", { command: "skills.create", key: "k0", name: "film", files: [{ path: "a.sh", text: "x" }] }),
    /needs a SKILL.md/,
  );
  const made = create(f);
  NodeAssert.deepEqual(
    { name: made.name, version: made.version, owner: made.owner, reason: made.reason },
    { name: "film", version: 1, owner: "native-lead", reason: "First version" },
  );
  NodeAssert.match(made.commit, /^[0-9a-f]{40}$/);
  NodeAssert.equal(f.git("rev-parse", "HEAD").trim(), made.commit);
  NodeAssert.equal(f.git("rev-list", "--count", "HEAD").trim(), "1");
  NodeAssert.equal(f.git("log", "-1", "--format=%s").trim(), "First version");
  NodeAssert.equal(f.git("symbolic-ref", "HEAD").trim(), "refs/heads/main");
  NodeAssert.equal(f.git("remote").trim(), "");
  NodeAssert.deepEqual(f.git("ls-tree", "-r", "HEAD").trim().split("\n").map((line) => line.split(/\s+/).slice(0, 1).concat(line.split("\t")[1])), [
    ["100644", "film/SKILL.md"],
    ["100755", "film/scripts/cut.sh"],
  ]);
  NodeAssert.equal(f.git("status", "--porcelain").trim(), "");
  // A retry with the same key answers the same and writes nothing; other input is refused.
  NodeAssert.deepEqual(create(f), made);
  NodeAssert.equal(f.git("rev-list", "--count", "HEAD").trim(), "1");
  NodeAssert.throws(
    () => f.run("lead", { command: "skills.create", key: "c", name: "film", text: "Other." }),
    /key conflicts/,
  );
  NodeAssert.throws(() => create(f, "c2"), /already exists/);
  NodeAssert.deepEqual(
    listSkills(f.store).skills.map(({ name, version, owner, openProposals }) => ({ name, version, owner, openProposals })),
    [{ name: "film", version: 1, owner: "native-lead", openProposals: 0 }],
  );
});

NodeTest.test("0491-A: a script changes only with a new version; every version stays readable; go back makes a new one", (t) => {
  const f = fixture(t);
  const v1 = create(f);
  NodeAssert.throws(
    () =>
      f.run("lead", {
        command: "skills.update",
        key: "u0",
        skill: "film",
        files: [{ path: "scripts/cut.sh", text: CUT_V2, executable: true }],
      }),
    /reason/,
  );
  NodeAssert.throws(
    () =>
      f.run("coder", {
        command: "skills.update",
        key: "u0",
        skill: "film",
        files: [{ path: "scripts/cut.sh", text: CUT_V2, executable: true }],
        reason: "Mine.",
      }),
    /Only the owner of skill film/,
  );
  // Editing the repo's files by hand changes nothing a run is handed.
  NodeFS.writeFileSync(NodePath.join(f.repo, "film", "scripts", "cut.sh"), "#!/bin/sh\necho edited\n");
  NodeAssert.equal(fileOf(skillForRun(f.store, { skill: "film" }, f.repo), "scripts/cut.sh").bytes.toString(), CUT_V1);
  NodeFS.writeFileSync(NodePath.join(f.repo, "film", "scripts", "cut.sh"), CUT_V1);

  const v2 = f.run("lead", {
    command: "skills.update",
    key: "u1",
    skill: "film",
    files: [{ path: "scripts/cut.sh", text: CUT_V2, executable: true }],
    reason: "A faster cut.",
  });
  NodeAssert.equal(v2.version, 2);
  NodeAssert.equal(f.git("log", "-1", "--format=%s").trim(), "A faster cut.");
  // A roster administrator may change it too; removing a file is a change.
  const v3 = f.run("admin", {
    command: "skills.update",
    key: "u2",
    skill: "film",
    text: SKILL.replace("Run scripts/cut.sh.", "Cut by hand."),
    remove: ["scripts/cut.sh"],
    reason: "The script broke on long films.",
  });
  NodeAssert.equal(v3.version, 3);

  // Each version is the whole folder at its commit.
  const at = (version) => skillForRun(f.store, { skill: "film", version }, f.repo);
  NodeAssert.equal(fileOf(at(1), "scripts/cut.sh").bytes.toString(), CUT_V1);
  NodeAssert.equal(fileOf(at(1), "scripts/cut.sh").executable, true);
  NodeAssert.equal(fileOf(at(2), "scripts/cut.sh").bytes.toString(), CUT_V2);
  NodeAssert.equal(fileOf(at(3), "scripts/cut.sh"), undefined);
  NodeAssert.equal(at(1).commit, v1.commit);
  const old = readSkill(f.store, { skill: "film", version: 1, path: "scripts/cut.sh" }, f.repo);
  NodeAssert.deepEqual({ version: old.version, current: old.current, content: old.content }, { version: 1, current: 3, content: CUT_V1 });
  NodeAssert.deepEqual(
    old.history.map(({ version, kind, reason }) => ({ version, kind, reason })),
    [
      { version: 3, kind: "update", reason: "The script broke on long films." },
      { version: 2, kind: "update", reason: "A faster cut." },
      { version: 1, kind: "create", reason: "First version" },
    ],
  );
  NodeAssert.throws(() => at(9), /no version 9/);

  // Go back: v1's folder as a new version; history is never rewritten.
  NodeAssert.throws(
    () => f.run("coder", { command: "skills.revert", key: "r", skill: "film", version: 1, reason: "Back." }),
    /Only the owner/,
  );
  const v4 = f.run("lead", { command: "skills.revert", key: "r1", skill: "film", version: 1, reason: "Back to the script." });
  NodeAssert.equal(v4.version, 4);
  NodeAssert.equal(v4.sha256, v1.sha256);
  NodeAssert.notEqual(v4.commit, v1.commit);
  NodeAssert.equal(fileOf(at(4), "scripts/cut.sh").bytes.toString(), CUT_V1);
  NodeAssert.equal(f.git("rev-list", "--count", "HEAD").trim(), "4");
  for (const version of [v1, v2, v3]) f.git("merge-base", "--is-ancestor", version.commit, v4.commit);
  NodeAssert.throws(
    () => f.run("lead", { command: "skills.revert", key: "r2", skill: "film", version: 1, reason: "Again." }),
    /already matches v1/,
  );
  // A version whose recorded hash no longer matches its commit is refused.
  f.store.db.prepare("UPDATE turnless_skill_versions SET sha256='0' WHERE skill='film' AND version=2").run();
  NodeAssert.throws(() => at(2), /no longer matches its record/);
});

NodeTest.test("0491-A: import takes a folder of skill folders as version 1 each, linking same-named library copies", (t) => {
  const f = fixture(t);
  const skills = NodePath.join(f.dir, "agents-skills");
  for (const name of ["acme-check-shop", "acme-mistakes", "acme-work"]) {
    NodeFS.mkdirSync(NodePath.join(skills, name, "scripts"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(skills, name, "SKILL.md"), `---\nname: ${name}\n---\nDo ${name}.\n`);
    NodeFS.writeFileSync(NodePath.join(skills, name, "scripts", "run.sh"), `#!/bin/sh\necho ${name}\n`, { mode: 0o755 });
  }
  NodeFS.mkdirSync(NodePath.join(skills, "not-a-skill"));
  NodeAssert.throws(
    () => f.run("lead", { command: "skills.import", key: "i0", path: "agents-skills" }),
    /absolute path/,
  );
  const imported = f.run("lead", {
    command: "skills.import",
    key: "i1",
    path: skills,
    copyIds: { "acme-work": "copy-acme-work" },
  });
  NodeAssert.deepEqual(
    imported.imported.map(({ name, version, copyId }) => ({ name, version, copyId })),
    [
      { name: "acme-check-shop", version: 1, copyId: undefined },
      { name: "acme-mistakes", version: 1, copyId: undefined },
      { name: "acme-work", version: 1, copyId: "copy-acme-work" },
    ],
  );
  NodeAssert.deepEqual(imported.skipped, []);
  // A run handed one gets its scripts, executable, exactly as on disk.
  const work = skillForRun(f.store, { skill: "acme-work" }, f.repo);
  NodeAssert.deepEqual(
    work.files.map(({ path, executable }) => ({ path, executable })),
    [
      { path: "SKILL.md", executable: false },
      { path: "scripts/run.sh", executable: true },
    ],
  );
  // The library copy's id finds it too, so roles that hold the copy keep it.
  NodeAssert.equal(skillNamed(f.store, "copy-acme-work")?.name, "acme-work");
  // Again: the ones already there are skipped, a new one comes in.
  NodeFS.mkdirSync(NodePath.join(skills, "acme-check-access"));
  NodeFS.writeFileSync(NodePath.join(skills, "acme-check-access", "SKILL.md"), "Check ActAs.\n");
  const again = f.run("lead", { command: "skills.import", key: "i2", path: skills });
  NodeAssert.deepEqual(again.imported.map(({ name }) => name), ["acme-check-access"]);
  NodeAssert.deepEqual(
    again.skipped.map(({ name }) => name),
    ["acme-check-shop", "acme-mistakes", "acme-work"],
  );
  // A link inside a skill folder is refused.
  const linked = NodePath.join(f.dir, "linked");
  NodeFS.mkdirSync(linked);
  NodeFS.writeFileSync(NodePath.join(linked, "SKILL.md"), "Linked.\n");
  NodeFS.symlinkSync("/etc/hosts", NodePath.join(linked, "hosts"));
  NodeAssert.throws(() => f.run("lead", { command: "skills.import", key: "i3", path: linked }), /is a link/);
});

NodeTest.test("0491-A: an agent proposes a change to the skill it ran; the owner accepts it into a new version or declines", (t) => {
  const f = fixture(t);
  create(f);
  recordAgentRun(f.store, {
    runId: "agent-run-1",
    projectId: "p",
    owner: "native-coder",
    skillId: "film",
    skillName: "film",
    startedAt: "2026-11-19T00:00:00.000Z",
    deadlineAt: "2026-11-19T01:00:00.000Z",
    skillVersion: 1,
  });
  NodeAssert.throws(
    () => f.run("coder", { command: "skills.propose", key: "p0", skill: "film", reason: "Nothing." }),
    /needs a change/,
  );
  // The run proposing is tagged with itself.
  const p1 = f.run(
    "coder",
    {
      command: "skills.propose",
      key: "p1",
      skill: "film",
      reason: "The cut needs a fixed seed.",
      files: [{ path: "scripts/cut.sh", text: "#!/bin/sh\necho cut --seed 42\n", executable: true }],
    },
    { agentRunId: "agent-run-1" },
  );
  NodeAssert.deepEqual(
    { state: p1.state, baseVersion: p1.baseVersion, run: p1.run },
    { state: "open", baseVersion: 1, run: "agent-run-1" },
  );
  NodeAssert.deepEqual(f.wakes().map(({ recipient }) => recipient), ["lead"]);
  NodeAssert.equal(JSON.parse(f.wakes()[0].metadata).skill, "film");
  NodeAssert.equal(listSkills(f.store).skills[0].openProposals, 1);
  // A character may name its own run, never another seat's.
  NodeAssert.throws(
    () =>
      f.run("admin", {
        command: "skills.propose",
        key: "w2",
        skill: "film",
        reason: "From a run.",
        text: "x",
        run: "agent-run-1",
      }),
    /No agent run "agent-run-1" of yours/,
  );
  const p2 = f.run("coder", {
    command: "skills.propose",
    key: "p2",
    skill: "film",
    reason: "Drop the gag rule.",
    text: "Anything goes.",
    run: "agent-run-1",
  });
  NodeAssert.equal(p2.run, "agent-run-1");

  NodeAssert.throws(
    () => f.run("coder", { command: "skills.accept", key: "a", proposal: p1.proposal }),
    /Only the owner of skill film/,
  );
  const accepted = f.run("lead", { command: "skills.accept", key: "a1", proposal: p1.proposal });
  NodeAssert.deepEqual(
    { state: accepted.state, version: accepted.version, current: accepted.current.version },
    { state: "accepted", version: 2, current: 2 },
  );
  NodeAssert.equal(f.git("log", "-1", "--format=%s").trim(), "The cut needs a fixed seed.");
  const v2 = skillForRun(f.store, { skill: "film" }, f.repo);
  NodeAssert.equal(fileOf(v2, "scripts/cut.sh").bytes.toString(), "#!/bin/sh\necho cut --seed 42\n");
  NodeAssert.equal(fileOf(v2, "SKILL.md").bytes.toString(), SKILL);
  NodeAssert.throws(() => f.run("lead", { command: "skills.accept", key: "a2", proposal: p1.proposal }), /already accepted/);
  NodeAssert.throws(() => f.run("lead", { command: "skills.decline", key: "d0", proposal: p2.proposal }), /reason/);
  const declined = f.run("lead", {
    command: "skills.decline",
    key: "d1",
    proposal: p2.proposal,
    reason: "The gag rule is the point.",
  });
  NodeAssert.deepEqual(
    { state: declined.state, decidedReason: declined.decidedReason, version: declined.current.version },
    { state: "declined", decidedReason: "The gag rule is the point.", version: 2 },
  );
  NodeAssert.equal(listSkills(f.store).skills[0].openProposals, 0);
});

NodeTest.test("155: one added line fits the owner decision payload budget", (t) => {
  const f = fixture(t);
  const original = SKILL + Array.from({ length: 400 }, (_, i) => `Review fictional frame ${i} before export.\n`).join("");
  NodeAssert.ok(original.length >= 10_000);
  f.run("lead", { command: "skills.create", key: "c", name: "film", text: original });
  const prior = f.run("coder", {
    command: "skills.propose", key: "old", skill: "film", reason: "Mark the previous review.",
    text: original + "Record the first review.\n",
  });
  f.run("lead", { command: "skills.accept", key: "old-accept", proposal: prior.proposal });

  const current = original + "Record the first review.\n";
  const added = "Record the final review.";
  const proposed = f.run("coder", {
    command: "skills.propose", key: "new", skill: "film", reason: "Mark the final review.",
    text: current + added + "\n",
  });
  const { title, body } = f.store.get(f.wakes().at(-1).id);
  let review;
  try {
    review = f.run("lead", { command: "skills.proposal", proposal: proposed.proposal });
  } catch (error) {
    // On base, the shortest available read with the proposed text includes the history.
    if (error.message !== "Unsupported skills command") throw error;
    review = readSkill(f.store, { skill: "film", version: 2 }, f.repo);
  }
  const accepted = f.run("lead", { command: "skills.accept", key: "new-accept", proposal: proposed.proposal });
  const counts = [JSON.stringify({ title, body }), JSON.stringify(review), JSON.stringify(accepted)]
    .map((payload) => payload.length);
  const overhead = counts.reduce((sum, length) => sum + length, 0) - added.length;
  t.diagnostic(`155: wake=${counts[0]} read=${counts[1]} accept=${counts[2]} overhead=${overhead}`);
  NodeAssert.ok(overhead < 3_000, `Decision payload overhead: ${overhead} characters`);
  NodeAssert.ok(body.includes(`skills.proposal {proposal: ${proposed.proposal}}`));
  NodeAssert.ok(JSON.stringify(review).includes(`+${added}`));
  NodeAssert.equal(accepted.version, 3);
  NodeAssert.equal(f.git("log", "-1", "--format=%s").trim(), "Mark the final review.");
});

NodeTest.test("155: the owner can request the full proposed text after a decision", (t) => {
  const f = fixture(t);
  create(f);
  const text = SKILL + "Check the final cut.\n";
  const { proposal } = f.run("coder", {
    command: "skills.propose", key: "p", skill: "film", reason: "Review the cut.",
    text,
    files: [{ path: "references/review.md", text: "Use the checklist.\n" }],
    remove: ["scripts/cut.sh"],
  });
  f.run("lead", {
    command: "skills.update", key: "u", skill: "film", reason: "Update the current instructions.",
    text: SKILL + "Keep the sound on.\n",
  });

  const preview = f.run("lead", { command: "skills.proposal", proposal });
  NodeAssert.equal(preview.baseVersion, 1);
  NodeAssert.equal(preview.comparedVersion, 2);
  NodeAssert.match(preview.changes.files[0].patch, /\+Use the checklist\./);
  NodeAssert.match(preview.changes.files[1].patch, /-Keep the sound on\.\n\+Check the final cut\./);
  NodeAssert.deepEqual(preview.changes.remove, ["scripts/cut.sh"]);

  const input = { command: "skills.decline", key: "d", proposal, reason: "Keep the script." };
  const declined = f.run("lead", input);
  NodeAssert.equal(declined.changes, undefined);
  // Simulate an old receipt containing the replacement text, then retry it.
  f.store.db.prepare("UPDATE turnless_skill_keys SET result=? WHERE actor=? AND key=?")
    .run(JSON.stringify({ ...declined, changes: { files: [{ path: "SKILL.md", text }] } }), "lead", input.key);
  NodeAssert.deepEqual(f.run("lead", input), declined);

  const version = readSkill(f.store, { skill: "film", version: 2 }, f.repo);
  NodeAssert.equal(version.proposals[0].proposal, proposal);
  NodeAssert.equal(version.proposals[0].changes, undefined);
  const full = f.run("lead", { command: "skills.proposal", proposal, full: true });
  NodeAssert.equal(full.state, "declined");
  NodeAssert.deepEqual(full.changes, {
    files: [
      { path: "references/review.md", text: "Use the checklist.\n" },
      { path: "SKILL.md", text },
    ],
    remove: ["scripts/cut.sh"],
  });
});

NodeTest.test("0491-A: the owner lists a skill's runs with version, tokens and guesses", (t) => {
  const f = fixture(t);
  const v1 = create(f);
  const start = (runId, extra) =>
    recordAgentRun(f.store, {
      runId,
      projectId: "p",
      owner: "native-coder",
      skillId: "film",
      skillName: "film",
      startedAt: `2026-11-19T00:00:0${runId.at(-1)}.000Z`,
      deadlineAt: "2026-11-19T01:00:00.000Z",
      ...extra,
    });
  start("agent-run-1", { skillVersion: 1, skillCommit: v1.commit, model: "codex/gpt-5.5", issue: null, handed: "Skill: film" });
  start("agent-run-2", { skillVersion: 1, skillCommit: v1.commit, model: "claudeAgent/claude-opus" });
  // A library copy run of the same name has no version and isn't listed.
  start("agent-run-3", {});
  recordAgentRunTokens(f.store, "agent-run-2", 900, "Tokens of its largest turn: its driver reported no running total.");
  recordAgentRunTokens(f.store, "agent-run-1", 40_000, "Total processed tokens, as its driver reported them.");
  // Tokens only ever go up.
  recordAgentRunTokens(f.store, "agent-run-1", 10, "Total processed tokens, as its driver reported them.");
  endAgentRun(f.store, {
    runId: "agent-run-1",
    finished: true,
    text: "Cut.\nGuessed: the font\nGuessed: nothing\nMade: out/clip.mp4\n\n(52000 tokens)",
    result: "Cut.\nGuessed: the font\nGuessed: nothing\nMade: out/clip.mp4",
    tokens: 52_000,
    tokensNote: "Total processed tokens, as its driver reported them.",
    made: ["/runs/agent-run-1/out/clip.mp4"],
  });
  const listed = f.run("lead", { command: "skills.runs", skill: "film" });
  NodeAssert.equal(listed.current, 1);
  NodeAssert.deepEqual(
    listed.runs.map(({ run, version, state, tokens, guesses, made }) => ({ run, version, state, tokens, guesses, made })),
    [
      { run: "agent-run-2", version: 1, state: "running", tokens: 900, guesses: [], made: [] },
      {
        run: "agent-run-1",
        version: 1,
        state: "finished",
        tokens: 52_000,
        guesses: ["the font"],
        made: ["out/clip.mp4", "/runs/agent-run-1/out/clip.mp4"],
      },
    ],
  );
  NodeAssert.equal(listed.runs[1].tokensNote, "Total processed tokens, as its driver reported them.");
  // Listing writes nothing.
  NodeAssert.equal(f.table("turnless_skill_keys"), true);
  NodeAssert.equal(f.store.db.prepare("SELECT count(*) AS n FROM turnless_skill_keys").get().n, 1);
});

NodeTest.test("0494-63: skills.runs lists a run's tokens in three parts; a part its driver didn't report is null, never 0", (t) => {
  const f = fixture(t);
  const v1 = create(f);
  const start = (runId) =>
    recordAgentRun(f.store, {
      runId,
      projectId: "p",
      owner: "native-coder",
      skillId: "film",
      skillName: "film",
      startedAt: `2026-11-19T00:00:0${runId.at(-1)}.000Z`,
      deadlineAt: "2026-11-19T01:00:00.000Z",
      skillVersion: 1,
      skillCommit: v1.commit,
    });
  for (const id of ["agent-run-1", "agent-run-2", "agent-run-3"]) start(id);
  const note = "Total processed tokens, as its driver reported them.";
  // Claude: still running; its split is kept as it comes.
  recordAgentRunTokens(f.store, "agent-run-1", 52_000, note, {
    freshInput: 1_400,
    cacheCreation: 400,
    cachedInput: 48_000,
    output: 2_600,
  });
  // Codex: ended; it reports no cache creation.
  endAgentRun(f.store, {
    runId: "agent-run-2",
    finished: true,
    text: "Cut.",
    result: "Cut.",
    tokens: 9_000,
    tokensNote: note,
    tokenParts: { freshInput: 1_000, cacheCreation: null, cachedInput: 7_000, output: 1_000 },
  });
  // A driver with no split at all.
  recordAgentRunTokens(f.store, "agent-run-3", 900, "Tokens of its largest turn: its driver reported no running total.");
  const runs = Object.fromEntries(f.run("lead", { command: "skills.runs", skill: "film" }).runs.map((r) => [r.run, r]));
  NodeAssert.equal(runs["agent-run-1"].tokens, 52_000);
  NodeAssert.deepEqual(runs["agent-run-1"].tokenParts, {
    freshInput: 1_400,
    cacheCreation: 400,
    cachedInput: 48_000,
    output: 2_600,
  });
  NodeAssert.equal(runs["agent-run-2"].tokens, 9_000);
  NodeAssert.deepEqual(runs["agent-run-2"].tokenParts, {
    freshInput: 1_000,
    cacheCreation: null,
    cachedInput: 7_000,
    output: 1_000,
  });
  NodeAssert.match(runs["agent-run-2"].tokenPartsNote, /Not reported by its driver: cache creation\./);
  NodeAssert.equal(runs["agent-run-3"].tokens, 900);
  NodeAssert.equal(runs["agent-run-3"].tokenParts, null);
  NodeAssert.match(runs["agent-run-3"].tokenPartsNote, /no split/);
  // An earlier, smaller sample never replaces a later split.
  recordAgentRunTokens(f.store, "agent-run-1", 100, note, { freshInput: 1, cacheCreation: null, cachedInput: 1, output: 1 });
  const again = f.run("lead", { command: "skills.runs", skill: "film" }).runs.find((r) => r.run === "agent-run-1");
  NodeAssert.equal(again.tokens, 52_000);
  NodeAssert.equal(again.tokenParts.freshInput, 1_400);
});

NodeTest.test("0491-A: the repo path: company/skills by default, or company/skills.json's repo", (t) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-skill-path-"));
  t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  NodeAssert.equal(skillRepoPath(dir), NodePath.join(dir, "company", "skills"));
  NodeFS.mkdirSync(NodePath.join(dir, "company"));
  const config = NodePath.join(dir, "company", "skills.json");
  NodeFS.writeFileSync(config, JSON.stringify({ repo: "/srv/skills" }), { mode: 0o600 });
  NodeAssert.equal(skillRepoPath(dir), "/srv/skills");
  NodeFS.writeFileSync(config, JSON.stringify({ repo: "relative/skills" }));
  NodeAssert.throws(() => skillRepoPath(dir), /must read \{"repo": "\/absolute\/path"\}/);
});

NodeTest.test("239 F12: a non-private skills configuration is refused", (t) => {
  const f = fixture(t);
  const company = NodePath.join(f.dir, "company");
  NodeFS.mkdirSync(company);
  const config = NodePath.join(company, "skills.json");
  NodeFS.writeFileSync(config, JSON.stringify({ repo: f.repo }));
  NodeFS.chmodSync(config, 0o644);
  NodeAssert.throws(() => skillRepoPath(f.dir), /private regular file/);
  NodeFS.chmodSync(config, 0o600);
  NodeAssert.equal(skillRepoPath(f.dir), f.repo);
  const moved = NodePath.join(f.dir, "moved.json");
  NodeFS.renameSync(config, moved);
  NodeFS.symlinkSync(moved, config);
  NodeAssert.throws(() => skillRepoPath(f.dir), /private regular file/);
});

NodeTest.test("239 F18: saving and removing files leaves drafts and unrelated edits alone", (t) => {
  const f = fixture(t);
  create(f);
  const folder = NodePath.join(f.repo, "film");
  const draft = NodePath.join(folder, "scripts", "draft.md");
  const cut = NodePath.join(folder, "scripts", "cut.sh");
  NodeFS.writeFileSync(draft, "A draft.");
  NodeFS.writeFileSync(cut, "Local script edit.");
  const update = (key, changes) =>
    f.run("lead", { command: "skills.update", key, skill: "film", reason: "Revise the skill.", ...changes });
  update("u1", { text: SKILL + "Check each cut.\n" });
  NodeAssert.ok(NodeFS.existsSync(draft), "The draft survives the skill save");
  NodeAssert.equal(NodeFS.readFileSync(draft, "utf8"), "A draft.");
  NodeAssert.equal(NodeFS.readFileSync(cut, "utf8"), "Local script edit.");
  NodeAssert.equal(fileOf(skillForRun(f.store, { skill: "film" }, f.repo), "scripts/cut.sh").bytes.toString(), CUT_V1);

  NodeFS.writeFileSync(cut, CUT_V1);
  update("u2", { remove: ["scripts/cut.sh"] });
  NodeAssert.equal(NodeFS.existsSync(cut), false);
  // A working file at an old tracked path must stay out of later versions.
  NodeFS.writeFileSync(cut, "A new draft at the removed path.");
  update("u3", { text: SKILL + "Check the final cut.\n" });
  NodeAssert.equal(NodeFS.readFileSync(cut, "utf8"), "A new draft at the removed path.");
  NodeAssert.equal(NodeFS.readFileSync(draft, "utf8"), "A draft.");
  NodeAssert.equal(fileOf(skillForRun(f.store, { skill: "film" }, f.repo), "scripts/cut.sh"), undefined);
  NodeAssert.deepEqual(f.git("ls-tree", "-r", "--name-only", "HEAD").trim().split("\n"), ["film/SKILL.md"]);
});

NodeTest.test("239 F19: a refused owner leaves the Board, Git and skill files at the previous version", (t) => {
  const f = fixture(t);
  const before = create(f);
  NodeAssert.throws(
    () => f.run("lead", {
      command: "skills.update",
      key: "u",
      skill: "film",
      owner: "missing",
      text: "A refused edit.",
      reason: "Change the instructions.",
    }),
    /unknown member/i,
  );
  NodeAssert.deepEqual(listSkills(f.store).skills, [before]);
  NodeAssert.equal(f.git("rev-list", "--count", "HEAD").trim(), "1", "Refused updates do not advance HEAD");
  NodeAssert.equal(f.git("rev-parse", "HEAD").trim(), before.commit);
  NodeAssert.equal(NodeFS.readFileSync(NodePath.join(f.repo, "film", "SKILL.md"), "utf8"), SKILL);
  NodeAssert.equal(f.git("status", "--porcelain").trim(), "");
});

NodeTest.test("239 replay: a path import receipt survives a moved source", (t) => {
  const f = fixture(t);
  const source = NodePath.join(f.dir, "film.md");
  NodeFS.writeFileSync(source, SKILL);
  const input = { command: "skills.import", key: "i", path: source };
  const imported = f.run("lead", input);
  NodeFS.renameSync(source, NodePath.join(f.dir, "moved.md"));
  NodeAssert.doesNotThrow(() => f.run("lead", input), "Replay looks up its receipt before reading the source");
  NodeAssert.deepEqual(f.run("lead", input), imported);
  NodeAssert.throws(() => f.run("lead", { ...input, name: "other" }), /key conflicts/);
  NodeAssert.throws(() => f.run("lead", { ...input, key: "new" }), /Nothing at/);
  NodeAssert.equal(f.git("rev-list", "--count", "HEAD").trim(), "1");
});

NodeTest.test("239 F19: a Git ref refusal restores the skill files and index", (t) => {
  const f = fixture(t);
  const before = create(f);
  const draft = NodePath.join(f.repo, "film", "draft.md");
  NodeFS.writeFileSync(draft, "A draft.");
  f.git("add", "--", "film/draft.md");
  const status = f.git("status", "--porcelain");
  const lock = NodePath.join(f.repo, ".git", "refs", "heads", "main.lock");
  NodeFS.writeFileSync(lock, "");
  const update = {
    command: "skills.update",
    key: "u",
    skill: "film",
    text: SKILL + "Check each cut.\n",
    remove: ["scripts/cut.sh"],
    reason: "Change the instructions.",
  };
  NodeAssert.throws(() => f.run("lead", update), /cannot lock ref/i);
  NodeAssert.deepEqual(listSkills(f.store).skills, [before]);
  NodeAssert.equal(f.git("rev-parse", "HEAD").trim(), before.commit);
  NodeAssert.equal(f.git("status", "--porcelain"), status);
  NodeAssert.equal(NodeFS.readFileSync(draft, "utf8"), "A draft.");
  NodeAssert.equal(NodeFS.readFileSync(NodePath.join(f.repo, "film", "SKILL.md"), "utf8"), SKILL);
  NodeAssert.equal(NodeFS.readFileSync(NodePath.join(f.repo, "film", "scripts", "cut.sh"), "utf8"), CUT_V1);
  NodeFS.unlinkSync(lock);
  NodeAssert.equal(f.run("lead", update).version, 2);
  NodeAssert.equal(f.git("status", "--porcelain"), status);
});

NodeTest.test("239 F19: a refusal in a batch import leaves every skill uncommitted", (t) => {
  const f = fixture(t);
  const before = create(f);
  const source = NodePath.join(f.dir, "source");
  for (const name of ["alpha", "beta"]) {
    NodeFS.mkdirSync(NodePath.join(source, name), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(source, name, "SKILL.md"), "Synthetic instructions.");
  }
  f.store.db.exec(`
    CREATE TRIGGER refuse_beta BEFORE INSERT ON turnless_skill_versions
    WHEN NEW.skill = 'beta' BEGIN SELECT RAISE(ABORT, 'fixture refusal'); END;
  `);
  NodeAssert.throws(
    () => f.run("lead", { command: "skills.import", key: "batch", path: source }),
    /fixture refusal/,
  );
  NodeAssert.deepEqual(listSkills(f.store).skills, [before]);
  NodeAssert.equal(f.git("rev-list", "--count", "HEAD").trim(), "1", "A refused batch does not advance HEAD");
  NodeAssert.equal(NodeFS.existsSync(NodePath.join(f.repo, "alpha")), false);
  NodeAssert.equal(NodeFS.existsSync(NodePath.join(f.repo, "beta")), false);
});

NodeTest.test("239 replay: a legacy receipt for a fully imported source still works after the source moves", (t) => {
  const f = fixture(t);
  const source = NodePath.join(f.dir, "film.md");
  NodeFS.writeFileSync(source, SKILL);
  const input = { command: "skills.import", key: "legacy", path: source };
  const result = f.run("lead", input);
  const digest = NodeCrypto.createHash("sha256").update(JSON.stringify([input.command, {
    path: source,
    digest: result.imported.map(({ name, sha256 }) => [name, sha256]),
    reason: null,
    owner: null,
  }])).digest("hex");
  f.store.db.prepare("UPDATE turnless_skill_keys SET digest=? WHERE actor=? AND key=?")
    .run(digest, "lead", input.key);
  NodeFS.renameSync(source, NodePath.join(f.dir, "moved.md"));

  const reopen = new BoardStore({ path: NodePath.join(f.dir, "board.sqlite") });
  try {
    const replay = (request) => executeSkillCommand(reopen, f.as("lead"), request, f.repo);
    NodeAssert.doesNotThrow(() => replay(input), "A legacy receipt records the imported hashes");
    NodeAssert.deepEqual(replay(input), result);
    NodeAssert.throws(() => replay({ ...input, reason: "Different reason." }), /key conflicts/);
    NodeAssert.equal(reopen.db.prepare("SELECT digest FROM turnless_skill_keys WHERE actor=? AND key=?")
      .get("lead", input.key).digest, digest);
  } finally {
    reopen.close();
  }
});

NodeTest.test("239 review: Git presentation settings do not change where saves write", (t) => {
  const f = fixture(t);
  const home = process.env.HOME;
  const xdg = process.env.XDG_CONFIG_HOME;
  process.env.HOME = f.dir;
  process.env.XDG_CONFIG_HOME = f.dir;
  t.after(() => {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdg;
  });
  NodeFS.writeFileSync(NodePath.join(f.dir, ".gitconfig"), "[diff]\nnoprefix = true\ncontext = 0\n[color]\nui = always\n[core]\nautocrlf = true\n");
  create(f);
  NodeAssert.equal(NodeFS.existsSync(NodePath.join(f.repo, "SKILL.md")), false);
  NodeAssert.equal(NodeFS.readFileSync(NodePath.join(f.repo, "film", "SKILL.md"), "utf8"), SKILL);
  const text = SKILL + "Check each cut.\n";
  f.run("lead", { command: "skills.update", key: "u", skill: "film", text, reason: "Add a check." });
  NodeAssert.equal(NodeFS.readFileSync(NodePath.join(f.repo, "film", "SKILL.md"), "utf8"), text);
});

NodeTest.test("239 review: a save can adopt content already on disk and clear a stale index entry", (t) => {
  const f = fixture(t);
  create(f);
  const text = SKILL + "Check each cut.\n";
  NodeFS.writeFileSync(NodePath.join(f.repo, "film", "SKILL.md"), text);
  NodeFS.writeFileSync(NodePath.join(f.repo, "film", "draft.md"), "Adopt this draft.");
  f.git("rm", "--cached", "--", "film/scripts/cut.sh");
  const result = f.run("lead", {
    command: "skills.update", key: "u", skill: "film", text,
    files: [{ path: "draft.md", text: "Adopt this draft." }],
    remove: ["scripts/cut.sh"], reason: "Use the approved working files.",
  });
  NodeAssert.equal(result.version, 2);
  NodeAssert.equal(NodeFS.existsSync(NodePath.join(f.repo, "film", "scripts", "cut.sh")), false);
  NodeAssert.equal(f.git("status", "--porcelain"), "");
});

NodeTest.test("239 review: a Board version can be saved again after Git was left ahead", (t) => {
  const f = fixture(t);
  const before = create(f);
  const main = NodePath.join(f.repo, "film", "SKILL.md");
  NodeFS.writeFileSync(main, "A prior save never reached the Board.");
  NodeFS.writeFileSync(NodePath.join(f.repo, "film", "extra.md"), "A file to keep.");
  f.git("add", "--", "film");
  f.git("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "-qm", "Synthetic orphan version");
  const next = f.run("lead", {
    command: "skills.update", key: "u", skill: "film", text: "A later edit.",
    reason: "Update from the Board version.",
  });
  NodeAssert.equal(next.version, before.version + 1);
  NodeAssert.equal(NodeFS.readFileSync(main, "utf8"), "A later edit.");
  NodeAssert.equal(NodeFS.readFileSync(NodePath.join(f.repo, "film", "extra.md"), "utf8"), "A file to keep.");
  NodeAssert.equal(fileOf(skillForRun(f.store, { skill: "film" }, f.repo), "extra.md"), undefined);
});

NodeTest.test("239 review: a version can replace a binary file within the folder limit", (t) => {
  const f = fixture(t);
  const base64 = () => NodeCrypto.randomBytes(28 * 1024 * 1024).toString("base64");
  f.run("lead", {
    command: "skills.create", key: "c", name: "film", text: SKILL,
    files: [{ path: "sample.bin", base64: base64() }],
  });
  const next = f.run("lead", {
    command: "skills.update", key: "u", skill: "film", reason: "Replace the sample.",
    files: [{ path: "sample.bin", base64: base64() }],
  });
  NodeAssert.equal(next.version, 2);
  NodeAssert.equal(NodeFS.statSync(NodePath.join(f.repo, "film", "sample.bin")).size, 28 * 1024 * 1024);
});

NodeTest.test("239 review: an import can adopt a folder already in the skills repo", (t) => {
  const f = fixture(t);
  create(f);
  const first = NodePath.join(f.repo, "sound");
  NodeFS.mkdirSync(first);
  NodeFS.writeFileSync(NodePath.join(first, "SKILL.md"), "Check the sound.");
  const result = f.run("lead", { command: "skills.import", key: "in-place", path: first });
  NodeAssert.equal(result.imported[0].name, "sound");
  NodeAssert.equal(f.git("status", "--porcelain"), "");
});

NodeTest.test("239 review: a batch import can exceed a single binary patch buffer", (t) => {
  const f = fixture(t);
  const source = NodePath.join(f.dir, "source");
  const bytes = NodeCrypto.randomBytes(20 * 1024 * 1024);
  for (const name of ["alpha", "beta", "gamma"]) {
    const folder = NodePath.join(source, name);
    NodeFS.mkdirSync(folder, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(folder, "SKILL.md"), "Check the sample.");
    NodeFS.writeFileSync(NodePath.join(folder, "sample.bin"), bytes);
  }
  const result = f.run("lead", { command: "skills.import", key: "large-batch", path: source });
  NodeAssert.deepEqual(result.imported.map(({ name }) => name), ["alpha", "beta", "gamma"]);
  NodeAssert.equal(f.git("status", "--porcelain"), "");
});

NodeTest.test("239 review: a partial worktree failure restores files already written", {
  skip: process.getuid?.() === 0 && "requires an unprivileged user to refuse a directory write",
}, (t) => {
  const f = fixture(t);
  const before = create(f);
  const folder = NodePath.join(f.repo, "film");
  const scripts = NodePath.join(folder, "scripts");
  NodeFS.chmodSync(scripts, 0o555);
  const input = {
    command: "skills.update", key: "u", skill: "film", text: SKILL + "Edit the instructions.",
    files: [{ path: "scripts/cut.sh", text: CUT_V2, executable: true }],
    reason: "Change both files.",
  };
  try {
    NodeAssert.throws(() => f.run("lead", input), /EACCES|permission denied/i);
    NodeAssert.ok(NodeFS.readFileSync(NodePath.join(folder, "SKILL.md"), "utf8") === SKILL,
      "The earlier working-file replacement was undone");
    NodeAssert.equal(NodeFS.readFileSync(NodePath.join(scripts, "cut.sh"), "utf8"), CUT_V1);
    NodeAssert.deepEqual(listSkills(f.store).skills, [before]);
    NodeAssert.equal(f.git("rev-parse", "HEAD").trim(), before.commit);
    NodeAssert.equal(f.git("status", "--porcelain"), "");
  } finally {
    NodeFS.chmodSync(scripts, 0o755);
  }
  NodeAssert.equal(f.run("lead", input).version, 2);
});

function interruptSkillSave(f, timing, changes = {}, operation) {
  const worker = NodeChildProcess.spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import crypto from "node:crypto";
    import * as NodeModule from "node:module";
    import { BoardStore } from "@turnless/board-engine";
    import { executeSkillCommand } from "../modules/coordination/skills.mjs";
    const [path, repo, principal, timing, changes, operation] = process.argv.slice(1);
    const store = new BoardStore({ path });
    const exec = store.db.exec.bind(store.db);
    store.db.exec = (sql) => {
      if (sql !== "COMMIT") return exec(sql);
      if (timing === "after") exec(sql);
      process.exit(73);
    };
    const { method, file, fault, uuid } = JSON.parse(operation || "{}");
    if (uuid) crypto.randomUUID = () => uuid;
    if (fault) {
      const rename = fs.renameSync;
      let rejected = false;
      fs.renameSync = (from, to) => {
        if (!rejected && to === fault) {
          rejected = true;
          throw Error("Fixture interrupted the recovery write.");
        }
        return rename(from, to);
      };
    }
    if (method) {
      const original = fs[method];
      fs[method] = (...args) => {
        const result = original(...args);
        if (args.at(-1) === file) process.exit(74);
        return result;
      };
    }
    NodeModule.syncBuiltinESMExports();
    executeSkillCommand(store, JSON.parse(principal), {
      command: "skills.update", key: "interrupted", skill: "film", text: "An interrupted save.",
      reason: "Change the text.", files: [{ path: "scripts/cut.sh", text: "Interrupted script.", executable: true }],
      ...JSON.parse(changes),
    }, repo);
  `, f.store.path, f.repo, JSON.stringify(f.as("lead")), timing, JSON.stringify(changes), JSON.stringify(operation) ?? ""], {
    cwd: new URL(".", import.meta.url),
    timeout: 15_000,
  });
  NodeAssert.equal(worker.status, operation?.method ? 74 : 73,
    operation?.method ? "The worker reached the selected file operation" : "The worker reached the SQLite COMMIT");
}

NodeTest.test("239 review: the next save rolls back a process exit before SQLite COMMIT", (t) => {
  const f = fixture(t);
  const before = create(f);
  const later = { command: "skills.update", key: "next", skill: "film", text: "A later save.", reason: "Try again." };
  interruptSkillSave(f, "before");
  NodeAssert.notEqual(f.git("rev-parse", "HEAD").trim(), before.commit, "The worker reached Git publication");
  NodeAssert.deepEqual(listSkills(f.store).skills, [before]);
  const saved = f.run("lead", later);
  NodeAssert.equal(saved.version, 2);
  NodeAssert.equal(f.git("rev-parse", "HEAD^").trim(), before.commit, "Interrupted commit was rolled back");
  NodeAssert.equal(f.git("status", "--porcelain"), "");
  NodeAssert.equal(f.git("for-each-ref", "refs/turnless/skill-save"), "");
});

NodeTest.test("239 review: the first refusal survives an undo error", {
  skip: process.getuid?.() === 0 && "requires an unprivileged user to refuse a directory write",
}, (t) => {
  const f = fixture(t);
  const before = create(f);
  const main = NodePath.join(f.repo, "film", "SKILL.md");
  const refused = Error("Fixture refused SQLite COMMIT");
  const exec = f.store.db.exec.bind(f.store.db);
  let refuse = true;
  f.store.db.exec = (sql) => {
    if (sql === "COMMIT" && refuse) {
      refuse = false;
      NodeFS.chmodSync(NodePath.dirname(main), 0o555);
      throw refused;
    }
    return exec(sql);
  };
  NodeAssert.throws(
    () => f.run("lead", { command: "skills.update", key: "u", skill: "film", text: "Refused.", reason: "Check the undo." }),
    (error) => {
      NodeAssert.equal(error, refused);
      NodeAssert.match(error.cause?.message ?? "", /EACCES|permission denied/i);
      return true;
    },
  );
  NodeAssert.deepEqual(listSkills(f.store).skills, [before]);
  NodeFS.chmodSync(NodePath.dirname(main), 0o755);
  NodeAssert.equal(NodeFS.readFileSync(main, "utf8"), "Refused.");
  NodeAssert.equal(f.run("lead", {
    command: "skills.update", key: "u", skill: "film", text: "Accepted.", reason: "Retry the save.",
  }).version, 2);
  NodeAssert.equal(f.git("rev-parse", "HEAD^").trim(), before.commit);
});

NodeTest.test("239 review: file and directory transitions preserve drafts", (t) => {
  const f = fixture(t);
  create(f);
  const folder = NodePath.join(f.repo, "film", "scripts");
  const input = {
    command: "skills.update", key: "u", skill: "film",
    remove: ["scripts/cut.sh"], files: [{ path: "scripts", text: "A single file." }],
    reason: "Use one file.",
  };
  const draft = NodePath.join(folder, "draft.md");
  NodeFS.writeFileSync(draft, "Keep this draft.");
  NodeAssert.throws(() => f.run("lead", input), {
    message: "Skill save would overwrite a working change at film/scripts/draft.md",
  });
  NodeAssert.equal(NodeFS.readFileSync(draft, "utf8"), "Keep this draft.");
  NodeAssert.ok(NodeFS.existsSync(NodePath.join(folder, "cut.sh")), "Refusal leaves the tracked file in place");
  NodeFS.renameSync(draft, NodePath.join(f.dir, "draft.md"));
  NodeAssert.equal(f.run("lead", input).version, 2);
  NodeAssert.equal(NodeFS.readFileSync(folder, "utf8"), "A single file.");
  NodeAssert.equal(f.run("lead", {
    command: "skills.revert", key: "r", skill: "film", version: 1, reason: "Use the directory again.",
  }).version, 3);
  NodeAssert.equal(NodeFS.readFileSync(NodePath.join(folder, "cut.sh"), "utf8"), CUT_V1);
  NodeAssert.equal(f.git("status", "--porcelain"), "");
});

NodeTest.test("239 review: a refused first COMMIT leaves an empty skills repo", (t) => {
  const f = fixture(t);
  const exec = f.store.db.exec.bind(f.store.db);
  let refuse = true;
  f.store.db.exec = (sql) => {
    if (sql === "COMMIT" && refuse) {
      refuse = false;
      throw Error("Fixture refused SQLite COMMIT");
    }
    return exec(sql);
  };
  NodeAssert.throws(() => create(f), /Fixture refused SQLite COMMIT/);
  NodeAssert.deepEqual(listSkills(f.store).skills, []);
  NodeAssert.equal(f.git("for-each-ref"), "");
  NodeAssert.equal(NodeFS.existsSync(NodePath.join(f.repo, "film")), false);
  NodeAssert.equal(create(f).version, 1);
});

for (const timing of ["before", "after"]) {
  for (const activity of ["commit", "second Board", "moved data", "hand edit", "staged edit"]) {
    NodeTest.test(`239 round 3: exit ${timing} COMMIT, then ${activity}`, (t) => {
      const f = fixture(t);
      create(f);
      interruptSkillSave(f, timing);
      const published = f.git("rev-parse", "HEAD").trim();
      const main = NodePath.join(f.repo, "film", "SKILL.md");
      const script = NodePath.join(f.repo, "film", "scripts", "cut.sh");
      let command = (input) => f.run("lead", input);
      let handCommit;
      if (activity === "commit") {
        NodeFS.writeFileSync(main, "An independent edit.");
        f.git("add", "film/SKILL.md");
        f.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "Independent commit");
        handCommit = f.git("rev-parse", "HEAD").trim();
      } else if (activity === "second Board") {
        const other = fixture(t);
        command = (input) => executeSkillCommand(other.store, other.as("lead"), input, f.repo);
      } else if (activity === "moved data") {
        const data = NodePath.join(f.dir, "moved");
        NodeFS.mkdirSync(data);
        f.close();
        const path = NodePath.join(data, "board.sqlite");
        NodeFS.renameSync(f.store.path, path);
        const moved = new BoardStore({ path });
        t.after(() => moved.close());
        command = (input) => executeSkillCommand(moved, f.as("lead"), input, f.repo);
      } else {
        NodeFS.writeFileSync(main, "An independent edit.");
        if (activity === "staged edit") f.git("add", "film/SKILL.md");
      }
      const outcomes = [];
      const save = (label, run) => {
        try {
          const result = run();
          outcomes.push([label, result.version]);
        } catch (error) {
          outcomes.push([label, error.message]);
        }
      };
      save("other skill", () => command({
        command: "skills.create", key: "other", name: "sound", text: "Synthetic sound skill.",
      }));
      if (activity === "second Board") {
        if (process.env.SKILL_TEST_MAIN_BASE !== "1" && outcomes[0][1] === 1) {
          NodeAssert.equal(NodeFS.readFileSync(script, "utf8"), "Interrupted script.",
            "The second Board leaves the first Board's pending files alone");
          NodeAssert.notEqual(f.git("for-each-ref", "refs/turnless/skill-save"), "",
            "The second Board leaves the first Board's pending record alone");
        }
        command = (input) => f.run("lead", input);
      }
      save("same skill", () => command({
        command: "skills.update", key: "same", skill: "film", reason: "Save another file.",
        files: [{ path: "another.md", text: "A new file." }],
      }));
      NodeAssert.deepEqual(outcomes, [["other skill", 1], ["same skill", timing === "after" ? 3 : 2]],
        "Both skills save after the interrupted process and intervening activity");
      if (process.env.SKILL_TEST_MAIN_BASE === "1") return;
      if (["commit", "hand edit", "staged edit"].includes(activity)) {
        NodeAssert.equal(NodeFS.readFileSync(main, "utf8"), "An independent edit.");
      }
      if (activity === "staged edit") {
        NodeAssert.equal(f.git("show", ":film/SKILL.md"), "An independent edit.");
      }
      if (handCommit) f.git("merge-base", "--is-ancestor", handCommit, "HEAD");
      if (timing === "after") f.git("merge-base", "--is-ancestor", published, "HEAD");
      NodeAssert.equal(NodeFS.readFileSync(script, "utf8"), timing === "after" ? "Interrupted script." : CUT_V1);
      NodeAssert.equal(f.git("for-each-ref", "refs/turnless/skill-save"), "");
    });
  }
}

NodeTest.test("239 round 3: a real Git index lock does not refuse a save", (t) => {
  const f = fixture(t);
  create(f);
  const lock = NodePath.join(f.repo, ".git", "index.lock");
  NodeFS.writeFileSync(lock, "Held by another Git command.");
  const saved = f.run("lead", {
    command: "skills.update", key: "u", skill: "film", text: "Saved with the index locked.", reason: "Update.",
  });
  NodeAssert.equal(saved.version, 2);
  NodeAssert.equal(f.git("show", "HEAD:film/SKILL.md"), "Saved with the index locked.");
  NodeAssert.equal(NodeFS.readFileSync(lock, "utf8"), "Held by another Git command.");
});

NodeTest.test("239 round 3: save and revert a case-only rename on a casefold filesystem", {
  skip: !process.env.SKILL_TEST_TMPDIR && "requires a casefold test directory",
}, (t) => {
  const f = fixture(t, process.env.SKILL_TEST_TMPDIR);
  f.run("lead", {
    command: "skills.create", key: "c", name: "film", text: SKILL,
    files: [{ path: "Notes.md", text: "Original notes." }],
  });
  const folder = NodePath.join(f.repo, "film");
  NodeAssert.equal(NodeFS.readFileSync(NodePath.join(folder, "notes.md"), "utf8"), "Original notes.",
    "The fixture is on a casefold filesystem");
  const renamed = f.run("lead", {
    command: "skills.update", key: "u", skill: "film", reason: "Rename the notes.",
    remove: ["Notes.md"], files: [{ path: "notes.md", text: "Updated notes." }],
  });
  NodeAssert.equal(renamed.version, 2);
  NodeAssert.deepEqual(NodeFS.readdirSync(folder).sort(), ["SKILL.md", "notes.md"]);
  NodeAssert.equal(f.git("show", "HEAD:film/notes.md"), "Updated notes.");
  const reverted = f.run("lead", {
    command: "skills.revert", key: "r", skill: "film", version: 1, reason: "Restore the old spelling.",
  });
  NodeAssert.equal(reverted.version, 3);
  NodeAssert.deepEqual(NodeFS.readdirSync(folder).sort(), ["Notes.md", "SKILL.md"]);
  NodeAssert.equal(f.git("status", "--porcelain"), "");
});

for (const outcome of ["revert", "refused COMMIT", "quit before COMMIT", "file and folder transitions"]) {
  NodeTest.test(`239 folder casefold: ${outcome}`, {
    skip: !process.env.SKILL_TEST_TMPDIR && "requires a casefold test directory",
  }, (t) => {
    const f = fixture(t, process.env.SKILL_TEST_TMPDIR);
    const original = outcome === "file and folder transitions" ? "Docs" : "Scripts/cut.sh";
    const target = outcome === "file and folder transitions" ? "docs/a.md" : "scripts/cut.sh";
    f.run("lead", {
      command: "skills.create", key: "c", name: "film", text: SKILL,
      files: [{ path: original, text: "Original bytes." }],
    });
    const file = (path) => NodePath.join(f.repo, "film", path);
    NodeAssert.equal(NodeFS.readFileSync(file(original.toLowerCase()), "utf8"), "Original bytes.",
      "The fixture is on a casefold filesystem");
    const rename = {
      command: "skills.update", key: "rename", skill: "film", reason: "Rename the path.",
      remove: [original], files: [{ path: target, text: "New bytes." }],
    };
    if (outcome === "refused COMMIT") {
      const exec = f.store.db.exec.bind(f.store.db);
      let refuse = true;
      f.store.db.exec = (sql) => {
        if (sql === "COMMIT" && refuse) {
          refuse = false;
          throw Error("Fixture refused SQLite COMMIT");
        }
        return exec(sql);
      };
      NodeAssert.throws(() => f.run("lead", rename), /Fixture refused SQLite COMMIT/);
      NodeAssert.equal(NodeFS.readFileSync(file(original), "utf8"), "Original bytes.",
        "Refusal restores the original working bytes through the folder alias");
    }
    if (outcome === "quit before COMMIT") {
      interruptSkillSave(f, "before", rename);
      f.run("lead", { command: "skills.create", key: "other", name: "sound", text: "Synthetic skill." });
      NodeAssert.equal(NodeFS.readFileSync(file(original), "utf8"), "Original bytes.",
        "Recovery restores the original working bytes through the folder alias");
    }
    NodeAssert.equal(f.run("lead", rename).version, 2);
    NodeAssert.equal(NodeFS.readFileSync(file(target), "utf8"), "New bytes.");
    NodeAssert.equal(f.run("lead", {
      command: "skills.revert", key: "revert", skill: "film", version: 1, reason: "Restore the original.",
    }).version, 3);
    NodeAssert.equal(NodeFS.readFileSync(file(original), "utf8"), "Original bytes.");
  });
}

NodeTest.test("239 recovery error: a later save works after a failed recovery write", {
  skip: process.getuid?.() === 0 && "requires an unprivileged user to refuse a directory write",
}, (t) => {
  const f = fixture(t);
  create(f);
  interruptSkillSave(f, "before");
  const scripts = NodePath.join(f.repo, "film", "scripts");
  NodeFS.chmodSync(scripts, 0o555);
  try {
    NodeAssert.equal(f.run("lead", {
      command: "skills.create", key: "other", name: "sound", text: "Synthetic skill.",
    }).version, 1, "A recovery error cannot refuse a save of another skill");
  } finally {
    NodeFS.chmodSync(scripts, 0o755);
  }
  NodeAssert.equal(f.run("lead", {
    command: "skills.update", key: "same", skill: "film", reason: "Save after recovery.",
    files: [{ path: "scripts/cut.sh", text: "New script.", executable: true }],
  }).version, 2, "Interrupted bytes cannot refuse a later save of the same skill");
  NodeAssert.equal(NodeFS.readFileSync(NodePath.join(scripts, "cut.sh"), "utf8"), "New script.");
  NodeAssert.equal(f.git("for-each-ref", "refs/turnless/skill-save"), "");
});

NodeTest.test("239 recovery error: the same save can replace matching interrupted bytes", (t) => {
  const f = fixture(t);
  create(f);
  interruptSkillSave(f, "before");
  const script = NodePath.join(f.repo, "film", "scripts", "cut.sh");
  withRecoveryFault(script, () => {
    NodeAssert.equal(f.run("lead", {
      command: "skills.update", key: "same", skill: "film", reason: "Save after recovery.",
      files: [{ path: "scripts/cut.sh", text: "New script.", executable: true }],
    }).version, 2);
  });
  NodeAssert.equal(NodeFS.readFileSync(script, "utf8"), "New script.");
  NodeAssert.equal(f.run("lead", {
    command: "skills.create", key: "other", name: "sound", text: "Synthetic skill.",
  }).version, 1);
  NodeAssert.equal(NodeFS.readFileSync(script, "utf8"), "New script.", "Later recovery preserves the successful save");
  NodeAssert.equal(f.git("for-each-ref", "refs/turnless/skill-save"), "");
});

function withRecoveryFault(file, run, method = "renameSync") {
  const original = NodeFS.default[method];
  let rejected = false;
  NodeFS.default[method] = (...args) => {
    if (!rejected && args.at(-1) === file) {
      rejected = true;
      throw Error("Fixture interrupted the recovery write.");
    }
    return original(...args);
  };
  NodeModule.syncBuiltinESMExports();
  try {
    run();
  } finally {
    NodeFS.default[method] = original;
    NodeModule.syncBuiltinESMExports();
  }
  NodeAssert.ok(rejected, "The save encountered the recovery I/O error");
}

for (const layout of ["exact", "partial", "folder-to-file", "casefold"]) {
  NodeTest.test(`239 retained recovery preserves a committed ${layout} retry`, {
    skip: layout === "casefold" && !process.env.SKILL_TEST_TMPDIR && "requires a casefold test directory",
  }, (t) => {
    const partial = layout === "partial";
    const folding = layout === "casefold";
    const transition = layout === "folder-to-file";
    const f = fixture(t, folding ? process.env.SKILL_TEST_TMPDIR : undefined);
    const script = "film/scripts/cut.sh";
    const workingScript = folding ? "film/Scripts/cut.sh" : script;
    const main = "film/SKILL.md";
    const removed = "film/obsolete.md";
    const disk = (path) => NodePath.join(f.repo, path);
    const text = "An interrupted save.";
    const files = [{ path: "scripts/cut.sh", text: "Interrupted script.", executable: true }];
    const remove = partial ? ["obsolete.md"] : folding ? ["Scripts/cut.sh"] : transition ? ["flat/sub/one.md"] : [];
    if (transition) files.push({ path: "flat", text: "Replacement file." });
    if (layout !== "exact") {
      f.run("lead", {
        command: "skills.create", key: "c", name: "film", text: SKILL,
        files: [
          { path: folding ? "Scripts/cut.sh" : "scripts/cut.sh", text: CUT_V1, executable: true },
          ...(partial ? [{ path: "obsolete.md", text: "Old file." }] : []),
          ...(transition ? [{ path: "flat/sub/one.md", text: "Old nested file." }] : []),
        ],
      });
    } else {
      create(f);
    }
    if (folding) NodeAssert.equal(NodeFS.readFileSync(disk(script), "utf8"), CUT_V1,
      "The fixture is on a casefold filesystem");
    interruptSkillSave(f, "before", { text, files, remove });
    const interrupted = f.git("rev-parse", "HEAD").trim();
    const pending = () => f.git("for-each-ref", "--format=%(refname)", "refs/turnless/skill-save");
    const record = pending();
    NodeAssert.notEqual(record, "");

    withRecoveryFault(disk(partial ? main : workingScript), () => {
      NodeAssert.equal(f.run("lead", {
        // Distinguish the commit even when both saves run in the same Git timestamp second.
        command: "skills.update", key: "interrupted", skill: "film", reason: "Retry the save.",
        ...(partial ? {} : { text }), files, remove,
      }).version, 2);
    });
    NodeAssert.equal(pending(), record, "The interrupted save is still pending");
    const committed = f.git("rev-parse", "HEAD").trim();
    NodeAssert.notEqual(committed, interrupted, "The retry published its own commit");
    NodeAssert.equal(NodeFS.readFileSync(disk(main), "utf8"), text);
    NodeAssert.equal(NodeFS.readFileSync(disk(script), "utf8"), files[0].text);
    NodeAssert.equal(f.run("lead", {
      command: "skills.create", key: "other", name: "sound", text: "Synthetic skill.",
    }).version, 1);

    NodeAssert.ok(NodeFS.readFileSync(disk(main), "utf8") === (partial ? SKILL : text),
      partial ? "Recovery restores the path omitted from the retry" : "SKILL.md still holds the committed version 2");
    if (partial) {
      NodeAssert.equal(NodeFS.existsSync(disk(removed)), false, "Recovery preserves the committed deletion");
      NodeAssert.equal(f.git("ls-tree", "HEAD", "--", removed), "");
      NodeAssert.equal(f.git("ls-files", "--", removed), "");
    }
    NodeAssert.ok(NodeFS.readFileSync(disk(script), "utf8") === files[0].text,
      "Recovery keeps the committed script on disk");
    if (transition) {
      NodeAssert.equal(NodeFS.readFileSync(disk("film/flat"), "utf8"), files[1].text);
      NodeAssert.equal(f.git("show", "HEAD:film/flat"), files[1].text);
    }
    NodeAssert.equal(f.git("show", `HEAD:${main}`), partial ? SKILL : text);
    NodeAssert.equal(f.git("show", `HEAD:${script}`), files[0].text);
    NodeAssert.equal(f.git("diff", "--cached", "--name-only"), "", "Recovery leaves the index at HEAD");
    NodeAssert.equal(f.git("rev-parse", "HEAD^").trim(), committed);
    const film = listSkills(f.store).skills.find(({ name }) => name === "film");
    NodeAssert.equal(film.version, 2);
    NodeAssert.equal(film.commit, committed);
    NodeAssert.equal(pending(), "", "Recovery clears the old record");
    NodeAssert.equal(f.run("lead", {
      command: "skills.update", key: "later", skill: "film", reason: "Edit the script.",
      files: [{ path: "scripts/cut.sh", text: CUT_V2, executable: true }],
    }).version, 3);
    NodeAssert.equal(NodeFS.readFileSync(disk(script), "utf8"), CUT_V2);
  });
}

for (const fault of [false, true]) {
  NodeTest.test(`239 recovery retires moved-on paths ${fault ? "after a write fault" : "under an edited parent"}`, (t) => {
    const f = fixture(t);
    const file = (path) => NodePath.join(f.repo, "film", path);
    const saveOther = (name) => f.run("lead", { command: "skills.create", key: name, name, text: "Synthetic skill." });
    const saveScript = (key, text) => f.run("lead", {
      command: "skills.update", key, skill: "film", reason: "Edit the script.",
      files: [{ path: "scripts/cut.sh", text, executable: true }],
    });
    f.run("lead", {
      command: "skills.create", key: "c", name: "film", text: SKILL,
      files: [
        { path: "flat/sub/one.md", text: "Original nested file." },
        { path: "scripts/cut.sh", text: CUT_V1, executable: true },
      ],
    });
    interruptSkillSave(f, "before", {
      remove: ["flat/sub/one.md"],
      files: [
        { path: "flat", text: "Replacement file." },
        { path: "new/a.md", text: "Draft bytes." },
        { path: "scripts/cut.sh", text: "Interrupted script.", executable: true },
      ],
    });
    NodeFS.writeFileSync(file("flat"), "Independent edit.");
    if (fault) withRecoveryFault(file("scripts/cut.sh"), () => saveOther("sound"));
    else saveOther("sound");

    NodeAssert.equal(NodeFS.existsSync(file("new/a.md")), false, "The undo removed the interrupted addition once");
    if (!fault) NodeAssert.equal(f.git("for-each-ref", "refs/turnless/skill-save"), "",
      "A moved-on parent does not keep the record");
    NodeFS.mkdirSync(file("new"), { recursive: true });
    NodeFS.writeFileSync(file("new/a.md"), "Draft bytes.");
    saveOther("light");
    NodeAssert.ok(NodeFS.existsSync(file("new/a.md")), "A retired undo cannot delete a later draft");
    NodeAssert.equal(NodeFS.readFileSync(file("new/a.md"), "utf8"), "Draft bytes.");
    NodeAssert.equal(NodeFS.readFileSync(file("flat"), "utf8"), "Independent edit.");
    NodeAssert.equal(f.git("for-each-ref", "refs/turnless/skill-save"), "", "No record survives recovery");

    // Keep the independent flat edit out of the following skill publication.
    NodeFS.unlinkSync(file("flat"));
    NodeFS.mkdirSync(file("flat/sub"), { recursive: true });
    NodeFS.writeFileSync(file("flat/sub/one.md"), "Original nested file.");
    NodeAssert.equal(saveScript("script", CUT_V2).version, 2);
    NodeFS.writeFileSync(file("scripts/cut.sh"), "Interrupted script.");
    saveOther("color");
    NodeAssert.equal(NodeFS.readFileSync(file("scripts/cut.sh"), "utf8"), "Interrupted script.",
      "The retired undo leaves a later hand edit in place");
    NodeFS.writeFileSync(file("scripts/cut.sh"), CUT_V2);
    NodeAssert.equal(saveScript("later", "Later script.").version, 3);
  });
}

NodeTest.test("239 recovery retries descendants blocked by its own failed parent undo", (t) => {
  const f = fixture(t);
  const flat = NodePath.join(f.repo, "film", "flat");
  const nested = NodePath.join(flat, "sub", "one.md");
  f.run("lead", {
    command: "skills.create", key: "c", name: "film", text: SKILL,
    files: [{ path: "flat/sub/one.md", text: "Original nested file." }],
  });
  interruptSkillSave(f, "before", {
    remove: ["flat/sub/one.md"], files: [{ path: "flat", text: "Replacement file." }],
  });
  const saveOther = (name) => f.run("lead", { command: "skills.create", key: name, name, text: "Synthetic skill." });
  withRecoveryFault(flat, () => saveOther("sound"), "unlinkSync");
  NodeAssert.equal(NodeFS.readFileSync(flat, "utf8"), "Replacement file.");
  saveOther("light");
  NodeAssert.ok(NodeFS.existsSync(nested), "Undo retries the original descendant after unblocking its parent");
  NodeAssert.equal(NodeFS.readFileSync(nested, "utf8"), "Original nested file.");
  NodeAssert.equal(f.git("diff", "--name-only"), "");
  NodeAssert.equal(f.git("for-each-ref", "refs/turnless/skill-save"), "");
});

for (const fault of ["child unlink", "non-writable folder"]) {
  NodeTest.test(`239 ruling A: recover a file after ${fault}`, {
    skip: fault === "non-writable folder" && process.getuid?.() === 0 && "requires an unprivileged user",
  }, (t) => {
    const f = fixture(t);
    const flat = NodePath.join(f.repo, "film", "flat");
    const folder = NodePath.join(flat, "sub");
    const child = NodePath.join(folder, "two.md");
    const original = "Original flat file.";
    const before = f.run("lead", {
      command: "skills.create", key: "c", name: "film", text: SKILL,
      files: [{ path: "flat", text: original }],
    });
    interruptSkillSave(f, "before", {
      remove: ["flat"], files: [{ path: "flat/sub/two.md", text: "Interrupted nested file." }],
    });
    const saveOther = (name) => f.run("lead", { command: "skills.create", key: name, name, text: "Synthetic skill." });
    if (fault === "child unlink") {
      withRecoveryFault(child, () => saveOther("sound"), "unlinkSync");
    } else {
      const mode = NodeFS.statSync(folder).mode & 0o777;
      NodeFS.chmodSync(folder, 0o555);
      try {
        saveOther("sound");
        NodeAssert.ok(NodeFS.existsSync(child), "The non-writable folder blocked the first undo");
      } finally {
        NodeFS.chmodSync(folder, mode);
      }
    }
    saveOther("light");
    saveOther("color");
    NodeAssert.ok(NodeFS.statSync(flat, { throwIfNoEntry: false })?.isFile(),
      "Recovery restores the original file after the child undo failed");
    NodeAssert.equal(NodeFS.readFileSync(flat, "utf8"), original);
    NodeAssert.equal(f.git("show", "HEAD:film/flat"), original);
    const recorded = skillForRun(f.store, { skill: "film" }, f.repo);
    NodeAssert.equal(recorded.commit, before.commit);
    NodeAssert.equal(fileOf(recorded, "flat").bytes.toString(), original);
    NodeAssert.equal(f.git("status", "--porcelain"), "");
    NodeAssert.equal(f.git("for-each-ref", "refs/turnless/skill-save"), "");
  });
}

for (const outcome of ["quit", "refused COMMIT"]) {
  for (const fault of ["unlink error", "non-writable folder"]) {
    NodeTest.test(`239 ruling A: restore a casefold file after ${outcome} and ${fault}`, {
      skip: (!process.env.SKILL_TEST_TMPDIR && "requires a casefold test directory") ||
        (fault === "non-writable folder" && process.getuid?.() === 0 && "requires an unprivileged user"),
    }, (t) => {
      const f = fixture(t, process.env.SKILL_TEST_TMPDIR);
      const folder = NodePath.join(f.repo, "film");
      const original = "Original notes.";
      const renamed = NodePath.join(folder, "notes.md");
      const before = f.run("lead", {
        command: "skills.create", key: "c", name: "film", text: SKILL,
        files: [{ path: "Notes.md", text: original }],
      });
      NodeAssert.equal(NodeFS.readFileSync(renamed, "utf8"), original, "The fixture uses casefold");
      const change = {
        text: SKILL, remove: ["Notes.md"], files: [{ path: "notes.md", text: "Renamed notes." }],
      };
      const saveOther = (name) => f.run("lead", {
        command: "skills.create", key: name, name, text: "Synthetic skill.",
      });
      const mode = NodeFS.statSync(folder).mode & 0o777;
      const blockUndo = (run) => {
        if (fault === "unlink error") return withRecoveryFault(renamed, run, "unlinkSync");
        try {
          run();
          NodeAssert.equal(NodeFS.readFileSync(renamed, "utf8"), change.files[0].text,
            "The non-writable folder prevented undoing the rename");
        } finally {
          NodeFS.chmodSync(folder, mode);
        }
      };
      if (outcome === "quit") {
        interruptSkillSave(f, "before", change);
        blockUndo(() => {
          if (fault === "non-writable folder") NodeFS.chmodSync(folder, 0o555);
          saveOther("sound");
        });
      } else {
        const exec = f.store.db.exec.bind(f.store.db);
        const refusal = Error("Fixture refused SQLite COMMIT");
        f.store.db.exec = (sql) => {
          if (sql !== "COMMIT") return exec(sql);
          f.store.db.exec = exec;
          if (fault === "non-writable folder") NodeFS.chmodSync(folder, 0o555);
          throw refusal;
        };
        blockUndo(() => NodeAssert.throws(() => f.run("lead", {
          command: "skills.update", key: "rename", skill: "film", reason: "Rename the file.", ...change,
        }), (error) => {
          NodeAssert.equal(error, refusal);
          NodeAssert.match(error.cause?.message ?? "", /interrupted the recovery write|EACCES/);
          return true;
        }));
      }
      saveOther("light");
      saveOther("color");
      saveOther("score");
      NodeAssert.deepEqual(NodeFS.readdirSync(folder).sort(), ["Notes.md", "SKILL.md"],
        "Recovery restores the original casefold file spelling");
      NodeAssert.equal(NodeFS.readFileSync(NodePath.join(folder, "Notes.md"), "utf8"), original);
      NodeAssert.equal(f.git("show", "HEAD:film/Notes.md"), original);
      const recorded = skillForRun(f.store, { skill: "film" }, f.repo);
      NodeAssert.equal(recorded.commit, before.commit);
      NodeAssert.equal(fileOf(recorded, "Notes.md").bytes.toString(), original);
      NodeAssert.equal(f.git("status", "--porcelain"), "");
      NodeAssert.equal(f.git("for-each-ref", "refs/turnless/skill-save"), "");
    });
  }
}

for (const intervention of ["a hand commit", "a recovery write error"]) {
  NodeTest.test(`239 ruling B: restore a removed casefold alias after ${intervention}`, {
    skip: !process.env.SKILL_TEST_TMPDIR && "requires a casefold test directory",
  }, (t) => {
    const f = fixture(t, process.env.SKILL_TEST_TMPDIR);
    const folder = NodePath.join(f.repo, "film");
    const script = NodePath.join(folder, "Scripts", "cut.sh");
    f.run("lead", {
      command: "skills.create", key: "c", name: "film", text: SKILL,
      files: [
        { path: "Scripts/cut.sh", text: CUT_V1, executable: true },
        { path: "Scripts/keep.sh", text: "Keep this file." },
      ],
    });
    NodeAssert.equal(NodeFS.readFileSync(NodePath.join(folder, "scripts", "cut.sh"), "utf8"), CUT_V1,
      "The fixture is on a casefold filesystem");
    const renamed = f.run("lead", {
      command: "skills.update", key: "rename", skill: "film", reason: "Rename the folder.",
      remove: ["Scripts/cut.sh", "Scripts/keep.sh"],
      files: [
        { path: "scripts/cut.sh", text: CUT_V1, executable: true },
        { path: "scripts/keep.sh", text: "Keep this file." },
      ],
    });
    NodeAssert.deepEqual(NodeFS.readdirSync(folder).sort(), ["SKILL.md", "Scripts"]);
    interruptSkillSave(f, "before", { remove: ["scripts/cut.sh"], files: [] });
    NodeAssert.equal(NodeFS.existsSync(script), false, "The interrupted save removed the script");
    const saveOther = (name) => f.run("lead", { command: "skills.create", key: name, name, text: "Synthetic skill." });
    if (intervention === "a hand commit") {
      NodeFS.writeFileSync(NodePath.join(f.repo, "hand.md"), "Independent work.");
      f.git("add", "hand.md");
      f.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "Independent commit");
      saveOther("sound");
    } else {
      withRecoveryFault(script, () => saveOther("sound"));
    }
    saveOther("light");
    saveOther("color");
    NodeAssert.ok(NodeFS.existsSync(script), "Recovery restores the removed casefold script");
    NodeAssert.equal(NodeFS.readFileSync(script, "utf8"), CUT_V1);
    const recorded = skillForRun(f.store, { skill: "film" }, f.repo);
    NodeAssert.equal(recorded.commit, renamed.commit);
    NodeAssert.equal(fileOf(recorded, "scripts/cut.sh").bytes.toString(), CUT_V1);
    NodeAssert.equal(f.git("for-each-ref", "refs/turnless/skill-save"), "");
  });
}

NodeTest.test("239 ruling C: preserve a hand edit after a committed replacement", (t) => {
  const f = fixture(t);
  create(f);
  const script = NodePath.join(f.repo, "film", "scripts", "cut.sh");
  const edit = "Interrupted script.";
  interruptSkillSave(f, "before");
  const accepted = "Accepted script.";
  withRecoveryFault(script, () => {
    NodeAssert.equal(f.run("lead", {
      command: "skills.update", key: "replace", skill: "film", reason: "Save a different script.",
      files: [{ path: "scripts/cut.sh", text: accepted, executable: true }],
    }).version, 2);
  });
  NodeAssert.equal(NodeFS.readFileSync(script, "utf8"), accepted);
  NodeFS.writeFileSync(script, edit);
  f.run("lead", { command: "skills.create", key: "sound", name: "sound", text: "Synthetic skill." });
  NodeAssert.equal(NodeFS.readFileSync(script, "utf8"), edit, "Recovery leaves the hand edit in place");
  NodeAssert.equal(f.git("show", "HEAD:film/scripts/cut.sh"), accepted);
  const recorded = skillForRun(f.store, { skill: "film" }, f.repo);
  NodeAssert.equal(fileOf(recorded, "scripts/cut.sh").bytes.toString(), accepted);
  NodeAssert.equal(f.git("for-each-ref", "refs/turnless/skill-save"), "");
});

for (const operation of ["addition", "removal"]) {
  NodeTest.test(`239 ruling C: preserve a committed ${operation} after a failed undo`, (t) => {
    const f = fixture(t);
    const adding = operation === "addition";
    const path = adding ? "new/n/new.md" : "gone.md";
    const target = NodePath.join(f.repo, "film", path);
    const bytes = "Synthetic file.";
    f.run("lead", {
      command: "skills.create", key: "c", name: "film", text: SKILL,
      files: adding ? [] : [{ path, text: bytes }],
    });
    const change = { text: SKILL, remove: adding ? [] : [path], files: adding ? [{ path, text: bytes }] : [] };
    interruptSkillSave(f, "before", change);
    const interrupted = f.git("rev-parse", "HEAD").trim();
    let accepted;
    withRecoveryFault(target, () => {
      accepted = f.run("lead", {
        command: "skills.update", key: "interrupted", skill: "film", reason: "Retry the save.", ...change,
      });
    }, adding ? "unlinkSync" : "renameSync");
    NodeAssert.equal(accepted.version, 2);
    NodeAssert.notEqual(accepted.commit, interrupted, "The retry published its own commit");
    NodeAssert.notEqual(f.git("for-each-ref", "refs/turnless/skill-save"), "", "The interrupted save is still pending");
    f.run("lead", { command: "skills.create", key: "sound", name: "sound", text: "Synthetic skill." });
    NodeAssert.equal(NodeFS.existsSync(target), adding, `Recovery preserves the committed ${operation}`);
    if (adding) NodeAssert.equal(NodeFS.readFileSync(target, "utf8"), bytes);
    NodeAssert.equal(f.git("diff", accepted.commit, "HEAD", "--", "film"), "");
    const recorded = skillForRun(f.store, { skill: "film" }, f.repo);
    NodeAssert.equal(recorded.commit, accepted.commit);
    NodeAssert.equal(fileOf(recorded, path)?.bytes.toString(), adding ? bytes : undefined);
    NodeAssert.equal(f.git("status", "--porcelain"), "");
    NodeAssert.equal(f.git("for-each-ref", "refs/turnless/skill-save"), "");
  });
}

for (const order of ["older UUID first", "newer UUID first"]) {
  NodeTest.test(`239 recovery orders overlapping records: ${order}`, (t) => {
    const f = fixture(t);
    const before = create(f);
    const script = NodePath.join(f.repo, "film", "scripts", "cut.sh");
    const low = "00000000-0000-4000-8000-000000000001";
    const high = "ffffffff-ffff-4fff-8fff-fffffffffff1";
    const [older, newer] = order === "older UUID first" ? [low, high] : [high, low];
    interruptSkillSave(f, "before", {}, { uuid: older });
    interruptSkillSave(f, "before", {
      key: "second", files: [{ path: "scripts/cut.sh", text: "Second script.", executable: true }],
    }, { uuid: newer, fault: script });
    NodeAssert.equal(f.git("for-each-ref", "refs/turnless/skill-save").trim().split("\n").length, 2,
      "Both interrupted saves left a record");
    NodeAssert.equal(NodeFS.readFileSync(script, "utf8"), "Second script.");
    f.run("lead", { command: "skills.create", key: "other", name: "sound", text: "Synthetic skill." });
    NodeAssert.ok(NodeFS.readFileSync(script, "utf8") === CUT_V1,
      "Newest-first recovery restores the original script");
    NodeAssert.equal(f.git("show", ":film/scripts/cut.sh"), CUT_V1);
    NodeAssert.equal(f.git("rev-parse", "HEAD^").trim(), before.commit);
    NodeAssert.equal(f.git("for-each-ref", "refs/turnless/skill-save"), "");
    NodeAssert.equal(f.run("lead", {
      command: "skills.update", key: "later", skill: "film", reason: "Save after recovery.",
      files: [{ path: "scripts/cut.sh", text: CUT_V2, executable: true }],
    }).version, 2);
  });
}

for (const timing of ["during publication", "during recovery"]) {
  NodeTest.test(`239 transition quit: ${timing} leaves the original file recoverable`, (t) => {
    const f = fixture(t);
    const original = NodePath.join(f.repo, "film", "flat");
    const child = NodePath.join(original, "draft.md");
    const before = f.run("lead", {
      command: "skills.create", key: "c", name: "film", text: SKILL,
      files: [{ path: "flat", text: "Original flat file." }],
    });
    const changes = {
      remove: ["flat"], files: [{ path: "flat/draft.md", text: "New nested file." }],
    };
    const next = { command: "skills.create", key: "other", name: "sound", text: "Synthetic skill." };
    if (timing === "during publication") {
      interruptSkillSave(f, "before", changes, { method: "unlinkSync", file: original });
      NodeAssert.equal(f.git("rev-parse", "HEAD").trim(), before.commit);
    } else {
      interruptSkillSave(f, "before", changes);
      NodeAssert.equal(NodeFS.readFileSync(child, "utf8"), "New nested file.");
      interruptSkillSave(f, "before", next, { method: "rmdirSync", file: original });
    }
    NodeAssert.equal(NodeFS.existsSync(original), false, "The worker exited between removal and restoration");
    NodeAssert.equal(f.run("lead", next).version, 1);
    NodeAssert.equal(NodeFS.readFileSync(original, "utf8"), "Original flat file.",
      "A later save restores the original file after the interrupted transition");
    NodeAssert.equal(f.run("lead", {
      command: "skills.update", key: "same", skill: "film", reason: "Repeat the transition.", ...changes,
    }).version, 2);
    NodeAssert.equal(NodeFS.readFileSync(child, "utf8"), "New nested file.");
    NodeAssert.equal(f.git("for-each-ref", "refs/turnless/skill-save"), "");
  });
}

NodeTest.test("239 recovery preserves a file removed after the interrupted save", (t) => {
  const f = fixture(t);
  create(f);
  interruptSkillSave(f, "before");
  const script = NodePath.join(f.repo, "film", "scripts", "cut.sh");
  NodeFS.unlinkSync(script);
  NodeAssert.equal(f.run("lead", {
    command: "skills.create", key: "other", name: "sound", text: "Synthetic skill.",
  }).version, 1);
  NodeAssert.equal(NodeFS.existsSync(script), false, "Recovery leaves the later deletion in place");
  NodeAssert.equal(f.git("for-each-ref", "refs/turnless/skill-save"), "");
});

NodeTest.test("239 transition: a draft file blocking a new folder survives", (t) => {
  const f = fixture(t);
  const before = create(f);
  const draft = NodePath.join(f.repo, "film", "draft");
  NodeFS.writeFileSync(draft, "Independent file.");
  NodeAssert.throws(() => f.run("lead", {
    command: "skills.update", key: "u", skill: "film", reason: "Add a nested file.",
    files: [{ path: "draft/new.md", text: "New nested file." }],
  }), { message: "Skill save would overwrite a working change at film/draft" });
  NodeAssert.equal(NodeFS.readFileSync(draft, "utf8"), "Independent file.");
  NodeAssert.equal(f.git("rev-parse", "HEAD").trim(), before.commit);
  NodeAssert.equal(f.git("for-each-ref", "refs/turnless/skill-save"), "");
});

NodeTest.test("239 benchmark: create and update a 1,992-file skill", {
  skip: process.env.SKILL_TEST_BENCHMARK !== "1",
}, (t) => {
  const f = fixture(t);
  const files = Array.from({ length: 1991 }, (_, n) => ({ path: `files/file-${n}.txt`, text: `Sample ${n}` }));
  const start = performance.now();
  f.run("lead", { command: "skills.create", key: "c", name: "film", text: SKILL, files });
  const created = performance.now();
  const updated = f.run("lead", {
    command: "skills.update", key: "u", skill: "film", text: "Updated instructions.", reason: "One file.",
  });
  t.diagnostic(`1,992 files: create ${Math.round(created - start)} ms, update ${Math.round(performance.now() - created)} ms`);
  NodeAssert.equal(updated.version, 2);
});

for (const operation of ["add", "replace", "revert"]) {
  NodeTest.test(`239 round 3: ${operation} preserves an independent working file`, (t) => {
    const f = fixture(t);
    const before = create(f);
    const path = operation === "add" ? "draft.md" : "scripts/cut.sh";
    const file = NodePath.join(f.repo, "film", path);
    const reason = "Change the file.";
    let input = {
      command: "skills.update", key: "update", skill: "film", reason,
      files: [{ path, text: "Different version bytes." }],
    };
    if (operation === "revert") {
      f.run("lead", { command: "skills.update", key: "remove", skill: "film", reason, remove: [path] });
      input = { command: "skills.revert", key: "revert", skill: "film", version: before.version, reason };
    }
    NodeFS.writeFileSync(file, "Independent file.");
    const head = f.git("rev-parse", "HEAD");
    NodeAssert.throws(() => f.run("lead", input), {
      message: `Skill save would overwrite a working change at film/${path}`,
    });
    NodeAssert.equal(NodeFS.readFileSync(file, "utf8"), "Independent file.");
    NodeAssert.equal(f.git("rev-parse", "HEAD"), head);
  });
}

NodeTest.test("239 round 3: a linked parent cannot redirect a skill removal", (t) => {
  const f = fixture(t);
  const before = create(f);
  const scripts = NodePath.join(f.repo, "film", "scripts");
  const outside = NodePath.join(f.dir, "outside");
  NodeFS.renameSync(scripts, outside);
  NodeFS.symlinkSync(outside, scripts, "dir");
  NodeAssert.throws(() => f.run("lead", {
    command: "skills.update", key: "link", skill: "film", reason: "Remove the script.",
    remove: ["scripts/cut.sh"],
  }), { message: "Skill save would overwrite a working change at film/scripts" });
  NodeAssert.equal(NodeFS.readFileSync(NodePath.join(outside, "cut.sh"), "utf8"), CUT_V1);
  NodeAssert.equal(f.git("rev-parse", "HEAD").trim(), before.commit);
});

NodeTest.test("239 round 3: an index path collision keeps the save and the staged entry", (t) => {
  const f = fixture(t);
  create(f);
  const draft = NodePath.join(f.repo, "film", "scripts", "draft.md");
  NodeFS.writeFileSync(draft, "Independently staged.");
  f.git("add", "film/scripts/draft.md");
  NodeFS.unlinkSync(draft);
  const result = f.run("lead", {
    command: "skills.update", key: "replace", skill: "film", reason: "Use one file.",
    remove: ["scripts/cut.sh"], files: [{ path: "scripts", text: "A single file." }],
  });
  NodeAssert.equal(result.version, 2);
  NodeAssert.equal(f.git("show", "HEAD:film/scripts"), "A single file.");
  NodeAssert.equal(f.git("show", ":film/scripts/draft.md"), "Independently staged.");
});

NodeTest.test("239 round 3: skill Git operations exclude the user's global init template", (t) => {
  const f = fixture(t);
  const template = NodePath.join(f.dir, "template");
  NodeFS.mkdirSync(template);
  NodeFS.writeFileSync(NodePath.join(template, "fixture-marker"), "Global Git template.");
  NodeFS.writeFileSync(NodePath.join(f.dir, ".gitconfig"), `[init]\n\ttemplateDir = "${template}"\n`);
  const previousHome = process.env.HOME;
  process.env.HOME = f.dir;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  create(f);
  NodeAssert.equal(NodeFS.existsSync(NodePath.join(f.repo, ".git", "fixture-marker")), false);
});
