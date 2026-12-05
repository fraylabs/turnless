// @effect-diagnostics nodeBuiltinImport:off - disposable Boat fixture.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vite-plus/test";
import { stageBrowserUploadPaths } from "./browserUploadPaths.ts";
import { UploadSnapshotJournal } from "../../../agentBrowser/uploadSnapshotJournal.ts";

it("refuses a symlink replacing the staged upload instead of passing that path to Chrome", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "upload-swap-proof-"));
  const project = path.join(base,"project"), state = path.join(base,"state");
  fs.mkdirSync(project); fs.mkdirSync(state);
  fs.writeFileSync(path.join(project,"document.txt"),"dummy");
  const staged = await stageBrowserUploadPaths({paths:["document.txt"],projectRoot:project,threadId:"fixture",journal:new UploadSnapshotJournal(state)});
  try {
    fs.unlinkSync(staged.paths[0]!);
    fs.symlinkSync(path.join(project,"document.txt"), staged.paths[0]!);
    const check = staged as typeof staged & {verify?: () => Promise<void>};
    let outcome = "unchecked";
    if (typeof check.verify === "function") {
      try { await check.verify(); outcome = "accepted"; }
      catch (error) { outcome = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "unexpected_error"; }
    }
    expect(outcome).toBe("upload_snapshot_changed");
  } finally { await staged.cleanup(); fs.rmSync(base,{recursive:true,force:true}); }
});
