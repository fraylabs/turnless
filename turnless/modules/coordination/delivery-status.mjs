// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as fs from "node:fs";
import * as path from "node:path";
import { releaseDueSchedules } from "./schedules.mjs";

function write(file, value) {
  const contents = JSON.stringify(value);
  if (fs.existsSync(file)) {
    if (!fs.lstatSync(file).isFile() || fs.realpathSync(file) !== file)
      throw Error("Redirected Turnless storage");
    if (fs.readFileSync(file, "utf8") === contents) return;
  }
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, contents, { mode: 0o600 });
  fs.renameSync(temporary, file);
}
export function readDeliveryStatus(root) {
  if (!root || !path.isAbsolute(root)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(path.join(root, "coordination-status.json"), "utf8"));
  } catch {
    return {
      state: "stalled",
      reason: "Task delivery has not started yet.",
      updatedAt: new Date().toISOString(),
    };
  }
}

/** The desktop health monitor's heartbeat: idle while delivering, stalled with the cause. */
export function writeDeliveryStatus(root, problem) {
  write(path.join(root, "coordination-status.json"), {
    state: problem ? "stalled" : "idle",
    code: problem ? "delivery-problem" : null,
    reason: problem ?? null,
    updatedAt: new Date().toISOString(),
  });
}

// Releases due schedules for the project's current members.
export async function recoverOwnedProjectDuties({ store, projectId, client }) {
  if (process.env.TURNLESS_AGENTS_OFF === "1") return { schedules: [] };
  const shell = await client.shell();
  if (
    !Number.isSafeInteger(shell?.snapshotSequence) ||
    !Array.isArray(shell.threads) ||
    !Array.isArray(shell.projects) ||
    shell.projects.filter((p) => p.id === projectId && !p.deletedAt).length !== 1
  )
    throw Error("Current project duties scope unavailable");
  const threads = new Set(
    shell.threads
      .filter((t) => t.projectId === projectId && !t.archivedAt && !t.deletedAt)
      .map((t) => t.id),
  );
  const members = store.db
    .prepare("SELECT actor,native_thread_id FROM turnless_task_members WHERE project_id=?")
    .all(projectId);
  const actors = members.filter((m) => threads.has(m.native_thread_id)).map((m) => m.actor);
  return { schedules: releaseDueSchedules(store, projectId, actors) };
}
