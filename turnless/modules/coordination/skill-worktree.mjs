// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Plan and apply the working-file changes of a skill save, preserving files
// outside the plan and retaining enough information to undo an interrupted write.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

function stat(file) {
  return NodeFS.lstatSync(file, { throwIfNoEntry: false });
}

const parent = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const kind = (entry) => entry?.kind;
const fileMatches = (a, b) =>
  a?.kind === "file" &&
  b?.kind === "file" &&
  a.blob === b.blob &&
  ((a.mode ^ b.mode) & 0o100) === 0;
const same = (a, b) =>
  a === b || (kind(a) === kind(b) && a?.mode === b?.mode && a?.blob === b?.blob);

class WorkingChange extends Error {}

function conflict(path) {
  throw new WorkingChange(`Skill save would overwrite a working change at ${path}`);
}

function reader(repo, algorithm) {
  function info(path, exact) {
    const at = NodePath.join(repo, path);
    const entry = stat(at);
    if (entry && exact && !NodeFS.readdirSync(NodePath.dirname(at)).includes(NodePath.basename(at)))
      return undefined;
    return entry;
  }

  function read(path, exact = false) {
    if (parent(path) && !readDirectory(parent(path))) return null;
    const entry = info(path, exact);
    if (!entry) return null;
    const mode = entry.mode & 0o777;
    if (entry.isDirectory()) return { kind: "directory", mode };
    if (!entry.isFile()) conflict(path);
    const bytes = NodeFS.readFileSync(NodePath.join(repo, path));
    const blob = NodeCrypto.createHash(algorithm)
      .update(`blob ${bytes.length}\0`)
      .update(bytes)
      .digest("hex");
    return { kind: "file", mode, blob };
  }

  function readDirectory(path) {
    if (parent(path) && !readDirectory(parent(path))) return false;
    const entry = info(path, false);
    if (!entry || entry.isFile()) return false;
    if (!entry.isDirectory()) conflict(path);
    return true;
  }

  return { read, readDirectory };
}

// Resolve existing parent spellings on a folding filesystem. A missing path
// on a case-sensitive disk has no alias. Never resolve through symlinks.
function workingPaths(repo) {
  const roots = new Map([["", { path: "", directory: true }]]);
  const names = new Map();
  function resolve(path) {
    if (roots.has(path)) return roots.get(path);
    const folder = resolve(parent(path));
    let leaf = path.slice(path.lastIndexOf("/") + 1);
    const entry = folder.directory ? stat(NodePath.join(repo, folder.path, leaf)) : undefined;
    if (entry) {
      if (!names.has(folder.path)) {
        const listing = NodeFS.readdirSync(NodePath.join(repo, folder.path));
        names.set(folder.path, new Set(listing));
      }
      const listing = names.get(folder.path);
      if (!listing.has(leaf)) {
        const folded = leaf.toLowerCase();
        leaf = [...listing].find((name) => name.toLowerCase() === folded) ?? leaf;
      }
    }
    const result = {
      path: folder.path ? `${folder.path}/${leaf}` : leaf,
      directory: entry?.isDirectory() ?? false,
    };
    roots.set(path, result);
    return result;
  }
  return resolve;
}

/** Build the complete undo plan before touching any working path. */
export function planSkillWorktree(repo, changes, algorithm, unfinished = new Map()) {
  const { read } = reader(repo, algorithm);
  const resolve = workingPaths(repo);
  const plan = new Map();
  const seen = new Map();
  const paths = new Map();
  const spellings = new Set();
  const caseRenames = new Set();
  const caseKey = (path) =>
    path.slice(0, path.lastIndexOf("/") + 1) + path.split("/").at(-1).toLowerCase();

  for (const change of changes) {
    const folder = resolve(parent(change.path)).path;
    const leaf = change.path.split("/").at(-1);
    const path = folder ? `${folder}/${leaf}` : leaf;
    const prior = paths.get(path);
    // Different spellings of an existing parent can refer to one working file.
    if (prior && (!prior.next || !change.next)) {
      paths.set(path, {
        path,
        head: prior.head ?? change.head,
        board: prior.board ?? change.board,
        next: prior.next ?? change.next,
        source: change.next ? change.path : prior.source,
      });
      continue;
    }
    if (prior) conflict(change.path);
    paths.set(path, { ...change, path, source: change.path });
    const key = caseKey(path);
    if (spellings.has(key)) caseRenames.add(key);
    spellings.add(key);
  }

  const readOnce = (path) => {
    if (!seen.has(path)) seen.set(path, read(path, caseRenames.has(caseKey(path))));
    return seen.get(path);
  };

  for (const { path, source, head, board, next } of paths.values()) {
    // Paths found only in an ahead Git tree become drafts if the new version omits them.
    if (next === null && board === null) continue;
    const before = readOnce(path);
    if (fileMatches(before, next)) continue;
    // A version can reconcile an ahead Git tree without taking ownership of a
    // working file this command didn't change in the Board snapshot.
    if (next && fileMatches(board, next)) continue;
    if (
      kind(before) === "file" &&
      before.blob !== next?.blob &&
      !fileMatches(before, head) &&
      !fileMatches(before, board) &&
      !unfinished.get(path)?.some((entry) => same(before, entry))
    )
      conflict(path);
    if (next !== null || kind(before) === "file") {
      const at = kind(before) === "directory" ? resolve(path).path : path;
      const exact = caseRenames.has(caseKey(path));
      plan.set(at, {
        path: at,
        before,
        after: next,
        ...(source !== at && { source }),
        ...(exact && { exact }),
      });
    }
  }

  // A file can become a directory if the blocking file was part of the save.
  for (const entry of plan.values()) {
    if (kind(entry.after) !== "file") continue;
    for (let path = parent(entry.path); path; path = parent(path)) {
      const before = readOnce(path);
      if (kind(before) === "directory") continue;
      if (before !== null && plan.get(path)?.after !== null) conflict(path);
      plan.set(path, {
        path,
        before,
        after: { kind: "directory", mode: 0o777 & ~process.umask() },
      });
    }
  }

  // A directory can become a file only when every file inside is already
  // scheduled for removal. Even an ignored draft prevents the transition.
  function removeDirectory(path) {
    for (const name of NodeFS.readdirSync(NodePath.join(repo, path))) {
      const child = `${path}/${name}`;
      const before = readOnce(child);
      if (kind(before) === "directory") {
        removeDirectory(child);
        plan.set(child, { path: child, before, after: null });
      } else if (plan.get(child)?.after !== null) {
        conflict(child);
      }
    }
  }
  for (const entry of plan.values())
    if (kind(entry.before) === "directory" && kind(entry.after) === "file")
      removeDirectory(entry.path);

  return [...plan.values()].filter(({ before, after }) => !same(before, after));
}

/** Every file replacement is atomic. Undo visits every path even if one has moved on. */
export function applySkillWorktree(
  repo,
  plan,
  { algorithm, staged, bytes, prepared, reverse = false, onUndoError },
) {
  const { read, readDirectory } = reader(repo, algorithm);
  const errors = [];
  const failed = new Set();
  function retry(path) {
    failed.add(path);
    onUndoError?.(path);
  }
  function step(path, run) {
    if (!reverse) return run();
    try {
      return run();
    } catch (error) {
      if (error instanceof WorkingChange) return;
      retry(path);
      errors.push(error);
    }
  }

  step(null, () => NodeFS.rmSync(staged, { force: true }));
  const ordered = plan
    .map(({ path, before, after, exact, source }) => ({
      path,
      source: source ?? path,
      exact,
      from: reverse ? after : before,
      to: reverse ? before : after,
    }))
    .sort((a, b) => a.path.split("/").length - b.path.split("/").length);

  for (const { path, from, to, exact } of ordered.toReversed()) {
    if (from === null || kind(from) === kind(to)) continue;
    step(path, () => {
      const actual = read(path, exact);
      if (actual === null || same(actual, to)) return;
      if (!same(actual, from)) {
        if (reverse) return;
        conflict(path);
      }
      const at = NodePath.join(repo, path);
      if (kind(actual) === "directory") {
        if (reverse && NodeFS.readdirSync(at).length) return;
        NodeFS.rmdirSync(at);
      } else NodeFS.unlinkSync(at);
    });
  }

  for (const { path, source, from, to, exact } of ordered) {
    if (to === null) continue;
    step(path, () => {
      const actual = read(path, exact);
      if (same(actual, to)) return;
      if (
        (actual !== null && (!same(actual, from) || kind(actual) !== kind(to))) ||
        (exact && actual === null && read(path) !== null) ||
        // A missing same-kind replacement is a later deletion. A kind
        // transition can be between removal and creation, including on retry.
        (reverse && actual === null && kind(from) === kind(to))
      ) {
        if (reverse) return;
        conflict(path);
      }
      const at = NodePath.join(repo, path);
      if (reverse && actual === null && parent(path) && !readDirectory(parent(path))) {
        // A moved-on parent blocks restoration. A failed parent may still
        // be restored on retry, so keep the dependent paths in that case.
        for (let dir = parent(path); dir; dir = parent(dir)) {
          if (!failed.has(dir)) continue;
          retry(path);
          break;
        }
        return;
      }
      if (kind(to) === "directory") {
        if (actual === null) NodeFS.mkdirSync(at, { mode: to.mode });
        NodeFS.chmodSync(at, to.mode);
      } else {
        const ready = prepared?.(source);
        if (ready) {
          NodeFS.renameSync(ready, at);
          return;
        }
        NodeFS.writeFileSync(staged, bytes(source, to.blob), { mode: 0o600, flag: "wx" });
        try {
          NodeFS.chmodSync(staged, to.mode);
          NodeFS.renameSync(staged, at);
        } finally {
          NodeFS.rmSync(staged, { force: true });
        }
      }
    });
  }
  if (errors.length) throw errors[0];
}
