// @effect-diagnostics nodeBuiltinImport:off - filesystem fixtures.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, expect, it } from "vite-plus/test";
import { BrowserUploadPathError, stageBrowserUploadPaths } from "./browserUploadPaths.ts";
import { UploadSnapshotJournal } from "../../../agentBrowser/uploadSnapshotJournal.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const temp = () => { const root = fs.mkdtempSync(path.join(os.tmpdir(), "browser-upload-")); roots.push(root); return root; };
it("limits sources to regular, non-sensitive files in the calling project", async () => {
  const root = temp(), other = temp();
  fs.writeFileSync(path.join(root, "one.txt"), "synthetic");
  fs.writeFileSync(path.join(root, "two.png"), "synthetic");
  fs.writeFileSync(path.join(root, "backup-recovery-codes.txt"), "synthetic");
  fs.writeFileSync(path.join(other, "outside.txt"), "synthetic");
  fs.symlinkSync(path.join(other, "outside.txt"), path.join(root, "link.txt"));
  const journal = new UploadSnapshotJournal(temp());
  const resolve = (paths: string[]) => stageBrowserUploadPaths({ paths, projectRoot: root, threadId: "fixture", journal });
  const staged = await resolve(["one.txt", "two.png"]);
  expect(staged.names).toEqual(["one.txt", "two.png"]);
  await staged.cleanup();
  for (const [value, code] of [[path.join(other, "outside.txt"), "path_outside_project"], ["link.txt", "path_symlink_escape"], ["backup-recovery-codes.txt", "path_denied"]] as const) {
    await expect(resolve([value])).rejects.toMatchObject({ code } satisfies Partial<BrowserUploadPathError>);
  }
});

it("keeps a private name-preserving snapshot after the source path is replaced and cleans it", async () => {
  const root = temp();
  fs.writeFileSync(path.join(root, "one.txt"), "validated bytes");
  const staged = await stageBrowserUploadPaths({ paths: ["one.txt"], projectRoot: root, threadId: "fixture", journal:new UploadSnapshotJournal(temp()) });
  const snapshot = staged.paths[0]!;
  const privateDir = path.dirname(path.dirname(snapshot));
  expect(path.basename(snapshot)).toBe("one.txt");
  expect(snapshot.startsWith(`${root}/`)).toBe(false);
  expect(fs.statSync(privateDir).mode & 0o777).toBe(0o700);
  expect(fs.statSync(snapshot).mode & 0o777).toBe(0o600);
  await staged.verify();
  fs.renameSync(path.join(root, "one.txt"), path.join(root, "old.txt"));
  fs.writeFileSync(path.join(root, "one.txt"), "replacement bytes");
  expect(fs.readFileSync(snapshot, "utf8")).toBe("validated bytes");
  await staged.cleanup();
  expect(fs.existsSync(privateDir)).toBe(false);
});

it("refuses a snapshot replaced with a symlink before dispatch", async () => {
  const root = temp(), state = temp();
  fs.writeFileSync(path.join(root,"one.txt"),"validated bytes");
  const staged = await stageBrowserUploadPaths({paths:["one.txt"],projectRoot:root,threadId:"fixture",journal:new UploadSnapshotJournal(state)});
  fs.unlinkSync(staged.paths[0]!);
  fs.symlinkSync(path.join(root,"one.txt"),staged.paths[0]!);
  await expect(staged.verify()).rejects.toMatchObject({code:"upload_snapshot_changed"});
  await staged.cleanup();
});

it("refuses a snapshot modified in place without a size change", async () => {
  const root = temp(), state = temp();
  fs.writeFileSync(path.join(root,"one.txt"),"validated bytes");
  const staged = await stageBrowserUploadPaths({paths:["one.txt"],projectRoot:root,threadId:"fixture",journal:new UploadSnapshotJournal(state)});
  fs.writeFileSync(staged.paths[0]!,"x".repeat("validated bytes".length));
  await expect(staged.verify()).rejects.toMatchObject({code:"upload_snapshot_changed"});
  await staged.cleanup();
});

it("refuses userdata located within the calling project", async () => {
  const root = temp();
  fs.writeFileSync(path.join(root,"one.txt"),"fixture");
  const journal = new UploadSnapshotJournal(path.join(root,"state"));
  await expect(stageBrowserUploadPaths({paths:["one.txt"],projectRoot:root,threadId:"fixture",journal})).rejects.toMatchObject({code:"upload_snapshot_location_invalid"});
});

it("refuses userdata located within another seat's project", async () => {
  const root = temp(), other = temp();
  fs.writeFileSync(path.join(root,"one.txt"),"fixture");
  const journal = new UploadSnapshotJournal(path.join(other,"state"));
  await expect(stageBrowserUploadPaths({paths:["one.txt"],projectRoot:root,projectRoots:[other],threadId:"fixture",journal})).rejects.toMatchObject({code:"upload_snapshot_location_invalid"});
});

it("does not block an upload because an unrelated project was removed", async () => {
  const root = temp(), state = temp();
  fs.writeFileSync(path.join(root,"one.txt"),"fixture");
  const staged = await stageBrowserUploadPaths({paths:["one.txt"],projectRoot:root,projectRoots:[path.join(state,"missing")],threadId:"fixture",journal:new UploadSnapshotJournal(state)});
  await staged.cleanup();
});

it("still rejects lexical overlap with a missing project root", async () => {
  const root = temp(), state = temp();
  fs.writeFileSync(path.join(root,"one.txt"),"fixture");
  const journal = new UploadSnapshotJournal(state);
  fs.rmSync(state,{recursive:true,force:true});
  await expect(stageBrowserUploadPaths({paths:["one.txt"],projectRoot:root,projectRoots:[state],threadId:"fixture",journal})).rejects.toMatchObject({code:"upload_snapshot_location_invalid"});
});

it("resolves a symlinked existing ancestor of a missing project root", async () => {
  const root = temp(), base = temp();
  const realParent = path.join(base,"real"), alias = path.join(base,"alias"), state = path.join(realParent,"state");
  fs.mkdirSync(realParent); fs.symlinkSync(realParent,alias);
  fs.writeFileSync(path.join(root,"one.txt"),"fixture");
  const journal = new UploadSnapshotJournal(state);
  fs.rmSync(state,{recursive:true,force:true});
  await expect(stageBrowserUploadPaths({paths:["one.txt"],projectRoot:root,projectRoots:[path.join(alias,"state")],threadId:"fixture",journal})).rejects.toMatchObject({code:"upload_snapshot_location_invalid"});
});

it("reports a missing calling project distinctly", async () => {
  const root = temp(), state = temp();
  const journal = new UploadSnapshotJournal(state);
  fs.rmSync(root,{recursive:true,force:true});
  await expect(stageBrowserUploadPaths({paths:["one.txt"],projectRoot:root,threadId:"fixture",journal})).rejects.toMatchObject({code:"project_unavailable"});
});

it("refuses a dangling project symlink before snapshot storage appears", async () => {
  const root = temp(), state = temp(), aliasDir = temp();
  fs.writeFileSync(path.join(root,"one.txt"),"fixture");
  const journal = new UploadSnapshotJournal(state);
  const alias = path.join(aliasDir,"project");
  fs.symlinkSync(path.join(state,"agent-browser-upload-files"),alias);
  await expect(stageBrowserUploadPaths({paths:["one.txt"],projectRoot:root,projectRoots:[alias],threadId:"fixture",journal})).rejects.toMatchObject({code:"upload_snapshot_location_invalid"});
});

it("allows an unrelated dangling project symlink", async () => {
  const root = temp(), state = temp(), aliasDir = temp();
  fs.writeFileSync(path.join(root,"one.txt"),"fixture");
  const journal = new UploadSnapshotJournal(state);
  const alias = path.join(aliasDir,"project");
  fs.symlinkSync(path.join(aliasDir,"not-mounted"),alias);
  const staged = await stageBrowserUploadPaths({paths:["one.txt"],projectRoot:root,projectRoots:[alias],threadId:"fixture",journal});
  await staged.cleanup();
});

it("rejects parent traversal from a dangling link behind an aliased parent", async () => {
  const root = temp(), state = temp(), aliasDir = temp();
  fs.writeFileSync(path.join(root,"one.txt"),"fixture");
  const journal = new UploadSnapshotJournal(state);
  fs.mkdirSync(path.join(state,"sub"));
  fs.symlinkSync(path.join(state,"sub"),path.join(aliasDir,"parent"));
  fs.symlinkSync("../agent-browser-upload-files",path.join(state,"sub","project"));
  await expect(stageBrowserUploadPaths({paths:["one.txt"],projectRoot:root,projectRoots:[path.join(aliasDir,"parent","project")],threadId:"fixture",journal})).rejects.toMatchObject({code:"upload_snapshot_location_invalid"});
});

it("gives a named refusal for looping project links", async () => {
  const root = temp(), state = temp(), aliasDir = temp();
  fs.writeFileSync(path.join(root,"one.txt"),"fixture");
  const journal = new UploadSnapshotJournal(state);
  fs.symlinkSync("b",path.join(aliasDir,"a")); fs.symlinkSync("a",path.join(aliasDir,"b"));
  await expect(stageBrowserUploadPaths({paths:["one.txt"],projectRoot:root,projectRoots:[path.join(aliasDir,"a")],threadId:"fixture",journal})).rejects.toMatchObject({code:"upload_snapshot_location_invalid"});
});

it("cleans partial snapshots when a later file is denied", async () => {
  const root = temp(), state = temp();
  fs.writeFileSync(path.join(root, "one.txt"), "fixture");
  fs.writeFileSync(path.join(root, ".env"), "fixture");
  await expect(stageBrowserUploadPaths({ paths: ["one.txt", ".env"], projectRoot: root, threadId: "fixture", journal:new UploadSnapshotJournal(state) })).rejects.toMatchObject({code:"path_denied"});
  expect(fs.readdirSync(path.join(state,"agent-browser-upload-files"))).toEqual([]);
  expect(fs.readdirSync(path.join(state,"agent-browser-upload-journal"))).toEqual([]);
});
