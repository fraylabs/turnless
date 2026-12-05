import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

// oxlint-disable-next-line t3code/no-global-process-runtime -- Builds a native helper for the current macOS artifact only.
const hostPlatform = process.platform;
const { values } = NodeUtil.parseArgs({ options: { output: { type: "string" } } });
if (hostPlatform !== "darwin") process.exit(0);
const source = NodeURL.fileURLToPath(new URL("../../../native/macos/chrome-private-input/main.swift", import.meta.url));
const policy = NodeURL.fileURLToPath(new URL("../../../native/macos/chrome-private-input/ChromePrivateInputPolicy.swift", import.meta.url));
const output = values.output ?? NodePath.resolve(NodeURL.fileURLToPath(new URL("../prod-resources/chrome-private-input/turnless-chrome-private-input", import.meta.url)));
const sourceStat = Math.max(NodeFS.statSync(source).mtimeMs, NodeFS.statSync(policy).mtimeMs);
let current = false;
try { current = NodeFS.statSync(output).mtimeMs >= sourceStat; } catch { /* first build */ }
if (!current) {
  NodeFS.mkdirSync(NodePath.dirname(output), { recursive: true });
  const temporary = `${output}.${process.pid}.tmp`;
  try {
    NodeChildProcess.execFileSync("swiftc", ["-O", "-warnings-as-errors", source, policy, "-o", temporary], { stdio: "inherit" });
    NodeFS.chmodSync(temporary, 0o755);
    NodeFS.renameSync(temporary, output);
  } finally { NodeFS.rmSync(temporary, { force: true }); }
}
