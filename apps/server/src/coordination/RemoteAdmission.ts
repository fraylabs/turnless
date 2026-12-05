// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

/** The installer reads these leases after writing the drain marker. */
export const acquireRemoteAdmission = (dataRoot: string) => {
  const directory = NodePath.join(dataRoot, "remote-admissions");
  NodeFS.mkdirSync(directory, { recursive: true });
  const file = NodePath.join(directory, `${process.pid}-${NodeCrypto.randomUUID()}.json`);
  NodeFS.writeFileSync(file, JSON.stringify({ ownerPid: process.pid }), { flag: "wx", mode: 0o600 });
  const release = () => NodeFS.rmSync(file, { force: true });
  const check = () => {
    try {
      NodeFS.statSync(NodePath.join(dataRoot, "draining"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    throw new Error("Turnless is updating; no new remote jobs or reviews can start.");
  };
  try {
    check();
  } catch (error) {
    release();
    throw error;
  }
  // Serialize the final check and job-record creation with the installer's
  // marker creation. A request that began before draining cannot start after it.
  const start = <A>(work: () => A): A => {
    const db = new DatabaseSync(NodePath.join(dataRoot, "remote-admission.sqlite"));
    try {
      try {
        db.exec("BEGIN IMMEDIATE");
      } catch (error) {
        if ((error as { code?: string }).code === "ERR_SQLITE_ERROR" && /locked|busy/i.test(String(error)))
          throw new Error("Turnless is updating or another remote admission is in progress; try again.");
        throw error;
      }
      check();
      return work();
    } finally {
      db.close();
    }
  };
  return { check, start, release };
};

/** Only a definite ESRCH permits removing a lease left by a dead server. */
export const cleanupStaleRemoteAdmissions = (dataRoot: string) => {
  const directory = NodePath.join(dataRoot, "remote-admissions");
  let entries: NodeFS.Dirent[];
  try { entries = NodeFS.readdirSync(directory, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const file = NodePath.join(directory, entry.name);
    try {
      const { ownerPid } = JSON.parse(NodeFS.readFileSync(file, "utf8"));
      if (!Number.isSafeInteger(ownerPid) || ownerPid < 1) continue;
      try { process.kill(ownerPid, 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") NodeFS.rmSync(file, { force: true });
      }
    } catch {
      // Malformed or unreadable lease stays, so updates fail closed.
    }
  }
};
