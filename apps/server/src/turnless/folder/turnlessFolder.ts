// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
/**
 * The .turnless folder: a company's setup written as files, read and checked here.
 *
 *   products/<name>.md        product card: front matter fields and "## Section" headings
 *   prompts/<name>.md         shared words a skill pulls in with `uses:`
 *   skills/<name>/SKILL.md    header: name, model (a short name from ./models), needs, uses, review?
 *   workflows/<name>.yaml     name, product, side?, owner, schedule? (cron), timezone?, steps,
 *                             stop_and_ask_if?, done
 *   models                    the models a skill may name: "short provider/model options"
 *
 * Everything else under .turnless (state/) is Turnless's own working state.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { parse as parseYaml } from "yaml";

export const FOLDER_NAME = ".turnless";
/** The parts of the folder that are the company's setup; apply commits these when in git. */
export const TRACKED = [
  "products",
  "prompts",
  "skills",
  "workflows",
  "models",
  "README.md",
  ".gitignore",
];

export interface Product {
  readonly text: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly heads: ReadonlySet<string>;
}
export interface Skill {
  readonly files: Readonly<Record<string, Buffer>>;
  readonly header: Readonly<Record<string, string>>;
}
export interface Step {
  readonly skill: string;
  readonly with: Readonly<Record<string, unknown>>;
}
export interface Workflow {
  readonly name: unknown;
  readonly product: string;
  readonly side: string;
  readonly owner: string;
  readonly schedule: string;
  readonly timezone: string;
  readonly steps: ReadonlyArray<Step>;
  readonly stopAndAskIf: ReadonlyArray<string>;
  readonly done: string;
}
export interface Folder {
  readonly models: ReadonlyMap<string, { readonly model: string; readonly options: string }>;
  readonly products: ReadonlyMap<string, Product>;
  readonly prompts: ReadonlyMap<string, string>;
  readonly skills: ReadonlyMap<string, Skill>;
  readonly workflows: ReadonlyMap<string, Workflow>;
}

export function front(text: string): { fields: Record<string, string>; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match) return { fields: {}, body: text };
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split("\n")) {
    const at = line.indexOf(":");
    if (at < 1 || line.startsWith(" ") || line.startsWith("\t")) continue;
    fields[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return { fields, body: text.slice(match[0].length) };
}

export const asList = (value: unknown): string[] =>
  value === undefined || value === null || value === ""
    ? []
    : Array.isArray(value)
      ? value.map((x) => String(x).trim())
      : String(value)
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean);

const text = (value: unknown): string =>
  value === undefined || value === null ? "" : String(value).trim();

const listDir = (dir: string): string[] => {
  try {
    return NodeFS.readdirSync(dir).sort();
  } catch {
    return [];
  }
};

const readText = (path: string) => NodeFS.readFileSync(path, "utf8");

function readSkillFiles(top: string): Record<string, Buffer> {
  const files: Record<string, Buffer> = {};
  const walk = (dir: string) => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "__pycache__" || entry.name === ".DS_Store") continue;
      const at = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) walk(at);
      else if (entry.isFile())
        files[NodePath.relative(top, at).split(NodePath.sep).join("/")] = NodeFS.readFileSync(at);
    }
  };
  walk(top);
  return files;
}

function workflowOf(raw: unknown): Workflow {
  const w = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const steps = (Array.isArray(w.steps) ? w.steps : []).map((step): Step => {
    if (step && typeof step === "object") {
      const s = step as Record<string, unknown>;
      const settings =
        s.with && typeof s.with === "object" ? (s.with as Record<string, unknown>) : {};
      return { skill: text(s.skill), with: settings };
    }
    return { skill: text(step), with: {} };
  });
  return {
    name: w.name,
    product: text(w.product),
    side: text(w.side),
    owner: text(w.owner),
    schedule: text(w.schedule),
    timezone: text(w.timezone),
    steps,
    stopAndAskIf: asList(w.stop_and_ask_if),
    done: text(w.done),
  };
}

/** Reads the folder. A missing part reads as empty; a file that can't be parsed throws in plain words. */
export function readFolder(here: string): Folder {
  const models = new Map<string, { model: string; options: string }>();
  if (NodeFS.existsSync(NodePath.join(here, "models")))
    for (const raw of readText(NodePath.join(here, "models")).split("\n")) {
      const parts = raw.split("#", 1)[0]!.trim().split(/\s+/).filter(Boolean);
      if (parts.length >= 2)
        models.set(parts[0]!, { model: parts[1]!, options: parts.slice(2).join(" ") });
    }
  const products = new Map<string, Product>();
  for (const file of listDir(NodePath.join(here, "products")))
    if (file.endsWith(".md")) {
      const body = readText(NodePath.join(here, "products", file));
      const parsed = front(body);
      const heads = new Set(
        [...parsed.body.matchAll(/^#{2,3}\s+(.+)$/gm)].map((m) => m[1]!.trim().toLowerCase()),
      );
      products.set(file.slice(0, -3), { text: body, fields: parsed.fields, heads });
    }
  const prompts = new Map<string, string>();
  for (const file of listDir(NodePath.join(here, "prompts")))
    if (file.endsWith(".md"))
      prompts.set(file.slice(0, -3), readText(NodePath.join(here, "prompts", file)));
  const skills = new Map<string, Skill>();
  for (const name of listDir(NodePath.join(here, "skills"))) {
    const top = NodePath.join(here, "skills", name);
    if (!NodeFS.existsSync(NodePath.join(top, "SKILL.md"))) continue;
    const files = readSkillFiles(top);
    skills.set(name, { files, header: front(files["SKILL.md"]!.toString("utf8")).fields });
  }
  const workflows = new Map<string, Workflow>();
  for (const file of listDir(NodePath.join(here, "workflows")))
    if (/\.ya?ml$/.test(file)) {
      let raw: unknown;
      try {
        raw = parseYaml(readText(NodePath.join(here, "workflows", file)));
      } catch (cause) {
        throw new Error(
          `workflows/${file} is not valid YAML: ${(cause as Error).message.split("\n")[0]}`,
          {
            cause,
          },
        );
      }
      workflows.set(file.replace(/\.ya?ml$/, ""), workflowOf(raw));
    }
  return { models, products, prompts, skills, workflows };
}

/** Plain-word refusals. library: names of skills that already exist in Turnless. */
export function checkFolder(folder: Folder, library: ReadonlySet<string>): string[] {
  const bad: string[] = [];
  const modelNames = [...folder.models.keys()].join(", ") || "none (add a models file)";
  for (const [name, skill] of folder.skills) {
    const h = skill.header;
    const where = `Skill ${name} (skills/${name}/SKILL.md)`;
    if (h.name !== name)
      bad.push(
        `${where} says its name is ${JSON.stringify(h.name ?? "")}; it must be "${name}", the folder's name.`,
      );
    if (!h.model || !folder.models.has(h.model))
      bad.push(
        `${where} names model ${JSON.stringify(h.model ?? "")}, which isn't in the models file. Models: ${modelNames}.`,
      );
    for (const prompt of asList(h.uses))
      if (!folder.prompts.has(prompt))
        bad.push(`${where} uses prompt "${prompt}", but there is no prompts/${prompt}.md.`);
    if (h.review && !folder.skills.has(h.review) && !library.has(h.review))
      bad.push(`${where} is checked by "${h.review}", which is not a skill.`);
  }
  for (const [name, w] of folder.workflows) {
    const where = `Workflow ${name} (workflows/${name}.yaml)`;
    if (w.name !== name)
      bad.push(
        `${where} says its name is ${JSON.stringify(w.name ?? "")}; it must be "${name}", the file's name.`,
      );
    const product = folder.products.get(w.product);
    if (!product)
      bad.push(`${where} is for product "${w.product}", but there is no products/${w.product}.md.`);
    if (!w.owner) bad.push(`${where} names no owner: the character its schedule wakes.`);
    if (w.schedule && w.schedule.split(/\s+/).length !== 5)
      bad.push(
        `${where} has schedule "${w.schedule}"; it must be a five-part cron line like "0 10 * * *".`,
      );
    if (w.steps.length === 0) bad.push(`${where} has no steps.`);
    w.steps.forEach((step, index) => {
      const at = index + 1;
      const skill = folder.skills.get(step.skill);
      if (!skill) {
        const hint = library.has(step.skill)
          ? ` It exists in Turnless but not in this folder; add skills/${step.skill}/ first.`
          : "";
        bad.push(`${where}, step ${at}, names skill "${step.skill}", which does not exist.${hint}`);
        return;
      }
      if (!product) return;
      for (const need of asList(skill.header.needs))
        if (!product.heads.has(need.toLowerCase()) && !(need in product.fields))
          bad.push(
            `${where}, step ${at} (${step.skill}), needs "${need}" from the product card, and products/${w.product}.md has no such field or heading.`,
          );
    });
    if (product && w.side && !asList(product.fields.sides).includes(w.side))
      bad.push(
        `${where} is for side "${w.side}", which products/${w.product}.md does not list under sides.`,
      );
  }
  return bad;
}

/** What Turnless should hold for a folder skill: the model resolved and its prompts bundled. */
export function compileSkill(name: string, skill: Skill, folder: Folder): Record<string, Buffer> {
  const files: Record<string, Buffer> = { ...skill.files };
  const resolved = folder.models.get(skill.header.model!)!;
  const line =
    `model: ${resolved.model}` +
    (resolved.options && !("model-options" in skill.header)
      ? `\nmodel-options: ${resolved.options}`
      : "");
  let body = skill.files["SKILL.md"]!.toString("utf8").replace(/^model:\s*\S+\s*$/m, line);
  body = body.replace(
    "\n---\n",
    `\nsource: .turnless/skills/${name} (edit there, then folder.apply)\n---\n`,
  );
  files["SKILL.md"] = Buffer.from(body);
  for (const prompt of asList(skill.header.uses))
    files[`prompts/${prompt}.md`] = Buffer.from(folder.prompts.get(prompt)!);
  return files;
}

export const workflowSkillName = (workflow: string) => `wf-${workflow}`;
export const scheduleId = (workflow: string) => `wf-${workflow}`;

export function compileWorkflow(name: string, w: Workflow): Record<string, Buffer> {
  const steps = w.steps.map((step) => step.skill);
  return {
    "SKILL.md": Buffer.from(
      [
        "---",
        `name: ${workflowSkillName(name)}`,
        `description: Workflow ${name}: ${steps.join(" → ")}, in that order, each step handed the one before's output.`,
        `makers: ${steps.join(", ")}`,
        `source: .turnless/workflows/${name}.yaml (edit there, then folder.apply)`,
        "---",
        "",
        `# ${name}`,
        "",
        "Made from the .turnless folder. Its steps are the makers above; the starter brief carries the product card and each step's settings.",
        "",
      ].join("\n"),
    ),
  };
}

export const RUN_DAY = "<today's date in UTC, YYYY-MM-DD>";

export function briefFor(name: string, w: Workflow, folder: Folder, version: string): string {
  const product = folder.products.get(w.product)!;
  const lines = [
    `Workflow ${name}, from folder version ${version}.`,
    `Product: ${w.product}` + (w.side ? ` · Side: ${w.side}` : "") + ` · Workflow: ${name}`,
    `Run folder: .turnless/state/runs/${name}/${RUN_DAY} (make it if missing; every step reads and writes there).`,
    "",
    "Step settings:",
  ];
  for (const step of w.steps) {
    const settings = Object.entries(step.with);
    if (settings.length)
      lines.push(`- ${step.skill}: ` + settings.map(([k, v]) => `${k} ${String(v)}`).join(", "));
  }
  if (lines.at(-1) === "Step settings:") lines.push("- none");
  if (w.stopAndAskIf.length)
    lines.push(
      "",
      "Stop and ask (agent.wait with the question) if:",
      ...w.stopAndAskIf.map((x) => `- ${x}`),
    );
  lines.push("", `Done means: ${w.done}`, "", "Product card:", "", product.text.trim());
  return lines.join("\n");
}

export const sha256 = (bytes: Buffer | string) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

export const isText = (bytes: Buffer) =>
  !bytes.includes(0) && Buffer.from(bytes.toString("utf8")).equals(bytes);

/** Changed lines between two texts, as "-"/"+" lines (a plain longest-common-subsequence diff). */
export function lineDiff(before: string, after: string): string[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const table: number[][] = Array.from({ length: a.length + 1 }, () =>
    Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      table[i]![j] =
        a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i++;
      j++;
    } else if (j < b.length && (i === a.length || table[i]![j + 1]! >= table[i + 1]![j]!))
      out.push(`+${b[j++]}`);
    else out.push(`-${a[i++]}`);
  }
  return out;
}

// ---------- versions: git when the folder is in a repository, a content hash when not ----------

const git = (root: string, args: string[]) =>
  NodeChildProcess.spawnSync("git", ["-C", root, ...args], { encoding: "utf8", timeout: 30_000 });

export function inGit(root: string): boolean {
  const result = git(root, ["rev-parse", "--is-inside-work-tree"]);
  return result.status === 0 && result.stdout.trim() === "true";
}

const trackedPaths = (here: string) =>
  TRACKED.filter((part) => NodeFS.existsSync(NodePath.join(here, part))).map((part) =>
    NodePath.join(FOLDER_NAME, part),
  );

/** Folder files git has not committed yet (only when the folder is in git). */
export function uncommitted(root: string, here: string): string[] {
  const paths = trackedPaths(here);
  if (!paths.length) return [];
  return git(root, ["status", "--porcelain", "--untracked-files=all", "--", ...paths])
    .stdout.split("\n")
    .filter(Boolean)
    .map((line) => line.slice(3));
}

/** A short name for this state of the folder: the git commit, or a hash of its files. */
export function folderVersion(root: string, here: string, useGit: boolean): string {
  if (useGit) return git(root, ["rev-parse", "--short=9", "HEAD"]).stdout.trim();
  const hash = NodeCrypto.createHash("sha256");
  const walk = (dir: string, rel: string) => {
    for (const entry of listDir(dir)) {
      const at = NodePath.join(dir, entry);
      const stat = NodeFS.statSync(at);
      if (stat.isDirectory()) walk(at, `${rel}/${entry}`);
      else if (stat.isFile())
        hash.update(`${rel}/${entry}\0`).update(NodeFS.readFileSync(at)).update("\0");
    }
  };
  for (const part of TRACKED) {
    const at = NodePath.join(here, part);
    if (!NodeFS.existsSync(at)) continue;
    if (NodeFS.statSync(at).isDirectory()) walk(at, part);
    else hash.update(`${part}\0`).update(NodeFS.readFileSync(at)).update("\0");
  }
  return hash.digest("hex").slice(0, 9);
}

/** Commits the folder's setup files. Returns a refusal in plain words, or undefined. */
export function commitFolder(root: string, here: string, message: string): string | undefined {
  const paths = trackedPaths(here);
  const add = git(root, ["add", "-A", "--", ...paths]);
  if (add.status !== 0)
    return `Could not stage the .turnless files: ${(add.stderr || add.stdout).trim()}`;
  const commit = git(root, ["commit", "--only", "-m", message, "--", ...paths]);
  if (commit.status !== 0)
    return `Could not commit the .turnless files: ${(commit.stderr || commit.stdout).trim()}`;
  return undefined;
}

// ---------- applied state ----------

export interface AppliedState {
  issues?: Record<string, number | string | null>;
  applied?: { commit?: string; at?: string; briefs?: Record<string, string> };
}

export const statePath = (here: string) => NodePath.join(here, "state", "applied.json");

export function loadState(here: string): AppliedState {
  try {
    const value = JSON.parse(readText(statePath(here)));
    return value && typeof value === "object" ? (value as AppliedState) : {};
  } catch {
    return {};
  }
}

export function saveState(here: string, state: AppliedState) {
  NodeFS.mkdirSync(NodePath.dirname(statePath(here)), { recursive: true });
  NodeFS.writeFileSync(statePath(here), JSON.stringify(state, null, 1));
}
