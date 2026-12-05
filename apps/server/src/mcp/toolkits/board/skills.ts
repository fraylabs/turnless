import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SkillInventory } from "@t3tools/contracts/settings";

import { ProjectBoardFailure, ProjectBoardService, type ProjectBoardScope } from "../../ProjectBoardService.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import {
  SKILL_COMMANDS,
  SKILL_READ_COMMANDS,
  SKILL_VERSION_COMMANDS,
  SKILL_FILE,
  executeSkillCommand,
  listSkills,
  readSkill,
  skillForRun,
} from "../../../../../../turnless/modules/coordination/skills.mjs";

type SkillCopy = SkillInventory["copies"][number];

const sha = (bytes: Uint8Array | string) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const decodeInventory = Schema.decodeUnknownEffect(SkillInventory);

/** skills.* commands the versioned store runs (skills.list and skills.read are shared). */
type SkillStoreCommand =
  | "skills.create"
  | "skills.import"
  | "skills.update"
  | "skills.revert"
  | "skills.propose"
  | "skills.proposal"
  | "skills.accept"
  | "skills.decline"
  | "skills.runs";

export const isSkillStoreCommand = <R extends { readonly command: string }>(
  request: R,
): request is Extract<R, { readonly command: SkillStoreCommand }> =>
  SKILL_COMMANDS.includes(request.command);

/** The skills repo for the caller's company, or a refusal when this install has none. */
export const skillRepo = Effect.fn("Turnless.skillRepo")(function* (scope: ProjectBoardScope) {
  const board = yield* ProjectBoardService;
  if (!board.skillRepo)
    return yield* new ProjectBoardFailure({
      code: "board_unavailable",
      detail: "Skills with versions aren't available here.",
    });
  return yield* board.skillRepo(scope);
});

const failed = (detail: string, cause?: unknown) =>
  new ProjectBoardFailure({ code: "query_failed", detail, cause });

/** A settings copy's whole folder, as the store takes files. */
const copyFiles = (copy: SkillCopy) =>
  (copy.files ?? [{ path: SKILL_FILE, base64: Buffer.from(copy.instructions).toString("base64") }]).map(
    (file) => ({ path: file.path, base64: file.base64 }),
  );

/**
 * The settings copy a versioned skill is, at its current version: same id when it
 * was imported from a copy (roles keep holding it), else the skill's name.
 */
const copyAtVersion = (
  prior: SkillCopy | undefined,
  id: string,
  handed: { name: string; version: number; commit: string; files: ReadonlyArray<{ path: string; bytes: Buffer }> },
): SkillCopy | string => {
  const main = handed.files.find((file) => file.path === SKILL_FILE);
  if (!main) return `${handed.name} has no ${SKILL_FILE}`;
  const instructions = main.bytes.toString("utf8");
  return {
    id,
    name: prior?.name ?? handed.name,
    source: prior?.source ?? "skills repo",
    instructions,
    sha256: sha(main.bytes),
    files: handed.files.map((file) => ({
      path: file.path,
      base64: file.bytes.toString("base64"),
      sha256: sha(file.bytes),
    })),
    version: { skill: handed.name, number: handed.version, commit: handed.commit },
  };
};

/**
 * Brings settings.skillInventory.copies level with the store: every versioned skill
 * is a copy at its current version. Returns why a skill could not be mirrored.
 */
export const mirrorSkills = Effect.fn("Turnless.mirrorSkills")(function* (scope: ProjectBoardScope) {
  const repo = yield* skillRepo(scope);
  const board = yield* ProjectBoardService;
  const settingsService = yield* ServerSettingsService;
  const settings = yield* settingsService.getSettings.pipe(
    Effect.mapError((cause) => failed("Could not read the skills.", cause)),
  );
  const copies = [...settings.skillInventory.copies];
  const notes: string[] = [];
  const stale = yield* board.roster(
    scope,
    (store) =>
      (listSkills(store).skills as Array<{ name: string; version: number; copyId?: string }>).flatMap((skill) => {
        const id = skill.copyId ?? skill.name;
        const prior = copies.find((copy) => copy.id === id);
        if (prior && prior.version === undefined && skill.copyId === undefined) {
          notes.push(`Skill ${skill.name}: a skill copy with id ${id} that has no versions is in the way.`);
          return [];
        }
        if (prior?.version?.skill === skill.name && prior.version.number === skill.version) return [];
        return [{ id, prior, handed: skillForRun(store, { skill: skill.name }, repo) }];
      }),
    undefined,
    { readOnly: true },
  );
  if (stale.length === 0) return notes;
  for (const { id, prior, handed } of stale) {
    const copy = copyAtVersion(prior, id, handed);
    if (typeof copy === "string") {
      notes.push(copy);
      continue;
    }
    const next = prior ? copies.map((entry) => (entry.id === id ? copy : entry)) : [...copies, copy];
    // One copy too big for the library is reported, not allowed to block the rest.
    const fits = yield* decodeInventory({ ...settings.skillInventory, copies: next }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (!fits) {
      notes.push(
        `Skill ${handed.name} v${handed.version} is too big for the skill library (64 KiB SKILL.md, 1 MiB a file); runs still get it from the skills repo.`,
      );
      continue;
    }
    copies.splice(0, copies.length, ...next);
  }
  yield* settingsService
    .updateSettings({ skillInventory: { ...settings.skillInventory, copies } })
    .pipe(Effect.mapError((cause) => failed("Could not save the skill library.", cause)));
  return notes;
});

/**
 * skills.* on the versioned store: every version is the whole skill folder, one
 * commit in the company's skills repo; the Board keeps names, owners, versions,
 * proposals and runs. A version-making command also updates the skill's copy in
 * the library, so a role and agent.run see the same skill. An agent run calling
 * skills.propose is tagged with its run.
 */
export const skillCommand = Effect.fn("Turnless.skill")(function* (
  scope: ProjectBoardScope,
  request: { readonly command: string } & Record<string, unknown>,
  agentRunId?: string,
) {
  const repo = yield* skillRepo(scope);
  const board = yield* ProjectBoardService;
  let input: Record<string, unknown> & { command: string } = { ...request };
  delete input.copyIds;
  if (request.command === "skills.import") {
    const settings = yield* (yield* ServerSettingsService).getSettings.pipe(
      Effect.mapError((cause) => failed("Could not read the skills.", cause)),
    );
    if (request.copy !== undefined) {
      // Import a library copy: it becomes that skill's version 1 and keeps its id.
      const copy = settings.skillInventory.copies.find(
        (entry) => entry.id === request.copy || entry.name === request.copy,
      );
      if (!copy)
        return yield* new ProjectBoardFailure({
          code: "work_conflict",
          detail: `No skill copy "${String(request.copy)}" in the library; see skills.list.`,
        });
      input = { ...input, copy: { id: copy.id, name: copy.name, files: copyFiles(copy) } };
    } else {
      // A folder named like a library copy becomes that copy's versioned skill.
      input = {
        ...input,
        copyIds: Object.fromEntries(
          settings.skillInventory.copies
            .filter((copy) => copy.version === undefined)
            .map((copy) => [copy.name, copy.id]),
        ),
      };
    }
  }
  const makesVersion = SKILL_VERSION_COMMANDS.includes(request.command);
  const result = yield* board.roster(
    scope,
    (store, principal) =>
      executeSkillCommand(
        store,
        agentRunId === undefined ? principal : { ...principal, agentRunId },
        input,
        repo,
      ),
    undefined,
    SKILL_READ_COMMANDS.includes(request.command) ? { readOnly: true } : makesVersion ? { skillRepo: repo } : undefined,
  );
  if (!makesVersion) return result;
  const notes = yield* mirrorSkills(scope).pipe(
    Effect.catch((failure) => Effect.succeed([`The skill library was not updated: ${failure.detail}`])),
  );
  return notes.length === 0 ? result : { ...(result as object), notes };
});

/** skills.read {id, version}: one version of a versioned skill (any file, its history). */
export const readSkillVersion = Effect.fn("Turnless.readSkillVersion")(function* (
  scope: ProjectBoardScope,
  input: { readonly skill: string; readonly version?: number; readonly path?: string },
) {
  const repo = yield* skillRepo(scope);
  const board = yield* ProjectBoardService;
  return yield* board.roster(scope, (store) => readSkill(store, input, repo), undefined, {
    readOnly: true,
  });
});
