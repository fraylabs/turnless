// @effect-diagnostics nodeBuiltinImport:off
// The containers a repo's CI starts beside its checks (SQL Server, Postgres), read on the Mac
// from .ci.json or the GitHub workflows, so review.run starts the same ones on Boat.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { parse as parseYaml } from "yaml";

import { readCapped } from "./ReviewRun.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

const TEXT_CAP = 512 * 1024;

export interface ReviewService {
  readonly name: string;
  readonly image: string;
  readonly env: Record<string, string>;
  /** `host:container` pairs; a bare container port is published on the same host port. */
  readonly ports: ReadonlyArray<string>;
  /** `docker run` options, split into words (`--health-cmd`, `--health-interval`). */
  readonly options: ReadonlyArray<string>;
}

export interface ReviewServices {
  readonly services: ReadonlyArray<ReviewService>;
  /**
   * The checks' env: the workflow's, job's and check steps' `env:` and their literal
   * `echo K=V >> $GITHUB_ENV` lines, or `.ci.json`'s `env`.
   */
  readonly env: Record<string, string>;
  /** What CI does that review.run won't, one reason each (`NOT RUN <line>`). */
  readonly notRun: ReadonlyArray<string>;
  /**
   * Checks the pull-request jobs run that aren't package scripts, as review.run runs them:
   * `npm audit`, the test run with its coverage threshold, the schema's migrations and types.
   */
  readonly checks?: ReadonlyArray<{
    readonly name: string;
    readonly run: string;
    /** The package-script check's run this one takes the place of (the test run). */
    readonly replaces?: string;
  }>;
}

// Expressions
// -----------

class Unresolved extends Error {}

type Value =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<Value>
  | { readonly [key: string]: Value };

const truthy = (value: Value) => value !== null && value !== false && value !== 0 && value !== "";

interface Context {
  readonly inputs: Record<string, Value>;
  /** `secrets.X` becomes one throwaway per name. */
  readonly secret: (name: string) => string;
  /** The `github` context a pull request's run has, as far as review.run knows it. */
  readonly github?: { readonly [key: string]: Value };
  /** `job.services.<name>.id`: the container review.run starts for that service. */
  readonly job?: { readonly [key: string]: Value };
  /** `steps.<id>.outputs.<name>`, only where review.run knows what that step writes. */
  readonly steps?: { readonly [key: string]: Value };
}

/** A value as text, the way GitHub turns one into a string. */
const asText = (value: Value): string =>
  value === null
    ? ""
    : typeof value === "object"
      ? JSON.stringify(value)
      : typeof value === "number" && Object.is(value, -0)
        ? "0"
        : String(value);

const sameText = (a: Value, b: Value) =>
  typeof a === "string" && typeof b === "string" ? a.toLowerCase() === b.toLowerCase() : a === b;

/** JSON as an expression value; anything else (a top-level number's NaN) is not one. */
const fromJson = (raw: string): Value => {
  const parsed: unknown = JSON.parse(raw);
  return parsed as Value;
};

/** GitHub's expression functions that read only their arguments. */
const FUNCTIONS: Record<string, (args: ReadonlyArray<Value>) => Value> = {
  contains: ([search = null, item = null]) =>
    Array.isArray(search)
      ? search.some((element) => sameText(element, item))
      : asText(search).toLowerCase().includes(asText(item).toLowerCase()),
  startswith: ([value = null, prefix = null]) =>
    asText(value).toLowerCase().startsWith(asText(prefix).toLowerCase()),
  endswith: ([value = null, suffix = null]) =>
    asText(value).toLowerCase().endsWith(asText(suffix).toLowerCase()),
  format: ([template = null, ...args]) =>
    asText(template).replace(/\{\{|\}\}|\{(\d+)\}/g, (match, index?: string) => {
      if (match === "{{") return "{";
      if (match === "}}") return "}";
      const at = Number(index);
      if (at >= args.length) throw new Unresolved(`format: no argument ${at}`);
      return asText(args[at]!);
    }),
  join: ([array = null, separator = ","]) =>
    Array.isArray(array) ? array.map(asText).join(asText(separator)) : asText(array),
  tojson: ([value = null]) => JSON.stringify(value, null, 2),
  fromjson: ([raw = null]) => {
    try {
      return fromJson(asText(raw));
    } catch {
      throw new Unresolved(`fromJSON(${asText(raw)})`);
    }
  },
  // A job's or step's `if:` is read as in a run where every earlier step passed.
  success: () => true,
  always: () => true,
  failure: () => false,
  cancelled: () => false,
};

/** A parsed `${{ }}` expression. */
type Expression =
  | { readonly kind: "literal"; readonly value: Value }
  | { readonly kind: "ref"; readonly path: string }
  | { readonly kind: "not"; readonly of: Expression }
  | {
      readonly kind: "==" | "!=" | "&&" | "||";
      readonly left: Expression;
      readonly right: Expression;
    }
  | { readonly kind: "call"; readonly name: string; readonly args: ReadonlyArray<Expression> };

/**
 * GitHub's `${{ }}` grammar: names, literals, `!`, `==`, `!=`, `&&`, `||`, parentheses and the
 * functions above. Unknown functions (`hashFiles`) and bad syntax throw Unresolved.
 */
const parseExpression = (source: string): Expression => {
  const tokens = source.match(
    /\s*('(?:[^']|'')*'|&&|\|\||==|!=|!|\(|\)|,|[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*)*|-?\d+(?:\.\d+)?|\S)/g,
  );
  const list = (tokens ?? []).map((token) => token.trim());
  let at = 0;
  const peek = () => list[at];
  const primary = (): Expression => {
    const token = list[at++];
    if (token === undefined) throw new Unresolved(source);
    if (token === "!") return { kind: "not", of: primary() };
    if (token === "(") {
      const inner = or();
      if (list[at++] !== ")") throw new Unresolved(source);
      return inner;
    }
    if (token.startsWith("'"))
      return { kind: "literal", value: token.slice(1, -1).replace(/''/g, "'") };
    if (/^-?\d/.test(token)) return { kind: "literal", value: Number(token) };
    if (token === "true" || token === "false") return { kind: "literal", value: token === "true" };
    if (token === "null") return { kind: "literal", value: null };
    if (peek() === "(" && /^[A-Za-z_]\w*$/.test(token)) {
      at++;
      const args: Expression[] = [];
      if (peek() !== ")")
        for (;;) {
          args.push(or());
          if (peek() !== ",") break;
          at++;
        }
      if (list[at++] !== ")") throw new Unresolved(source);
      const name = token.toLowerCase();
      if (!Object.hasOwn(FUNCTIONS, name)) throw new Unresolved(source);
      return { kind: "call", name, args };
    }
    if (!/^[A-Za-z_]/.test(token)) throw new Unresolved(source);
    return { kind: "ref", path: token };
  };
  const equality = (): Expression => {
    let left = primary();
    while (peek() === "==" || peek() === "!=") {
      const kind = list[at++] as "==" | "!=";
      left = { kind, left, right: primary() };
    }
    return left;
  };
  const and = (): Expression => {
    let left = equality();
    while (peek() === "&&") {
      at++;
      left = { kind: "&&", left, right: equality() };
    }
    return left;
  };
  const or = (): Expression => {
    let left = and();
    while (peek() === "||") {
      at++;
      left = { kind: "||", left, right: and() };
    }
    return left;
  };
  const expression = or();
  if (at !== list.length) throw new Unresolved(source);
  return expression;
};

/** `inputs.x`, `secrets.X`, and paths into the `github` and `job` values the context has. */
const lookup = (path: string, context: Context, source: string): Value => {
  const [root, ...rest] = path.split(".");
  if (rest.length === 1 && root === "inputs")
    return Object.hasOwn(context.inputs, rest[0]!) ? context.inputs[rest[0]!]! : null;
  if (rest.length === 1 && root === "secrets") return context.secret(rest[0]!);
  const top =
    root === "github"
      ? context.github
      : root === "job"
        ? context.job
        : root === "steps"
          ? context.steps
          : undefined;
  if (top && rest.length > 0) {
    let value: Value = top;
    for (const part of rest) {
      if (
        value === null ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        !Object.hasOwn(value, part)
      )
        throw new Unresolved(source);
      value = (value as { readonly [key: string]: Value })[part]!;
    }
    return value;
  }
  throw new Unresolved(source);
};

/** The value in a run where every earlier step passed; `&&` and `||` stop at the side that decides, as on GitHub. */
const valueOf = (node: Expression, context: Context, source: string): Value => {
  switch (node.kind) {
    case "literal":
      return node.value;
    case "ref":
      return lookup(node.path, context, source);
    case "not":
      return !truthy(valueOf(node.of, context, source));
    case "==":
    case "!=": {
      // GitHub compares strings case-insensitively; numbers and booleans as they are.
      const same = sameText(
        valueOf(node.left, context, source),
        valueOf(node.right, context, source),
      );
      return node.kind === "==" ? same : !same;
    }
    case "&&": {
      const left = valueOf(node.left, context, source);
      return truthy(left) ? valueOf(node.right, context, source) : left;
    }
    case "||": {
      const left = valueOf(node.left, context, source);
      return truthy(left) ? left : valueOf(node.right, context, source);
    }
    case "call":
      return FUNCTIONS[node.name]!(node.args.map((arg) => valueOf(arg, context, source)));
  }
};

/**
 * GitHub's `${{ }}` grammar, the part review.run can know before a run: `inputs.x`,
 * `secrets.X`, the `github` and `job` values in the context, literals, `!`, `==`, `!=`, `&&`,
 * `||`, parentheses and the functions above. `steps.*` resolves only where the context holds
 * that step's outputs; anything else (`needs.*`, `hashFiles`) throws Unresolved rather than
 * being guessed.
 */
export const evaluate = (source: string, context: Context): Value =>
  valueOf(parseExpression(source), context, source);

/** A workflow value with its `${{ }}` parts filled in; one whole expression keeps its type. */
export const fill = (value: unknown, context: Context): Value => {
  if (typeof value !== "string") {
    if (value === undefined || value === null) return null;
    if (typeof value === "number" || typeof value === "boolean") return value;
    throw new Unresolved(JSON.stringify(value));
  }
  const whole = /^\s*\$\{\{((?:(?!\}\})[\s\S])*)\}\}\s*$/.exec(value);
  if (whole) return evaluate(whole[1]!, context);
  return value.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expression: string) =>
    asText(evaluate(expression, context)),
  );
};

/** An `if:` value: bare text is an expression too. */
const condition = (value: unknown, context: Context): boolean => {
  if (value === undefined || value === null) return true;
  if (typeof value === "boolean") return value;
  const text = String(value);
  const whole = /^\s*\$\{\{((?:(?!\}\})[\s\S])*)\}\}\s*$/.exec(text);
  return truthy(evaluate(whole ? whole[1]! : text, context));
};

// Workflows
// ---------

type Job = Record<string, unknown>;
type Workflow = {
  readonly on?: unknown;
  readonly env?: unknown;
  readonly defaults?: unknown;
  readonly jobs?: Record<string, Job>;
};

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const parse = (text: string | undefined): Workflow | undefined => {
  if (text === undefined) return undefined;
  try {
    const parsed = parseYaml(text, { maxAliasCount: 100 });
    return typeof parsed === "object" && parsed !== null ? (parsed as Workflow) : undefined;
  } catch {
    return undefined;
  }
};

/** Words of a docker options string, quotes honoured; `$`, backticks and the like stay text. */
export const splitOptions = (options: string) => {
  const words: string[] = [];
  let word = "";
  let quote: string | undefined;
  let started = false;
  for (const char of options) {
    if (quote) {
      if (char === quote) quote = undefined;
      else word += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started || word) words.push(word);
      word = "";
      started = false;
    } else word += char;
  }
  if (started || word) words.push(word);
  return words;
};

/** Triggers that run on a pull request; a repo with none is judged by its push workflows. */
const triggers = (on: unknown): ReadonlyArray<string> =>
  typeof on === "string" ? [on] : Array.isArray(on) ? on.map(String) : Object.keys(record(on));

const GITHUB_ENV_LINE =
  /^\s*echo\s+(["']?)([A-Za-z_][A-Za-z0-9_]*)=((?:\$\{\{[^}]*\}\}|[^"'\s])*)\1\s*>>\s*"?\$\{?GITHUB_ENV\}?"?\s*(?:#.*)?$/;

/** Shell keywords that only steer a wait; what follows them is checked. */
const WAIT_KEYWORD = /^(?:if|then|else|elif|do|while|until|!|\{|\(|time)\s+/;
const WAIT_DONE = /^(?:done|fi|then|else|do|\}|\)|break|continue|true|false|:)$/;
/** Flags of `docker exec` that take a value. */
const EXEC_VALUE_FLAGS = new Set(["-e", "--env", "-u", "--user", "-w", "--workdir", "--env-file"]);
/** `docker run` options that mount Boat paths, publish beyond loopback or widen a container. */
const WIDENING_OPTION =
  /^(?:--volume|--volumes-from|--mount|--publish|--publish-all|--privileged|--network|--net|--cap-add|--device|--device-cgroup-rule|--env-file|--pid|--ipc|--uts|--userns|--cgroupns|--cgroup-parent|--runtime|--security-opt)(?:=|$)|^-[ditPq]*[vpP]/;
/** A refused short option, also inside a cluster of `docker run`'s on/off flags (`-dv`, `-qP`). */
const WIDENING_SHORT = /^-[ditPq]*([vpP])/;

/**
 * Why a service isn't started as CI starts it: its mounts or registry login (keys review.run
 * doesn't copy), or `options` that mount, publish beyond loopback or widen the container.
 */
const refusedOption = (spec: Record<string, unknown>, options: ReadonlyArray<string>) => {
  const keys = ["volumes", "credentials"].filter((key) => spec[key] !== undefined);
  if (keys.length > 0) return keys.join("/");
  const widening = options.find((option) => WIDENING_OPTION.test(option));
  if (widening === undefined) return undefined;
  return widening.startsWith("--")
    ? widening.split("=")[0]!
    : `-${WIDENING_SHORT.exec(widening)![1]}`;
};
/** A query flag's literal patterns: its uses, attached values, and uses passing `SELECT 1`. */
const QUERY_FLAGS = {
  sqlcmd: {
    given: /(?:^|\s)-[Qq](?=[\s=]|$)/g,
    attached: /(?:^|\s)-[Qq][^\s=]/,
    select1: /(?:^|\s)-[Qq]\s+(["']?)\s*SELECT\s+1\s*;?\s*\1(?=\s|$)/gi,
  },
  psql: {
    given: /(?:^|\s)(?:-c|--command)(?=[\s=]|$)/g,
    attached: /(?:^|\s)(?:-c|--command)[^\s=]/,
    select1: /(?:^|\s)(?:-c|--command)\s+(["']?)\s*SELECT\s+1\s*;?\s*\1(?=\s|$)/gi,
  },
  mysql: {
    given: /(?:^|\s)(?:-e|--execute)(?=[\s=]|$)/g,
    attached: /(?:^|\s)(?:-e|--execute)[^\s=]/,
    select1: /(?:^|\s)(?:-e|--execute)\s+(["']?)\s*SELECT\s+1\s*;?\s*\1(?=\s|$)/gi,
  },
};
/** Every query the tool's flag passes is `SELECT 1` (a second `-c` could do anything). */
const onlySelect1 = (args: string, flag: (typeof QUERY_FLAGS)[keyof typeof QUERY_FLAGS]) => {
  const given = args.match(flag.given)?.length ?? 0;
  return (
    given > 0 && !flag.attached.test(args) && given === (args.match(flag.select1)?.length ?? 0)
  );
};
/** curl/wget flags that send a method, a body or a file, also attached (`-XPOST`, `-sd@f`). */
const SENDS = /(?:^|\s)(?:-[A-Za-z]*[XdFT]|--(?:request|data|form|upload|post|method|json|body))/;

/** A bare port published on the same host port, its `/tcp` or `/udp` kept at the end. */
const mirrorPort = (port: string) => {
  if (port.includes(":")) return port;
  const [number, protocol] = port.split("/");
  return `${number}:${number}${protocol === undefined ? "" : `/${protocol}`}`;
};

/** Whether `command` (no `docker exec` prefix) only asks a service whether it is up. */
const probe = (command: string): boolean => {
  const [first = "", ...rest] = command.split(/\s+/);
  const args = rest.join(" ");
  const tool = first
    .replace(/^["']|["']$/g, "")
    .split("/")
    .at(-1)!;
  switch (tool) {
    case "pg_isready":
      return true;
    case "sqlcmd":
      return onlySelect1(args, QUERY_FLAGS.sqlcmd) && !/(?:^|\s)(?:-i|--input-file)/.test(args);
    case "psql":
      return onlySelect1(args, QUERY_FLAGS.psql) && !/(?:^|\s)(?:-[A-Za-z]*f|--file)/.test(args);
    case "mysql":
      return onlySelect1(args, QUERY_FLAGS.mysql);
    case "mysqladmin":
    case "redis-cli":
      return /(?:^|\s)ping$/i.test(args);
    case "nc":
      return /(?:^|\s)-z\b/.test(args);
    case "curl":
    case "wget":
      return !SENDS.test(args);
    default:
      return false;
  }
};

/** Whether one simple command of a wait step is a wait: control flow, sleeps, messages, probes. */
const waitCommand = (segment: string): boolean => {
  let text = segment
    .trim()
    .replace(/\s+(?:\d?>>?\s*\/dev\/null|\d?>&\d)/g, "")
    .trim();
  while (WAIT_KEYWORD.test(text)) text = text.replace(WAIT_KEYWORD, "").trim();
  // A closing `)` or `}` of a group, not of the command's own `$(...)`.
  const count = (pattern: RegExp) => (text.match(pattern) ?? []).length;
  if (count(/[)}]/g) > count(/[({]/g)) text = text.replace(/\s*[)}]$/, "").trim();
  if (text === "" || WAIT_DONE.test(text)) return true;
  // `$((...))` is arithmetic; any other `$(` or backtick runs a command.
  if (/`|\$\((?!\()/.test(text.replace(/\$\(seq(?:\s+\d+)+\)/g, ""))) return false;
  if (/^for\s+[A-Za-z_]\w*\s+in\s+(?:\$\(seq(?:\s+\d+)+\)|\{\d+\.\.\d+\}|[\d\s]+)$/.test(text))
    return true;
  if (/^[A-Za-z_]\w*=(?:\$\(\([^()]*\)\)|[\w.-]*)$/.test(text)) return true;
  if (/^(?:\[\[?|test)\s/.test(text)) return true;
  if (/^(?:sleep|exit|return)(?:\s+\d+)?$/.test(text)) return true;
  if (/^(?:echo|printf)\b/.test(text)) return !/>/.test(text.replace(/>\s*\/dev\/tcp\//g, ""));
  if (
    /^(?:timeout\s+\S+\s+)?(?:(?:bash|sh)\s+-c\s+)?["']?(?:cat\s*)?<\s*\/dev\/tcp\/[^\s"']+["']?$/.test(
      text,
    )
  )
    return true;
  if (/^grep\s/.test(text)) return !/>/.test(text);
  if (/^docker\s+(?:container\s+)?(?:inspect|logs|ps)\b/.test(text)) return true;
  text = text.replace(/^timeout\s+\S+\s+/, "");
  if (/^docker\s+exec\s/.test(text)) {
    const tokens = text.split(/\s+/).slice(2);
    let at = 0;
    while (at < tokens.length && tokens[at]!.startsWith("-"))
      at += EXEC_VALUE_FLAGS.has(tokens[at]!) ? 2 : 1;
    return probe(tokens.slice(at + 1).join(" "));
  }
  return probe(text);
};

/** The text as one single-quoted shell word. */
const quote = (text: string) => `'${text.replace(/'/g, "'\\''")}'`;

/**
 * Whether a step does nothing but wait for a service (review.run waits itself). Fails closed:
 * every simple command must be one review.run knows only reads.
 */
const readinessOnly = (lines: ReadonlyArray<string>) =>
  lines.every((line) => line.split(/;|&&|\|\||\|/).every(waitCommand));

/** A check's commands as review.run compares them: `<pm> test` is `<pm> run test`, any install is one. */
const commandsOf = (run: string): ReadonlyArray<string> =>
  run
    .replace(/\\\n/g, " ")
    .split(/\n|;|&&|\|\|/)
    .map((part) =>
      part
        .trim()
        .replace(/^[{(]\s*|\s*[})]$/g, "")
        .replace(/\s+/g, " "),
    )
    .filter(
      (part) =>
        part !== "" &&
        !/^(?:corepack enable|command -v |export |curl .*bun\.sh\/install)/.test(part) &&
        !part.startsWith("#"),
    )
    .map((part) => {
      if (/^(?:npm|pnpm|yarn|bun) (?:ci|install|i)(?: |$)/.test(part)) return "install";
      return part.replace(/^(npm|pnpm|yarn) test(?= |$)/, "$1 run test");
    });

/** At most this many `workflow step` lines; the rest are counted. */
const STEP_LINES = 10;

export interface WorkflowSource {
  /** `.github/workflows/<file>` texts of the repo. */
  readonly files: ReadonlyArray<{ readonly name: string; readonly text: string }>;
  /** The text of `owner/repo/<path>@ref`, from a local clone; undefined when none has it. */
  readonly called: (owner: string, repo: string, path: string, ref: string) => string | undefined;
}

/**
 * The services, env, checks and not-run steps of the repo's pull-request jobs. `checkRuns` are
 * the commands review.run runs itself (`npm ci`, `npm run lint`); a workflow step starting with
 * one is covered. CI's audit, test-with-coverage and schema steps become checks, a tree step is
 * covered by review.run's own tree check (`treeChecked`), and any other `run:` step is listed as
 * not run, with why.
 */
export const workflowServices = (
  source: WorkflowSource,
  checkRuns: ReadonlyArray<string>,
  secret: (name: string) => string,
  /** The `github` context a pull request's run of this repo has. */
  github?: { readonly [key: string]: Value },
  /** The repo's package.json script names; `db:migrate` turns on CI's schema steps. */
  scripts: ReadonlyArray<string> = [],
  /** review.run runs its own tree check (`runsTreeCheck`), so CI's `git diff --exit-code` is its. */
  treeChecked = false,
): ReviewServices => {
  const services = new Map<string, ReviewService>();
  const env: Record<string, string> = {};
  const notRun = new Set<string>();
  /** Steps that didn't run, with why. */
  const steps = new Map<string, string>();
  const checks = new Map<string, { readonly run: string; readonly replaces?: string }>();
  // A second job's step under a check name already taken runs other commands: it is listed.
  const addCheck = (
    name: string,
    check: { readonly run: string; readonly replaces?: string },
    step: string,
  ) => {
    const had = checks.get(name);
    if (had === undefined || had.run === check.run) checks.set(name, check);
    else steps.set(step, `another job's ${name} runs instead`);
  };
  const parsed = source.files
    .map((file) => ({ name: file.name, workflow: parse(file.text) }))
    .filter((file) => {
      if (!file.workflow) notRun.add(`services (could not parse .github/workflows/${file.name})`);
      return file.workflow !== undefined;
    });
  const onPull = parsed.filter((file) =>
    triggers(file.workflow!.on).some((name) => name.startsWith("pull_request")),
  );
  const chosen =
    onPull.length > 0
      ? onPull
      : parsed.filter((file) => triggers(file.workflow!.on).includes("push"));
  const checkCommands = checkRuns.flatMap(commandsOf);
  // Each command of the step is one of the checks', maybe with more arguments; a step of only
  // setup review.run does itself (`corepack enable`) is covered too.
  const covered = (run: string) =>
    commandsOf(run).every((command) =>
      checkCommands.some((check) => command === check || command.startsWith(`${check} `)),
    );
  /** Each env value filled, or listed as not run when its expression can't be evaluated. */
  const takeEnv = (values: unknown, context: Context) => {
    for (const [name, value] of Object.entries(record(values)))
      try {
        const filled = fill(value, context);
        env[name] = asText(filled);
      } catch {
        notRun.add(`env ${name} (set from an expression review.run can't evaluate)`);
      }
  };
  const checkOnly = checkCommands.filter((check) => check !== "install");
  /** A step that runs one of the checks, not only the install or setup. */
  const runsACheck = (run: string) =>
    covered(run) &&
    commandsOf(run).some((command) =>
      checkOnly.some((check) => command === check || command.startsWith(`${check} `)),
    );
  /** Called workflow files read so far, at most CALLED_FILES. */
  const read = new Set<string>();
  // `workflow` is the one the job is in, for its top-level env and defaults (a called
  // workflow's own, as GitHub doesn't pass the caller's on). `path` is the calls that led here.
  const readJob = (
    job: Job,
    context: Context,
    where: string,
    depth: number,
    workflow: Workflow,
    path: ReadonlyArray<string>,
    /** The repo a called workflow came from, for its own `./.github/workflows/` calls. */
    from?: { readonly owner: string; readonly repo: string; readonly ref: string },
  ): void => {
    const uses = typeof job.uses === "string" ? job.uses : undefined;
    // The repo's review bot is bot mode's, not a check, whatever its `if:`.
    if (uses && /\/\.github\/workflows\/[^/@\s]*claude-code-review\.ya?ml(?:@|$)/.test(uses))
      return;
    try {
      if (!condition(job.if, context)) return;
    } catch {
      const what = Object.keys(record(job.services)).length > 0 ? "services" : "job";
      notRun.add(
        `${what} (${where} runs only if ${String(job.if)}, which review.run can't evaluate)`,
      );
      return;
    }
    if (uses) {
      // The top-level workflow is the first of GitHub's levels.
      if (depth >= REUSABLE_DEPTH - 1) {
        notRun.add(
          `services (${where} calls reusable workflows more than ${REUSABLE_DEPTH} levels deep)`,
        );
        return;
      }
      const called = /^([^/\s]+)\/([^/\s]+)\/(\.github\/workflows\/[^@\s]+)@(\S+)$/.exec(uses);
      const local = /^\.\/(\.github\/workflows\/\S+)$/.exec(uses);
      // A local call inside a called workflow is a file of that workflow's repo, at its ref.
      const next = called
        ? { owner: called[1]!, repo: called[2]!, ref: called[4]! }
        : local && from
          ? from
          : undefined;
      const key = called
        ? `${called[1]}/${called[2]}/${called[3]}@${called[4]}`
        : local && from
          ? `${from.owner}/${from.repo}/${local[1]}@${from.ref}`
          : `./${local?.[1] ?? uses}`;
      if (path.includes(key)) {
        notRun.add(`services (${where} calls ${uses}, which calls back to itself)`);
        return;
      }
      if (!read.has(key) && read.size >= CALLED_FILES) {
        notRun.add(`services (${where} calls ${uses}, past ${CALLED_FILES} called workflow files)`);
        return;
      }
      read.add(key);
      const text = called
        ? source.called(called[1]!, called[2]!, called[3]!, called[4]!)
        : local && from
          ? source.called(from.owner, from.repo, local[1]!, from.ref)
          : local
            ? source.files.find((file) => `.github/workflows/${file.name}` === local[1])?.text
            : undefined;
      const inner = parse(text);
      if (!inner) {
        notRun.add(`services (${where} calls ${uses}, which no local clone has)`);
        return;
      }
      const declared = record(record(record(inner.on).workflow_call).inputs);
      const given = record(job.with);
      const inputs: Record<string, Value> = {};
      try {
        for (const [name, spec] of Object.entries(declared))
          inputs[name] =
            name in given ? fill(given[name], context) : fill(record(spec).default, context);
      } catch (cause) {
        notRun.add(`services (${where}: can't evaluate ${(cause as Error).message})`);
        return;
      }
      for (const [name, innerJob] of Object.entries(record(inner.jobs)))
        readJob(
          record(innerJob),
          { ...context, inputs },
          `${uses} job ${name}`,
          depth + 1,
          inner,
          [...path, key],
          next,
        );
      return;
    }
    if (record(job.strategy).matrix !== undefined && Object.keys(record(job.services)).length > 0) {
      notRun.add(`services (${where} uses a matrix)`);
      return;
    }
    if (job.container !== undefined && Object.keys(record(job.services)).length > 0) {
      notRun.add(`services (${where} runs in a container, so its services are not on localhost)`);
      return;
    }
    const jobSteps = (Array.isArray(job.steps) ? job.steps : []).map(record);
    // Env and containers come only from jobs that run a check review.run runs (not deploy,
    // build or scanner jobs that only install); another job's services are listed, its steps
    // as usual below.
    const runsCheck = jobSteps.some((step) => typeof step.run === "string" && runsACheck(step.run));
    if (!runsCheck && Object.keys(record(job.services)).length > 0)
      notRun.add(`services (${where} runs none of the package scripts review.run runs)`);
    if (runsCheck) {
      takeEnv(workflow.env, context);
      takeEnv(job.env, context);
    }
    // One service that can't be evaluated is NOT RUN alone; the job's others still start.
    if (runsCheck)
      for (const [name, raw] of Object.entries(record(job.services))) {
        try {
          const spec = record(raw);
          const unsupported = refusedOption(spec, []);
          if (unsupported) {
            notRun.add(
              `services (${where} service ${name} uses ${unsupported} review.run doesn't copy)`,
            );
            continue;
          }
          const image = fill(spec.image, context);
          // GitHub skips a service whose image is empty.
          if (image === null || image === "") continue;
          const serviceEnv: Record<string, string> = {};
          for (const [key, value] of Object.entries(record(spec.env))) {
            const filled = fill(value, context);
            serviceEnv[key] = asText(filled);
          }
          const ports = (Array.isArray(spec.ports) ? spec.ports : []).map((port) => {
            const text = String(fill(port, context));
            return mirrorPort(text);
          });
          const options = splitOptions(
            spec.options === undefined ? "" : String(fill(spec.options, context)),
          );
          const widening = refusedOption({}, options);
          if (widening) {
            notRun.add(
              `services (${where} service ${name} uses ${widening} review.run doesn't copy)`,
            );
            continue;
          }
          const service = { name, image: String(image), env: serviceEnv, ports, options };
          const taken = services.get(name);
          if (!taken) services.set(name, service);
          else if (JSON.stringify(taken) !== JSON.stringify(service))
            notRun.add(
              `services (${where} service ${name} differs from another job's ${name}; the first is started)`,
            );
        } catch (cause) {
          notRun.add(
            `services (${where} service ${name}: can't evaluate ${(cause as Error).message})`,
          );
        }
      }
    const ids = [...services.keys()];
    const jobContext: Context = {
      ...context,
      job: {
        services: Object.fromEntries(
          Object.keys(record(job.services))
            .filter((name) => ids.includes(name))
            .map((name) => [name, { id: `review-svc-${ids.indexOf(name)}` }]),
        ),
      },
    };
    // A step's shell and folder fall back to the job's defaults, then the workflow's.
    const defaults = {
      ...record(record(workflow.defaults).run),
      ...record(record(job.defaults).run),
    };
    /**
     * The step as one bash command, stopping at its first failure as GitHub's runs do (`bash -e`,
     * and `-o pipefail` for `shell: bash`): its env exported, then its script, both filled.
     */
    const asCheck = (step: Record<string, unknown>): string | undefined => {
      const shell = step.shell ?? defaults.shell;
      if (shell !== undefined && shell !== "bash") return undefined;
      if ((step["working-directory"] ?? defaults["working-directory"]) !== undefined)
        return undefined;
      const text = typeof step.run === "string" ? step.run : "";
      // The runner's files go to throwaway ones; any other runner variable isn't set here.
      const files = RUNNER_FILES.filter((name) => new RegExp(`\\$\\{?${name}\\b`).test(text));
      if (
        [...text.matchAll(/\$\{?((?:GITHUB|RUNNER)_[A-Z_]+)/g)].some(
          ([, name]) => !RUNNER_FILES.includes(name!),
        )
      )
        return undefined;
      try {
        const exports = Object.entries(record(step.env)).map(([key, value]) => {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Unresolved(key);
          return `export ${key}=${quote(asText(fill(value, jobContext)))}`;
        });
        return [
          shell === "bash" ? "set -eo pipefail" : "set -e",
          ...files.map(
            (name) => `export ${name}="$(mktemp${name === "RUNNER_TEMP" ? " -d" : ""})"`,
          ),
          ...exports,
          asText(fill(step.run, jobContext)),
        ].join("\n");
      } catch {
        return undefined;
      }
    };
    // CI's schema steps: a step writes whether package.json has `db:migrate` to its outputs,
    // and the steps gated on that output create the database, migrate it and check its types.
    const find = jobSteps.find(
      (step) =>
        typeof step.id === "string" &&
        typeof step.run === "string" &&
        step.run.includes("db:migrate") &&
        step.run.includes("GITHUB_OUTPUT"),
    );
    const schemaId = find?.id as string | undefined;
    const output =
      typeof find?.run === "string" ? /([A-Za-z_][\w-]*)=\$\(/.exec(find.run)?.[1] : undefined;
    // review.run answers for a find step only when it prints whether package.json has
    // `db:migrate` as true or false (`!== undefined` or `Boolean(...)`); whatever else one
    // writes is not guessed.
    // Only the one echo of the root package.json's answer; a find step in another folder or
    // shell, or one that also does other work, reads another package.json or runs otherwise.
    const findKnown =
      typeof find?.run === "string" &&
      /^echo "[A-Za-z_][\w-]*=\$\(node -p '(?:require\("\.\/package\.json"\)\.scripts\?\.\["db:migrate"\] !== undefined|Boolean\(require\("\.\/package\.json"\)\.scripts\?\.\["db:migrate"\]\))'\)" >> "?\$\{?GITHUB_OUTPUT\}?"?$/.test(
        find.run.trim(),
      ) &&
      ((find.shell ?? defaults.shell) === undefined || (find.shell ?? defaults.shell) === "bash") &&
      (find["working-directory"] ?? defaults["working-directory"]) === undefined;
    const gated = (step: Record<string, unknown>) =>
      schemaId !== undefined &&
      output !== undefined &&
      String(step.if ?? "").includes(`steps.${schemaId}.outputs`);
    const label = (step: Record<string, unknown>) =>
      (typeof step.name === "string" ? step.name : String(step.run).split("\n")[0]!.trim()).slice(
        0,
        120,
      );
    let schemaUnread: string | undefined;
    // A schema step CI doesn't fail on: the schema is listed, not checked.
    let schemaAdvisory: string | undefined;
    let schemaFirst: string | undefined;
    // `continue-on-error` on the step or its job keeps CI green when the step fails.
    const failsCi = (step: Record<string, unknown>) =>
      (step["continue-on-error"] ?? false) === false &&
      (job["continue-on-error"] ?? false) === false;
    // A find step that doesn't run writes nothing; one whose if: can't be evaluated is listed.
    let findRuns = true;
    try {
      findRuns = find === undefined || condition(find.if, jobContext);
    } catch {
      schemaUnread = label(find!);
    }
    const schemaGated = jobSteps.some(gated);
    if (schemaGated && findRuns && !findKnown) schemaUnread ??= label(find!);
    // Without the find step's output any gated step may run in CI.
    const findUnread = schemaUnread !== undefined;
    /** The gated steps CI runs, or may: each is listed when the schema isn't checked. */
    const schemaNames: string[] = [];
    // What the find step writes: whether package.json has `db:migrate`.
    const schemaContext: Context = {
      ...jobContext,
      steps: {
        [schemaId ?? ""]: {
          outputs: {
            [output ?? ""]: !findRuns ? "" : scripts.includes("db:migrate") ? "true" : "false",
          },
        },
      },
    };
    const schema: string[] = [];
    for (const step of jobSteps) {
      if (typeof step.run !== "string") continue;
      // review.run reads package.json for the find step's answer.
      if (runsCheck && schemaGated && step === find) continue;
      const name = label(step);
      if (runsCheck && gated(step)) {
        if (findUnread) {
          schemaNames.push(name);
          continue;
        }
        let runs: boolean | undefined;
        try {
          runs = condition(step.if, schemaContext);
        } catch {
          runs = undefined;
        }
        // Without `db:migrate` (or SQL Server) CI skips these steps too.
        if (runs === false) continue;
        schemaNames.push(name);
        if (!failsCi(step)) {
          schemaAdvisory ??= name;
          continue;
        }
        // A value a step passes on through GITHUB_ENV or GITHUB_PATH doesn't reach the next one.
        const run = runs && !/\bGITHUB_(?:ENV|PATH)\b/.test(step.run) ? asCheck(step) : undefined;
        if (run === undefined) schemaUnread ??= name;
        else {
          schema.push(run);
          schemaFirst ??= name;
        }
        continue;
      }
      let runs: boolean | undefined;
      try {
        runs = condition(step.if, context);
      } catch {
        runs = undefined;
      }
      if (runs === false) continue;
      // Every part of the step as written: an audit or coverage step is one only when nothing
      // else in it would run on Boat.
      const parts = step.run
        .replace(/\\\n/g, " ")
        .split(/\n|;|&&|\|\|/)
        .map((part) =>
          part
            .trim()
            .replace(/\s+/g, " ")
            .replace(/^(npm|pnpm|yarn) test(?= |$)/, "$1 run test"),
        )
        .filter((part) => part !== "" && !part.startsWith("#"));
      // review.run runs semgrep and gitleaks itself on the changed lines: a step that only
      // fetches and runs one of them is those checks.
      if (
        parts.some((part) => SCANNER.test(part)) &&
        parts.every((part) => SCANNER.test(part) || SCAN_SETUP.test(part) || ASSIGNMENT.test(part))
      )
        continue;
      // A step that only writes values for other steps is setup, not a check: a step reading an
      // output review.run can't compute is listed itself. Env feeds a job's checks, so it is
      // read below where the job runs one.
      if (
        parts.length > 0 &&
        parts.every((part) => SETUP_LINE.test(part) && (!runsCheck || !/GITHUB_ENV/.test(part)))
      )
        continue;
      // An audit or coverage step whose if: can't be evaluated is listed, not taken as covered.
      if (runsCheck) {
        if (
          parts.length > 0 &&
          parts.every((part) => /^npm audit(?: |$)/.test(part) && alone(part))
        ) {
          const run = runs ? asCheck(step) : undefined;
          if (!failsCi(step)) steps.set(name, ADVISORY);
          else if (run !== undefined) addCheck("audit (npm audit)", { run }, name);
          else steps.set(name, CANT_RUN);
          continue;
        }
        // The test run with coverage replaces the plain one, so its threshold is enforced. Only
        // a step that is that run plus plain variable assignments is: an upload or deploy line
        // in it would run on Boat and fail there.
        const test = checkRuns.find((check) => {
          const [plain] = commandsOf(check);
          const ofTest = (part: string) =>
            (part === plain || part.startsWith(`${plain} `)) && alone(part);
          return (
            plain !== undefined &&
            /^(?:npm|pnpm|yarn|bun) run test\S*$/.test(plain) &&
            parts.some((part) => ofTest(part) && /(?:^|\s)--coverage(?:\s|=|$)/.test(part)) &&
            parts.every((part) => ofTest(part) || ASSIGNMENT.test(part))
          );
        });
        if (test !== undefined) {
          const run = runs ? asCheck(step) : undefined;
          // A coverage step review.run can't run is not the plain check: its threshold didn't run.
          if (!failsCi(step)) steps.set(name, ADVISORY);
          else if (run === undefined) steps.set(name, CANT_RUN);
          else {
            const script = /run (\S+)/.exec(commandsOf(test)[0]!)![1];
            addCheck(`test with coverage (${script})`, { run, replaces: test }, name);
          }
          continue;
        }
        // Any other run with coverage is listed: its threshold didn't run.
        if (parts.some((part) => /(?:^|\s)--coverage(?:\s|=|$)/.test(part))) {
          steps.set(name, "review.run runs only the package scripts");
          continue;
        }
        // review.run's own check that the checks left the tree as committed: `git diff
        // --exit-code`, or that in an `if !` that prints an error and exits 1.
        if (
          (parts.length > 0 && parts.every((part) => TREE_DIFF.test(part))) ||
          (parts.length >= 4 &&
            new RegExp(`^if ! ${TREE_DIFF.source.slice(1, -1)}$`).test(parts[0]!) &&
            parts[1] === "then" &&
            parts.slice(2, -2).every((part) => /^echo "::error::[^"$`\\]*"$/.test(part)) &&
            parts.at(-2) === "exit 1" &&
            parts.at(-1) === "fi")
        ) {
          if (runs && treeChecked) continue;
        }
      }
      // A backslash continues a command on the next line.
      const lines = step.run
        .replace(/\\\n/g, " ")
        .split("\n")
        .filter((line) => line.trim() && !line.trim().startsWith("#"));
      const exported = lines.filter((line) => GITHUB_ENV_LINE.test(line));
      if (exported.length > 0 && runs && runsCheck) {
        let unread = false;
        for (const line of exported) {
          const [, quote, key, value] = GITHUB_ENV_LINE.exec(line)!;
          // Outside single quotes the shell expands `$X` and backticks; only `${{ }}` is ours.
          if (quote !== "'" && /[$`]/.test(value!.replace(/\$\{\{[^}]*\}\}/g, ""))) {
            notRun.add(`env ${key} (set from a shell expression review.run can't evaluate)`);
            unread = true;
            continue;
          }
          try {
            const filled = fill(value, context);
            env[key!] = asText(filled);
          } catch {
            notRun.add(`env ${key} (set from an expression review.run can't evaluate)`);
            unread = true;
          }
        }
        // A readiness wait that exports env is replaced by review.run's own wait for the
        // services; a step that also does other work (creates a database) still did not run.
        if (!unread && readinessOnly(lines.filter((line) => !GITHUB_ENV_LINE.test(line)))) continue;
      }
      if (covered(step.run)) {
        // The env a check step gives itself, as GitHub sets it for that step.
        if (runs && runsCheck) takeEnv(step.env, context);
        continue;
      }
      steps.set(name, "review.run runs only the package scripts");
    }
    const unchecked =
      schemaAdvisory !== undefined
        ? { first: schemaAdvisory, why: ADVISORY }
        : schemaUnread !== undefined
          ? { first: schemaUnread, why: CANT_RUN }
          : undefined;
    if (unchecked !== undefined) {
      steps.set(unchecked.first, unchecked.why);
      // The schema is one check or none: every step of it is listed, none vanishes.
      for (const name of schemaNames)
        if (name !== unchecked.first)
          steps.set(
            name,
            findUnread
              ? `gated on '${unchecked.first}', whose output review.run couldn't compute`
              : `one schema check with '${unchecked.first}', which review.run didn't run`,
          );
    } else if (schema.length > 0)
      addCheck(
        "schema (create the database, migrations, database types)",
        // Top-level subshells, not an `&&` list: bash ignores `set -e` inside all but its last part.
        { run: ["set -e", ...schema.map((run) => `(\n${run}\n)`)].join("\n") },
        schemaFirst!,
      );
  };
  for (const file of chosen) {
    // `github.event_name` is `pull_request` only for a file that runs on one; a push fallback
    // or a `pull_request_target` file's run is another event.
    const { event_name: event, ...rest } = github ?? {};
    const own =
      github === undefined
        ? undefined
        : triggers(file.workflow!.on).includes("pull_request")
          ? { ...rest, ...(event === undefined ? {} : { event_name: event }) }
          : rest;
    for (const [name, job] of Object.entries(record(file.workflow!.jobs)))
      readJob(
        record(job),
        { inputs: {}, secret, ...(own ? { github: own } : {}) },
        `${file.name} job ${name}`,
        0,
        file.workflow!,
        [],
      );
  }
  const named = [...steps];
  const stepLines = named
    .slice(0, STEP_LINES)
    .map(([label, why]) => `workflow step '${label}' (${why})`);
  if (named.length > STEP_LINES)
    stepLines.push(
      `${named.length - STEP_LINES} more workflow steps (review.run doesn't run them)`,
    );
  const other = [...notRun];
  if (other.length > STEP_LINES)
    other.splice(
      STEP_LINES,
      Infinity,
      `${other.length - STEP_LINES} more jobs, services or env not read`,
    );
  return {
    services: [...services.values()],
    env,
    notRun: [...other, ...stepLines],
    ...(checks.size > 0
      ? { checks: [...checks].map(([name, check]) => ({ name, ...check })) }
      : {}),
  };
};

// The repo on the Mac
// -------------------

/** A throwaway that meets SQL Server's password rules: upper, lower, digit and symbol. */
export const throwaway = () => `Rv1-${NodeCrypto.randomBytes(12).toString("hex")}`;

/** One descriptor checks and reads the file, so a link swapped in between isn't followed. */
const readText = (file: string) => readCapped(file, TEXT_CAP);

const GIT_CALLS = 8;
const GIT_TIMEOUT_MS = 10_000;

const CANT_RUN = "its if:, shell, folder, env or script is something review.run can't run";
/**
 * A command that runs nothing else: no pipe (but into `cat` or `tee <file>`), background `&`,
 * `$(`, backticks or `${{ }}` (filled in later, it could be any of those). Redirections such as
 * `2>&1` stay.
 */
const alone = (part: string) =>
  !/[|&`]|\$\(|\$\{\{/.test(
    part.replace(/ \| (?:cat|tee [^\s$`|&;<>()]+)$/, "").replace(/\d*>&\d+|&>>?/g, ""),
  );
// One shell variable set to a word, with no command substitution or `${{ }}` that could run something.
const ASSIGNMENT =
  /^[A-Za-z_][A-Za-z0-9_]*=(?![^]*(?:\$\(|`|\$\{\{))(?:"[^"]*"|'[^']*'|[^\s"']+)*$/;
const ADVISORY = "CI doesn't fail on it: continue-on-error";
/** CI's check that the build left the tree as committed. */
const TREE_DIFF = /^git diff --exit-code(?: --quiet| --stat)*(?: -- \.)?$/;
/** A semgrep or gitleaks scan, however it is fetched (`pipx run semgrep==1.2.3 scan`). */
const SCANNER =
  /^(?:(?:pipx run|uvx(?: --from \S+)?) )?semgrep(?:==\S+)? (?:scan|ci)(?: |$)|^"?[^\s"]*\/?gitleaks"? (?:git|dir|detect|protect)(?: |$)/;
/** What a scan step does to fetch its scanner: download, verify, unpack. */
const SCAN_SETUP = /^(?:curl|wget|tar|sha256sum) [^|]*$|^echo "[^"`]*" \| sha256sum [^|]*$/;
/** One value written for later steps, from plain text, variables or `git rev-parse`. */
const SETUP_LINE =
  /^echo "[A-Za-z_][\w-]*=(?:[^"$`\\]|\$\{\{[^}]*\}\}|\$\{[A-Za-z_]\w*[^}$`(]*\}|\$[A-Za-z_]\w*|\$\(git rev-parse [^()$`;|&]*\))*" >> "?\$\{?GITHUB_(?:OUTPUT|ENV)\}?"?$/;

/** The runner files and folder a step may write to; a check gets throwaway ones. */
const RUNNER_FILES = [
  "GITHUB_ENV",
  "GITHUB_OUTPUT",
  "GITHUB_STEP_SUMMARY",
  "GITHUB_PATH",
  "RUNNER_TEMP",
];

/** GitHub follows reusable workflows this many calls deep. */
const REUSABLE_DEPTH = 10;

/** At most this many called workflow files are read for one review. */
const CALLED_FILES = 50;

/** `uses: ./.github/workflows/<file>`, a reusable workflow in the same repo. */
const LOCAL_USES = /^\s*(?:-\s+)?uses:\s*["']?\.\/(\.github\/workflows\/[^\s"'@]+)/gm;

/** `uses: owner/repo/.github/workflows/<file>@ref`, a reusable workflow in another repo. */
const REUSABLE_USES =
  /^\s*(?:-\s+)?uses:\s*["']?([^/\s"']+)\/([^/\s"']+)\/(\.github\/workflows\/[^@\s"']+)@([^\s"']+)/gm;

/** `owner/repo` of each folder beside the repo, read from its origin URL. */
export const siblingClones = async (root: string, signal?: AbortSignal) => {
  const parent = NodePath.dirname(root);
  let names: string[];
  try {
    names = NodeFS.readdirSync(parent);
  } catch {
    return new Map<string, string>();
  }
  const clones = new Map<string, string>();
  const folders = names
    .map((name) => NodePath.join(parent, name))
    .filter((folder) => folder !== root && NodeFS.existsSync(NodePath.join(folder, ".git")));
  // A few git calls at a time, each with a time limit: the parent may hold many repos.
  const next = folders.values();
  const worker = async () => {
    for (const folder of next) {
      signal?.throwIfAborted();
      try {
        const { stdout } = await execFile("git", ["-C", folder, "remote", "get-url", "origin"], {
          timeout: GIT_TIMEOUT_MS,
          ...(signal ? { signal } : {}),
        });
        const match = /[:/]([^/:\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(stdout.trim());
        if (match) clones.set(`${match[1]}/${match[2]}`.toLowerCase(), folder);
      } catch {}
    }
  };
  await Promise.all(Array.from({ length: GIT_CALLS }, worker));
  return clones;
};

export const show = async (folder: string, revision: string, signal?: AbortSignal) => {
  signal?.throwIfAborted();
  try {
    const { stdout } = await execFile("git", ["-C", folder, "show", "--end-of-options", revision], {
      maxBuffer: TEXT_CAP,
      timeout: GIT_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    });
    return stdout;
  } catch {
    return undefined;
  }
};

/** The script names of `dir`'s package.json. */
const packageScripts = (dir: string): ReadonlyArray<string> => {
  try {
    return Object.keys(
      record(record(JSON.parse(readText(NodePath.join(dir, "package.json")) ?? "{}")).scripts),
    );
  } catch {
    return [];
  }
};

/**
 * The services review.run starts for `dir`: `.ci.json`'s `services` and `env` when it has them,
 * otherwise the pull-request workflows', reusable ones read from a clone next to the repo.
 */
export const reviewServices = async (
  dir: string,
  checkRuns: ReadonlyArray<string>,
  /** A cancelled review.run spawns no more git calls and stops the running ones. */
  signal?: AbortSignal,
  treeChecked = false,
): Promise<ReviewServices> => {
  const secrets = new Map<string, string>();
  const secret = (name: string) => {
    if (!secrets.has(name)) secrets.set(name, throwaway());
    return secrets.get(name)!;
  };
  const own = readText(NodePath.join(dir, ".ci.json"));
  let ci: Record<string, unknown> = {};
  try {
    ci = own === undefined ? {} : record(JSON.parse(own));
  } catch {}
  if (Array.isArray(ci.services) || ci.env !== undefined) {
    const notRun: string[] = [];
    const services = (Array.isArray(ci.services) ? ci.services : []).flatMap(
      (raw): ReviewService[] => {
        const spec = record(raw);
        if (typeof spec.name !== "string" || typeof spec.image !== "string") return [];
        const options = Array.isArray(spec.options)
          ? spec.options.map(String)
          : splitOptions(typeof spec.options === "string" ? spec.options : "");
        const refused = refusedOption(spec, options);
        if (refused) {
          notRun.push(
            `services (.ci.json service ${spec.name} uses ${refused} review.run doesn't copy)`,
          );
          return [];
        }
        const strings = (value: unknown) =>
          Object.fromEntries(
            Object.entries(record(value)).map(([key, item]) => [key, String(item)]),
          );
        return [
          {
            name: spec.name,
            image: spec.image,
            env: strings(spec.env),
            ports: (Array.isArray(spec.ports) ? spec.ports : []).map((port) =>
              mirrorPort(String(port)),
            ),
            options,
          },
        ];
      },
    );
    const env = Object.fromEntries(
      Object.entries(record(ci.env)).map(([key, item]) => [key, String(item)]),
    );
    if (notRun.length > STEP_LINES)
      notRun.splice(
        STEP_LINES,
        Infinity,
        `${notRun.length - STEP_LINES} more services not started`,
      );
    return { services, env, notRun };
  }
  let root = dir;
  try {
    root = (
      await execFile("git", ["-C", dir, "rev-parse", "--show-toplevel"], signal ? { signal } : {})
    ).stdout.trim();
  } catch {}
  signal?.throwIfAborted();
  // Workflows live at the repo's root, also when dir is a package folder inside it.
  const folder = NodePath.join(root, ".github", "workflows");
  // The reviewed repo may link its workflows (or one file) anywhere: read only what stays inside it.
  const inside = (path: string) => {
    try {
      const real = NodeFS.realpathSync(path);
      const top = NodeFS.realpathSync(root);
      return real === top || real.startsWith(top + NodePath.sep);
    } catch {
      return false;
    }
  };
  let names: string[] = [];
  try {
    if (inside(folder)) names = NodeFS.readdirSync(folder).filter((name) => /\.ya?ml$/.test(name));
  } catch {}
  const files = names.flatMap((name) => {
    const path = NodePath.join(folder, name);
    const text = inside(path) ? readText(path) : undefined;
    return text === undefined ? [] : [{ name, text }];
  });
  if (files.length === 0) return { services: [], env: {}, notRun: [] };
  const calls: Array<readonly [string, string, string, string]> = files.flatMap((file) =>
    [...file.text.matchAll(REUSABLE_USES)].map(([, owner, repo, path, ref]) => [
      owner!,
      repo!,
      path!,
      ref!,
    ]),
  );
  const clones = calls.length > 0 ? await siblingClones(root, signal) : new Map<string, string>();
  const texts = new Map<string, string | undefined>();
  // A called workflow's own calls are read too, its `./` ones from the same repo and ref.
  // Every distinct file tried counts toward the cap, as workflowServices counts the ones it follows.
  for (let at = 0; at < calls.length && texts.size < CALLED_FILES; at++) {
    const [owner, repo, path, ref] = calls[at]!;
    const key = `${owner}/${repo}/${path}@${ref}`;
    if (texts.has(key)) continue;
    // A ref or path is text from the reviewed repo: never let git read one as an option.
    const safe = /^[A-Za-z0-9._/-]+$/.test(`${ref}${path}`) && !ref!.startsWith("-");
    const clone = safe ? clones.get(`${owner}/${repo}`.toLowerCase()) : undefined;
    // The remote branch first, the clone's own branch or tag next; never its working tree.
    const text = clone
      ? ((await show(clone, `origin/${ref}:${path}`, signal)) ??
        (await show(clone, `${ref}:${path}`, signal)))
      : undefined;
    texts.set(key, text);
    if (text === undefined) continue;
    for (const [, owner2, repo2, path2, ref2] of text.matchAll(REUSABLE_USES))
      calls.push([owner2!, repo2!, path2!, ref2!]);
    for (const [, path2] of text.matchAll(LOCAL_USES)) calls.push([owner, repo, path2!, ref]);
  }
  // CI runs the workflow's steps at the repo root, reading the root's package.json; review.run
  // would run them in dir, and its tree check sees only dir.
  const inDir = NodePath.relative(NodeFS.realpathSync(root), NodeFS.realpathSync(dir));
  const result = workflowServices(
    {
      files,
      called: (owner, repo, path, ref) => texts.get(`${owner}/${repo}/${path}@${ref}`),
    },
    checkRuns,
    secret,
    await pullRequestContext(root, signal),
    packageScripts(root),
    treeChecked && inDir === "",
  );
  if (inDir === "" || result.checks === undefined) return result;
  const { checks, ...rest } = result;
  return {
    ...rest,
    notRun: [
      ...rest.notRun,
      ...checks.map((check) => `${check.name} (CI runs it at the repo root, not in ${inDir})`),
    ],
  };
};

/** A reusable workflow from another repo, read for the reviewer the way the checks read it. */
export interface CalledWorkflow {
  readonly owner: string;
  readonly repo: string;
  readonly path: string;
  readonly ref: string;
  readonly text: string;
}

/**
 * The reusable workflows the change's own workflow files call, and the ones those call, read
 * from the clone beside the repo at the ref each call names (never a fetch or its working
 * tree). `notGiven` names each call that wasn't read, with why.
 */
export const calledWorkflows = async (
  dir: string,
  /** Changed files, relative to `dir`, as reviewDiff lists them. */
  changed: ReadonlyArray<string>,
  signal?: AbortSignal,
): Promise<{
  readonly given: ReadonlyArray<CalledWorkflow>;
  readonly notGiven: ReadonlyArray<string>;
}> => {
  let root = dir;
  try {
    root = (
      await execFile("git", ["-C", dir, "rev-parse", "--show-toplevel"], signal ? { signal } : {})
    ).stdout.trim();
  } catch {}
  signal?.throwIfAborted();
  let top: string;
  try {
    top = NodeFS.realpathSync(root);
  } catch {
    return { given: [], notGiven: [] };
  }
  const folder = NodePath.join(top, ".github", "workflows");
  // The reviewed repo's own workflow files, read only where they stay inside it.
  const own = (path: string) => {
    try {
      const real = NodeFS.realpathSync(path);
      return real.startsWith(top + NodePath.sep) ? readText(real) : undefined;
    } catch {
      return undefined;
    }
  };
  const calls: Array<readonly [string, string, string, string]> = [];
  const local = new Set<string>();
  const pending = changed
    .map((file) => NodePath.resolve(dir, file))
    .filter((file) => /\.ya?ml$/.test(file));
  // A changed file's `./` calls are the repo's own files; what they call is reached too.
  while (pending.length > 0) {
    const file = pending.shift()!;
    let real: string;
    try {
      real = NodeFS.realpathSync(file);
    } catch {
      continue;
    }
    if (NodePath.dirname(real) !== folder || local.has(real)) continue;
    local.add(real);
    const text = own(real);
    if (text === undefined) continue;
    for (const [, owner, repo, path, ref] of text.matchAll(REUSABLE_USES))
      calls.push([owner!, repo!, path!, ref!]);
    for (const [, path] of text.matchAll(LOCAL_USES)) pending.push(NodePath.join(top, path!));
  }
  const clones = calls.length > 0 ? await siblingClones(top, signal) : new Map<string, string>();
  const given: CalledWorkflow[] = [];
  const notGiven: string[] = [];
  const seen = new Set<string>();
  for (let at = 0; at < calls.length; at++) {
    const [owner, repo, path, ref] = calls[at]!;
    const key = `${owner}/${repo}/${path}@${ref}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (seen.size > CALLED_FILES) {
      notGiven.push(`${key} (over the ${CALLED_FILES}-file cap)`);
      continue;
    }
    // Text from the reviewed repo names the copy's folder too: no option, no `..`, no empty part.
    const parts = `${owner}/${repo}/${ref}/${path}`.split("/");
    if (
      !/^[A-Za-z0-9._/-]+$/.test(`${owner}${repo}${ref}${path}`) ||
      ref!.startsWith("-") ||
      parts.some((part) => part === "" || part === "." || part === "..")
    ) {
      notGiven.push(`${key} (unsafe ref or path)`);
      continue;
    }
    const clone = clones.get(`${owner}/${repo}`.toLowerCase());
    if (!clone) {
      notGiven.push(`${key} (no clone of ${owner}/${repo} beside the repo)`);
      continue;
    }
    const text =
      (await show(clone, `origin/${ref}:${path}`, signal)) ??
      (await show(clone, `${ref}:${path}`, signal));
    if (text === undefined) {
      notGiven.push(`${key} (ref or path not found in the clone)`);
      continue;
    }
    given.push({ owner: owner!, repo: repo!, path: path!, ref: ref!, text });
    for (const [, owner2, repo2, path2, ref2] of text.matchAll(REUSABLE_USES))
      calls.push([owner2!, repo2!, path2!, ref2!]);
    for (const [, path2] of text.matchAll(LOCAL_USES)) calls.push([owner!, repo!, path2!, ref!]);
  }
  return { given, notGiven };
};

/**
 * What review.run knows of a pull request's `github` context: a review is a pull request
 * event, of the repo its origin URL names.
 */
const pullRequestContext = async (root: string, signal?: AbortSignal) => {
  const origin = await execFile("git", ["-C", root, "remote", "get-url", "origin"], {
    timeout: GIT_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
  }).then(
    (out) => out.stdout.trim(),
    () => "",
  );
  // Only a GitHub remote names the repo; a local path or another host's URL is not guessed at.
  // `git@github.com-<name>:` is an ssh config alias for github.com, one per account.
  const name =
    /^(?:https:\/\/(?:[^@/\s]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com(?:-[\w.-]+)?[:/])([^/:\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(
      origin,
    );
  return {
    event_name: "pull_request",
    ...(name ? { repository: `${name[1]}/${name[2]}`, repository_owner: name[1]! } : {}),
  };
};
