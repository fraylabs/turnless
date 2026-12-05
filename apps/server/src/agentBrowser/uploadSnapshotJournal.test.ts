// @effect-diagnostics nodeBuiltinImport:off cryptoRandomUUID:off preferSchemaOverJson:off - local disposable recovery fixtures.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vite-plus/test";
import { UploadSnapshotJournal } from "./uploadSnapshotJournal.ts";
import { randomUUID } from "node:crypto";

it("recovers only its own abandoned snapshots after restart", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "upload-journal-"));
  const root = path.join(base,"project"), state = path.join(base,"state");
  fs.mkdirSync(root); fs.mkdirSync(state);
  try {
    const first = new UploadSnapshotJournal(state);
    const abandoned = first.create(root);
    const unrelated = path.join(state,"agent-browser-upload-files", ".turnless-upload-unrelated");
    fs.mkdirSync(unrelated);
    fs.writeFileSync(path.join(abandoned.directory,"fixture.txt"),"dummy");
    new UploadSnapshotJournal(state);
    expect(fs.existsSync(abandoned.directory)).toBe(false);
    expect(fs.existsSync(unrelated)).toBe(true);
    const next = new UploadSnapshotJournal(state).create(root);
    await next.cleanup();
    expect(fs.existsSync(next.directory)).toBe(false);
  } finally { fs.rmSync(base,{recursive:true,force:true}); }
});

it("clears a recovery record when creation stopped before the directory existed", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "upload-journal-"));
  try {
    const root = path.join(base,"project"), state = path.join(base,"state");
    fs.mkdirSync(root); fs.mkdirSync(state);
    new UploadSnapshotJournal(state);
    const id = randomUUID(), record = path.join(state,"agent-browser-upload-journal",`${id}.json`);
    fs.writeFileSync(record, JSON.stringify({root:path.join(fs.realpathSync(state),"agent-browser-upload-files"),id}));
    new UploadSnapshotJournal(state);
    expect(fs.existsSync(record)).toBe(false);
  } finally { fs.rmSync(base,{recursive:true,force:true}); }
});

it("never deletes a directory outside the userdata snapshot root", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "upload-invalid-record-"));
  try {
    const state = path.join(base,"state"), outside = path.join(base,"outside");
    fs.mkdirSync(state); fs.mkdirSync(outside);
    new UploadSnapshotJournal(state);
    const id = randomUUID(), victim = path.join(outside,`.turnless-upload-${id}`);
    fs.mkdirSync(victim); fs.writeFileSync(path.join(victim,".owner"),id);
    fs.writeFileSync(path.join(state,"agent-browser-upload-journal",`${id}.json`), JSON.stringify({root:outside,id}));
    const restarted = new UploadSnapshotJournal(state);
    expect(fs.existsSync(victim)).toBe(true);
    expect(() => restarted.create(outside)).toThrow("upload_recovery_failed");
  } finally { fs.rmSync(base,{recursive:true,force:true}); }
});

it("does not follow a replaced ownership marker or create more snapshots while recovery fails", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "upload-journal-"));
  try {
    const root = path.join(base,"project"), state = path.join(base,"state"), outside = path.join(base,"outside");
    fs.mkdirSync(root); fs.mkdirSync(state); fs.writeFileSync(outside,"keep");
    const abandoned = new UploadSnapshotJournal(state).create(root);
    fs.unlinkSync(path.join(abandoned.directory,".owner"));
    fs.symlinkSync(outside,path.join(abandoned.directory,".owner"));
    const restarted = new UploadSnapshotJournal(state);
    expect(() => restarted.create(root)).toThrow("upload_recovery_failed");
    expect(fs.readFileSync(outside,"utf8")).toBe("keep");
    expect(fs.existsSync(abandoned.directory)).toBe(true);
    fs.unlinkSync(path.join(abandoned.directory,".owner"));
    fs.writeFileSync(path.join(abandoned.directory,".owner"),path.basename(abandoned.directory).slice(".turnless-upload-".length));
    const cleanStart = new UploadSnapshotJournal(state);
    expect(fs.existsSync(abandoned.directory)).toBe(false);
    const next = cleanStart.create(root);
    expect(fs.existsSync(next.directory)).toBe(true);
  } finally { fs.rmSync(base,{recursive:true,force:true}); }
});
