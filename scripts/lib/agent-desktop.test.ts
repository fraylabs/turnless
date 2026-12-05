// @effect-diagnostics nodeBuiltinImport:off - stages a real archive fixture on disk.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";

import { AGENT_DESKTOP_MANIFEST, stageAgentDesktop } from "./agent-desktop.ts";

const sha256 = (bytes: Buffer) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

/** A repo root whose download cache holds a small release archive. */
function fixture(options: { readonly symlink?: boolean } = {}) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "turnless-agent-desktop-"));
  const src = NodePath.join(root, "src");
  NodeFS.mkdirSync(src);
  const binary = Buffer.from("#!/bin/sh\necho fake agent-desktop\n");
  if (options.symlink) NodeFS.symlinkSync("/bin/sh", NodePath.join(src, "agent-desktop"));
  else NodeFS.writeFileSync(NodePath.join(src, "agent-desktop"), binary, { mode: 0o644 });
  NodeFS.writeFileSync(NodePath.join(src, "agent-desktop-macos-helper"), "helper");
  const archivePath = NodePath.join(root, "release.tar.gz");
  NodeChildProcess.execFileSync("tar", [
    "-czf",
    archivePath,
    "-C",
    src,
    "agent-desktop",
    "agent-desktop-macos-helper",
  ]);
  const archive = NodeFS.readFileSync(archivePath);
  const cache = NodePath.join(root, "node_modules", ".cache", "turnless-agent-desktop");
  NodeFS.mkdirSync(cache, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(cache, `${sha256(archive)}.tar.gz`), archive);
  NodeFS.mkdirSync(NodePath.join(root, "apps", "desktop"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(root, "apps", "desktop", "agent-desktop-LICENSE.txt"),
    "Apache-2.0 text",
  );
  NodeFS.writeFileSync(
    NodePath.join(root, "apps", "desktop", "agent-desktop-credits.html"),
    "<p>crate credits</p>",
  );
  const stage = NodePath.join(root, "stage");
  const entry = {
    ...AGENT_DESKTOP_MANIFEST.platforms["mac-arm64"],
    url: "data:application/octet-stream;base64,AAAA",
    sha256: sha256(archive),
    size: archive.length,
    binarySha256: sha256(binary),
  };
  const stageWith = (overrides: Partial<typeof entry> = {}) =>
    stageAgentDesktop({
      repoRoot: root,
      stageResourcesDir: stage,
      platform: "mac",
      arch: "arm64",
      entry: { ...entry, ...overrides },
    });
  return {
    root,
    stage,
    stageWith,
    done: () => NodeFS.rmSync(root, { recursive: true, force: true }),
  };
}

it("pins one agent-desktop release by tag, commit and archive digest", () => {
  assert.match(AGENT_DESKTOP_MANIFEST.commit, /^[0-9a-f]{40}$/);
  assert.equal(AGENT_DESKTOP_MANIFEST.tag, `v${AGENT_DESKTOP_MANIFEST.version}`);
  const entry = AGENT_DESKTOP_MANIFEST.platforms["mac-arm64"];
  assert.match(entry.sha256, /^[0-9a-f]{64}$/);
  assert.match(entry.binarySha256, /^[0-9a-f]{64}$/);
  assert.isAbove(entry.size, 0);
  assert.include(entry.url, `/releases/download/${AGENT_DESKTOP_MANIFEST.tag}/`);
  assert.equal(entry.extract, "agent-desktop");
  assert.deepStrictEqual(Object.keys(AGENT_DESKTOP_MANIFEST.platforms), ["mac-arm64"]);
});

it("stages agent-desktop only for Apple silicon Macs", async () => {
  for (const [platform, arch] of [
    ["mac", "x64"],
    ["mac", "universal"],
    ["linux", "x64"],
    ["win", "x64"],
  ] as const)
    assert.isFalse(
      await stageAgentDesktop({
        repoRoot: "/nonexistent",
        stageResourcesDir: "/nonexistent",
        platform,
        arch,
      }),
    );
});

it("keeps the crate credits on the pinned release", () => {
  const credits = NodeFS.readFileSync(
    NodePath.join(import.meta.dirname, "../../apps/desktop/agent-desktop-credits.html"),
    "utf8",
  );
  assert.include(
    credits,
    `<h1>agent-desktop v${AGENT_DESKTOP_MANIFEST.version} (commit ${AGENT_DESKTOP_MANIFEST.commit}):`,
  );
});

it("stages only the checked binary, executable, with its manifest, licence and credits", async () => {
  const f = fixture();
  try {
    assert.isTrue(await f.stageWith());
    const target = NodePath.join(f.stage, "agent-desktop");
    assert.deepStrictEqual([...NodeFS.readdirSync(target)].sort(), [
      "CREDITS.html",
      "LICENSE.txt",
      "agent-desktop",
      "manifest.json",
    ]);
    assert.equal(
      NodeFS.readFileSync(NodePath.join(target, "CREDITS.html"), "utf8"),
      "<p>crate credits</p>",
    );
    assert.equal(NodeFS.statSync(NodePath.join(target, "agent-desktop")).mode & 0o777, 0o755);
    assert.equal(
      NodeFS.readFileSync(NodePath.join(target, "LICENSE.txt"), "utf8"),
      "Apache-2.0 text",
    );
    const staged = JSON.parse(NodeFS.readFileSync(NodePath.join(target, "manifest.json"), "utf8"));
    assert.equal(staged.version, AGENT_DESKTOP_MANIFEST.version);
    assert.equal(staged.platform, "mac-arm64");
    assert.notProperty(staged, "platforms");
    assert.isFalse(NodeFS.existsSync(`${target}.unpacked`));
  } finally {
    f.done();
  }
});

it("refuses an archive, a binary or a link that doesn't match the pin", async () => {
  const f = fixture();
  const link = fixture({ symlink: true });
  try {
    // A cached archive that isn't the pinned one is fetched again, and the fetch doesn't match either.
    const wrongArchive = "0".repeat(64);
    const cache = NodePath.join(f.root, "node_modules", ".cache", "turnless-agent-desktop");
    NodeFS.writeFileSync(NodePath.join(cache, `${wrongArchive}.tar.gz`), "not it");
    const archive = await f.stageWith({ sha256: wrongArchive }).catch((error: Error) => error);
    assert.instanceOf(archive, Error);
    assert.match((archive as Error).message, /download doesn't match the manifest/);
    const binary = await f
      .stageWith({ binarySha256: "1".repeat(64) })
      .catch((error: Error) => error);
    assert.instanceOf(binary, Error);
    assert.match((binary as Error).message, /binary doesn't match the manifest/);
    const linked = await link.stageWith().catch((error: Error) => error);
    assert.instanceOf(linked, Error);
    assert.match((linked as Error).message, /isn't a regular file/);
  } finally {
    f.done();
    link.done();
  }
});
