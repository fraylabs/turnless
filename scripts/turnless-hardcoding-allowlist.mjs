// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Usage: node scripts/turnless-hardcoding-allowlist.mjs [--write]
// Without --write, prints what the allowlist would contain. With --write, rewrites
// turnless/hardcoding-allowlist.json from today's matches. Use it to generate the
// first list only; afterwards entries are lowered or deleted by hand.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  ALLOWLIST_PATH,
  REPO_ROOT,
  groupFindings,
  scanForbiddenLiterals,
} from "./lib/turnless-hardcoding.ts";

const PRE_EXISTING = "pre-existing; documented in docs/service-configuration.md";
const LEGAL_LINE = /copyright|licen[cs]e|notice/i;

function git(args) {
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      "git",
      args,
      { cwd: REPO_ROOT, maxBuffer: 256 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

// The root commit is the T3 import. Files there that are not Turnless-named came from T3.
async function upstreamPaths() {
  const [root] = (await git(["rev-list", "--max-parents=0", "HEAD"])).trim().split("\n");
  const files = (await git(["ls-tree", "-r", "--name-only", root])).trim().split("\n");
  return new Set(files.filter((path) => !/turnless/i.test(path)));
}

function reasonFor(pattern, lines, upstream, path) {
  if (pattern === "turnless-sh") return "product domain";
  if (lines.every((finding) => LEGAL_LINE.test(finding.text))) return "legal: copyright/licence";
  if (upstream.has(path)) return "upstream T3 file";
  return PRE_EXISTING;
}

const write = process.argv.includes("--write");
const findings = await scanForbiddenLiterals();
const upstream = await upstreamPaths();

const entries = [...groupFindings(findings)]
  .map(([, lines]) => {
    const { path, pattern } = lines[0];
    return {
      path,
      pattern,
      count: lines.length,
      reason: reasonFor(pattern, lines, upstream, path),
    };
  })
  .sort((a, b) => a.path.localeCompare(b.path) || a.pattern.localeCompare(b.pattern));

const totals = new Map();
for (const entry of entries)
  totals.set(entry.pattern, (totals.get(entry.pattern) ?? 0) + entry.count);
console.log(`${entries.length} allowlist entries from ${findings.length} matching lines`);
for (const [pattern, count] of totals) console.log(`  ${pattern}: ${count}`);

if (write) {
  await NodeFSP.writeFile(
    NodePath.join(REPO_ROOT, ALLOWLIST_PATH),
    `${JSON.stringify(entries, null, 2)}\n`,
  );
  console.log(`wrote ${ALLOWLIST_PATH}`);
} else {
  console.log("dry run; pass --write to update the allowlist");
}
