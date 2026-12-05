// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalDate:off - review records carry wall-clock times.
// review.run's bot mode: when the repo's pull-request workflows call a Claude code review
// workflow, review.run also runs that bot's own review, set up the way its CI runner sets it
// up, in a throwaway clone of the commits. Its comments sit beside the review in remote.get.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { parse as parseYaml } from "yaml";

import type { BotReviewOutput } from "../textGeneration/TextGeneration.ts";
import { show, siblingClones } from "./ReviewServices.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

export const BOT_FILE = "review-bot.json";
/** A bot review still "running" after this long died with its server. */
export const BOT_STALE_MS = 45 * 60_000;

export interface BotRecord {
  /** `skipped`: the repo calls no review bot, so remote.get shows nothing for it. */
  readonly state: "running" | "skipped" | "not run" | "done" | "failed";
  readonly startedAt: string;
  readonly finishedAt?: string;
  /** `owner/repo/<path>@<ref> (<sha>)` of the called workflow. */
  readonly workflow?: string;
  readonly model?: string;
  /** Where its skills came from, with the commit. */
  readonly skills?: string;
  /** What the bot's runner has that this review didn't (shown under Did not run). */
  readonly notRun?: ReadonlyArray<string>;
  readonly comments?: BotReviewOutput["comments"];
  readonly summary?: string;
  /** Findings that are in the summary only, with no line to sit on. */
  readonly summaryFindings?: number;
  readonly turns?: number;
  readonly deniedTools?: ReadonlyArray<string>;
  /** Why it failed, or why it did not run. */
  readonly error?: string;
}

export const readBot = (outputDir: string): BotRecord | undefined => {
  try {
    return JSON.parse(NodeFS.readFileSync(NodePath.join(outputDir, BOT_FILE), "utf8"));
  } catch {
    return undefined;
  }
};

export const writeBot = (outputDir: string, record: BotRecord) => {
  NodeFS.mkdirSync(outputDir, { recursive: true });
  const file = NodePath.join(outputDir, BOT_FILE);
  NodeFS.writeFileSync(`${file}.tmp`, JSON.stringify(record, null, 2));
  NodeFS.renameSync(`${file}.tmp`, file);
};

export const botPending = (outputDir: string, now = Date.now()) => {
  const bot = readBot(outputDir);
  return bot?.state === "running" && now - Date.parse(bot.startedAt) < BOT_STALE_MS;
};

// The workflow
// ------------

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const parse = (text: string) => {
  try {
    return record(parseYaml(text, { maxAliasCount: 100 }));
  } catch {
    return {};
  }
};

const PULL_REQUEST = new Set(["pull_request", "pull_request_target"]);
const triggers = (on: unknown): ReadonlyArray<string> =>
  typeof on === "string" ? [on] : Array.isArray(on) ? on.map(String) : Object.keys(record(on));

/** A ref or path from the reviewed repo that git may be given: never one read as an option. */
const SAFE = /^[A-Za-z0-9._/-]+$/;
const safe = (text: string) => SAFE.test(text) && !text.startsWith("-") && !text.includes("..");

/** `owner/repo/.github/workflows/<...>claude-code-review.yml@ref`, or `./.github/...` in the repo. */
const BOT_USES =
  /^(?:([^/\s]+)\/([^/\s]+)\/|\.\/)(\.github\/workflows\/[^@\s]*claude-code-review\.ya?ml)(?:@(\S+))?$/;

export interface BotCall {
  /** The workflow file of the repo that calls it. */
  readonly caller: string;
  /** Undefined for a workflow in the repo itself. */
  readonly owner?: string;
  readonly repo?: string;
  readonly path: string;
  readonly ref?: string;
  readonly skillsFromCheckout: boolean;
}

/** The repo's call of a Claude code review workflow, from a job a pull request runs. */
export const findBotCall = (
  files: ReadonlyArray<{ readonly name: string; readonly text: string }>,
): BotCall | undefined => {
  for (const file of files) {
    const workflow = parse(file.text);
    if (!triggers(workflow.on).some((name) => PULL_REQUEST.has(name))) continue;
    for (const job of Object.values(record(workflow.jobs)).map(record)) {
      if (typeof job.uses !== "string") continue;
      const match = BOT_USES.exec(job.uses.trim());
      if (!match) continue;
      const [, owner, repo, path, ref] = match;
      if (!safe(path!) || (owner && (!ref || !safe(ref)))) continue;
      const fromCheckout = record(job.with)["skills-from-checkout"];
      return {
        caller: file.name,
        ...(owner ? { owner, repo: repo!, ref: ref! } : {}),
        path: path!,
        skillsFromCheckout: fromCheckout === true || fromCheckout === "true",
      };
    }
  }
  return undefined;
};

export interface BotSetup {
  readonly prompt: string;
  readonly model: string;
  /** The workflow's `--disallowedTools`. */
  readonly disallowed: ReadonlyArray<string>;
  /** It runs `npm ci` before the review. */
  readonly installs: boolean;
  /** Skills it deletes after copying them (`rm -r .agents/skills/<name>`). */
  readonly removes: ReadonlyArray<string>;
  /** The `skills-source` action it fetches the shared skills with. */
  readonly skills?: { readonly owner: string; readonly repo: string; readonly ref: string };
}

const REMOVE_LINE = /^\s*rm\s+-r[f]?\s+["']?\.agents\/skills\/([A-Za-z0-9._-]+)\/?["']?\s*$/gm;
const SKILLS_USES = /^([^/\s]+)\/([^/\s]+)\/\.github\/actions\/skills-source@(\S+)$/;
const MODEL = /^[A-Za-z0-9.[\]_-]+$/;
/** A tool rule (`Edit`, `Bash(git add:*)`): never an option claude would read instead. */
const TOOL_RULE = /^[A-Za-z][A-Za-z0-9_]*(?:\([^()]*\))?$/;

/** The prompt, model and set-up steps of the called workflow; a string says why there are none. */
export const botSetup = (text: string): BotSetup | string => {
  for (const job of Object.values(record(parse(text).jobs)).map(record)) {
    const steps = Array.isArray(job.steps) ? job.steps.map(record) : [];
    const env = record(job.env);
    const action = steps.find(
      (step) =>
        typeof step.uses === "string" && step.uses.startsWith("anthropics/claude-code-action@"),
    );
    if (!action) continue;
    const input = record(action.with);
    // The action's inputs are the job env's REVIEW_PROMPT and REVIEW_CLAUDE_ARGUMENTS, or literals.
    const value = (key: string, envKey: string) => {
      const raw = input[key];
      if (typeof raw !== "string") return undefined;
      if (raw.trim() === `\${{ env.${envKey} }}`)
        return typeof env[envKey] === "string" ? env[envKey] : undefined;
      return raw.includes("${{") ? undefined : raw;
    };
    const prompt = value("prompt", "REVIEW_PROMPT");
    if (!prompt) return "its prompt isn't text review.run can read";
    const args = value("claude_args", "REVIEW_CLAUDE_ARGUMENTS") ?? "";
    const model = /--model\s+(\S+)/.exec(args)?.[1];
    if (!model || !MODEL.test(model)) return "it names no model review.run can use";
    // Every spelling and repeat of the flag counts; one claude would read but review.run
    // can't makes the bot not run, never run with that part of the list missing.
    // The flag takes several values, so a list must be followed by another option or the end.
    const flags = args.match(/--disallowed[-\w]*/gi)?.length ?? 0;
    const lists = [
      ...args.matchAll(/--disallowed(?:Tools|-tools)(?:\s+|=)"([^"]*)"(?=\s+-|\s*$)/g),
    ];
    if (lists.length !== flags)
      return "its disallowed tools aren't tool rules review.run can pass on";
    const disallowed = lists
      .flatMap((list) => list[1]!.split(","))
      .map((tool) => tool.trim())
      .filter(Boolean);
    if (disallowed.some((tool) => !TOOL_RULE.test(tool)))
      return "its disallowed tools aren't tool rules review.run can pass on";
    const runs = steps.flatMap((step) => (typeof step.run === "string" ? [step.run] : []));
    const skills = steps
      .map((step) => (typeof step.uses === "string" ? SKILLS_USES.exec(step.uses.trim()) : null))
      .find(Boolean);
    return {
      prompt,
      model,
      disallowed,
      installs: runs.some((run) => /(?:^|[\s;&|])npm\s+ci(?=\s|$)/m.test(run)),
      removes: runs.flatMap((run) => [...run.matchAll(REMOVE_LINE)].map((match) => match[1]!)),
      ...(skills && safe(skills[3]!)
        ? { skills: { owner: skills[1]!, repo: skills[2]!, ref: skills[3]! } }
        : {}),
    };
  }
  return "it runs no claude-code-action step";
};

// The prompt
// ----------

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The phrase, matched across the line breaks and indents of a YAML block. */
const words = (phrase: string) => phrase.split(/\s+/).map(escapeRegExp).join("\\s+");

const COMMENTS =
  "Return each finding in `comments`: the file and the line it is about, and the finding as " +
  "you would post it as an inline comment on that line. Close with one `summary` listing what " +
  "you found, or saying that you found nothing, and set `summaryFindings` to the number of " +
  "findings that are in the summary only, because they have no line to sit on.";

const CLASSIFIED_COMMENTS =
  "Use the workflow's finding rules and its summary format. Return inline Must fix findings in " +
  "`comments`, with the file, line and prefixed inline body. Put the closing summary in `summary`, " +
  "including both headings and the empty-heading text the workflow asks for. Count Nits in " +
  "`summaryFindings`, together with any other findings that appear only in the summary. Keep Nits " +
  "only in `summary`. " +
  "There is no pull request for this run, so there are no earlier comments. Do not look up or " +
  "post any comments. Return the review only as structured output.";

const REPO = words("${{ github.repository }}") + String.raw`|\{owner\}/\{repo\}|[\w.-]+/[\w.-]+`;
const PR = words("${{ github.event.pull_request.number }}") + String.raw`|[0-9]+`;
const DISCUSSION_LOOKUP = new RegExp(
  "`" + String.raw`gh\s+pr\s+view(?:\s+(?:${PR}))?\s+(?:--json\s+comments|--comments)` + "`",
  "g",
);
const INLINE_LOOKUP = new RegExp(
  "`" +
    String.raw`gh\s+api\s+(?:--paginate\s+)?repos/(?:${REPO})/pulls/(?:${PR})/comments(?:\s+--paginate)?` +
    "`",
  "g",
);
const hasWorkflowLookup = (text: string) =>
  /\bgh\s+(?:--?[A-Za-z]|[a-z])/.test(text) || text.includes("${{");

/**
 * The bot's prompt for a branch instead of a pull request. Replace the known lookups and
 * map comment delivery to structured output while retaining the workflow's review rules.
 * A required rewrite that doesn't match, or a lookup left over, makes the prompt unusable.
 */
export const botPrompt = (prompt: string, prose: boolean): string | undefined => {
  const rewrites: ReadonlyArray<readonly [RegExp, string]> = [
    [
      /^\s*Review the changes in pull request #(?:\$\{\{[^}]*\}\}|\S+)\s+of\s+(?:\$\{\{[^}]*\}\}|\S+?)\.(?=\s|$)/,
      "Review the changes on this branch of this repository, which will become a pull request against main.",
    ],
    [
      new RegExp(words("which `gh pr diff` prints,")),
      "which the file REVIEW_DIFF.patch at the repository root holds (`git diff origin/main...HEAD`),",
    ],
    [
      new RegExp(
        `${words("against the base branch on every run,")}[\\s\\S]*?${words("an earlier one fixed.")}`,
      ),
      "against the base branch.",
    ],
    [
      new RegExp(
        words(
          "every commit message on it, which `gh pr view --json title,body,commits` prints, and every comment and document the diff changes.",
        ),
      ),
      prose
        ? "every commit message on it. The title and description are in the file PR_PROSE.json at the repository root; the commit messages are in REVIEW_COMMITS.txt there (`git log origin/main..HEAD`). Judge every comment and document the diff changes."
        : "every commit message on it. This branch has no title or description yet; the commit messages are in REVIEW_COMMITS.txt at the repository root (`git log origin/main..HEAD`). Judge every comment and document the diff changes.",
    ],
  ];
  let out = prompt;
  for (const [pattern, replacement] of rewrites) {
    if (!pattern.test(out)) return undefined;
    out = out.replace(pattern, () => replacement);
  }

  const summary = new RegExp(words("goes in the summary comment."));
  const delivery = new RegExp(
    words(
      "Post each finding as an inline comment on the line it is about. Close with one summary comment listing what you found, or saying that you found nothing.",
    ),
  );
  if (summary.test(out) && delivery.test(out)) {
    out = out.replace(summary, "goes in the summary.").replace(delivery, COMMENTS);
  } else if (/\bMust\s+fix\b/i.test(out) && /\bNits?\b/i.test(out)) {
    // Match the whole command, so an extra option or a chained command still refuses.
    out = out
      .replace(DISCUSSION_LOOKUP, "the empty list of earlier discussion comments")
      .replace(INLINE_LOOKUP, "the empty list of earlier inline comments");
    out = `${out.trimEnd()}\n\n${CLASSIFIED_COMMENTS}\n`;
  } else {
    return undefined;
  }
  // A remaining command or unexpanded workflow expression must never reach the bot.
  return hasWorkflowLookup(out) ? undefined : out;
};

// The clone
// ---------

const git = async (
  dir: string,
  args: ReadonlyArray<string>,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
) =>
  (
    await execFile("git", ["-C", dir, ...args], {
      maxBuffer: 64 * 1024 * 1024,
      ...(env ? { env } : {}),
      ...(signal ? { signal } : {}),
    })
  ).stdout;

/** Git with no user or system config: no global hooks, filters or templates, as on CI's runner. */
const PLAIN_GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

const TEXT_CAP = 512 * 1024;

/** The repo's committed workflow files at HEAD: what its pull request would run. */
const committedWorkflows = async (root: string, signal?: AbortSignal) => {
  const names = (
    await git(root, ["ls-tree", "-z", "--name-only", "HEAD:.github/workflows"], signal).catch(
      () => "",
    )
  )
    .split("\0")
    .filter((name) => /\.ya?ml$/.test(name) && safe(name));
  const files: Array<{ name: string; text: string }> = [];
  for (const name of names) {
    const text = await show(root, `HEAD:.github/workflows/${name}`, signal);
    if (text !== undefined && text.length <= TEXT_CAP) files.push({ name, text });
  }
  return files;
};

export type BotPrepared =
  | { readonly kind: "skipped" }
  | {
      readonly kind: "not run";
      readonly reason: string;
      readonly workflow?: string;
    }
  | {
      readonly kind: "ready";
      /** The clone the bot reviews in, and the folder to delete afterwards. */
      readonly cwd: string;
      readonly cleanup: () => void;
      readonly prompt: string;
      readonly model: string;
      readonly disallowed: ReadonlyArray<string>;
      /** Folders outside the clone it may read: the repo's linked node_modules. */
      readonly reads: ReadonlyArray<string>;
      /** The repo has no node_modules: the checks' install on Boat is unpacked into the clone. */
      readonly wantsModules: boolean;
      readonly workflow: string;
      readonly skills: string;
      readonly notRun: ReadonlyArray<string>;
    };

const SETTINGS_FILES = [".claude/settings.json", ".claude/settings.local.json"];

/** A path in a `.claude` or `.agents` folder, at any depth. */
const SUPPLIED = /(?:^|\/)\.(?:claude|agents)(?:\/|$)/;

/** A path in a folder Claude Code reads skills, commands or agents from, at any depth. */
const LOADED = /(?:^|\/)\.(?:claude|agents)\/(?:skills|commands|agents)(?:\/|$)/;

const isLink = (path: string): boolean => {
  try {
    return NodeFS.lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

/**
 * Whether the file at `path` could give the bot tools: a symlink review.run can't vouch for, or
 * front matter that isn't a mapping of safe keys or names tools in any spelling. Fails closed.
 */
const grantsTools = (path: string): boolean => {
  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.lstatSync(path);
  } catch {
    return false;
  }
  if (stat.isSymbolicLink()) return true;
  if (!stat.isFile()) return false;
  const text = NodeFS.readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  const open = /^---[ \t]*\r?\n/.exec(text);
  if (!open) return false;
  const rest = text.slice(open[0].length);
  const close = /^---[ \t]*$/m.exec(rest);
  const front = close ? rest.slice(0, close.index) : rest;
  // A key naming tools as a lenient reader sees it (`tools:`, `"allowed-tools":`, `AllowedTools:`,
  // `{tools: x}`), not the word in a value such as a description.
  if (/(?:^|[{,?])[ \t]*["']?[\w-]*tools["']?[ \t]*:/im.test(front)) return true;
  // And as YAML reads it (escaped, explicit `? key`, anchored keys; a merge `<<` is a key that
  // isn't safe): front matter that doesn't parse can't be vouched for.
  let parsed: unknown;
  try {
    parsed = parseYaml(front);
  } catch {
    // A plain scalar holding `: ` (a description such as `Writes the plan: what is wrong`) is not
    // YAML, though Claude Code reads it as that key's text. A header made only of one-line
    // `key: text` lines of safe keys, each text starting like a plain scalar, grants nothing
    // whatever the text holds; anything else that doesn't parse still can't be vouched for.
    return !onlySafeLines(front);
  }
  if (parsed === null || parsed === undefined) return false;
  if (typeof parsed !== "object" || Array.isArray(parsed)) return true;
  // Only keys known not to widen a run: any other (permissionMode, mcpServers, hooks, context,
  // agent, ...) could, so it fails closed.
  return Object.keys(parsed).some((key) => !SAFE_KEYS.has(key)) || namesTools(parsed);
};

/**
 * Whether every non-blank line of `front` is `key: text` with a safe key and a non-empty text that
 * starts like a plain scalar: no flow, quote, block, anchor, alias, tag, comment or `- ` / `? `
 * indicator, no continuation line, no nested key.
 */
const onlySafeLines = (front: string): boolean => {
  const lines = front.split(/\r?\n/).filter((line) => line.trim() !== "");
  return (
    lines.length > 0 &&
    lines.every((line) => {
      const match = /^([A-Za-z][\w-]*):[ \t]+(\S.*)$/.exec(line);
      return (
        match !== null &&
        SAFE_KEYS.has(match[1]!) &&
        !/^(?:[[\]{},&*!|>'"%@`#]|[-?:](?:[ \t]|$))/.test(match[2]!)
      );
    })
  );
};

const SAFE_KEYS = new Set([
  "name",
  "description",
  "model",
  "argument-hint",
  "disable-model-invocation",
  "user-invocable",
  "color",
  "license",
  "version",
]);

/** Whether a key at any depth, lowercased and with only its letters, contains `tools`. */
const namesTools = (value: unknown): boolean => {
  if (Array.isArray(value)) return value.some(namesTools);
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(
    ([key, inner]) =>
      key
        .toLowerCase()
        .replace(/[^a-z]/g, "")
        .includes("tools") || namesTools(inner),
  );
};

/** Whether any part of `path` under `root` is a symlink, the last part included. */
const symlinkOn = (root: string, path: string) => {
  let at = root;
  for (const part of path.split("/")) {
    at = NodePath.join(at, part);
    try {
      if (NodeFS.lstatSync(at).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
};

/** The folder's git common dir, so a worktree or second clone of a repo is the same repo. */
const commonDir = async (dir: string, signal?: AbortSignal) => {
  try {
    const path = (
      await git(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"], signal)
    ).trim();
    return NodeFS.realpathSync(path);
  } catch {
    return undefined;
  }
};

/** Every file under `dir`, relative to it, symlinks included and never followed. */
const filesUnder = (dir: string, prefix = ""): string[] =>
  NodeFS.readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? filesUnder(NodePath.join(dir, entry.name), `${prefix}${entry.name}/`)
      : [`${prefix}${entry.name}`],
  );

/**
 * Finds the repo's review bot and sets up a clone of `base..HEAD` the way its runner would:
 * origin/main at the base, the shared skills at .agents/skills (and .claude/skills), the repo's
 * node_modules linked when it has one, and PR_PROSE.json from `pr`.
 */
export const prepareBotReview = async (input: {
  readonly dir: string;
  /** The commit the review diffs from. */
  readonly base: string;
  readonly pr?: { readonly title: string; readonly body: string } | undefined;
  /** The commit the rest of the review checked; the bot isn't run on another. */
  readonly head?: string;
  readonly signal?: AbortSignal;
  /** Where the clone goes; the system temp folder by default. */
  readonly tempRoot?: string;
}): Promise<BotPrepared> => {
  const { signal } = input;
  const root = (await git(input.dir, ["rev-parse", "--show-toplevel"], signal)).trim();
  const call = findBotCall(await committedWorkflows(root, signal));
  if (!call) return { kind: "skipped" };
  const clones =
    call.owner !== undefined ? await siblingClones(root, signal) : new Map<string, string>();
  let text: string | undefined;
  let workflow: string;
  // Which ref and commit of the clone the workflow was read from, so a stale clone shows.
  let readFrom = "";
  if (call.owner === undefined) {
    text = await show(root, `HEAD:${call.path}`, signal);
    workflow = `${call.path} (this repo)`;
  } else {
    const clone = clones.get(`${call.owner}/${call.repo}`.toLowerCase());
    const name = `${call.owner}/${call.repo}/${call.path}@${call.ref}`;
    if (!clone)
      return {
        kind: "not run",
        workflow: name,
        reason: `review bot (${call.caller} calls ${name}; no clone of ${call.owner}/${call.repo} next to the repo)`,
      };
    // The remote branch first, the clone's own branch or tag next; never its working tree.
    let revision = `origin/${call.ref}`;
    text = await show(clone, `${revision}:${call.path}`, signal);
    if (text === undefined) {
      revision = call.ref!;
      text = await show(clone, `${revision}:${call.path}`, signal);
    }
    const sha =
      text === undefined
        ? undefined
        : (
            await git(
              clone,
              ["rev-parse", "--short", "--verify", "--end-of-options", `${revision}^{commit}`],
              signal,
            ).catch(() => "")
          ).trim();
    workflow = sha ? `${name} (${sha})` : name;
    if (sha) readFrom = `; read from ${revision} at ${sha} in the ${call.owner}/${call.repo} clone`;
  }
  if (text === undefined)
    return { kind: "not run", workflow, reason: `review bot (${workflow} isn't readable)` };
  const setup = botSetup(text);
  if (typeof setup === "string")
    return { kind: "not run", workflow, reason: `review bot (${workflow}: ${setup})` };
  const head = (await git(root, ["rev-parse", "--verify", "HEAD^{commit}"], signal)).trim();
  const reviewed = input.head?.replace(/\+uncommitted$/, "");
  if (reviewed && !head.startsWith(reviewed))
    return {
      kind: "not run",
      workflow:
        call.owner === undefined
          ? `${call.path} (this repo)`
          : `${call.owner}/${call.repo}/${call.path}@${call.ref}`,
      reason: `review bot (HEAD moved from ${reviewed.slice(0, 12)} while the review ran, so it would review another commit)`,
    };
  const base = (
    await git(root, ["rev-parse", "--verify", "--end-of-options", `${input.base}^{commit}`], signal)
  ).trim();
  if ((await git(root, ["rev-list", "--count", `${base}..${head}`], signal)).trim() === "0")
    return {
      kind: "not run",
      workflow,
      reason: "review bot (no commits after the base: it reviews commits, not uncommitted changes)",
    };
  const prompt = botPrompt(setup.prompt, input.pr !== undefined);
  if (!prompt)
    return {
      kind: "not run",
      workflow,
      reason: `review bot (${workflow}: the workflow's prompt changed, so review.run can't rewrite it for a branch${readFrom})`,
    };
  const notRun: string[] = [];
  const dirty =
    (await git(input.dir, ["status", "--porcelain", "--", "."], signal)).trim().length > 0;
  if (dirty) notRun.push("review bot on uncommitted changes (it reviews commits only)");

  const temp = NodeFS.mkdtempSync(
    NodePath.join(input.tempRoot ?? NodeOS.tmpdir(), "turnless-review-bot-"),
  );
  const cleanup = () => NodeFS.rmSync(temp, { recursive: true, force: true });
  try {
    const cwd = NodePath.join(temp, "repo");
    const plain = { ...process.env, ...PLAIN_GIT_ENV };
    await execFile("git", ["init", "-q", cwd], { env: plain, ...(signal ? { signal } : {}) });
    // Only the commits travel: the repo's config, hooks and working tree stay where they are.
    await git(
      cwd,
      [
        "fetch",
        "-q",
        "--no-tags",
        root,
        `${head}:refs/heads/review`,
        `${base}:refs/remotes/origin/main`,
      ],
      signal,
      plain,
    );
    const origin = (
      await git(root, ["remote", "get-url", "origin"], signal).catch(() => "")
    ).trim();
    if (origin) await git(cwd, ["config", "remote.origin.url", origin], signal, plain);
    await git(cwd, ["checkout", "-q", "review"], signal, plain);

    // The set-up writes and deletes only real folders inside the clone: a reviewed change
    // that makes one of these a symlink could point it at the user's own files.
    const managed = [
      ".agents/skills",
      ".claude/skills",
      ...SETTINGS_FILES,
      "node_modules",
      "PR_PROSE.json",
      "REVIEW_DIFF.patch",
      "REVIEW_COMMITS.txt",
      ...(call.skillsFromCheckout ? ["skills"] : []),
      ...setup.removes.map((name) => `.agents/skills/${name}`),
    ];
    const linked = managed.find((path) => symlinkOn(cwd, path));
    if (linked !== undefined || setup.removes.some((name) => !safe(name))) {
      cleanup();
      return {
        kind: "not run",
        workflow,
        reason: `review bot (${linked !== undefined ? `the change puts a symlink on ${linked}` : "a removed skill's name leaves the clone"}, so review.run won't set up the bot's clone)`,
      };
    }

    // The shared skills, as the workflow copies them. Without a source the checked-out tree
    // stays as it is, as on the runner.
    const agents = NodePath.join(cwd, ".agents", "skills");
    const claudeSkills = NodePath.join(cwd, ".claude", "skills");
    const replaceSkills = () => {
      NodeFS.rmSync(agents, { recursive: true, force: true });
      NodeFS.rmSync(claudeSkills, { recursive: true, force: true });
      NodeFS.mkdirSync(NodePath.dirname(agents), { recursive: true });
      NodeFS.mkdirSync(NodePath.dirname(claudeSkills), { recursive: true });
    };
    let skills = "none";
    let copied = false;
    // Shared skills are the bot's own only when neither they nor the workflow can come from the
    // reviewed repo (a local call, its own owner/repo, or a worktree or clone of it beside it).
    const ownRepo = /[:/]([^/:\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(origin);
    const ownKey = ownRepo ? `${ownRepo[1]}/${ownRepo[2]}`.toLowerCase() : undefined;
    const rootCommon = await commonDir(root, signal);
    const elsewhere = async (key: string, folder: string) =>
      key.toLowerCase() !== ownKey && (await commonDir(folder, signal)) !== rootCommon;
    let trusted = false;
    if (call.skillsFromCheckout) {
      const own = NodePath.join(cwd, "skills");
      if (NodeFS.existsSync(own)) {
        replaceSkills();
        NodeFS.cpSync(own, agents, { recursive: true, verbatimSymlinks: true });
        skills = `skills/ of this repo (${head.slice(0, 7)})`;
        copied = true;
      } else notRun.push("shared skills (skills-from-checkout, and the repo has no skills/)");
    } else if (setup.skills) {
      const { owner, repo, ref } = setup.skills;
      const clone =
        clones.size > 0
          ? clones.get(`${owner}/${repo}`.toLowerCase())
          : (await siblingClones(root, signal)).get(`${owner}/${repo}`.toLowerCase());
      const sha = clone
        ? (
            await git(
              clone,
              ["rev-parse", "--short", "--verify", "--end-of-options", `origin/${ref}^{commit}`],
              signal,
            ).catch(() => "")
          ).trim() ||
          (
            await git(
              clone,
              ["rev-parse", "--short", "--verify", "--end-of-options", `${ref}^{commit}`],
              signal,
            ).catch(() => "")
          ).trim()
        : "";
      if (clone && sha) {
        const tar = NodePath.join(temp, "skills.tar");
        const out = NodePath.join(temp, "skills-out");
        await git(clone, ["archive", "--format=tar", "-o", tar, sha, "skills"], signal);
        NodeFS.mkdirSync(out);
        await execFile("tar", ["-xf", tar, "-C", out], signal ? { signal } : {});
        const extracted = NodePath.join(out, "skills");
        if (!NodeFS.lstatSync(extracted, { throwIfNoEntry: false })?.isDirectory()) {
          cleanup();
          return {
            kind: "not run",
            workflow,
            reason: `review bot (${owner}/${repo}'s skills aren't a folder, so review.run won't set up the bot's clone)`,
          };
        }
        replaceSkills();
        NodeFS.renameSync(extracted, agents);
        skills = `${owner}/${repo}@${sha}`;
        copied = true;
        const workflowClone =
          call.owner !== undefined
            ? clones.get(`${call.owner}/${call.repo}`.toLowerCase())
            : undefined;
        trusted =
          workflowClone !== undefined &&
          (await elsewhere(`${call.owner}/${call.repo}`, workflowClone)) &&
          (await elsewhere(`${owner}/${repo}`, clone));
      } else notRun.push(`shared skills (no clone of ${owner}/${repo} at ${ref} next to the repo)`);
    }
    const linkedRemove = setup.removes.find((name) => symlinkOn(cwd, `.agents/skills/${name}`));
    if (copied && linkedRemove !== undefined) {
      cleanup();
      return {
        kind: "not run",
        workflow,
        reason: `review bot (the skills put a symlink on .agents/skills/${linkedRemove}, so review.run won't set up the bot's clone)`,
      };
    }
    if (copied) {
      for (const name of setup.removes)
        NodeFS.rmSync(NodePath.join(agents, name), { recursive: true, force: true });
      NodeFS.symlinkSync("../.agents/skills", claudeSkills);
    }

    // A skill, command or agent can grant tools past the bot's allow-list while it is active,
    // and Claude Code finds them in nested folders too, so one anywhere in the reviewed change
    // that could makes the bot not run. Other files under .claude or .agents (rules, output
    // styles) grant none, so only a symlink among them, which could point at a folder of skills,
    // does. Shared skills from their own repo are the bot's, as on
    // the runner: those replace the top-level folders.
    const tracked = (await git(cwd, ["ls-files", "-z"], signal, plain)).split("\0").filter(Boolean);
    const grants = tracked
      .filter(
        (path) =>
          (SUPPLIED.test(path) || (call.skillsFromCheckout && path.startsWith("skills/"))) &&
          !(copied && /^\.(?:agents|claude)\/skills(?:\/|$)/.test(path)),
      )
      .concat(copied && !trusted ? filesUnder(agents).map((file) => `.agents/skills/${file}`) : [])
      .find((path) =>
        LOADED.test(path) || (call.skillsFromCheckout && path.startsWith("skills/"))
          ? grantsTools(NodePath.join(cwd, path))
          : isLink(NodePath.join(cwd, path)),
      );
    if (grants !== undefined) {
      cleanup();
      return {
        kind: "not run",
        workflow,
        reason: `review bot (the change's ${grants} could grant the bot tools, so review.run won't run it)`,
      };
    }

    // A reviewed change must not bring its own hooks, permissions or env into this run.
    // The removal stays out of the bot's `git diff` and `git status`.
    for (const file of SETTINGS_FILES)
      if (NodeFS.existsSync(NodePath.join(cwd, file))) {
        NodeFS.rmSync(NodePath.join(cwd, file), { force: true });
        await git(cwd, ["update-index", "--skip-worktree", "--", file], signal, plain).catch(
          () => "",
        );
        notRun.push(`the repo's ${file} (a reviewed change's settings aren't loaded)`);
      }

    const reads: string[] = [];
    let wantsModules = false;
    const modules = NodePath.join(root, "node_modules");
    if (NodeFS.existsSync(modules) && NodeFS.statSync(modules).isDirectory()) {
      const real = NodeFS.realpathSync(modules);
      NodeFS.rmSync(NodePath.join(cwd, "node_modules"), { recursive: true, force: true });
      NodeFS.symlinkSync(real, NodePath.join(cwd, "node_modules"));
      reads.push(real);
    } else if (setup.installs && NodeFS.existsSync(NodePath.join(cwd, "package-lock.json")))
      wantsModules = true;

    // A file the set-up writes is made new, never written through what the change left there.
    const writeNew = (name: string, data: string) => {
      const file = NodePath.join(cwd, name);
      NodeFS.rmSync(file, { force: true });
      NodeFS.writeFileSync(file, data, { flag: "wx" });
    };
    if (input.pr)
      writeNew(
        "PR_PROSE.json",
        `${JSON.stringify({ title: input.pr.title, body: input.pr.body }, null, 2)}\n`,
      );
    else
      notRun.push(
        "the pull request's title and description for the review bot (review.run got no `pr`)",
      );
    NodeFS.mkdirSync(NodePath.join(cwd, ".git", "info"), { recursive: true });
    // The bot runs no commands: what it would print with git is in files, as git prints it
    // with no user config, so nothing it runs can read past the clone.
    const plainGit = (args: ReadonlyArray<string>) => git(cwd, args, signal, plain);
    writeNew(
      "REVIEW_DIFF.patch",
      await plainGit(["diff", "--no-ext-diff", "--no-textconv", "origin/main...HEAD"]),
    );
    writeNew("REVIEW_COMMITS.txt", await plainGit(["log", "--no-decorate", "origin/main..HEAD"]));
    NodeFS.appendFileSync(
      NodePath.join(cwd, ".git", "info", "exclude"),
      ".agents/skills/\n.claude/skills\nPR_PROSE.json\nREVIEW_DIFF.patch\nREVIEW_COMMITS.txt\n/node_modules\n",
    );
    return {
      kind: "ready",
      cwd,
      cleanup,
      prompt,
      model: setup.model,
      disallowed: setup.disallowed,
      reads,
      wantsModules,
      workflow,
      skills,
      notRun,
    };
  } catch (cause) {
    cleanup();
    throw cause;
  }
};

/**
 * Whether a review bot may want the checks' node_modules: the repo calls one and has a
 * package-lock.json but no node_modules. Read before the checks job starts, so it packs them.
 */
export const botMayWantModules = async (dir: string, signal?: AbortSignal) => {
  const root = (await git(dir, ["rev-parse", "--show-toplevel"], signal)).trim();
  return (
    !NodeFS.existsSync(NodePath.join(root, "node_modules")) &&
    NodeFS.existsSync(NodePath.join(root, "package-lock.json")) &&
    findBotCall(await committedWorkflows(root, signal)) !== undefined
  );
};

/**
 * The checks' node_modules, unpacked into the bot's clone; a line for Did not run when there
 * are none. tar refuses `..` and absolute names, and a link in it is removed, so the bot reads
 * nothing outside the clone through them.
 */
export const unpackBotModules = async (
  cwd: string,
  tarball: string,
  signal?: AbortSignal,
): Promise<string | undefined> => {
  const missing =
    "npm ci for the review bot (the checks' install sent back no node_modules, so it can't read the dependencies its bot reads)";
  let size = 0;
  try {
    size = NodeFS.statSync(tarball).size;
  } catch {}
  if (size === 0) return missing;
  const modules = NodePath.join(cwd, "node_modules");
  try {
    NodeFS.rmSync(modules, { recursive: true, force: true });
    await execFile("tar", ["-xzf", tarball, "-C", cwd, "node_modules"], {
      ...(signal ? { signal } : {}),
      maxBuffer: 1024 * 1024,
    });
    for (const entry of NodeFS.readdirSync(modules, { recursive: true, withFileTypes: true }))
      if (!entry.isFile() && !entry.isDirectory())
        NodeFS.rmSync(NodePath.join(entry.parentPath, entry.name), { force: true });
  } catch {
    NodeFS.rmSync(modules, { recursive: true, force: true });
    return "npm ci for the review bot (the checks' node_modules didn't unpack, so it can't read the dependencies its bot reads)";
  }
  return undefined;
};

// The summary
// -----------

/** The bot's section of the PR summary, and its lines for Did not run. */
export const botSummary = (bot: BotRecord | undefined) => {
  if (!bot || bot.state === "skipped") return { section: [], notRun: [] };
  const notRun = [
    ...(bot.notRun ?? []),
    ...(bot.state === "not run" && bot.error ? [bot.error] : []),
  ];
  if (bot.state === "not run") return { section: [], notRun };
  const section = [
    `## Review bot (${bot.workflow ?? "?"}, ${bot.model ?? "?"}, skills ${bot.skills ?? "?"})`,
    "",
  ];
  if (bot.state === "running") section.push("The bot review is still running.");
  else if (bot.state === "failed")
    section.push(`The bot review failed: ${bot.error ?? "unknown error"}`);
  else {
    const comments = bot.comments ?? [];
    const summaryOnly = bot.summaryFindings ?? 0;
    section.push(
      comments.length === 0 && summaryOnly === 0
        ? "The bot would pass this: no comments."
        : `The bot would comment: ${comments.length} on lines, ${summaryOnly} in its summary only.`,
    );
    for (const comment of comments)
      section.push("", `- ${comment.file}:${comment.line}: ${comment.body}`);
    if (bot.summary) section.push("", "Its summary:", "", bot.summary);
    if ((bot.deniedTools ?? []).length > 0)
      section.push("", `Bot tool calls refused: ${bot.deniedTools!.join(", ")}`);
  }
  return { section, notRun };
};
