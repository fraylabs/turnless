// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - reads Chromium's local process identity.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { browserProfileArgv } from "./argv.ts";

/** No lock means no process to identify. An invalid lock leaves ownership unknown. */
export function readBrowserLockPid(profile: string): number | undefined {
  let target: string;
  try {
    if (!NodeFS.lstatSync(profile).isDirectory()) throw new Error("Invalid browser profile.");
    target = NodeFS.readlinkSync(NodePath.join(profile, "SingletonLock"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const dash = target.lastIndexOf("-");
  const pid = Number(target.slice(dash + 1));
  if (
    dash < 0 ||
    target.slice(0, dash) !== NodeOS.hostname() ||
    !Number.isSafeInteger(pid) ||
    pid <= 1
  )
    throw new Error("Invalid browser process lock.");
  return pid;
}

export function readProcessField(pid: number, field: "command" | "lstart"): string {
  return NodeChildProcess.execFileSync("/bin/ps", ["-ww", "-p", String(pid), "-o", `${field}=`], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 3_000,
  }).trim();
}

/** ps prints a display string. Match the complete launch prefix, including its argument boundaries. */
export function browserExecutableFromCommand(
  command: string,
  profile: string,
): string | undefined {
  const prefix = ` ${browserProfileArgv(profile).join(" ")} `;
  const split = command.indexOf(prefix);
  return split < 0 ? undefined : command.slice(0, split);
}
