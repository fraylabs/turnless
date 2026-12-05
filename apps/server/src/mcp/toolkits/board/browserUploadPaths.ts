// @effect-diagnostics nodeBuiltinImport:off - uses the existing filesystem upload policy.
// Browser upload uses the same source policy as computer_upload, restricted to
// the calling project's root and its seat's registered worktree. Results contain names only.
import * as path from "node:path";
import * as fs from "node:fs";
import * as crypto from "node:crypto";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ComputerUploadPathError, resolveComputerUploadSource } from "./computerUpload.ts";
import type { UploadSnapshotJournal } from "../../../agentBrowser/uploadSnapshotJournal.ts";
import { reportUploadError } from "./uploadDiagnostics.ts";

export class BrowserUploadPathError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.code = code; }
}

/** Snapshot validated descriptors in Turnless userdata before Chrome opens them. */
export async function stageBrowserUploadPaths(input: {
  readonly paths: readonly string[];
  readonly projectRoot: string;
  readonly worktreeRoot?: string | undefined;
  readonly otherWorktreeRoots?: readonly string[] | undefined;
  readonly projectRoots?: readonly string[] | undefined;
  readonly threadId: string;
  readonly journal: UploadSnapshotJournal;
}) {
  if (input.paths.length < 1 || input.paths.length > 32) throw new BrowserUploadPathError("invalid_paths");
  let snapshot: ReturnType<UploadSnapshotJournal["create"]> | undefined;
  try {
    let root: string;
    try { root = await fs.promises.realpath(input.projectRoot); }
    catch { throw new BrowserUploadPathError("project_unavailable"); }
    let worktree: string | undefined;
    if (input.worktreeRoot) {
      try { worktree = await fs.promises.realpath(input.worktreeRoot); }
      catch (error) { if (!(error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR", "ELOOP"].includes(String(error.code)))) throw error; }
    }
    snapshot = input.journal.create(root, worktree || !input.worktreeRoot ? input.projectRoots : input.projectRoots?.filter((item) => item !== input.worktreeRoot));
    const directory = snapshot.directory;
    const staged: string[] = [];
    const names: string[] = [];
    const checks: Array<{path:string; dev:number; ino:number; size:number; sha256:string}> = [];
    const dirInfo = await fs.promises.lstat(directory);
    const rootDir = path.dirname(directory);
    const rootInfo = await fs.promises.lstat(rootDir);
    let totalBytes = 0;
    for (const [index, requestedPath] of input.paths.entries()) {
      const slot = path.join(directory, String(index));
      await fs.promises.mkdir(slot, { mode: 0o700 });
      await resolveComputerUploadSource({ requestedPath, projectRoots: [root, ...(worktree ? [input.worktreeRoot!] : [])], threadId: input.threadId,
        onValidated: async (fd, source) => {
          for (const other of input.otherWorktreeRoots ?? []) {
            let otherReal: string;
            try { otherReal = fs.realpathSync(other); } catch { otherReal = path.resolve(other); }
            const relative = path.relative(otherReal, source.path);
            if (!relative || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))) throw new BrowserUploadPathError("path_outside_project");
          }
          totalBytes += source.bytes;
          if (totalBytes > 512 * 1024 * 1024) throw new BrowserUploadPathError("upload_snapshot_too_large");
          const name = path.basename(source.path);
          const destination = path.join(slot, name);
          const hash = crypto.createHash("sha256");
          let bytes = 0;
          const counter = new Transform({ transform(chunk: Buffer, _encoding, done) { bytes += chunk.length; hash.update(chunk); done(null, chunk); } });
          const destFd = fs.openSync(destination, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
          try {
            await pipeline(fs.createReadStream(source.path, { fd, autoClose: false, start: 0 }), counter,
              fs.createWriteStream(destination, { fd:destFd, autoClose:false }));
            const info = fs.fstatSync(destFd);
            checks.push({path:destination,dev:info.dev,ino:info.ino,size:info.size,sha256:source.sha256});
          } finally { fs.closeSync(destFd); }
          if (bytes !== source.bytes || hash.digest("hex") !== source.sha256)
            throw new BrowserUploadPathError("path_changed");
          staged.push(destination);
          names.push(name);
        },
      });
    }
    // Owner 32377cb accepts a same-user race after this verification; seats are unsandboxed.
    const verify = async () => {
      try {
        const root = await fs.promises.lstat(rootDir), dir = await fs.promises.lstat(directory);
        if (!root.isDirectory() || root.isSymbolicLink() || root.dev !== rootInfo.dev || root.ino !== rootInfo.ino ||
            !dir.isDirectory() || dir.isSymbolicLink() || dir.dev !== dirInfo.dev || dir.ino !== dirInfo.ino ||
            await fs.promises.realpath(rootDir) !== rootDir || await fs.promises.realpath(directory) !== directory) throw new Error();
        for (const check of checks) {
          const info = await fs.promises.lstat(check.path);
          if (!info.isFile() || info.isSymbolicLink() || info.dev !== check.dev || info.ino !== check.ino || info.size !== check.size || await fs.promises.realpath(check.path) !== check.path) throw new Error();
          const file = await fs.promises.open(check.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
          try {
            const opened = await file.stat();
            if (opened.dev !== check.dev || opened.ino !== check.ino || opened.size !== check.size) throw new Error();
            const hash = crypto.createHash("sha256");
            for await (const chunk of file.createReadStream({autoClose:false})) hash.update(chunk);
            if (hash.digest("hex") !== check.sha256) throw new Error();
          } finally { await file.close(); }
        }
      } catch { throw new BrowserUploadPathError("upload_snapshot_changed"); }
    };
    return { paths: staged, names, bytes: totalBytes, cleanup: snapshot.cleanup, verify };
  } catch (error) {
    if (snapshot) try { await snapshot.cleanup(); } catch (cleanupError) {
      reportUploadError("cleanup_failed", cleanupError);
      throw new BrowserUploadPathError("upload_cleanup_failed");
    }
    if (error instanceof BrowserUploadPathError) throw error;
    if (error instanceof ComputerUploadPathError) throw new BrowserUploadPathError(error.code);
    if (error instanceof Error && error.message === "upload_recovery_failed") throw new BrowserUploadPathError("upload_recovery_failed");
    if (error instanceof Error && error.message === "upload_snapshot_changed") throw new BrowserUploadPathError("upload_snapshot_changed");
    if (error instanceof Error && error.message === "upload_snapshot_location_invalid") throw new BrowserUploadPathError("upload_snapshot_location_invalid");
    if (error instanceof Error && "code" in error && ["ENOENT", "EACCES", "EPERM", "EISDIR", "ENOTDIR"].includes(String(error.code))) throw new BrowserUploadPathError("path_unavailable");
    reportUploadError("staging_failed", error);
    throw new BrowserUploadPathError("upload_internal_error");
  }
}
