import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import type * as SchemaIssue from "effect/SchemaIssue";
import { Tool } from "effect/unstable/ai";

import {
  findMissingMcpInputProperties,
  findUnknownMcpInputProperty,
} from "../../StrictMcpInput.ts";
import { TurnlessTool } from "./tools.ts";

type JsonSchema = Parameters<typeof findUnknownMcpInputProperty>[0];

/**
 * What the turnless tool publishes: a request with a command name and its fields.
 * The server still checks every call against the full per-command schema below, so
 * this accepts nothing new; it only keeps the published definition small.
 */
export const SLIM_TURNLESS_INPUT_SCHEMA = {
  type: "object",
  properties: {
    request: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
      additionalProperties: true,
    },
  },
  required: ["request"],
  additionalProperties: false,
} as const;

/** The full per-command JSON schema the strict field checks have always used. */
export const FULL_TURNLESS_INPUT_SCHEMA = Tool.getJsonSchema(TurnlessTool) as JsonSchema;

const decodeFull = Schema.decodeUnknownExit(TurnlessTool.parametersSchema);

type Field = { readonly name: string; readonly optional: boolean; readonly type: SchemaAST.AST };

const literalValues = (ast: SchemaAST.AST): ReadonlyArray<SchemaAST.LiteralValue> => {
  if (ast._tag === "Literal") return [ast.literal];
  if (ast._tag === "Union") {
    const values = ast.types.map(literalValues);
    return values.every((entry) => entry.length > 0) ? values.flat() : [];
  }
  return [];
};

/** Each command's object branches (a few commands have more than one shape). */
const BRANCHES: ReadonlyMap<string, ReadonlyArray<ReadonlyArray<Field>>> = (() => {
  const union = TurnlessTool.parametersSchema.fields.request.ast;
  const members = union._tag === "Union" ? union.types : [union];
  const branches = new Map<string, Array<ReadonlyArray<Field>>>();
  for (const member of members) {
    if (member._tag !== "Objects") continue;
    const command = member.propertySignatures.find(({ name }) => name === "command");
    if (!command) continue;
    const fields = member.propertySignatures
      .filter(({ name }) => name !== "command" && typeof name === "string")
      .map(({ name, type }) => ({
        name: name as string,
        optional: SchemaAST.isOptional(type),
        type,
      }));
    for (const name of literalValues(command.type))
      if (typeof name === "string") branches.set(name, [...(branches.get(name) ?? []), fields]);
  }
  return branches;
})();

/** Every command the server accepts, in schema order. */
export const TURNLESS_COMMANDS: ReadonlyArray<string> = [...BRANCHES.keys()];

/** The field list of one command branch: required fields first, optional ones marked `?`. */
const branchSignature = (fields: ReadonlyArray<Field>): string => {
  const ordered = [...fields.filter((f) => !f.optional), ...fields.filter((f) => f.optional)];
  return `{${ordered.map((f) => `${f.name}${f.optional ? "?" : ""}`).join(", ")}}`;
};

/** A command's fields as the help and refusals show them, e.g. `{id, outcome?}`. */
export function commandSignature(
  command: string,
  includeBranch?: (command: string, fields: ReadonlyArray<Field>) => boolean,
): string | undefined {
  const branches = BRANCHES.get(command)?.filter((fields) => includeBranch?.(command, fields) ?? true);
  return branches?.length ? branches.map(branchSignature).join(" | ") : undefined;
}

/** `name {fields}` lines for the help. */
export function commandSignatureLines(
  commands: ReadonlyArray<string>,
  includeBranch?: (command: string, fields: ReadonlyArray<Field>) => boolean,
): ReadonlyArray<string> {
  return commands.flatMap((command) => {
    const signature = commandSignature(command, includeBranch);
    return signature ? [`${command} ${signature}`] : [];
  });
}

/** The fields a command declares, with whether each is optional. */
export function commandFields(
  command: string,
): ReadonlyArray<{ readonly name: string; readonly optional: boolean }> {
  return (BRANCHES.get(command) ?? []).flat().map(({ name, optional }) => ({ name, optional }));
}

// Echo an unknown command only when it reads like a command name (letters, dots and
// dashes), so a value pasted into the wrong place never comes back.
const SAFE_NAME = /^(?=.{1,48}$)[a-z][A-Za-z-]*(\.[A-Za-z-]+)*$/;
const HELP_HINT = 'Call {request:{command:"help"}} for the groups.';

/** The first leaf of a decode issue, with the path that leads to it. */
const firstLeaf = (
  issue: SchemaIssue.Issue,
  path: ReadonlyArray<PropertyKey> = [],
): { readonly path: ReadonlyArray<PropertyKey>; readonly issue: SchemaIssue.Issue } => {
  switch (issue._tag) {
    case "Pointer":
      return firstLeaf(issue.issue, [...path, ...issue.path]);
    case "Filter":
    case "Encoding":
      return firstLeaf(issue.issue, path);
    case "Composite":
      return firstLeaf(issue.issues[0], path);
    case "AnyOf":
      return issue.issues[0] ? firstLeaf(issue.issues[0], path) : { path, issue };
    default:
      return { path, issue };
  }
};

const fieldPath = (path: ReadonlyArray<PropertyKey>): string =>
  path
    .map((key, index) =>
      typeof key === "number" ? `[${key}]` : `${index === 0 ? "" : "."}${String(key)}`,
    )
    .join("");

const quoted = (names: ReadonlyArray<string>) => names.map((name) => `'${name}'`).join(", ");

/** Allowed values of a top-level enum field, when the field is one. */
const allowedValues = (command: string, field: PropertyKey | undefined): string => {
  if (typeof field !== "string") return "";
  const values = (BRANCHES.get(command) ?? [])
    .flat()
    .filter(({ name }) => name === field)
    .flatMap(({ type }) => literalValues(type));
  return values.length > 0
    ? ` ('${field}' is one of ${[...new Set(values)].map((value) => JSON.stringify(value)).join(", ")})`
    : "";
};

/**
 * Accepts exactly what the turnless tool has always accepted: no unknown field, no
 * missing field, and a full decode against its per-command schema. A refusal is one
 * line naming the field and what the command expects; it never echoes values.
 */
export function turnlessRequestRefusal(payload: unknown): string | undefined {
  const unknown = findUnknownMcpInputProperty(FULL_TURNLESS_INPUT_SCHEMA, payload);
  const missing = findMissingMcpInputProperties(FULL_TURNLESS_INPUT_SCHEMA, payload);
  const decoded = decodeFull(payload);
  if (unknown === undefined && missing.length === 0 && Exit.isSuccess(decoded)) return undefined;

  const record =
    payload !== null && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : undefined;
  const request =
    record?.request !== null && typeof record?.request === "object" && !Array.isArray(record.request)
      ? (record.request as Record<string, unknown>)
      : undefined;
  if (!request)
    return `turnless: send {request:{command:"<name>", ...fields}}. ${HELP_HINT}`;
  const command = request.command;
  if (typeof command !== "string")
    return `turnless: missing field 'command'. ${HELP_HINT}`;
  const signature = commandSignature(command);
  if (signature === undefined)
    return SAFE_NAME.test(command)
      ? `Unknown command '${command}'. ${HELP_HINT}`
      : `Unknown command. ${HELP_HINT}`;

  const expected = `expected ${signature}`;
  if (unknown !== undefined) {
    if (!unknown.startsWith("$.request."))
      return `turnless: unknown field '${unknown.replace(/^\$\.?/, "")}'; send {request:{command:"${command}", ...fields}}.`;
    return `${command}: unknown field '${unknown.slice("$.request.".length)}'; ${expected}`;
  }
  if (missing.length > 0) {
    const names = missing.map((path) => path.replace(/^\$\.request\./, "").replace(/^\$\./, ""));
    return `${command}: missing field${names.length > 1 ? "s" : ""} ${quoted(names)}; ${expected}`;
  }
  const issue = Exit.isFailure(decoded)
    ? Option.getOrUndefined(Cause.findErrorOption(decoded.cause))?.issue
    : undefined;
  const leaf = issue ? firstLeaf(issue) : undefined;
  const path = leaf?.path[0] === "request" ? leaf.path.slice(1) : (leaf?.path ?? []);
  if (path.length === 0) return `${command}: invalid request; ${expected}`;
  const what =
    leaf?.issue._tag === "MissingKey"
      ? "missing field"
      : leaf?.issue._tag === "UnexpectedKey"
        ? "unknown field"
        : "invalid field";
  return `${command}: ${what} '${fieldPath(path)}'${what === "invalid field" ? allowedValues(command, path[0]) : ""}; ${expected}`;
}
