// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Skills with versions. Every piece of work is done with a skill: a folder with
// SKILL.md and whatever else it needs (scripts/, references). A fresh agent
// handed one doesn't rediscover the know-how, and each run's record says which
// version it had, so a skill is reproducible and easy to improve.
//
// The folders live in a git repo, one folder per skill; each version is one
// commit of the WHOLE folder whose message is the reason, so a script changes
// only with a new version. The Board keeps the name, the owner, each version's
// commit and content hash, and the proposals. Going back makes a new version;
// history is never rewritten. Turnless never adds a remote.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import { readPrivateJsonFile } from "../company-seat-settings.mjs";
import { isRosterAdministrator } from "./roster.mjs";
import { messageRecipient, queueMessage } from "./messages.mjs";
import { ISSUE_WAKE_PREFIX } from "./issues.mjs";
import { agentRunHold, recordedRunResult, stageLabel } from "./ephemeral-workers.mjs";
import { tokenPartsView } from "./run-tokens.mjs";
import { applySkillWorktree, planSkillWorktree } from "./skill-worktree.mjs";

const REASON_MAX = 4000;
// What one folder may hold: enough for scripts and references, small enough to
// read whole into memory.
const FOLDER_MAX_FILES = 2000;
const FOLDER_MAX_BYTES = 32 * 1024 * 1024;
const NAME = /^[a-z0-9][a-z0-9:_-]{0,126}$/;
// The same safe relative paths a pinned skill copy allows.
const PATH = /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[a-zA-Z0-9_@+., ()-]+(?:\/[a-zA-Z0-9_@+., ()-]+)*$/;
export const SKILL_FILE = "SKILL.md";

/** Where the repo goes unless company/skills.json names another: {"repo": "/absolute/path"}. */
export const SKILL_CONFIG_FILE = ["company", "skills.json"];
export const DEFAULT_SKILL_REPO = ["company", "skills"];

/** The skills repo for a company folder (the folder holding company/basics.md). */
export function skillRepoPath(companyRoot) {
  const file = NodePath.join(companyRoot, ...SKILL_CONFIG_FILE);
  let config;
  try {
    config = readPrivateJsonFile(file, "company/skills.json");
    if (config === undefined) return NodePath.join(companyRoot, ...DEFAULT_SKILL_REPO);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const repo = config?.repo;
  if (typeof repo !== "string" || !NodePath.isAbsolute(repo))
    throw Error('company/skills.json must read {"repo": "/absolute/path"}');
  return NodePath.resolve(repo);
}

export function installSkillSchema(store) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS turnless_skills (
      name TEXT PRIMARY KEY, project_id TEXT NOT NULL,
      owner TEXT NOT NULL, owner_seat TEXT, owner_name TEXT, owner_project TEXT,
      version INTEGER NOT NULL, copy_id TEXT, created_by TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS turnless_skill_versions (
      skill TEXT NOT NULL, version INTEGER NOT NULL,
      commit_sha TEXT NOT NULL, sha256 TEXT NOT NULL, reason TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('create','import','update','revert','accept')),
      from_version INTEGER, proposal INTEGER,
      actor TEXT NOT NULL, actor_name TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(skill, version));
    CREATE TABLE IF NOT EXISTS turnless_skill_proposals (
      number INTEGER PRIMARY KEY AUTOINCREMENT, skill TEXT NOT NULL,
      base_version INTEGER NOT NULL, reason TEXT NOT NULL, changes TEXT NOT NULL,
      run_id TEXT, actor TEXT NOT NULL, actor_name TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('open','accepted','declined')),
      decided_by TEXT, decided_by_name TEXT, decided_reason TEXT, version INTEGER,
      created_at TEXT NOT NULL, decided_at TEXT);
    CREATE INDEX IF NOT EXISTS turnless_skill_proposals_open
      ON turnless_skill_proposals(skill, state);
    CREATE TABLE IF NOT EXISTS turnless_skill_keys (
      actor TEXT NOT NULL, key TEXT NOT NULL, command TEXT NOT NULL,
      digest TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(actor, key));
  `);
}

const tableExists = (store, table) =>
  Boolean(store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table));

const sha = (bytes) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const hash = (value) => sha(JSON.stringify(value));

/** The content hash a version records: every file's path, bytes and executable bit. */
export const skillSha256 = (files) =>
  hash(
    [...files]
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      .map((file) => [file.path, sha(file.bytes), file.executable ? 1 : 0]),
  );

function text(value, name, max) {
  if (typeof value !== "string" || !value.trim()) throw Error(`Skill ${name} is required`);
  if (value.length > max) throw Error(`Skill ${name} must be at most ${max} characters`);
  return value.trim();
}

function key(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 200)
    throw Error("Skill commands need a key (at most 200 characters) so retries are safe");
  return value;
}

function nameOf(value) {
  if (typeof value !== "string" || !NAME.test(value.trim()))
    throw Error(
      "A skill name is lowercase letters, digits, dashes, underscores and colons (at most 127), e.g. check-release",
    );
  return value.trim();
}

function pathOf(value) {
  if (typeof value !== "string" || value.length > 240 || !PATH.test(value) || value.split("/").includes(".git"))
    throw Error(`Skill file path ${JSON.stringify(value)} must be a plain relative path inside the folder`);
  return value;
}

function checkFolder(files) {
  if (!files.some((file) => file.path === SKILL_FILE)) throw Error("A skill folder needs a SKILL.md");
  if (!files.find((file) => file.path === SKILL_FILE).bytes.toString("utf8").trim())
    throw Error("SKILL.md is empty");
  if (files.length > FOLDER_MAX_FILES) throw Error(`A skill folder holds at most ${FOLDER_MAX_FILES} files`);
  const lower = new Set();
  const folders = new Set();
  for (const file of files) {
    const at = file.path.toLowerCase();
    if (lower.has(at)) throw Error(`Skill file ${file.path} appears twice`);
    lower.add(at);
    for (let slash = at.indexOf("/"); slash !== -1; slash = at.indexOf("/", slash + 1))
      folders.add(at.slice(0, slash));
  }
  for (const file of files)
    if (folders.has(file.path.toLowerCase()))
      throw Error(`Skill file ${file.path} is also a folder`);
  if (files.reduce((sum, file) => sum + file.bytes.length, 0) > FOLDER_MAX_BYTES)
    throw Error(`A skill folder holds at most ${FOLDER_MAX_BYTES} bytes`);
  return [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Files given as input: {path, text} or {path, base64}, optionally executable. */
function inputFiles(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw Error("Skill files is a list of {path, text} or {path, base64}");
  return value.map((file) => {
    const path = pathOf(file?.path);
    let bytes;
    if (typeof file.text === "string") bytes = Buffer.from(file.text, "utf8");
    else if (typeof file.base64 === "string") bytes = Buffer.from(file.base64, "base64");
    else throw Error(`Skill file ${path} needs text or base64`);
    return { path, bytes, executable: file.executable === true };
  });
}

/** A change: the new SKILL.md text, files added or replaced, files removed. */
function changesOf(input) {
  const files = inputFiles(input.files);
  if (input.text !== undefined) {
    if (typeof input.text !== "string" || !input.text.trim()) throw Error("Skill text (SKILL.md) can't be empty");
    if (files.some((file) => file.path === SKILL_FILE))
      throw Error("Give SKILL.md as text or as a file, not both");
    files.push({ path: SKILL_FILE, bytes: Buffer.from(input.text, "utf8"), executable: false });
  }
  const remove = input.remove === undefined ? [] : input.remove;
  if (!Array.isArray(remove)) throw Error("Skill remove is a list of file paths");
  const removed = [...new Set(remove.map(pathOf))];
  if (removed.includes(SKILL_FILE)) throw Error("A skill keeps its SKILL.md");
  return { files, remove: removed };
}

const changeJson = (changes) => ({
  files: changes.files.map((file) => ({
    path: file.path,
    base64: file.bytes.toString("base64"),
    ...(file.executable ? { executable: true } : {}),
  })),
  remove: changes.remove,
});

const changeFromJson = (json) => ({
  files: json.files.map((file) => ({
    path: file.path,
    bytes: Buffer.from(file.base64, "base64"),
    executable: file.executable === true,
  })),
  remove: json.remove,
});

function applyChanges(current, changes) {
  const byPath = new Map(current.map((file) => [file.path, file]));
  for (const path of changes.remove) {
    if (!byPath.has(path)) throw Error(`The skill has no file ${path} to remove`);
    byPath.delete(path);
  }
  for (const file of changes.files) byPath.set(file.path, file);
  return checkFolder([...byPath.values()]);
}

function actorName(store, actor) {
  if (actor === "human:desktop") return "Human";
  return store.db.prepare("SELECT title FROM recipients WHERE id=?").get(actor)?.title ?? actor;
}

function findSkill(store, ref) {
  const name = typeof ref === "string" ? ref.trim() : ref;
  const row =
    typeof name === "string" &&
    tableExists(store, "turnless_skills") &&
    store.db.prepare("SELECT * FROM turnless_skills WHERE name=?").get(name);
  if (!row) throw Error(`No skill ${JSON.stringify(ref)} with versions; see skills.list`);
  return row;
}

/** The versioned skill by name, or by the settings copy it was imported from; null when neither. */
export function skillNamed(store, ref) {
  if (!tableExists(store, "turnless_skills") || typeof ref !== "string") return null;
  return (
    store.db.prepare("SELECT * FROM turnless_skills WHERE name=?").get(ref.trim()) ??
    store.db.prepare("SELECT * FROM turnless_skills WHERE copy_id=?").get(ref.trim()) ??
    null
  );
}

function findVersion(store, skill, version) {
  const n = version === undefined ? skill.version : Number(String(version).replace(/^v/i, ""));
  if (!Number.isSafeInteger(n) || n < 1) throw Error("A skill version is a number: 1, 2, 3 and so on");
  const row = store.db
    .prepare("SELECT * FROM turnless_skill_versions WHERE skill=? AND version=?")
    .get(skill.name, n);
  if (!row) throw Error(`Skill ${skill.name} has no version ${n}; it is at version ${skill.version}`);
  return row;
}

function findProposal(store, ref) {
  const n = Number.isSafeInteger(ref) ? ref : Number(String(ref ?? "").trim().replace(/^#/, ""));
  const row =
    Number.isSafeInteger(n) &&
    tableExists(store, "turnless_skill_proposals") &&
    store.db.prepare("SELECT * FROM turnless_skill_proposals WHERE number=?").get(n);
  if (!row) throw Error(`No skill proposal ${JSON.stringify(ref)}`);
  return row;
}

const isOwner = (principal, skill) =>
  principal.actor === skill.owner ||
  (Boolean(skill.owner_seat) && principal.nativeThreadId === skill.owner_seat);

function requireOwner(principal, skill, what) {
  if (!isOwner(principal, skill) && !isRosterAdministrator(principal))
    throw Error(
      `Only the owner of skill ${skill.name} (${skill.owner_name ?? skill.owner}) or a roster administrator can ${what}`,
    );
}

// A workflow's owner decides what its runs are handed and may reach: only they, or an
// administrator, can put a workflow in their name.
function requireWorkflowOwnerSelf(principal, name, who) {
  if (
    name.startsWith("wf-") &&
    who.actor !== principal.actor &&
    !(who.id && who.id === principal.nativeThreadId) &&
    !isRosterAdministrator(principal)
  )
    throw Error(
      `Only ${who.title ?? who.actor} or a roster administrator can put workflow ${name} in their name; make it as yourself, or ask them to apply it`,
    );
}

function ownerOf(store, principal, owner) {
  const seat = owner ?? principal.nativeThreadId;
  if (!seat) throw Error("A skill needs an owner: a seat on this Board");
  return messageRecipient(store, principal, seat);
}

// One keyed mutation: a retry with the same key and input returns the first
// answer and writes nothing; the same key with other input is refused.
function once(store, principal, inputKey, command, digestOf, run, legacyPathImport) {
  const k = key(inputKey);
  const digest = (legacyPathImport ? "path-v1:" : "") + hash([command, digestOf]);
  const saved = store.db
    .prepare("SELECT * FROM turnless_skill_keys WHERE actor=? AND key=?")
    .get(principal.actor, k);
  if (saved) {
    const result = JSON.parse(saved.result);
    if (
      saved.command !== command ||
      (saved.digest !== digest &&
        !(legacyPathImport && !saved.digest.startsWith("path-v1:") &&
          saved.digest === hash([command, legacyPathImport(result)])))
    )
      throw Error("Skill key conflicts with an earlier command; use a new key");
    return result;
  }
  const result = run();
  store.db
    .prepare("INSERT INTO turnless_skill_keys VALUES(?,?,?,?,?)")
    .run(principal.actor, k, command, digest, JSON.stringify(result));
  return result;
}

// ---- The git repo ----

function gitEnv(repo, extra = {}) {
  const env = {};
  for (const [name, value] of Object.entries(process.env))
    if (!name.startsWith("GIT_") && value !== undefined) env[name] = value;
  return {
    ...env,
    GIT_DIR: NodePath.join(repo, ".git"),
    GIT_WORK_TREE: repo,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Turnless",
    GIT_AUTHOR_EMAIL: "turnless@localhost",
    GIT_COMMITTER_NAME: "Turnless",
    GIT_COMMITTER_EMAIL: "turnless@localhost",
    ...extra,
  };
}

function git(repo, args, { input, env, bytes = false } = {}) {
  try {
    return NodeChildProcess.execFileSync("git", args, {
      cwd: repo,
      env: gitEnv(repo, env),
      input,
      encoding: bytes ? undefined : "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (cause) {
    const detail = String(cause?.stderr ?? cause?.message ?? "")
      .trim()
      .split("\n")[0];
    throw Error(`Skills repo: git ${args[0]} failed${detail ? `: ${detail}` : ""}`, { cause });
  }
}

const hasRepo = (repo) => NodeFS.existsSync(NodePath.join(repo, ".git"));

/** Creates and inits the repo if it is missing. Adds no remote. */
export function ensureSkillRepo(repo) {
  if (typeof repo !== "string" || !NodePath.isAbsolute(repo)) throw Error("The skills repo path must be absolute");
  if (NodeFS.existsSync(repo) && !NodeFS.statSync(repo).isDirectory())
    throw Error(`The skills repo path ${repo} is not a folder`);
  NodeFS.mkdirSync(repo, { recursive: true, mode: 0o700 });
  if (hasRepo(repo)) return;
  git(repo, ["init", "-q"]);
  git(repo, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  git(repo, ["config", "core.filemode", "true"]);
}

function headOf(repo) {
  try {
    return git(repo, ["rev-parse", "-q", "--verify", "HEAD^{commit}"]).trim() || null;
  } catch {
    return null;
  }
}

// Files read from a recorded tree already have a Git blob. applyChanges
// retains those file objects for unchanged paths.
const recordedBlobs = new WeakMap();

function hashNewFiles(save, name, files, scratch) {
  if (!files.length) return [];
  const mask = process.umask();
  const paths = files.map((file, i) => {
    const path = NodePath.join(scratch, String(i));
    const mode = file.executable ? 0o755 : 0o644;
    NodeFS.writeFileSync(path, file.bytes, { mode, flag: "wx" });
    if (mask & mode) NodeFS.chmodSync(path, mode);
    save.prepared.set(`${name}/${file.path}`, path);
    return NodePath.relative(save.repo, path);
  });
  return git(save.repo, ["hash-object", "-w", "--no-filters", "--stdin-paths"], {
    input: paths.join("\n") + "\n",
  }).trim().split("\n");
}

/** Builds version commits off-ref. The Board transaction publishes the final tree once. */
function prepareVersion(save, name, skill, files, message) {
  const { repo } = save;
  if (save.head === undefined) {
    ensureSkillRepo(repo);
    save.head = headOf(repo);
    save.tip = save.head;
  }
  save.versions.set(name, skill?.commit_sha ?? null);
  const versions = scratchPath(repo, save.ref, "version");
  NodeFS.mkdirSync(versions, { recursive: true, mode: 0o700 });
  const scratch = NodeFS.mkdtempSync(NodePath.join(versions, "pending-"));
  const env = { GIT_INDEX_FILE: NodePath.join(scratch, "index") };
  if (save.tip) git(repo, ["read-tree", save.tip], { env });
  git(repo, ["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", name], { env });
  const blobs = hashNewFiles(save, name, files.filter((file) => !recordedBlobs.has(file)), scratch);
  let newBlob = 0;
  const entries = files.map((file) => {
    const path = `${name}/${file.path}`;
    const blob = recordedBlobs.get(file) ?? blobs[newBlob++];
    save.bytes.set(path, file.bytes);
    return `${file.executable ? "100755" : "100644"} ${blob}\t${path}\0`;
  });
  git(repo, ["update-index", "-z", "--index-info"], { env, input: entries.join("") });
  const tree = git(repo, ["write-tree"], { env }).trim();
  save.tip = git(repo, ["commit-tree", "--no-gpg-sign", tree, ...(save.tip ? ["-p", save.tip] : []), "-F", "-"], {
    input: message,
  }).trim();
  return save.tip;
}

const PENDING_SAVE_REF = "refs/turnless/skill-save";
const gitEntry = (mode, blob) => ({ kind: "file", mode: Number.parseInt(mode, 8) & 0o777, blob });
const sameBlob = (a, b) => a?.blob === b?.blob && a?.mode === b?.mode;

function treeEntries(repo, commit, name) {
  if (!commit) return new Map();
  const listing = git(repo, ["ls-tree", "-r", "-z", "--full-tree", commit, "--", name]);
  return new Map(listing.split("\0").filter(Boolean).map((entry) => {
    const tab = entry.indexOf("\t");
    const [mode, type, blob] = entry.slice(0, tab).split(" ");
    return [entry.slice(tab + 1), { mode, type, blob }];
  }));
}

function indexEntries(repo, names) {
  const entries = new Map();
  for (const line of git(repo, ["ls-files", "--stage", "-z", "--", ...names]).split("\0").filter(Boolean)) {
    const tab = line.indexOf("\t");
    const path = line.slice(tab + 1);
    const [mode, blob, stage] = line.slice(0, tab).split(" ");
    const stages = entries.get(path) ?? [];
    stages.push({ mode, blob, stage });
    entries.set(path, stages);
  }
  return entries;
}

function updateSkillIndex(repo, journal, reverse = false) {
  // The working index is a convenience. Keep concurrent staging intact and
  // leave a stale entry if Git cannot update it.
  try {
    const current = indexEntries(repo, journal.names);
    const changes = [];
    for (const { path, before, after } of journal.index) {
      const from = reverse ? after : before;
      const to = reverse ? before : after;
      const staged = current.get(path) ?? [];
      if (staged.length > 1 || (staged[0] && staged[0].stage !== "0")) continue;
      const entry = staged[0] ?? null;
      if (sameBlob(entry, to) || !sameBlob(entry, from)) continue;
      changes.push({ path, to });
      current.delete(path);
    }

    // Git can resolve a file/directory collision by dropping a staged entry.
    const ancestors = (path) => path.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"));
    const parents = new Set([...current.keys()].flatMap(ancestors));
    const remove = [];
    const add = [];
    for (const { path, to } of changes) {
      if (to && (parents.has(path) || ancestors(path).some((parent) => current.has(parent)))) continue;
      remove.push(`0 ${"0".repeat(journal.tip.length)}\t${path}\0`);
      if (to) add.push(`${to.mode} ${to.blob}\t${path}\0`);
    }
    if (remove.length)
      git(repo, ["update-index", "-z", "--index-info"], { input: [...remove, ...add].join("") });
  } catch {
    // Only the version commit and its working files are required for the save.
  }
}

const objectAlgorithm = (tip) => tip.length === 64 ? "sha256" : "sha1";

function planPublication(save) {
  const { repo, head, tip } = save;
  const names = [...save.versions.keys()];
  let staged;
  try {
    staged = indexEntries(repo, names);
  } catch {
    staged = null;
  }
  const index = [];
  const changes = [];
  const file = (entry) => entry && gitEntry(entry.mode, entry.blob);
  for (const [name, version] of save.versions) {
    const previous = treeEntries(repo, head, name);
    const board = treeEntries(repo, version, name);
    const next = treeEntries(repo, tip, name);
    for (const path of new Set([...previous.keys(), ...board.keys(), ...next.keys()])) {
      const old = previous.get(path) ?? null;
      const recorded = board.get(path) ?? null;
      const desired = next.get(path) ?? null;
      if (sameBlob(old, desired) && sameBlob(recorded, desired)) continue;
      if (recorded || desired) pathOf(path.slice(name.length + 1));
      changes.push({ path, head: file(old), board: file(recorded), next: file(desired) });
      if (!staged) continue;
      const entries = staged.get(path) ?? [];
      const entry = entries[0] ?? null;
      // A missing entry can be stale. Keep unrelated or independently staged content.
      if (entries.length > 1 || (entry && entry.stage !== "0")) continue;
      if (entry && !sameBlob(entry, old) && !sameBlob(entry, recorded)) continue;
      if (!sameBlob(entry, desired)) index.push({ path, before: entry, after: desired });
    }
  }
  return { head, tip, names, index, worktree: planSkillWorktree(repo, changes, objectAlgorithm(tip), save.unfinished) };
}

const memoryBoardIds = new WeakMap();

function pendingRef(store) {
  if (store.path === ":memory:") {
    if (!memoryBoardIds.has(store)) memoryBoardIds.set(store, NodeCrypto.randomUUID());
    return `${PENDING_SAVE_REF}/${memoryBoardIds.get(store)}`;
  }
  // An ordinary directory move preserves the identity of the SQLite file.
  const { dev, ino, birthtimeNs } = NodeFS.statSync(store.path, { bigint: true });
  return `${PENDING_SAVE_REF}/${hash([String(dev), String(ino), String(birthtimeNs)])}`;
}

const scratchPath = (repo, ref, purpose) =>
  NodePath.join(repo, ".git", `turnless-skill-${purpose}-${NodePath.basename(ref)}`);

function pendingSaves(repo, ref) {
  if (!hasRepo(repo)) return [];
  return git(repo, ["for-each-ref", "--sort=-refname", "--format=%(refname) %(objectname)", `${ref}-save-*`])
    .trim().split("\n").filter(Boolean).map((line) => line.split(" "));
}

// A local ref pins the version tree and undo plan until SQLite commits.
function writePendingSave(repo, ref, plan, previous) {
  const blob = git(repo, ["hash-object", "-w", "--stdin"], { input: JSON.stringify(plan) }).trim();
  const tree = git(repo, ["mktree"], { input: `100644 blob ${blob}\tjournal\n` }).trim();
  const journal = git(repo, ["commit-tree", "--no-gpg-sign", tree, "-p", plan.tip, "-m", "Pending skill save"]).trim();
  git(repo, ["update-ref", ref, journal, previous ?? "0".repeat(journal.length)]);
  return journal;
}

function publishVersions(save) {
  const { repo, ref, head, tip } = save;
  if (!tip) return;
  const plan = planPublication(save);
  if (headOf(repo) !== head) throw Error("Skills repo HEAD changed during the save");
  // The Board transaction serializes publishers. Order by publication even
  // within one clock tick.
  const journalRef = `${ref}-save-${String(save.sequence + 1).padStart(12, "0")}-${NodeCrypto.randomUUID()}`;
  save.pending = [journalRef, writePendingSave(repo, journalRef, plan)];
  applySkillWorktree(repo, plan.worktree, {
    algorithm: objectAlgorithm(tip), staged: scratchPath(repo, ref, "write"),
    bytes: (path) => save.bytes.get(path), prepared: (path) => save.prepared.get(path),
  });
  updateSkillIndex(repo, plan);
  git(repo, ["update-ref", "HEAD", tip, head ?? "0".repeat(tip.length)]);
}

function clearPendingSave(repo, ref, journal) {
  git(repo, ["update-ref", "-d", ref, journal]);
}

function restorePendingSave(store, repo, ref, journalRef, journal, unfinished) {
  const plan = JSON.parse(git(repo, ["show", `${journal}:journal`]));
  if (
    tableExists(store, "turnless_skill_versions") &&
    store.db.prepare("SELECT 1 FROM turnless_skill_versions WHERE commit_sha=?").get(plan.tip)
  ) {
    clearPendingSave(repo, journalRef, journal);
    return;
  }

  const errors = [];
  // Compare-and-swap with the interrupted tip. Any intervening commit stays.
  const head = headOf(repo);
  if (head === plan.tip) {
    try {
      git(repo, plan.head ? ["update-ref", "HEAD", plan.head, plan.tip] : ["update-ref", "-d", "HEAD", plan.tip]);
    } catch (error) {
      errors.push(error);
    }
  }
  // A later commit can inherit an interrupted tip's bytes. Require the
  // Board's current version to agree with HEAD before skipping an undo.
  if (head && head !== plan.tip && head !== plan.head) {
    const trees = new Map();
    for (const name of plan.names) {
      const skill = skillNamed(store, name);
      if (!skill) continue;
      const current = findVersion(store, skill).commit_sha;
      const tree = treeEntries(repo, head, name);
      trees.set(name, [tree, current === head ? tree : treeEntries(repo, current, name)]);
    }
    const committed = (path, matches) =>
      trees.get(path.split("/", 1)[0])?.every((tree) => matches(tree.get(path)));
    plan.worktree = plan.worktree.filter(({ path, source, before, after }) => {
      const gitPath = source ?? path;
      const versions = trees.get(gitPath.split("/", 1)[0]);
      if (!versions) return true;
      const [headEntry, boardEntry] = versions.map((tree) => tree.get(gitPath));
      if (!sameBlob(headEntry, boardEntry)) return true;
      if (!headEntry) return before?.kind !== "file" || after?.kind === "file";
      const current = gitEntry(headEntry.mode, headEntry.blob);
      // A successful save may replace a path whose opening undo failed.
      // Once the Board has moved on, later edits are no longer ours to undo.
      if (before?.kind === "file" &&
          (before.blob !== current.blob || ((before.mode ^ current.mode) & 0o100) !== 0))
        return false;
      return after?.kind !== "file" || !sameBlob(after, current);
    });
    plan.index = plan.index.filter(({ path, after }) => !committed(path, (entry) => sameBlob(after, entry)));
  }

  const failed = new Set();
  try {
    applySkillWorktree(repo, plan.worktree, {
      algorithm: objectAlgorithm(plan.tip), staged: scratchPath(repo, ref, "write"), reverse: true,
      bytes: (_path, blob) => git(repo, ["cat-file", "blob", blob], { bytes: true }),
      onUndoError: (path) => failed.add(path),
    });
  } catch (error) {
    for (const { path, after } of plan.worktree) {
      if (!unfinished || !failed.has(path) || after?.kind !== "file") continue;
      const entries = unfinished.get(path) ?? [];
      entries.push(after);
      unfinished.set(path, entries);
    }
    errors.push(error);
  }
  updateSkillIndex(repo, plan, true);
  if (errors.length) {
    // Keep failed paths and their dependent file/directory transitions and case-only renames.
    // Index repair is best effort.
    const kept = [...failed].filter(Boolean);
    plan.worktree = plan.worktree.filter(({ path, exact }) =>
      kept.some((at) =>
        at === path ||
        at.startsWith(`${path}/`) ||
        path.startsWith(`${at}/`) ||
        (exact && at.toLowerCase() === path.toLowerCase())),
    );
    plan.index = [];
    writePendingSave(repo, journalRef, plan, journal);
    throw errors[0];
  }
  clearPendingSave(repo, journalRef, journal);
}

function clearPreparedFiles(repo, ref) {
  try {
    NodeFS.rmSync(scratchPath(repo, ref, "version"), { recursive: true, force: true });
  } catch {
    // Scratch cleanup is retried on the next save.
  }
}

function recoverPendingSaves(store, save) {
  const { repo, ref, unfinished } = save;
  clearPreparedFiles(repo, ref);
  let records;
  try {
    records = pendingSaves(repo, ref);
  } catch {
    // A prior process's unfinished work cannot veto a new save.
    return;
  }
  save.sequence = Number(records[0]?.[0].slice(ref.length).match(/^-save-(\d+)-/)?.[1] ?? 0);
  for (const [journalRef, journal] of records) {
    try {
      restorePendingSave(store, repo, ref, journalRef, journal, unfinished);
    } catch {
      // Retry failed I/O on a later save. Independent edits are skipped by
      // the undo and do not retain the record.
    }
  }
}

/** The whole folder at one commit: [{path, bytes, executable}]. */
function folderAt(repo, commit, name) {
  const entries = [...treeEntries(repo, commit, `${name}/`)].filter(([, { type }]) => type === "blob");
  if (!entries.length) return [];
  const batch = git(repo, ["cat-file", "--batch"], {
    input: entries.map(([, { blob }]) => blob).join("\n") + "\n",
    bytes: true,
  });
  let offset = 0;
  return entries.map(([path, { mode, blob }]) => {
    const end = batch.indexOf(10, offset);
    const [oid, type, length] = batch.subarray(offset, end).toString("ascii").split(" ");
    const size = Number(length);
    if (end < 0 || oid !== blob || type !== "blob" || !Number.isSafeInteger(size) ||
      size < 0 || batch[end + 1 + size] !== 10)
      throw Error("Skills repo: git returned an incomplete blob");
    const file = {
      path: path.slice(name.length + 1),
      bytes: batch.subarray(end + 1, end + 1 + size),
      executable: mode === "100755",
    };
    offset = end + 2 + size;
    recordedBlobs.set(file, blob);
    return file;
  }).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** One version's folder, checked against the hash the Board recorded for it. */
function contentAt(repo, skill, version) {
  if (!hasRepo(repo)) throw Error(`The skills repo at ${repo} is missing; skill ${skill.name} can't be read`);
  const files = folderAt(repo, version.commit_sha, skill.name);
  if (skillSha256(files) !== version.sha256)
    throw Error(
      `Skill ${skill.name} v${version.version} no longer matches its record (commit ${version.commit_sha.slice(0, 12)}); the repo was changed outside Turnless`,
    );
  return files;
}

const sameFolder = (a, b) => skillSha256(a) === skillSha256(b);

function commitMessage(store, principal, name, version, reason, extra = []) {
  return [reason, "", `Skill: ${name} v${version}`, `By: ${actorName(store, principal.actor)}`, ...extra, ""].join(
    "\n",
  );
}

/** Records a new version prepared for publication by the command transaction. */
function addVersion(store, principal, save, skill, name, files, { reason, kind, fromVersion = null, proposal = null }) {
  const version = skill ? skill.version + 1 : 1;
  const extra = [
    ...(fromVersion !== null ? [`Back to: v${fromVersion}`] : []),
    ...(proposal !== null ? [`Proposal: #${proposal}`] : []),
  ];
  const commit = prepareVersion(
    save,
    name,
    skill && findVersion(store, skill),
    files,
    commitMessage(store, principal, name, version, reason, extra),
  );
  const now = store.now();
  store.db
    .prepare("INSERT INTO turnless_skill_versions VALUES(?,?,?,?,?,?,?,?,?,?,?)")
    .run(name, version, commit, skillSha256(files), reason, kind, fromVersion, proposal, principal.actor, actorName(store, principal.actor), now);
  if (skill) store.db.prepare("UPDATE turnless_skills SET version=?, updated_at=? WHERE name=?").run(version, now, name);
  return { version, commit };
}

function versionView(row) {
  return {
    version: row.version,
    reason: row.reason,
    kind: row.kind,
    ...(row.from_version !== null ? { backTo: row.from_version } : {}),
    ...(row.proposal !== null ? { proposal: row.proposal } : {}),
    by: row.actor_name,
    at: row.created_at,
    commit: row.commit_sha,
    sha256: row.sha256,
  };
}

function proposalView(row) {
  return {
    proposal: row.number,
    skill: row.skill,
    state: row.state,
    baseVersion: row.base_version,
    reason: row.reason,
    ...(row.run_id ? { run: row.run_id } : {}),
    by: row.actor_name,
    at: row.created_at,
    ...(row.state !== "open"
      ? {
          decidedBy: row.decided_by_name,
          decidedAt: row.decided_at,
          ...(row.decided_reason ? { decidedReason: row.decided_reason } : {}),
          ...(row.version !== null ? { version: row.version } : {}),
        }
      : {}),
  };
}

/** Text that round-trips as UTF-8, with binary files identified separately. */
function textOf(bytes) {
  if (bytes.includes(0)) return null;
  const value = bytes.toString("utf8");
  return Buffer.from(value).equals(bytes) ? value : null;
}

function fullProposalChanges({ files, remove }) {
  return {
    files: files.map((file) => {
      const content = textOf(file.bytes);
      return content === null
        ? { path: file.path, bytes: file.bytes.length, sha256: sha(file.bytes) }
        : { path: file.path, text: content, ...(file.executable ? { executable: true } : {}) };
    }),
    remove,
  };
}

/** Compare the replacement without writing a commit or touching the skills repo. */
function changedLines(before, after) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-skill-diff-"));
  try {
    NodeFS.writeFileSync(NodePath.join(dir, "before"), before);
    NodeFS.writeFileSync(NodePath.join(dir, "after"), after);
    const diff = NodeChildProcess.spawnSync("git", [
      "diff", "--no-index", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=0",
      "--", "before", "after",
    ], {
      cwd: dir,
      env: gitEnv(dir),
      encoding: "utf8",
      maxBuffer: 4 * FOLDER_MAX_BYTES,
    });
    if (diff.status !== 0 && diff.status !== 1) throw Error("Could not compare the proposed skill text");
    const start = diff.stdout.indexOf("\n@@ ");
    return start < 0 ? "" : diff.stdout.slice(start + 1);
  } finally {
    NodeFS.rmSync(dir, { recursive: true });
  }
}

function readProposal(store, input, repo) {
  const proposal = findProposal(store, input.proposal);
  const changes = changeFromJson(JSON.parse(proposal.changes));
  const view = proposalView(proposal);
  if (input.full === true) return { ...view, changes: fullProposalChanges(changes) };

  const skill = findSkill(store, proposal.skill);
  // Acceptance applies the submitted replacement files to the current version.
  // For an accepted proposal, show what changed in the version it made.
  let comparedVersion = proposal.base_version;
  if (proposal.state === "open") comparedVersion = skill.version;
  if (proposal.state === "accepted") comparedVersion = proposal.version - 1;
  const priorFiles = new Map(
    contentAt(repo, skill, findVersion(store, skill, comparedVersion)).map((file) => [file.path, file]),
  );
  const files = changes.files.map((file) => {
    const prior = priorFiles.get(file.path);
    const before = prior ? textOf(prior.bytes) : "";
    const after = textOf(file.bytes);
    const patch = before !== null && after !== null && before !== after
      ? changedLines(before, after)
      : "";
    return {
      ...fileView(file),
      change: prior ? "replace" : "add",
      ...(prior ? { wasExecutable: prior.executable } : {}),
      ...(before === null || after === null ? { binary: true } : {}),
      ...(patch ? { patch } : {}),
    };
  });
  return { ...view, comparedVersion, changes: { files, remove: changes.remove } };
}

function summary(store, skill) {
  const latest = findVersion(store, skill);
  return {
    name: skill.name,
    owner: skill.owner_seat ?? skill.owner,
    ownerName: skill.owner_name ?? skill.owner,
    version: skill.version,
    commit: latest.commit_sha,
    sha256: latest.sha256,
    reason: latest.reason,
    ...(skill.copy_id ? { copyId: skill.copy_id } : {}),
    updatedAt: skill.updated_at,
    openProposals: store.db
      .prepare("SELECT count(*) AS n FROM turnless_skill_proposals WHERE skill=? AND state='open'")
      .get(skill.name).n,
  };
}

function wakeOwner(store, principal, skill, eventId, body) {
  if (!skill.owner || isOwner(principal, skill)) return;
  queueMessage(store, {
    id: `${ISSUE_WAKE_PREFIX}${hash([eventId, skill.owner])}`,
    title: `Skill ${skill.name}`.slice(0, 200),
    body,
    author: principal.actor,
    recipient: skill.owner,
    projectId: skill.owner_project ?? principal.projectId,
    senderProjectId: principal.projectId,
    metadata: { skill: skill.name },
  });
}

const reasonOf = (value, fallback) => (value === undefined ? fallback : text(value, "reason", REASON_MAX));

/** Makes a new skill at version 1. */
function makeSkill(store, principal, save, { name, files, reason, kind, owner, copyId = null }) {
  if (store.db.prepare("SELECT 1 FROM turnless_skills WHERE name=?").get(name))
    throw Error(`Skill ${name} already exists; change it with skills.update`);
  if (copyId !== null && store.db.prepare("SELECT 1 FROM turnless_skills WHERE copy_id=?").get(copyId))
    throw Error(`Skill copy ${copyId} is already a skill with versions`);
  const who = ownerOf(store, principal, owner);
  requireWorkflowOwnerSelf(principal, name, who);
  const now = store.now();
  store.db
    .prepare("INSERT INTO turnless_skills VALUES(?,?,?,?,?,?,1,?,?,?,?)")
    .run(name, principal.projectId, who.actor, who.id ?? null, who.title ?? null, who.projectId ?? null, copyId, principal.actor, now, now);
  addVersion(store, principal, save, null, name, files, { reason, kind });
  const skill = findSkill(store, name);
  if (who.actor !== principal.actor)
    wakeOwner(
      store,
      principal,
      skill,
      `create:${name}`,
      `${actorName(store, principal.actor)} made skill ${name} and you own it. Read it with skills.read {id:"${name}"}; you accept or decline its proposals.`,
    );
  return summary(store, skill);
}

// ---- Commands ----

function create(store, principal, input, _repo, save) {
  const name = nameOf(input.name);
  const changes = changesOf(input);
  const files = checkFolder(changes.files);
  const reason = reasonOf(input.reason, "First version");
  return once(
    store,
    principal,
    input.key,
    "skills.create",
    { name, sha256: skillSha256(files), reason, owner: input.owner ?? null },
    () => makeSkill(store, principal, save, { name, files, reason, kind: "create", owner: input.owner }),
  );
}

/** Reads a folder from disk as skill files; refuses links and anything too big. */
export function readSkillFolder(folder) {
  const files = [];
  let bytes = 0;
  const walk = (dir, prefix) => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name === ".git" || entry.name === ".DS_Store") continue;
      const at = NodePath.join(dir, entry.name);
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw Error(`${at} is a link; a skill folder holds plain files`);
      if (entry.isDirectory()) walk(at, path);
      else if (entry.isFile()) {
        const stat = NodeFS.statSync(at);
        bytes += stat.size;
        if (bytes > FOLDER_MAX_BYTES) throw Error(`${folder} is over ${FOLDER_MAX_BYTES} bytes`);
        if (files.length >= FOLDER_MAX_FILES) throw Error(`${folder} has over ${FOLDER_MAX_FILES} files`);
        files.push({ path: pathOf(path), bytes: NodeFS.readFileSync(at), executable: (stat.mode & 0o111) !== 0 });
      }
    }
  };
  walk(folder, "");
  return checkFolder(files);
}

function readImport(path, name) {
  let stat;
  try {
    stat = NodeFS.statSync(path);
  } catch {
    throw Error(`Nothing at ${path}`);
  }
  let found;
  if (stat.isFile()) {
    if (!/\.(md|markdown)$/i.test(path)) throw Error("skills.import takes a skill folder or a markdown file");
    found = [
      {
        name: name ?? NodePath.basename(path).replace(/\.(md|markdown)$/i, "").toLowerCase(),
        files: checkFolder([{ path: SKILL_FILE, bytes: NodeFS.readFileSync(path), executable: false }]),
        from: path,
      },
    ];
  } else if (NodeFS.existsSync(NodePath.join(path, SKILL_FILE))) {
    found = [{ name: name ?? NodePath.basename(path), files: readSkillFolder(path), from: path }];
  } else {
    if (name !== undefined) throw Error(`${path} has no SKILL.md; name only goes with a single skill`);
    found = NodeFS.readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && NodeFS.existsSync(NodePath.join(path, entry.name, SKILL_FILE)))
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .map((entry) => ({
        name: entry.name,
        files: readSkillFolder(NodePath.join(path, entry.name)),
        from: NodePath.join(path, entry.name),
      }));
    if (found.length === 0) throw Error(`${path} holds no SKILL.md and no folders with one`);
  }
  return found.map((skill) => ({ ...skill, name: nameOf(skill.name) }));
}

/**
 * skills.import: a folder holding SKILL.md (with its scripts and other files)
 * becomes a skill at version 1; a folder of such folders imports each one. A
 * single .md file becomes a skill whose folder is just that SKILL.md. The
 * adapter passes `copy` (a settings skill copy's files) to import that copy, and
 * `copyIds` (name -> settings copy id) so a folder named like an existing copy
 * becomes that copy's versioned skill: roles that hold the copy keep it.
 */
function importSkill(store, principal, input, _repo, save) {
  if (input.copy !== undefined) {
    const name = nameOf(input.name ?? input.copy.name);
    const files = checkFolder(inputFiles(input.copy.files));
    const reason = reasonOf(input.reason, `Imported from skill copy ${input.copy.id}`);
    return once(
      store,
      principal,
      input.key,
      "skills.import",
      { copy: input.copy.id, name, sha256: skillSha256(files), reason, owner: input.owner ?? null },
      () => ({
        imported: [
          makeSkill(store, principal, save, { name, files, reason, kind: "import", owner: input.owner, copyId: input.copy.id }),
        ],
        skipped: [],
      }),
    );
  }
  const path = typeof input.path === "string" ? input.path.trim() : "";
  if (!NodePath.isAbsolute(path)) throw Error("skills.import takes the absolute path of a skill folder (with SKILL.md)");
  return once(
    store,
    principal,
    input.key,
    "skills.import",
    { path, name: input.name, reason: input.reason ?? null, owner: input.owner ?? null },
    () => {
      const skills = readImport(path, input.name);
      const imported = [];
      const skipped = [];
      for (const skill of skills) {
        if (skills.length > 1 && store.db.prepare("SELECT 1 FROM turnless_skills WHERE name=?").get(skill.name)) {
          skipped.push({ name: skill.name, why: "already a skill; change it with skills.update" });
          continue;
        }
        const copyId = input.copyIds?.[skill.name];
        const linkable =
          typeof copyId === "string" &&
          !store.db.prepare("SELECT 1 FROM turnless_skills WHERE copy_id=?").get(copyId);
        imported.push(
          makeSkill(store, principal, save, {
            name: skill.name,
            files: skill.files,
            reason: reasonOf(input.reason, `Imported from ${skill.from}`),
            kind: "import",
            owner: input.owner,
            ...(linkable ? { copyId } : {}),
          }),
        );
      }
      return { imported, skipped };
    },
    (previous) => ({
      path,
      // Older receipts hashed the source. Completed imports record those hashes
      // in the result, but a skipped folder's hash can only come from the source.
      digest: previous.skipped.length
        ? readImport(path, input.name).map((skill) => [skill.name, skillSha256(skill.files)])
        : previous.imported.map((skill) => [
            input.name == null ? skill.name : nameOf(input.name),
            skill.sha256,
          ]),
      reason: input.reason ?? null,
      owner: input.owner ?? null,
    }),
  );
}

function currentFiles(store, repo, skill) {
  return contentAt(repo, skill, findVersion(store, skill));
}

function update(store, principal, input, repo, save) {
  const changes = changesOf(input);
  const hasChanges = changes.files.length > 0 || changes.remove.length > 0;
  if (!hasChanges && input.owner === undefined)
    throw Error("skills.update needs text, files, remove or owner");
  const reason = hasChanges ? text(input.reason, "reason", REASON_MAX) : (input.reason ?? null);
  const skill = findSkill(store, input.skill);
  return once(
    store,
    principal,
    input.key,
    "skills.update",
    { skill: skill.name, changes: hash(changeJson(changes)), reason, owner: input.owner ?? null },
    () => {
      requireOwner(principal, skill, "change it");
      const owner = input.owner === undefined ? null : ownerOf(store, principal, input.owner);
      if (owner) requireWorkflowOwnerSelf(principal, skill.name, owner);
      let made = null;
      if (hasChanges) {
        const current = currentFiles(store, repo, skill);
        const next = applyChanges(current, changes);
        if (sameFolder(current, next)) throw Error(`That is skill ${skill.name} v${skill.version} already; nothing changed`);
        made = addVersion(store, principal, save, skill, skill.name, next, { reason, kind: "update" });
      }
      if (owner) {
        store.db
          .prepare("UPDATE turnless_skills SET owner=?, owner_seat=?, owner_name=?, owner_project=?, updated_at=? WHERE name=?")
          .run(owner.actor, owner.id ?? null, owner.title ?? null, owner.projectId ?? null, store.now(), skill.name);
        wakeOwner(
          store,
          principal,
          findSkill(store, skill.name),
          `owner:${skill.name}:${key(input.key)}:${principal.actor}`,
          `${actorName(store, principal.actor)} made you the owner of skill ${skill.name}. Read it with skills.read {id:"${skill.name}"}; you accept or decline its proposals.`,
        );
      }
      return { ...summary(store, findSkill(store, skill.name)), ...(made ? { changed: true } : {}) };
    },
  );
}

function revert(store, principal, input, repo, save) {
  const reason = text(input.reason, "reason", REASON_MAX);
  const skill = findSkill(store, input.skill);
  const target = findVersion(store, skill, input.version);
  return once(store, principal, input.key, "skills.revert", { skill: skill.name, version: target.version, reason }, () => {
    requireOwner(principal, skill, "take it back to an earlier version");
    const old = contentAt(repo, skill, target);
    if (sameFolder(old, currentFiles(store, repo, skill)))
      throw Error(`Skill ${skill.name} v${skill.version} already matches v${target.version}; nothing changed`);
    addVersion(store, principal, save, skill, skill.name, old, { reason, kind: "revert", fromVersion: target.version });
    return { ...summary(store, findSkill(store, skill.name)), changed: true };
  });
}

function propose(store, principal, input) {
  const reason = text(input.reason, "reason", REASON_MAX);
  const skill = findSkill(store, input.skill);
  const changes = changesOf(input);
  if (changes.files.length === 0 && changes.remove.length === 0)
    throw Error("A proposal needs a change: the new SKILL.md text, files to add or replace, or files to remove");
  // A run proposing is tagged with itself; a character may name one of its own runs.
  let run = principal.agentRunId ?? null;
  if (run === null && input.run !== undefined) {
    const row =
      tableExists(store, "turnless_agent_runs") &&
      store.db.prepare("SELECT owner FROM turnless_agent_runs WHERE run_id=?").get(String(input.run));
    if (!row || row.owner !== principal.nativeThreadId) throw Error(`No agent run ${JSON.stringify(input.run)} of yours`);
    run = String(input.run);
  }
  const json = changeJson(changes);
  return once(store, principal, input.key, "skills.propose", { skill: skill.name, changes: hash(json), reason, run }, () => {
    const { lastInsertRowid } = store.db
      .prepare(
        `INSERT INTO turnless_skill_proposals(skill,base_version,reason,changes,run_id,actor,actor_name,state,created_at)
        VALUES(?,?,?,?,?,?,?,'open',?)`,
      )
      .run(skill.name, skill.version, reason, JSON.stringify(json), run, principal.actor, actorName(store, principal.actor), store.now());
    const number = Number(lastInsertRowid);
    wakeOwner(
      store,
      principal,
      skill,
      `proposal:${number}`,
      `${actorName(store, principal.actor)} proposes a change to skill ${skill.name} (v${skill.version}), which you own: ${reason}\nSee changed lines with skills.proposal {proposal: ${number}}; accept with skills.accept {key, proposal: ${number}} or decline with skills.decline {key, proposal: ${number}, reason}.`,
    );
    return { ...proposalView(findProposal(store, number)), changes: fullProposalChanges(changes) };
  });
}

function decide(store, principal, input, repo, accept, save) {
  const proposal = findProposal(store, input.proposal);
  const reason = accept
    ? input.reason === undefined
      ? null
      : text(input.reason, "reason", REASON_MAX)
    : text(input.reason, "reason", REASON_MAX);
  const command = accept ? "skills.accept" : "skills.decline";
  const decision = once(store, principal, input.key, command, { proposal: proposal.number, reason }, () => {
    const skill = findSkill(store, proposal.skill);
    requireOwner(principal, skill, accept ? "accept its proposals" : "decline its proposals");
    if (proposal.state !== "open") throw Error(`Proposal #${proposal.number} is already ${proposal.state}`);
    let version = null;
    if (accept) {
      const current = currentFiles(store, repo, skill);
      const next = applyChanges(current, changeFromJson(JSON.parse(proposal.changes)));
      if (sameFolder(current, next))
        throw Error(`Skill ${skill.name} v${skill.version} already says this; decline proposal #${proposal.number} instead`);
      ({ version } = addVersion(store, principal, save, skill, skill.name, next, {
        reason: proposal.reason,
        kind: "accept",
        proposal: proposal.number,
      }));
    }
    store.db
      .prepare(
        `UPDATE turnless_skill_proposals SET state=?, decided_by=?, decided_by_name=?, decided_reason=?, version=?, decided_at=?
        WHERE number=?`,
      )
      .run(accept ? "accepted" : "declined", principal.actor, actorName(store, principal.actor), reason, version, store.now(), proposal.number);
    return {
      ...proposalView(findProposal(store, proposal.number)),
      current: summary(store, findSkill(store, skill.name)),
      ...(accept ? { changed: true } : {}),
    };
  });
  // Old retry receipts may still include full replacement files.
  delete decision.changes;
  return decision;
}

export function listSkills(store) {
  if (!tableExists(store, "turnless_skills")) return { skills: [] };
  return {
    skills: store.db
      .prepare("SELECT * FROM turnless_skills ORDER BY name")
      .all()
      .map((skill) => summary(store, skill)),
  };
}

/** File metadata without its contents. */
const fileView = (file) => {
  return textOf(file.bytes) !== null
    ? { path: file.path, sha256: sha(file.bytes), bytes: file.bytes.length, ...(file.executable ? { executable: true } : {}) }
    : { path: file.path, sha256: sha(file.bytes), bytes: file.bytes.length, binary: true };
};

/** skills.read on a skill with versions: one file (SKILL.md by default) at a version, plus its story. */
export function readSkill(store, input, repo) {
  const skill = findSkill(store, input.skill);
  const version = findVersion(store, skill, input.version);
  const files = contentAt(repo, skill, version);
  const path = input.path ?? SKILL_FILE;
  const file = files.find((entry) => entry.path === path);
  if (!file) throw Error(`Skill ${skill.name} v${version.version} has no file ${path}`);
  const content = file.bytes.toString("utf8");
  if (!Buffer.from(content).equals(file.bytes) || file.bytes.includes(0))
    throw Error(`${path} is binary; it reaches a run inside the skill's pinned folder`);
  return {
    name: skill.name,
    owner: skill.owner_seat ?? skill.owner,
    ownerName: skill.owner_name ?? skill.owner,
    version: version.version,
    current: skill.version,
    commit: version.commit_sha,
    sha256: version.sha256,
    reason: version.reason,
    path,
    content,
    files: files.map(fileView),
    history: store.db
      .prepare("SELECT * FROM turnless_skill_versions WHERE skill=? ORDER BY version DESC LIMIT 50")
      .all(skill.name)
      .map(versionView),
    proposals: store.db
      .prepare("SELECT * FROM turnless_skill_proposals WHERE skill=? ORDER BY (state='open') DESC, number DESC LIMIT 20")
      .all(skill.name)
      .map(proposalView),
  };
}

const parseList = (json) => {
  try {
    const value = JSON.parse(json ?? "null");
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
};

/** skills.runs: the runs handed this skill, newest first, with version, tokens, guesses and any capacity hold. */
export function skillRuns(store, input) {
  const skill = findSkill(store, input.skill);
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw Error("Limit must be 1–500");
  if (!tableExists(store, "turnless_agent_runs")) return { skill: skill.name, runs: [] };
  const columns = new Set(store.db.prepare("PRAGMA table_info(turnless_agent_runs)").all().map((c) => c.name));
  if (!columns.has("skill_version")) return { skill: skill.name, runs: [] };
  const runs = store.db
    .prepare(
      `SELECT * FROM turnless_agent_runs WHERE (skill_name=? AND skill_version IS NOT NULL
        OR ${columns.has("chain") ? "json_extract(chain,'$.staged.skill')" : "NULL"}=?)
      ORDER BY started_at DESC, rowid DESC LIMIT ?`,
    )
    .all(skill.name, skill.name, limit)
    .map((run) => {
      const result = recordedRunResult(run.done);
      const chain = run.chain ? JSON.parse(run.chain) : null;
      const stage = stageLabel(chain);
      const held = agentRunHold(store, run);
      return {
        run: run.run_id,
        version: run.skill_name === skill.name ? run.skill_version : chain.staged.version,
        ...(stage ? { stage, list: { skill: chain.staged.skill, version: chain.staged.version } } : {}),
        by: run.owner,
        byName: actorName(store, run.owner),
        startedAt: run.started_at,
        endedAt: run.ended_at,
        state: run.ended_at === null ? "running" : run.end_reason === "finished" ? "finished" : "stopped",
        ...(run.end_reason && run.end_reason !== "finished" ? { reason: run.end_reason } : {}),
        ...(held === null ? {} : { held }),
        ...(run.issue !== null && run.issue !== undefined ? { issue: run.issue } : {}),
        tokens: run.tokens ?? null,
        ...(run.tokens_note ? { tokensNote: run.tokens_note } : {}),
        ...tokenPartsView(run),
        guesses: parseList(run.guesses),
        made: parseList(run.made),
        ...(result === undefined ? {} : { result }),
      };
    });
  return { skill: skill.name, current: skill.version, runs };
}

const commands = {
  "skills.create": create,
  "skills.import": importSkill,
  "skills.update": update,
  "skills.revert": revert,
  "skills.propose": (store, principal, input) => propose(store, principal, input),
  "skills.proposal": (store, _principal, input, repo) => readProposal(store, input, repo),
  "skills.accept": (store, principal, input, repo, save) => decide(store, principal, input, repo, true, save),
  "skills.decline": (store, principal, input, repo) => decide(store, principal, input, repo, false),
  "skills.runs": (store, _principal, input) => skillRuns(store, input),
};

/** Commands this module runs; skills.list and skills.read are shared with skill copies (see the adapter). */
export const SKILL_COMMANDS = Object.keys(commands);
/** Commands safe to run with a read-only Board store. */
export const SKILL_READ_COMMANDS = ["skills.proposal", "skills.runs"];
/** Commands that can publish a skill version. */
export const SKILL_VERSION_COMMANDS = [
  "skills.create",
  "skills.import",
  "skills.update",
  "skills.revert",
  "skills.accept",
];
/** Commands that only the skill's owner may run: never from an agent run. */
export const SKILL_OWNER_COMMANDS = [...SKILL_VERSION_COMMANDS, "skills.decline"];

const activeSkillSaves = new WeakMap();

/** Owns the Board COMMIT so a refusal can restore any published Git state. */
export function withSkillTransaction(store, repo, run) {
  if (store.transactionDepth) throw Error("Skill saves require the outer Board transaction");
  const save = { repo, ref: pendingRef(store), sequence: 0, versions: new Map(), bytes: new Map(), prepared: new Map(), unfinished: new Map() };
  let result;
  try {
    result = store.tx(() => {
      recoverPendingSaves(store, save);
      activeSkillSaves.set(store, save);
      try {
        const value = run();
        publishVersions(save);
        return value;
      } finally {
        activeSkillSaves.delete(store);
        if (save.head !== undefined) clearPreparedFiles(repo, save.ref);
      }
    });
  } catch (error) {
    if (save.pending) {
      const [journalRef, journal] = save.pending;
      try {
        // Another process on the Board may already have recovered this save.
        store.tx(() => {
          if (!pendingSaves(repo, save.ref).some(([ref, oid]) => ref === journalRef && oid === journal)) return;
          restorePendingSave(store, repo, save.ref, journalRef, journal);
        });
      } catch (cause) {
        // Keep the original refusal as well as the recovery error.
        error.cause = error.cause === undefined ? cause : new AggregateError([error.cause, cause]);
      }
    }
    throw error;
  }
  if (save.pending) {
    try {
      clearPendingSave(repo, ...save.pending);
    } catch {
      // The Board receipt determines the outcome if cleanup is retried.
    }
  }
  return result;
}

/**
 * Runs one skills.* command. `repo` is the skills repo path; the adapter
 * supplies the principal (and `agentRunId` when an agent run is calling).
 */
export function executeSkillCommand(store, principal, input, repo) {
  const run = commands[input?.command];
  if (!run) throw Error("Unsupported skills command");
  if (SKILL_READ_COMMANDS.includes(input.command)) return run(store, principal, input, repo);
  const execute = () => {
    installSkillSchema(store);
    return run(store, principal, input, repo, activeSkillSaves.get(store));
  };
  if (activeSkillSaves.has(store)) return execute();
  return SKILL_VERSION_COMMANDS.includes(input.command)
    ? withSkillTransaction(store, repo, execute)
    : store.tx(execute);
}

// ---- agent.run ----

/** The exact skill version a run is handed: name, version, commit, hash and every file. */
export function skillForRun(store, { skill, version }, repo) {
  const row = findSkill(store, skill);
  const pinned = findVersion(store, row, version);
  return {
    name: row.name,
    version: pinned.version,
    commit: pinned.commit_sha,
    sha256: pinned.sha256,
    files: contentAt(repo, row, pinned),
  };
}

/** The run's closing instructions: guesses and files on the record, changes as a proposal. */
// A run that stays with its work hands back through agent.done instead of its final message;
// a review run hands back its verdict.
export const skillWriteBack = (name, versioned, stays = false, reviews = false) =>
  [
    ...(versioned
      ? [
          `If skill ${name} was wrong or left out something the next run should know, propose the change before you end: skills.propose {key, skill: "${name}", reason, text: the full new SKILL.md, files: [{path, text}], remove: [paths]} (give only what changes). Its owner accepts or declines.`,
        ]
      : []),
    reviews
      ? `When your review is done, call turnless agent.done {verdict: "passed" or "back", reasons: [each thing the maker must fix; needed for "back"], evidence: [each check you ran and what it showed]} and end your turn. Your verdict goes to the character who owns this work.`
      : stays
      ? `When the work is done, call turnless agent.done {output, evidence: [what shows it works], guessed: [each thing you had to guess rather than knew; [] for nothing], made: [each file you made]} and end your turn.`
      : `End your final message with one "Guessed: <what>" line for each thing you had to guess rather than knew (or "Guessed: nothing"), and one "Made: <path>" line for each file you made.`,
  ].join("\n");
