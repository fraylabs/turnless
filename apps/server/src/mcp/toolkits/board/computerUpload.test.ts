// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { workspacePath } from "../../../coordination/workspaceDir.ts";
import { computerUploadBusyMessage, computerUploadDestination, resolveComputerUploadSource, runComputerUploadWithTimeout } from "./computerUpload.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const project = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "computer-upload-"));
  roots.push(root);
  return fs.realpathSync(root);
};

describe("computer_upload source and destination validation", () => {
  it("returns a running notice at the tool deadline and keeps the session busy until upload settles", async () => {
    const state: { busy: boolean; pendingUpload?: { startedAt: number } } = { busy: false };
    let finish!: (value: string) => void;
    const pending = new Promise<string>((resolve) => { finish = resolve; });
    await expect(runComputerUploadWithTimeout(state, () => pending, 5)).rejects.toThrow(/Upload is still running.*Retry computer_upload/);
    expect(state.busy).toBe(true);
    expect(state.pendingUpload).toBeDefined();
    expect(computerUploadBusyMessage(state.pendingUpload!.startedAt, state.pendingUpload!.startedAt)).toContain("other desktop actions are paused");
    finish("complete");
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.busy).toBe(false);
    expect(state.pendingUpload).toBeUndefined();
  });

  it("hashes a regular project file and maps its safe basename under /home/user", async () => {
    const root = project();
    const source = path.join(root, "release.AppImage");
    fs.writeFileSync(source, "artifact bytes");
    const result = await resolveComputerUploadSource({ requestedPath: source, projectRoots: [root], threadId: "seat-a" });
    expect(result).toEqual({ path: source, bytes: 14, sha256: crypto.createHash("sha256").update("artifact bytes").digest("hex") });
    expect(computerUploadDestination(undefined, source)).toBe("/home/user/release.AppImage");
    expect(computerUploadDestination("renamed.AppImage", source)).toBe("/home/user/renamed.AppImage");
  });

  it("allows only completed remote.run outputs owned by this seat", async () => {
    const root = project();
    const jobId = "rj-20261018000100-ab12cd";
    const outputDir = workspacePath(root, "work", "remote", jobId);
    const output = path.join(outputDir, "outputs", "artifacts", "candidate.AppImage");
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, "built artifact");
    fs.writeFileSync(path.join(outputDir, "job.json"), JSON.stringify({ id: jobId, requestedBy: "seat-a", state: "done", outputDir }));
    await expect(resolveComputerUploadSource({ requestedPath: output, projectRoots: [root], threadId: "seat-a" })).resolves.toMatchObject({ bytes: 14 });
    await expect(resolveComputerUploadSource({ requestedPath: output, projectRoots: [root], threadId: "seat-b" })).rejects.toThrow("Only completed remote.run outputs created by this seat");
    fs.writeFileSync(path.join(outputDir, "job.json"), JSON.stringify({ id: jobId, requestedBy: "seat-a", state: "running", outputDir }));
    await expect(resolveComputerUploadSource({ requestedPath: output, projectRoots: [root], threadId: "seat-a" })).rejects.toThrow("Only completed remote.run outputs");
    for (const contents of ['{"id":', 'null']) {
      fs.writeFileSync(path.join(outputDir, "job.json"), contents);
      await expect(resolveComputerUploadSource({ requestedPath: output, projectRoots: [root], threadId: "seat-a" })).rejects.toMatchObject({code:"remote_output_not_owned"});
    }
  });

  it("refuses traversal, symlinks, credentials and unsafe destination names", async () => {
    const root = project();
    const sibling = project();
    fs.writeFileSync(path.join(sibling, "outside.bin"), "outside");
    fs.symlinkSync(path.join(sibling, "outside.bin"), path.join(root, "linked.bin"));
    fs.mkdirSync(path.join(root, "secrets"));
    fs.writeFileSync(path.join(root, "secrets", "token.bin"), "private");
    await expect(resolveComputerUploadSource({ requestedPath: "../outside.bin", projectRoots: [root], threadId: "seat-a" })).rejects.toThrow();
    await expect(resolveComputerUploadSource({ requestedPath: path.join(root, "linked.bin"), projectRoots: [root], threadId: "seat-a" })).rejects.toThrow("Symlinked");
    await expect(resolveComputerUploadSource({ requestedPath: path.join(root, "secrets", "token.bin"), projectRoots: [root], threadId: "seat-a" })).rejects.toThrow("Credential");
    for (const dest of ["../escape", ".", "..", "has/slash", "space name", "-leading"]) expect(() => computerUploadDestination(dest, "artifact.bin")).toThrow();
  });

  it("refuses the rulebook's local, credential and recovery-code filenames", async () => {
    const root = project();
    for (const name of ["config.local.json", "customer-credential.md", "backup-recovery-codes.txt", ".env.production"]) {
      fs.writeFileSync(path.join(root, name), "synthetic fixture");
      await expect(resolveComputerUploadSource({ requestedPath: name, projectRoots: [root], threadId: "seat-a" })).rejects.toThrow("Credential");
    }
  });
});
