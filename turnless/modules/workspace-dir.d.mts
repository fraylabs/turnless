// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
export const DEFAULT_WORKSPACE_DIR: ".turnless";
export function escapeRegExp(text: string): string;
export function workspaceDirName(
  environment?: Readonly<Record<string, string | undefined>>,
): string;
export function workspacePath(workspace: string, ...parts: string[]): string;
