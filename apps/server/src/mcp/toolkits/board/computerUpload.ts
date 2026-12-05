// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off - Validates and transfers host-local uploads outside Effect.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { workspacePath } from "../../../coordination/workspaceDir.ts";

const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;
export const COMPUTER_UPLOAD_RESPONSE_TIMEOUT_MS = 45_000;
export class ComputerUploadPathError extends Error {
  readonly code: "path_outside_project" | "path_symlink_escape" | "path_denied" | "path_not_regular" | "path_changed" | "upload_snapshot_too_large" | "remote_output_not_owned";
  constructor(code: "path_outside_project" | "path_symlink_escape" | "path_denied" | "path_not_regular" | "path_changed" | "upload_snapshot_too_large" | "remote_output_not_owned", message: string) { super(message); this.code = code; }
}
import { SECRET_FILE } from "../../../coordination/uploadPolicy.ts";
export { SECRET_FILE } from "../../../coordination/uploadPolicy.ts";
const inside = (file: string, root: string) => {
  const relative = path.relative(root, file);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};
const assertNoSymlinkComponents = (root: string, target: string) => {
  let cursor = root;
  for (const part of path.relative(root, target).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    if (fs.lstatSync(cursor).isSymbolicLink()) throw new ComputerUploadPathError("path_symlink_escape", "Symlinked upload paths are not allowed.");
  }
};

export type ComputerUploadSource = { readonly path: string; readonly sha256: string; readonly bytes: number };

export async function runComputerUploadWithTimeout<T>(
  state: { busy: boolean; pendingUpload?: { startedAt: number } | undefined },
  operation: () => Promise<T>,
  timeoutMs = COMPUTER_UPLOAD_RESPONSE_TIMEOUT_MS,
): Promise<T> {
  state.busy = true;
  state.pendingUpload = { startedAt: Date.now() };
  const pending = Promise.resolve().then(operation).finally(() => {
    state.busy = false;
    state.pendingUpload = undefined;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Upload is still running after ${Math.round(timeoutMs / 1000)} seconds. Retry computer_upload in about 30 seconds; other desktop actions are paused until it finishes.`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function computerUploadBusyMessage(startedAt: number, now = Date.now(), responseMs = COMPUTER_UPLOAD_RESPONSE_TIMEOUT_MS) {
  const elapsed = Math.max(0, now - startedAt);
  const retrySeconds = Math.max(5, Math.ceil((responseMs - (elapsed % responseMs)) / 1000));
  return `A computer upload is still running. Retry computer_upload in about ${retrySeconds} seconds; other desktop actions are paused until it finishes.`;
}

/** Validate an upload source without following symlinks or crossing the caller's project boundary. */
export async function resolveComputerUploadSource(input: {
  readonly requestedPath: string;
  readonly projectRoots: ReadonlyArray<string>;
  readonly threadId: string;
  readonly onValidated?: (fd: number, source: ComputerUploadSource) => Promise<void>;
}): Promise<ComputerUploadSource> {
  if (!input.requestedPath || input.requestedPath.includes("\0")) throw new ComputerUploadPathError("path_not_regular", "Choose a regular file in this project's workspace.");
  const roots = input.projectRoots.map((root) => ({ lexical: path.resolve(root), real: fs.realpathSync(root) }));
  const requested = path.isAbsolute(input.requestedPath) ? path.resolve(input.requestedPath) : path.resolve(roots[0]!.lexical, input.requestedPath);
  const rootMatch = roots.find(({ lexical, real }) => inside(requested, lexical) || inside(requested, real));
  if (!rootMatch) throw new ComputerUploadPathError("path_outside_project", "Upload only files in this project or its completed remote.run outputs.");
  const lexicalMatch = inside(requested, rootMatch.lexical);
  const relativeRequested = path.relative(lexicalMatch ? rootMatch.lexical : rootMatch.real, requested);
  assertNoSymlinkComponents(lexicalMatch ? rootMatch.lexical : rootMatch.real, requested);
  const resolved = fs.realpathSync(requested);
  if (resolved !== path.resolve(rootMatch.real, relativeRequested)) throw new ComputerUploadPathError("path_symlink_escape", "Symlinked upload paths are not allowed.");
  const stat = fs.lstatSync(resolved);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new ComputerUploadPathError("path_not_regular", "Choose a regular file in this project's workspace.");
  if (stat.size > MAX_UPLOAD_BYTES) throw new ComputerUploadPathError("upload_snapshot_too_large", "The upload must be at most 512 MiB.");
  const relativeName = path.relative(rootMatch.real, resolved).split(path.sep).join("/");
  if (relativeName.split("/").includes(".git") || SECRET_FILE.test(relativeName))
    throw new ComputerUploadPathError("path_denied", "Credential documents, recovery code files, keys, .env*, *.local.*, and Git metadata cannot be uploaded.");

  const remoteRoot = roots.map((root) => workspacePath(root.real, "work", "remote")).find((root) => inside(resolved, root));
  if (remoteRoot) {
    const rest = path.relative(remoteRoot, resolved).split(path.sep);
    const jobId = rest[0];
    if (!jobId || !/^rj-[A-Za-z0-9-]{1,64}$/.test(jobId) || rest[1] !== "outputs")
      throw new ComputerUploadPathError("remote_output_not_owned", "Upload only files in this project's completed remote.run outputs.");
    const jobFile = path.join(remoteRoot, jobId, "job.json");
    let jobStat: fs.Stats;
    try { jobStat = fs.lstatSync(jobFile); }
    catch { throw new ComputerUploadPathError("remote_output_not_owned", "The remote.run output ownership record is unavailable."); }
    if (!jobStat.isFile() || jobStat.isSymbolicLink() || fs.realpathSync(jobFile) !== jobFile)
      throw new ComputerUploadPathError("remote_output_not_owned", "The remote.run output ownership record is unavailable.");
    let job: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(jobFile, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      job = parsed as Record<string, unknown>;
    } catch { throw new ComputerUploadPathError("remote_output_not_owned", "The remote.run output ownership record is unavailable."); }
    if (job.id !== jobId || job.requestedBy !== input.threadId || job.state !== "done" ||
        typeof job.outputDir !== "string" || path.resolve(job.outputDir) !== path.join(remoteRoot, jobId))
      throw new ComputerUploadPathError("remote_output_not_owned", "Only completed remote.run outputs created by this seat can be uploaded.");
  } else if (!roots.some((root) => inside(resolved, root.real))) throw new ComputerUploadPathError("path_outside_project", "Upload only files in this project or its completed remote.run outputs.");

  const hash = crypto.createHash("sha256");
  let bytes = 0;
  let fd: number | undefined;
  try {
    // Open without following a final symlink and compare the opened inode to
    // the file validated above before hashing; a changed path must not turn a
    // permitted upload into a read of another file.
      fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) {
        throw new ComputerUploadPathError("path_symlink_escape", "The upload source changed while it was being validated.");
      }
    await new Promise<void>((resolve, reject) => {
      const stream = fs.createReadStream(resolved, { fd: fd!, autoClose: false, start: 0 });
      stream.on("data", (chunk: Buffer | string) => { const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); bytes += buffer.length; hash.update(buffer); });
      stream.once("error", reject);
      stream.once("end", resolve);
    });
    if (bytes !== stat.size || bytes > MAX_UPLOAD_BYTES) throw new ComputerUploadPathError("path_changed", "The source changed while it was being validated.");
    const source = { path: resolved, sha256: hash.digest("hex"), bytes };
    if (input.onValidated) await input.onValidated(fd, source);
    return source;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function computerUploadDestination(dest: string | undefined, sourcePath: string): string {
  // Uploads always land in /home/user, so accept that prefix as well as a bare name.
  const name = dest?.startsWith("/home/user/") ? dest.slice("/home/user/".length) : dest ?? path.basename(sourcePath);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name) || name === "." || name === "..")
    throw new Error("dest must be a plain file name (letters, numbers, dot, underscore or hyphen); the file lands in /home/user.");
  return `/home/user/${name}`;
}
