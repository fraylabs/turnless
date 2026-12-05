// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HUMAN_COMMUNICATION_GUIDANCE } from "../skills/humanCommunication.ts";
import { SkillInventory } from "@t3tools/contracts/settings";

class SkillDeliveryError extends Schema.TaggedErrorClass<SkillDeliveryError>()(
  "SkillDeliveryError",
  { message: Schema.String },
) {}
const decodeInventory = Schema.decodeUnknownEffect(SkillInventory);
const encodeString = Schema.encodeSync(Schema.fromJsonString(Schema.String));
const digest = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

type BundleFile = { path: string; bytes: Uint8Array; sha256: string };

// Publish only complete trees. Existing content is verified, never repaired in
// place: historical turns may still reference it. Temporary legacy bundles are
// intentionally outside this cache's lifecycle.
async function reuseBundle(attachmentsDir: string, files: readonly BundleFile[]): Promise<string> {
  const manifest = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const key = digest(
    Buffer.from(JSON.stringify(manifest.map(({ path, sha256 }) => [path, sha256]))),
  );
  await NodeFSP.mkdir(attachmentsDir, { recursive: true, mode: 0o700 });
  if (!(await NodeFSP.lstat(attachmentsDir)).isDirectory())
    throw new Error("Skill attachment directory must not be a symlink.");
  const parent = await NodeFSP.realpath(attachmentsDir);
  const root = NodePath.join(parent, `turnless-skills-v1-${key}`);
  const expectedFiles = new Map(manifest.map((file) => [file.path, file]));
  const expectedDirectories = new Set([""]);
  for (const file of manifest) {
    let directory = NodePath.posix.dirname(file.path);
    while (directory !== ".") {
      expectedDirectories.add(directory);
      directory = NodePath.posix.dirname(directory);
    }
  }
  async function verify(directory = ""): Promise<void> {
    const absolute = NodePath.join(root, directory);
    const info = await NodeFSP.lstat(absolute);
    if (
      !info.isDirectory() ||
      (info.mode & 0o222) !== 0 ||
      (await NodeFSP.realpath(absolute)) !== absolute
    )
      throw new Error("Pinned skill directory was replaced or redirected.");
    const entries = await NodeFSP.readdir(absolute);
    const expected = new Set([
      ...[...expectedDirectories]
        .filter((p) => p && NodePath.posix.dirname(p) === (directory || "."))
        .map((p) => NodePath.posix.basename(p)),
      ...manifest
        .filter((f) => NodePath.posix.dirname(f.path) === (directory || "."))
        .map((f) => NodePath.posix.basename(f.path)),
    ]);
    if (entries.length !== expected.size || entries.some((entry) => !expected.has(entry)))
      throw new Error("Pinned skill folder contents changed.");
    for (const entry of entries) {
      const relative = directory ? `${directory}/${entry}` : entry;
      if (expectedDirectories.has(relative)) {
        await verify(relative);
        continue;
      }
      const file = expectedFiles.get(relative)!;
      const target = NodePath.join(root, relative);
      if (!(await NodeFSP.lstat(target)).isFile() || (await NodeFSP.realpath(target)) !== target)
        throw new Error("Pinned skill file was replaced or redirected.");
      const handle = await NodeFSP.open(
        target,
        NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
      );
      try {
        const stat = await handle.stat();
        if (
          !stat.isFile() ||
          stat.size !== file.bytes.length ||
          (stat.mode & 0o333) !== 0 ||
          digest(await handle.readFile()) !== file.sha256
        )
          throw new Error("Pinned skill file contents or permissions changed.");
      } finally {
        await handle.close();
      }
    }
  }
  const existing = await NodeFSP.lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (existing) {
    await verify();
    return root;
  }
  const staging = await NodeFSP.mkdtemp(NodePath.join(parent, ".turnless-skills-stage-"));
  try {
    for (const file of manifest) {
      const target = NodePath.join(staging, file.path);
      await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true, mode: 0o700 });
      await NodeFSP.writeFile(target, file.bytes, { flag: "wx", mode: 0o400 });
    }
    // Read-only folders prevent interpreters from creating caches beside
    // bundled modules. Scripts that need output must use their work directory.
    for (const directory of [...expectedDirectories].sort((a, b) => b.length - a.length))
      await NodeFSP.chmod(NodePath.join(staging, directory), 0o500);
    try {
      await NodeFSP.rename(staging, root);
    } catch (error) {
      // Another preparation may have atomically published the same nonempty
      // tree. Verify its complete contents before using it.
      if (
        !["EEXIST", "ENOTEMPTY", "EACCES", "EPERM"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        throw error;
    }
    await verify();
    return root;
  } finally {
    // Only our unpublished staging tree may be removed. A concurrent loser
    // still owns read-only staged directories and must restore their write bit.
    for (const directory of [...expectedDirectories].sort((a, b) => a.length - b.length)) {
      await NodeFSP.chmod(NodePath.join(staging, directory), 0o700).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        },
      );
    }
    await NodeFSP.rm(staging, { recursive: true, force: true });
  }
}

/** A thread whose role has no skills, or whose role was removed. */
export const NO_SKILL_ROLE =
  "Turnless skills: no optional skills are selected. Earlier role selections are superseded. Use the ordinary harness tools and Turnless coordination; do not auto-load optional skills from prior role assignments.";

/**
 * The role guidance a thread's CLI conversation last got, kept with the thread's
 * provider runtime binding so it outlives app restarts. `compacted`: the conversation
 * compacted since, so its summary may or may not still hold it.
 */
export interface RoleGuidanceShown {
  readonly conversation: string;
  readonly digest: string;
  readonly compacted?: true;
}

const guidanceDigest = (guidance: string) => digest(Buffer.from(guidance));

export const roleGuidanceShown = (conversation: string, guidance: string): RoleGuidanceShown => ({
  conversation,
  digest: guidanceDigest(guidance),
});

/** The record in a runtime binding's payload, if it holds a well-formed one. */
export function readRoleGuidanceShown(runtimePayload: unknown): RoleGuidanceShown | undefined {
  if (!runtimePayload || typeof runtimePayload !== "object") return undefined;
  const shown = (runtimePayload as { roleGuidance?: unknown }).roleGuidance;
  if (!shown || typeof shown !== "object") return undefined;
  const { conversation, digest, compacted } = shown as Record<string, unknown>;
  if (typeof conversation !== "string" || typeof digest !== "string") return undefined;
  return { conversation, digest, ...(compacted === true ? { compacted } : {}) };
}

/**
 * The role guidance a turn carries in `conversation`, given what it last got. The
 * conversation keeps it in context, so it goes once, again when it changes or after
 * a compaction, and as NO_SKILL_ROLE once a role it holds (or may still hold after a
 * compaction) is removed.
 */
export function roleGuidanceForTurn(
  guidance: string | undefined,
  conversation: string | null,
  shown: RoleGuidanceShown | undefined,
): string | undefined {
  const held = conversation !== null && shown?.conversation === conversation ? shown : undefined;
  if (guidance === undefined)
    return held && held.digest !== guidanceDigest(NO_SKILL_ROLE) ? NO_SKILL_ROLE : undefined;
  return held && !held.compacted && held.digest === guidanceDigest(guidance) ? undefined : guidance;
}

type SkillCopy = SkillInventory["copies"][number];
type PinnedFile = { path: string; bytes: Buffer; sha256: string };

/** A skill copy's files, checked against their pins, or why they can't be used. */
function pinnedFiles(copy: SkillCopy): PinnedFile[] | string {
  const files = (
    copy.files ?? [
      {
        path: "SKILL.md",
        base64: Buffer.from(copy.instructions).toString("base64"),
        sha256: copy.sha256,
      },
    ]
  ).map((file) => ({ path: file.path, sha256: file.sha256, bytes: Buffer.from(file.base64, "base64") }));
  for (const file of files)
    if (digest(file.bytes) !== file.sha256)
      return `Skill ${copy.name} has a changed or invalid file pin. Reimport it before continuing.`;
  const main = files.find((file) => file.path === "SKILL.md");
  if (!main || main.bytes.toString("utf8") !== copy.instructions || main.sha256 !== copy.sha256)
    return `Skill ${copy.name} instructions do not match its folder. Reimport it before continuing.`;
  return files;
}

/**
 * The first and only input of an agent.run: the pinned skill itself, its
 * read-only folder when it has supporting files, then the brief. Nothing else.
 */
export const prepareSkillRun = Effect.fn("prepareSkillRun")(function* (options: {
  copy: SkillCopy;
  attachmentsDir: string;
  /** The run's last instruction: its Guessed/Made lines, and how to propose a change. */
  writeBack?: string;
  /** How the run hands back, in place of "your final message is your result". */
  handBack?: string;
}) {
  const files = pinnedFiles(options.copy);
  if (typeof files === "string") return yield* new SkillDeliveryError({ message: files });
  const folder =
    files.length > 1
      ? yield* Effect.tryPromise({
          try: () => reuseBundle(options.attachmentsDir, files),
          catch: (cause) =>
            new SkillDeliveryError({
              message: `Could not prepare the pinned skill folder: ${cause instanceof Error ? cause.message : String(cause)}`,
            }),
        })
      : undefined;
  return (brief: string) =>
    [
      `Skill: ${options.copy.name}${folder === undefined ? "" : ` (pinned read-only folder: ${encodeString(folder)}; resolve its relative files there)`}`,
      options.copy.instructions,
      "",
      "Brief:",
      brief,
      "",
      options.handBack ??
        "Your final message is your result; it goes back to whoever started this run.",
      ...(options.writeBack ? [options.writeBack] : []),
    ].join("\n");
});

// Additive turn context, not native discovery or a claim that a skill was executed.
// Bundles are copied to the existing attachment read boundary, never a harness HOME.
export const prepareSkillRole = Effect.fn("prepareSkillRole")(function* (options: {
  inventory: SkillInventory;
  threadId: string;
  provider: string;
  attachmentsDir: string;
}) {
  const inventory = yield* decodeInventory(options.inventory);
  const roleId = inventory.threads?.[options.threadId];
  if (!roleId) return undefined;
  if (options.provider !== "codex" && options.provider !== "claudeAgent")
    return yield* new SkillDeliveryError({
      message:
        "Turnless skill roles currently support Codex and Claude only. Remove the role assignment or choose a supported harness.",
    });
  const role = inventory.roles.find((role) => role.id === roleId)!;
  if (!role.skillIds.length) return NO_SKILL_ROLE;
  const copies = role.skillIds.map((id) => inventory.copies.find((copy) => copy.id === id)!);
  const bundles: Array<{ copy: SkillCopy; files: PinnedFile[] }> = [];
  for (const copy of copies) {
    const files = pinnedFiles(copy);
    if (typeof files === "string") return yield* new SkillDeliveryError({ message: files });
    bundles.push({ copy, files });
  }
  const lines = [
    HUMAN_COMMUNICATION_GUIDANCE,
    `Turnless role: ${role.name} (replaces prior optional selections until a new role arrives). Read SKILL.md before use with skills.read(id, expectedSha256). No extra authority. Pinned supporting folders are read-only; resolve relative files there and run scripts via their interpreter. Native optional discovery is suppressed.`,
  ];
  for (const { copy, files } of bundles) {
    const directory = yield* Effect.tryPromise({
      try: () => reuseBundle(options.attachmentsDir, files),
      catch: (cause) =>
        new SkillDeliveryError({
          message: `Could not prepare pinned skill folders: ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });
    lines.push(
      `${copy.name}: id=${encodeString(copy.id)}, expectedSha256=${copy.sha256}${files.length > 1 ? `, folder=${encodeString(directory)}` : ""}`,
    );
  }
  return lines.join("\n");
});
