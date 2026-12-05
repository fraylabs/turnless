// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// The per-workspace folder Turnless creates is ".turnless" by default. bootstrap.cjs sets TURNLESS_WORKSPACE_DIR from
// the packaged brand; every workspace path is built here so the name lives in one place.
import * as NodePath from "node:path";

export const DEFAULT_WORKSPACE_DIR = ".turnless";
const WORKSPACE_DIR = /^\.[a-z][a-z0-9-]*$/;

/** Escapes a folder name for use inside a RegExp source. */
export const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** The workspace folder name. Unset means the local default; a set but invalid value throws. */
export function workspaceDirName(environment = process.env) {
  const value = environment.TURNLESS_WORKSPACE_DIR;
  if (value === undefined) return DEFAULT_WORKSPACE_DIR;
  if (typeof value !== "string" || !WORKSPACE_DIR.test(value))
    throw Error("TURNLESS_WORKSPACE_DIR must be a dot folder name such as .turnless");
  return value;
}

/** A path inside a workspace's Turnless folder, e.g. workspacePath(root, "tmp", threadId). */
export function workspacePath(workspace, ...parts) {
  return NodePath.join(workspace, workspaceDirName(), ...parts);
}
