// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
type SkillBlob = { kind: "file"; blob: string; mode: number };
type WorktreeEntry = SkillBlob | { kind: "directory"; mode: number } | null;
type WorktreePlan = Array<{
  path: string;
  before: WorktreeEntry;
  after: WorktreeEntry;
  exact?: boolean;
  /** Git path of the written or removed file when the worktree uses a different spelling. */
  source?: string;
}>;

export function planSkillWorktree(
  repo: string,
  changes: Array<{
    path: string;
    head: SkillBlob | null;
    board: SkillBlob | null;
    next: SkillBlob | null;
  }>,
  algorithm: "sha1" | "sha256",
  unfinished?: Map<string, WorktreeEntry[]>,
): WorktreePlan;

export function applySkillWorktree(
  repo: string,
  plan: WorktreePlan,
  options: {
    algorithm: "sha1" | "sha256";
    staged: string;
    bytes: (path: string, blob: string) => Buffer;
    prepared?: (path: string) => string | undefined;
    reverse?: boolean;
    /** Reports a failed or blocked undo path for a later retry. */
    onUndoError?: (path: string | null) => void;
  },
): void;
