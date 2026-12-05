// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - Scan runs as a plain Node check and test.
import * as NodeCrypto from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

// Machine-local paths and vendor values must not enter shipped Turnless code. Existing matches are
// recorded in turnless/hardcoding-allowlist.json, which can only shrink.

export const REPO_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../..",
);
export const ALLOWLIST_PATH = "turnless/hardcoding-allowlist.json";
export const PLAN_PATH = "docs/service-configuration.md";
export const SHIPPED_PATHSPECS = [
  "apps/*/src/**",
  "packages/*/src/**",
  "turnless/modules",
  "turnless/bootstrap.cjs",
  "turnless/relay/src",
  "native",
  "apps/server/src/skills/turnless-help.md",
] as const;

const MAX_REPORTED_LINE_LENGTH = 160;

export interface ForbiddenPattern {
  readonly name: string;
  // Extended regular expression for `git grep -E`.
  readonly regex: string;
  readonly ignoreCase?: boolean;
  readonly matchLine?: (line: string) => boolean;
}

export const COMPANY_NAMES_FILE = "TURNLESS_HARDCODING_NAMES_FILE";

const isCompanyPattern = (name: string) => name.startsWith("company-");
const neverAllowlist = (name: string) => isCompanyPattern(name) || name === "hardcoded-mail-inbox";

function matchesWordDigest(digest: string): (line: string) => boolean {
  const words = new Map<string, boolean>();
  return (line) => {
    for (const [word] of line.matchAll(/[A-Z]?[a-z]+|[A-Z]+(?=[A-Z][a-z]|[^A-Za-z]|$)/g)) {
      const candidate = word.toLowerCase();
      const matched =
        words.get(candidate) ??
        NodeCrypto.createHash("sha256").update(candidate).digest("hex") === digest;
      words.set(candidate, matched);
      if (matched) return true;
    }
    return false;
  };
}

async function readCompanyPatterns(root: string): Promise<readonly ForbiddenPattern[]> {
  const file = process.env[COMPANY_NAMES_FILE];
  if (!file) return [];
  const [filePath, productRoot] = await Promise.all([
    NodeFSP.realpath(file),
    NodeFSP.realpath(root),
  ]).catch(() => {
    throw new Error(`Could not locate the file in ${COMPANY_NAMES_FILE}.`);
  });
  if (filePath.startsWith(productRoot + NodePath.sep))
    throw new Error(`${COMPANY_NAMES_FILE} must point outside the product repository.`);
  try {
    const patterns = JSON.parse(await NodeFSP.readFile(filePath, "utf8"));
    if (!Array.isArray(patterns) || !patterns.length) throw Error();
    return patterns.map(({ name, regex, ignoreCase, wordSha256, ignore }) => {
      if (
        typeof name !== "string" ||
        !/^company-[a-z0-9-]+$/.test(name) ||
        typeof regex !== "string" ||
        !regex ||
        (ignoreCase !== undefined && typeof ignoreCase !== "boolean") ||
        (wordSha256 !== undefined &&
          (typeof wordSha256 !== "string" || !/^[0-9a-f]{64}$/.test(wordSha256)))
      )
        throw Error();
      if (ignore === undefined)
        return { name, regex, ignoreCase, matchLine: wordSha256 && matchesWordDigest(wordSha256) };
      // Remove only the documented product forms before rechecking the name.
      if (!ignore || typeof ignore !== "object" || Array.isArray(ignore) || wordSha256)
        throw Error();
      const exemptions = Object.entries(ignore).map(([source, reason]) => {
        if (!source || typeof reason !== "string" || !reason.trim()) throw Error();
        return new RegExp(source, "g");
      });
      const match = new RegExp(regex, ignoreCase ? "i" : "");
      const matchLine = (line: string) =>
        match.test(
          exemptions.reduce((remaining, exemption) => remaining.replace(exemption, " "), line),
        );
      return { name, regex, ignoreCase, matchLine };
    });
  } catch {
    throw new Error(`Invalid policy in ${COMPANY_NAMES_FILE}.`);
  }
}

const FORBIDDEN_PATTERNS: readonly ForbiddenPattern[] = [
  { name: "hardcoded-mail-inbox", regex: "eml_[0-9a-f]{32}", ignoreCase: true },
  { name: "users-path", regex: String.raw`/Users/` },
  { name: "claude-config-dir", regex: String.raw`\.claude-` },
  { name: "turnless-sh", regex: String.raw`turnless\.sh` },
  { name: "pingdotgg", regex: String.raw`pingdotgg` },
  { name: "t3-codes", regex: String.raw`t3\.codes` },
  { name: "com-t3tools", regex: String.raw`com\.t3tools` },
  {
    name: "founder",
    regex: "founder",
    ignoreCase: true,
    matchLine: (line) => /founder/i.test(line.replace(/founderror/gi, "")),
  },
  {
    name: "uuid",
    regex: String.raw`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`,
  },
];

export interface Finding {
  readonly path: string;
  readonly pattern: string;
  readonly line: number;
  readonly text: string;
}

export interface AllowlistEntry {
  readonly path: string;
  readonly pattern: string;
  readonly count: number;
  readonly reason: string;
}

export function allowlistKey(path: string, pattern: string): string {
  return `${path}\u0000${pattern}`;
}

export function isTestPath(path: string): boolean {
  return (
    /\.(test|spec|test-fixtures)\.[^/]+$/.test(path) ||
    /(^|\/)(__tests__|test|tests|fixtures)\//.test(path)
  );
}

// Brand profiles, licence and notice files carry values on purpose and are not
// counted at all.
export function isExemptPath(path: string): boolean {
  const base = NodePath.posix.basename(path);
  return (
    /^turnless\/brand[^/]*\.json$/.test(path) ||
    path === "turnless/modules/branding/brand.json" ||
    path.startsWith("turnless/brands/") ||
    path.startsWith("turnless/notices/") ||
    base.startsWith("LICENSE") ||
    base.startsWith("THIRD_PARTY_NOTICES")
  );
}

async function* gitGrep(pattern: ForbiddenPattern, root: string): AsyncGenerator<string> {
  const args = [
    "grep",
    "--no-index",
    "--exclude-standard",
    "-n",
    "-I",
    "-E",
    ...(pattern.ignoreCase ? ["-i"] : []),
    "-e",
    pattern.regex,
    "--",
    ...SHIPPED_PATHSPECS,
    ...(neverAllowlist(pattern.name) ? ["scripts"] : []),
  ];
  const child = NodeChildProcess.spawn("git", args, {
    cwd: root,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const status = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
  const lines = NodeReadline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  for await (const line of lines) yield line;
  const code = await status;
  // git grep exits 1 when nothing matches.
  if (code !== 0 && code !== 1) throw Error(`Git could not scan for ${pattern.name}`);
}

// Every shipped line that matches a forbidden pattern, after test, brand and
// legal exemptions. A line that matches two patterns yields two findings.
export async function scanForbiddenLiterals(root = REPO_ROOT): Promise<Finding[]> {
  const patterns = [...(await readCompanyPatterns(root)), ...FORBIDDEN_PATTERNS];
  const findings: Finding[] = [];
  for (const pattern of patterns) {
    for await (const row of gitGrep(pattern, root)) {
      const match = /^(.*?):(\d+):(.*)$/.exec(row);
      if (!match) continue;
      const [, path = "", line = "", text = ""] = match;
      if (isTestPath(path) || isExemptPath(path)) continue;
      if (pattern.matchLine && !pattern.matchLine(text)) continue;
      findings.push({ path, pattern: pattern.name, line: Number(line), text });
    }
  }
  const privateLines = new Set(
    findings
      .filter((finding) => neverAllowlist(finding.pattern))
      .map(({ path, line }) => `${path}:${line}`),
  );
  return findings.map((finding) =>
    privateLines.has(`${finding.path}:${finding.line}`) ? { ...finding, text: "" } : finding,
  );
}

export function groupFindings(findings: readonly Finding[]): Map<string, Finding[]> {
  const groups = new Map<string, Finding[]>();
  for (const finding of findings) {
    const key = allowlistKey(finding.path, finding.pattern);
    const group = groups.get(key);
    if (group) group.push(finding);
    else groups.set(key, [finding]);
  }
  return groups;
}

export function truncateLine(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > MAX_REPORTED_LINE_LENGTH
    ? `${trimmed.slice(0, MAX_REPORTED_LINE_LENGTH - 3)}...`
    : trimmed;
}

export const FIX_ADVICE =
  `Put the value in the brand profile, a setting, or a named constant with its reason ` +
  `(see ${PLAN_PATH}). Do not add it to ${ALLOWLIST_PATH}; that file only shrinks.`;

const MAX_LISTED_LINES = 20;

function describeLines(lines: readonly Finding[]): string[] {
  const shown = lines
    .slice(0, MAX_LISTED_LINES)
    .map((finding) =>
      !finding.text
        ? `    line ${finding.line}`
        : `    line ${finding.line}: ${JSON.stringify(truncateLine(finding.text))}`,
    );
  if (lines.length > MAX_LISTED_LINES) {
    shown.push(`    ...and ${lines.length - MAX_LISTED_LINES} more`);
  }
  return shown;
}

// Returns one message per problem, empty when the tree matches the allowlist.
export function checkAllowlist(
  findings: readonly Finding[],
  allowlist: readonly AllowlistEntry[],
): string[] {
  const problems: string[] = [];
  const groups = groupFindings(findings);

  const allowed = new Map<string, AllowlistEntry>();
  for (const entry of allowlist) {
    const key = allowlistKey(entry.path, entry.pattern);
    if (neverAllowlist(entry.pattern)) {
      problems.push(`Company policy pattern "${entry.pattern}" cannot be allowlisted.`);
      continue;
    }
    if (allowed.has(key)) {
      problems.push(
        `${ALLOWLIST_PATH}: duplicate entry for ${entry.path} pattern "${entry.pattern}"`,
      );
    }
    allowed.set(key, entry);
  }

  for (const [key, lines] of groups) {
    const [path, pattern] = key.split("\u0000") as [string, string];
    const entry = allowed.get(key);
    if (entry && lines.length <= entry.count) continue;
    const excess = entry ? `, but the allowlist allows ${entry.count}` : " with no allowlist entry";
    problems.push(
      [
        `${path}: pattern "${pattern}" matches ${lines.length} line(s)${excess}.`,
        ...describeLines(lines),
        `  ${FIX_ADVICE}`,
      ].join("\n"),
    );
  }

  for (const entry of allowlist) {
    const key = allowlistKey(entry.path, entry.pattern);
    const actual = groups.get(key)?.length ?? 0;
    if (actual > 0 && entry.count <= actual) continue;
    const correction = actual ? `Lower the count to ${actual}.` : "Delete the entry.";
    problems.push(
      `${ALLOWLIST_PATH}: stale entry for ${entry.path} pattern "${entry.pattern}" ` +
        `(count ${entry.count}, now ${actual} matches). ${correction}`,
    );
  }

  return problems;
}
