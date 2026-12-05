// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";

type Principal = {
  actor: string;
  projectId: string;
  nativeThreadId?: string;
  rosterAdministrators?: readonly string[] | ReadonlySet<string>;
  /** Set when an agent run is calling: its proposals are tagged with it. */
  agentRunId?: string;
};
/** One file of a skill folder. */
export type SkillFolderFile = {
  readonly path: string;
  readonly bytes: Buffer;
  readonly executable: boolean;
};
/** The exact skill version a run is handed: the whole folder. */
export type HandedSkill = {
  readonly name: string;
  readonly version: number;
  readonly commit: string;
  readonly sha256: string;
  readonly files: readonly SkillFolderFile[];
};
export type SkillRow = {
  readonly name: string;
  readonly project_id: string;
  readonly owner: string;
  readonly owner_seat: string | null;
  readonly owner_name: string | null;
  readonly version: number;
  readonly copy_id: string | null;
};
export const SKILL_FILE: "SKILL.md";
export const SKILL_COMMANDS: readonly string[];
export const SKILL_READ_COMMANDS: readonly string[];
export const SKILL_VERSION_COMMANDS: readonly string[];
export const SKILL_OWNER_COMMANDS: readonly string[];
export const SKILL_CONFIG_FILE: readonly string[];
export const DEFAULT_SKILL_REPO: readonly string[];
export function skillRepoPath(companyRoot: string): string;
/** Initialized skill records display human changes with the Human label. */
export function installSkillSchema(store: BoardStore): void;
export function ensureSkillRepo(repo: string): void;
export function skillSha256(files: readonly SkillFolderFile[]): string;
export function readSkillFolder(folder: string): SkillFolderFile[];
export function skillNamed(store: BoardStore, ref: string): SkillRow | null;
export function listSkills(store: BoardStore): { skills: Array<Record<string, unknown>> };
export function readSkill(
  store: BoardStore,
  input: { skill: string; version?: number; path?: string },
  repo: string,
): Record<string, unknown>;
/** Intermediate run entries include the result saved with the hand-back. */
export function skillRuns(
  store: BoardStore,
  input: { skill: string; limit?: number },
): {
  skill: string;
  current?: number;
  runs: Array<{ stage?: string; list?: { skill: string; version: number } } & Record<string, unknown>>;
};
/** Runs the outer Board transaction, retrying unfinished recovery paths and their dependent renames before the save. */
export function withSkillTransaction<A>(store: BoardStore, repo: string, run: () => A): A;

/** Skill names use lowercase letters, digits, dashes, underscores or colons. */
export function executeSkillCommand(
  store: BoardStore,
  principal: Principal,
  input: { command: string } & Record<string, unknown>,
  repo: string,
): unknown;
export function skillForRun(
  store: BoardStore,
  ref: { skill: string; version?: number | undefined },
  repo: string,
): HandedSkill;
export function skillWriteBack(
  name: string,
  versioned: boolean,
  stays?: boolean,
  reviews?: boolean,
): string;
