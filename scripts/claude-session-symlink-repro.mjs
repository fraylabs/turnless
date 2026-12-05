// Run with Node 24 and a built ClaudeSessionArtifacts module path, or from an
// installed source tree using the default TypeScript module. Scratch data only.
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const moduleUrl = process.argv[2] ? pathToFileURL(path.resolve(process.argv[2])) : new URL("../apps/server/src/provider/Drivers/ClaudeSessionArtifacts.ts", import.meta.url);
const { publishClaudeSessionArtifacts, recoverClaudeSessionArtifacts } = await import(moduleUrl.href);
const root = await fs.mkdtemp(path.join(os.tmpdir(), "claude-session-repro-"));
try {
  const target = path.join(root, "original");
  const stage = path.join(root, "stage");
  const destination = path.join(root, "session");
  const backup = path.join(root, "backup");
  await fs.mkdir(target);
  await fs.mkdir(stage);
  await fs.writeFile(path.join(stage, "artifact"), "fixture");
  await fs.symlink("original", destination);
  await publishClaudeSessionArtifacts({ stage, destination, expectedTarget: await fs.realpath(target), backup });
  assert.equal((await fs.lstat(destination)).isDirectory(), true);
  assert.equal(await fs.readlink(backup), "original");
  const recovered = path.join(root, "recovered");
  assert.equal(await recoverClaudeSessionArtifacts(recovered, backup, await fs.realpath(target)), true);
  assert.equal(await fs.readlink(recovered), "original");
  assert.equal(await fs.readFile(path.join(destination, "artifact"), "utf8"), "fixture");
  console.log("synthetic publication and recovery passed");
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
