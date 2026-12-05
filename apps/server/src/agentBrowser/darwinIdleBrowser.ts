// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off -- checks the agent browser's child processes before an idle signal.
import * as NodeChildProcess from "node:child_process";
import { readVisibility } from "./windowVisibility.ts";

/** A lone placeholder-shaped window is ambiguous until the process table rules out a page. */
export async function browserHasNoWindowsOrPages(
  helper: string | undefined,
  pid: number,
): Promise<boolean> {
  const counts = helper && (await readVisibility(helper, pid));
  if (
    !counts ||
    counts.excludingPlaceholder !== 0 ||
    counts.onScreen !== 0 ||
    (counts.all !== 0 && counts.all !== 1)
  )
    return false;
  try {
    const table = NodeChildProcess.execFileSync("/bin/ps", ["-Aww", "-o", "pid=,ppid=,command="], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    let found = false;
    for (const line of table.trim().split("\n")) {
      const row = /^\s*(\d+)\s+(\d+)\s+(\S.*)$/.exec(line);
      if (!row) return false;
      const [, child, parent, command] = row;
      if (Number(child) === pid) found = true;
      if (Number(parent) !== pid || !command) continue;
      if (
        /(?:^|\s)--type=renderer(?:\s|$)/.test(command) &&
        !/(?:^|\s)--extension-process(?:\s|$)/.test(command)
      )
        return false;
    }
    return found;
  } catch {
    return false;
  }
}
