// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off - synthetic package staging.
import { it, expect } from "vite-plus/test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { stageAgentBrowser, AGENT_BROWSER_MANIFEST } from "./agent-browser.ts";

it("stages pinned first-use metadata without bundling a browser", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-stage-test-"));
  try {
    expect(await stageAgentBrowser({ repoRoot: dir, stageResourcesDir: dir, platform: "mac", arch: "arm64" })).toBe(true);
    const target = path.join(dir, "agent-browser");
    expect(fs.readdirSync(target)).toEqual(["first-use.json"]);
    const marker = JSON.parse(fs.readFileSync(path.join(target, "first-use.json"), "utf8"));
    expect(marker).toMatchObject({ version: AGENT_BROWSER_MANIFEST.firstUseCandidate.version, platform: "mac-arm64", ...AGENT_BROWSER_MANIFEST.firstUseCandidate.platforms["mac-arm64"] });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
