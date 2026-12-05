// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - A Node build script run before packaging, outside any Effect runtime.
// The agent-desktop CLI Turnless bundles for the desktop_* seat tools: a pinned
// release archive, fetched and checked against apps/desktop/agent-desktop.json,
// with only its `agent-desktop` binary copied into `<resources>/agent-desktop`.
// The signing step re-signs it; nothing here edits the binary.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import manifest from "../../apps/desktop/agent-desktop.json" with { type: "json" };

export const AGENT_DESKTOP_MANIFEST = manifest;
export const AGENT_DESKTOP_RESOURCE_DIR = "agent-desktop";
export const AGENT_DESKTOP_EXTRA_RESOURCES = [
  { from: "apps/desktop/prod-resources/agent-desktop", to: AGENT_DESKTOP_RESOURCE_DIR },
] as const;

const sha256 = (file: string) =>
  NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(file)).digest("hex");

/**
 * Stages `<stageResourcesDir>/agent-desktop/` for an Apple silicon Mac build, or
 * does nothing for other targets. Returns whether it staged one.
 */
export async function stageAgentDesktop(input: {
  readonly repoRoot: string;
  readonly stageResourcesDir: string;
  readonly platform: "mac" | "linux" | "win";
  readonly arch: "arm64" | "x64" | "universal" | undefined;
  readonly log?: (line: string) => void;
  /** Tests only: a stand-in for the pinned release entry. */
  readonly entry?: (typeof manifest.platforms)["mac-arm64"];
}): Promise<boolean> {
  if (input.platform !== "mac" || input.arch !== "arm64") return false;
  const entry = input.entry ?? manifest.platforms["mac-arm64"];
  const cache = NodePath.join(input.repoRoot, "node_modules", ".cache", "turnless-agent-desktop");
  const archive = NodePath.join(cache, `${entry.sha256}.tar.gz`);
  if (!NodeFS.existsSync(archive) || sha256(archive) !== entry.sha256) {
    NodeFS.mkdirSync(cache, { recursive: true });
    const response = await fetch(entry.url);
    if (!response.ok)
      throw new Error(`agent-desktop download failed (${response.status}): ${entry.url}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const digest = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
    if (bytes.length !== entry.size || digest !== entry.sha256)
      throw new Error(
        `agent-desktop download doesn't match the manifest (sha256 ${digest}, ${bytes.length} bytes).`,
      );
    NodeFS.writeFileSync(archive, bytes);
  }

  const target = NodePath.join(input.stageResourcesDir, AGENT_DESKTOP_RESOURCE_DIR);
  const unpacked = `${target}.unpacked`;
  NodeFS.rmSync(target, { recursive: true, force: true });
  NodeFS.rmSync(unpacked, { recursive: true, force: true });
  NodeFS.mkdirSync(unpacked, { recursive: true });
  // Only the CLI comes out of the archive; the clipboard helper stays behind.
  NodeChildProcess.execFileSync("tar", ["-xzf", archive, "-C", unpacked, entry.extract]);
  const binary = NodePath.join(unpacked, entry.extract);
  if (!NodeFS.lstatSync(binary).isFile())
    throw new Error("agent-desktop archive's binary isn't a regular file.");
  // The binary itself is pinned too: the digest the release was approved on.
  if (sha256(binary) !== entry.binarySha256)
    throw new Error(`agent-desktop binary doesn't match the manifest (sha256 ${sha256(binary)}).`);
  NodeFS.mkdirSync(target, { recursive: true });
  NodeFS.renameSync(binary, NodePath.join(target, "agent-desktop"));
  NodeFS.chmodSync(NodePath.join(target, "agent-desktop"), 0o755);
  NodeFS.rmSync(unpacked, { recursive: true, force: true });

  const { platforms: _platforms, ...about } = manifest;
  NodeFS.writeFileSync(
    NodePath.join(target, "manifest.json"),
    `${JSON.stringify({ ...about, platform: "mac-arm64", sha256: entry.sha256 }, null, 2)}\n`,
  );
  NodeFS.copyFileSync(
    NodePath.join(input.repoRoot, "apps/desktop/agent-desktop-LICENSE.txt"),
    NodePath.join(target, "LICENSE.txt"),
  );
  NodeFS.copyFileSync(
    NodePath.join(input.repoRoot, "apps/desktop/agent-desktop-credits.html"),
    NodePath.join(target, "CREDITS.html"),
  );
  input.log?.(
    `[desktop-artifact] Staged ${manifest.name} ${manifest.version} (${manifest.commit.slice(0, 12)}, mac-arm64).`,
  );
  return true;
}
