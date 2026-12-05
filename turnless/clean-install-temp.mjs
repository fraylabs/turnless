// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { workspaceDirName } from "./modules/workspace-dir.mjs";

// Unix socket names need room beyond TMPDIR. Never fall back outside the workspace.
export function createCleanInstallTemp(scratch) {
  const root = fs.realpathSync(scratch);
  let parent = root;
  while (path.dirname(parent) !== parent) {
    if (path.basename(parent) === "tmp" && path.basename(path.dirname(parent)) === workspaceDirName()) break;
    parent = path.dirname(parent);
  }
  if (path.dirname(parent) === parent) parent = root;
  if (Buffer.byteLength(path.join(parent, "t.XXXXXX/")) > 60)
    throw Error("Use a shorter scratch workspace path; the Mac needs room for its session socket.");
  const directory = fs.mkdtempSync(path.join(parent, "t."));
  fs.chmodSync(directory, 0o700);
  return directory;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  console.log(createCleanInstallTemp(process.argv[2]));
