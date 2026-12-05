// @effect-diagnostics nodeBuiltinImport:off - synthetic resource marker.
import { it, expect } from "vite-plus/test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { agentBrowserConfigured } from "./AgentBrowserManager.ts";
import { browserPin } from "./browserPins.ts";

it.skipIf(!browserPin())("advertises a supported first-use browser before its archive is installed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-marker-test-"));
  try {
    expect(agentBrowserConfigured(dir)).toBe(false);
    fs.writeFileSync(path.join(dir, "first-use.json"), "{}");
    expect(agentBrowserConfigured(dir)).toBe(true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
