import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SkillInventory } from "@t3tools/contracts/settings";
import { BOAT_SETUP, guideForBoat } from "../coordination/BoatAvailability.ts";
import guide from "./guide.ts";

export class SkillLibraryError extends Schema.TaggedErrorClass<SkillLibraryError>()(
  "SkillLibraryError",
  { message: Schema.String },
) {}
const digest = (bytes: Uint8Array | string) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const turnlessGuideFor = (instructions: string) => ({
  id: "turnless:guide",
  name: "Turnless",
  source: "Built into Turnless",
  instructions,
  sha256: digest(instructions),
});
/** The default serves the guide as if remote computing were not connected. */
export const turnlessGuide = turnlessGuideFor(
  guideForBoat(guide, { available: false, reason: BOAT_SETUP }),
);
/** The model a skill runs on with agent.run, from its SKILL.md header. */
export interface SkillModel {
  /** The provider kind (driver), e.g. codex or claudeAgent. */
  readonly provider: string;
  readonly model: string;
  readonly options: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
}

/** One `name: value` field of a SKILL.md frontmatter block, unquoted; undefined when absent. */
function headerField(instructions: string, name: string): string | undefined {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(instructions)?.[1];
  if (header === undefined) return undefined;
  const line = header
    .split(/\r?\n/)
    .find((entry) => entry.startsWith(`${name}:`));
  return line === undefined
    ? undefined
    : line
        .slice(line.indexOf(":") + 1)
        .trim()
        .replace(/^(["'])(.*)\1$/, "$2")
        .trim();
}

export const modelNameFormat = (prefix = "") =>
  `"${prefix}<provider>/<model id>", for example "${prefix}codex/gpt-5.5".`;
const modelNameRefusal = (field: "model" | "reviewModel") =>
  `The skill header's ${field} must read ${modelNameFormat(field + ": ")}`;

export function parseModelName(named: string): Pick<SkillModel, "provider" | "model"> | null {
  const slash = named.indexOf("/");
  if (slash < 1) return null;
  const provider = named.slice(0, slash).trim();
  const model = named.slice(slash + 1).trim();
  return provider && model ? { provider, model } : null;
}

/**
 * Reads `model: <provider>/<model id>` and the optional
 * `model-options: <id>=<value>, ...` from a SKILL.md frontmatter block. Returns
 * null when the header names no model, or a one-line refusal when it is malformed.
 */
export function skillModel(instructions: string): SkillModel | null | string {
  const field = (name: string) => headerField(instructions, name);
  const named = field("model");
  if (named === undefined || named === "") return null;
  const model = parseModelName(named);
  if (!model) return modelNameRefusal("model");
  const options: Array<{ id: string; value: string | boolean }> = [];
  for (const entry of (field("model-options") ?? "").split(",")) {
    if (!entry.trim()) continue;
    const at = entry.indexOf("=");
    const id = at > 0 ? entry.slice(0, at).trim() : "";
    const raw = at > 0 ? entry.slice(at + 1).trim() : "";
    if (!id || !raw)
      return `The skill header's model-options must read "model-options: <id>=<value>, ...".`;
    options.push({ id, value: raw === "true" ? true : raw === "false" ? false : raw });
  }
  return { ...model, options };
}

/** What a making skill hands its work to next, from its SKILL.md header. */
export interface SkillFollowUps {
  /** The skill that reviews a staying run's work once it says done. */
  readonly review: string | null;
  /** "<provider>/<model id>" for the review run, else the review skill's own, else the maker's. */
  readonly reviewModel: string | null;
  /** The skill whose run starts once the review passes. */
  readonly release: string | null;
}

/**
 * Reads `review: <skill>`, `reviewModel: <provider>/<model id>` and
 * `release: <skill>` from a SKILL.md frontmatter block. Returns a one-line
 * refusal when reviewModel is malformed or named without a review.
 */
export function skillFollowUps(instructions: string): SkillFollowUps | string {
  const value = (name: string) => {
    const found = headerField(instructions, name);
    return found === undefined || found === "" ? null : found;
  };
  const review = value("review");
  const reviewModel = value("reviewModel");
  const release = value("release");
  if (reviewModel !== null) {
    if (review === null) return "The skill header names reviewModel without review: <skill>.";
    if (!parseModelName(reviewModel)) return modelNameRefusal("reviewModel");
  }
  return { review, reviewModel, release };
}

/** An ordered maker list in the versioned SKILL.md header. */
export function skillMakers(instructions: string): { readonly makers: readonly string[] } | string | null {
  const field = headerField(instructions, "makers");
  if (field === undefined) return null;
  const makers = field.split(",").map((name) => name.trim());
  if (makers.some((name) => name.length === 0))
    return 'The skill header must list makers as "makers: outline, assemble".';
  return { makers };
}

/** The model a skill's header names, as skills.list and skills.read show it. */
const headerModel = (instructions: string) => {
  const model = skillModel(instructions);
  return model === null || typeof model === "string"
    ? null
    : `${model.provider}/${model.model}${model.options.length ? ` (${model.options.map(({ id, value }) => `${id}=${value}`).join(", ")})` : ""}`;
};

export type SkillRequest =
  | { command: "skills.list"; search?: string; offset?: number }
  | { command: "skills.read"; id: string; version?: number; path?: string; expectedSha256?: string };

const decodeInventory = Schema.decodeUnknownEffect(SkillInventory);
export const querySkillLibrary = Effect.fn("querySkillLibrary")(function* (
  inventory: SkillInventory,
  threadId: string,
  request: SkillRequest,
  /** The built-in guide text for this environment; see guideForBoat. */
  guideText: string = turnlessGuide.instructions,
) {
  const validated = yield* decodeInventory(inventory).pipe(
    Effect.mapError(() => new SkillLibraryError({ message: "Invalid skill inventory." })),
  );
  const role = validated.roles.find((role) => role.id === validated.threads?.[threadId]);
  const builtIn = turnlessGuideFor(guideText);
  const copies: SkillInventory["copies"] = [
    builtIn,
    ...validated.copies.filter((copy) => copy.id !== builtIn.id),
  ];
  if (request.command === "skills.list") {
    const search = request.search?.trim().toLowerCase() ?? "";
    const matches = copies.filter(
      (copy) =>
        copy.id !== turnlessGuide.id &&
        `${copy.name} ${copy.source}`.toLowerCase().includes(search),
    );
    const offset = request.offset ?? 0;
    return {
      role: role?.name ?? null,
      skills: matches.slice(offset, offset + 20).map((copy) => ({
        id: copy.id,
        name: copy.name,
        source: copy.source,
        sha256: copy.sha256,
        model: headerModel(copy.instructions),
        ...(copy.version ? { version: copy.version.number } : {}),
        selected: copy.id === turnlessGuide.id || (role?.skillIds.includes(copy.id) ?? false),
      })),
      nextOffset: offset + 20 < matches.length ? offset + 20 : null,
    };
  }
  const copy = copies.find((copy) => copy.id === request.id);
  if (!copy)
    return yield* new SkillLibraryError({
      message: "Skill not found in this environment's library.",
    });
  if (request.expectedSha256 && request.expectedSha256 !== copy.sha256)
    return yield* new SkillLibraryError({
      message: "Skill changed since discovery. List it again before reading.",
    });
  if (digest(copy.instructions) !== copy.sha256)
    return yield* new SkillLibraryError({
      message: "Skill instructions do not match their pin. Reimport the skill.",
    });
  const files = copy.files ?? [
    {
      path: "SKILL.md",
      base64: Buffer.from(copy.instructions).toString("base64"),
      sha256: copy.sha256,
    },
  ];
  const main = files.find((file) => file.path === "SKILL.md");
  if (
    !main ||
    main.sha256 !== copy.sha256 ||
    Buffer.from(main.base64, "base64").toString("utf8") !== copy.instructions
  )
    return yield* new SkillLibraryError({
      message: "Skill instructions do not match their folder. Reimport the skill.",
    });
  const file = files.find((file) => file.path === (request.path ?? "SKILL.md"));
  if (!file)
    return yield* new SkillLibraryError({ message: "File is not part of this pinned skill." });
  const bytes = Buffer.from(file.base64, "base64");
  if (digest(bytes) !== file.sha256)
    return yield* new SkillLibraryError({
      message: "Skill file does not match its pin. Reimport the skill.",
    });
  const text = bytes.toString("utf8");
  if (!Buffer.from(text).equals(bytes) || bytes.includes(0) || bytes.length > 65536)
    return yield* new SkillLibraryError({
      message:
        "This file is binary or exceeds the 64 KiB text read limit. Folder assets are available through an assigned role's pinned folder; this command does not execute or load them.",
    });
  return {
    id: copy.id,
    name: copy.name,
    skillSha256: copy.sha256,
    model: headerModel(copy.instructions),
    ...(copy.version ? { version: copy.version.number, commit: copy.version.commit } : {}),
    path: file.path,
    sha256: file.sha256,
    content: text,
    files: files.map(({ path, sha256 }) => ({ path, sha256 })),
    roleChanged: false,
  };
});
