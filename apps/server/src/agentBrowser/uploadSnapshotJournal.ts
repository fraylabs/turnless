// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off cryptoRandomUUID:off - local recovery records use unguessable IDs.
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";

function resolveMissingPath(value: string): string {
  if (value.split(path.sep).includes("..")) throw new Error("upload_snapshot_location_invalid");
  let cursor = path.resolve(value);
  const missing: string[] = [];
  let links = 0;
  for (;;) {
    try { return path.join(fs.realpathSync(cursor), ...missing.reverse()); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ELOOP"))) throw error;
      try {
        if (fs.lstatSync(cursor).isSymbolicLink()) {
          if (++links > 40) throw new Error("upload_snapshot_location_invalid");
          const target = fs.readlinkSync(cursor);
          // A relative parent traversal may cross a symlink inside the target;
          // do not collapse it textually before the kernel resolves it.
          if (target.split(path.sep).includes("..")) throw new Error("upload_snapshot_location_invalid");
          cursor = path.resolve(fs.realpathSync(path.dirname(cursor)), target);
          continue;
        }
      }
      catch (inspectionError) {
        if (inspectionError instanceof Error && "code" in inspectionError && inspectionError.code === "ELOOP") throw new Error("upload_snapshot_location_invalid");
        if (!(inspectionError instanceof Error && "code" in inspectionError && inspectionError.code === "ENOENT")) throw inspectionError;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) throw error;
      missing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/** Records ownership before creating a private snapshot in Turnless userdata. */
export class UploadSnapshotJournal {
  private readonly journalDir: string;
  private readonly snapshotRoot: string;
  private readonly recoveryFailed: boolean;

  constructor(stateDir: string) {
    let directory = path.join(path.resolve(stateDir), "agent-browser-upload-journal");
    let failed = true;
    try {
      fs.mkdirSync(stateDir, {recursive:true, mode:0o700});
      directory = path.join(fs.realpathSync(stateDir), "agent-browser-upload-journal");
      fs.mkdirSync(directory, {recursive:true, mode:0o700});
      const info = fs.lstatSync(directory);
      if (!info.isDirectory() || info.isSymbolicLink() || fs.realpathSync(directory) !== directory)
        throw new Error("upload_journal_unavailable");
      this.journalDir = directory;
      this.snapshotRoot = path.join(path.dirname(directory), "agent-browser-upload-files");
      failed = this.recover();
    } catch {
      process.emitWarning("Browser upload recovery failed (journal_unavailable).");
    }
    this.journalDir = directory;
    this.snapshotRoot = path.join(path.dirname(directory), "agent-browser-upload-files");
    this.recoveryFailed = failed;
  }

  create(projectRoot: string, projectRoots: readonly string[] = []) {
    if (this.recoveryFailed) throw new Error("upload_recovery_failed");
    for (const projectRootPath of [projectRoot, ...projectRoots]) {
      let project: string;
      try { project = fs.realpathSync(projectRootPath); }
      catch (error) {
        if (projectRootPath === projectRoot) throw new Error("upload_snapshot_location_invalid");
        if (error instanceof Error && "code" in error && error.code === "ENOTDIR") continue;
        try { project = resolveMissingPath(projectRootPath); }
        catch { throw new Error("upload_snapshot_location_invalid"); }
      }
      const relative = path.relative(project, this.snapshotRoot);
      if (!relative || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)))
        throw new Error("upload_snapshot_location_invalid");
    }
    fs.mkdirSync(this.snapshotRoot, {recursive:true, mode:0o700});
    const rootInfo = fs.lstatSync(this.snapshotRoot);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || fs.realpathSync(this.snapshotRoot) !== this.snapshotRoot || (rootInfo.mode & 0o077) !== 0)
      throw new Error("upload_snapshot_changed");
    const realRoot = this.snapshotRoot;
    const id = randomUUID();
    const directory = path.join(realRoot, `.turnless-upload-${id}`);
    const record = path.join(this.journalDir, `${id}.json`);
    fs.writeFileSync(record, JSON.stringify({root:realRoot,id}), {flag:"wx",mode:0o600});
    try {
      fs.mkdirSync(directory, {mode:0o700});
      fs.writeFileSync(path.join(directory, ".owner"), id, {flag:"wx",mode:0o600});
    } catch (error) {
      this.removeRecord(record, realRoot, id);
      throw error;
    }
    return {directory, cleanup: async () => { this.removeRecord(record, realRoot, id); }};
  }

  private removeRecord(record: string, root: string, id: string) {
    const directory = path.join(root, `.turnless-upload-${id}`);
    try {
      if (fs.realpathSync(root) !== root) throw new Error("upload_snapshot_root_changed");
      const info = fs.lstatSync(directory);
      if (!info.isDirectory() || info.isSymbolicLink() || fs.realpathSync(directory) !== directory)
        throw new Error("upload_snapshot_changed");
      const marker = path.join(directory, ".owner");
      if (!fs.existsSync(marker)) {
        // A crash between mkdir and writing the marker leaves only an empty dir.
        fs.rmdirSync(directory);
      } else {
        const markerInfo = fs.lstatSync(marker);
        if (!markerInfo.isFile() || markerInfo.isSymbolicLink()) throw new Error("upload_snapshot_changed");
        const fd = fs.openSync(marker, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        try {
          const opened = fs.fstatSync(fd);
          if (opened.dev !== markerInfo.dev || opened.ino !== markerInfo.ino || fs.readFileSync(fd,"utf8") !== id)
            throw new Error("upload_snapshot_changed");
        } finally { fs.closeSync(fd); }
        fs.rmSync(directory, {recursive:true});
      }
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    try { fs.unlinkSync(record); }
    catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
  }

  /** On a new server lifetime all journaled selections belong to the old one. */
  private recover() {
    let failed = false;
    for (const name of fs.readdirSync(this.journalDir)) {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json$/.test(name)) continue;
      const record = path.join(this.journalDir, name);
      try {
        const info = fs.lstatSync(record);
        if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) throw new Error("invalid_record");
        const fd = fs.openSync(record, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        let content: string;
        try {
          const opened = fs.fstatSync(fd);
          if (opened.dev !== info.dev || opened.ino !== info.ino || opened.size > 4096) throw new Error("invalid_record");
          content = fs.readFileSync(fd,"utf8");
        } finally { fs.closeSync(fd); }
        const value: unknown = JSON.parse(content);
        if (!value || typeof value !== "object" || !("root" in value) || !("id" in value) ||
            typeof value.root !== "string" || value.root !== this.snapshotRoot || value.id !== name.slice(0,-5)) throw new Error("invalid_record");
        this.removeRecord(record, value.root, value.id as string);
      } catch { failed = true; process.emitWarning("Browser upload recovery could not remove a snapshot."); }
    }
    return failed;
  }
}
