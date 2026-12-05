import * as Schema from "effect/Schema";
import { SkillFile, type SkillInventory } from "@t3tools/contracts/settings";

const decodeFile = Schema.decodeUnknownSync(SkillFile);
const sha256 = async (bytes: Uint8Array<ArrayBuffer>) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

export async function importSkillFolder(
  files: readonly File[],
  id: string,
): Promise<SkillInventory["copies"][number]> {
  if (
    !files.length ||
    files.length > 128 ||
    files.reduce((size, file) => size + file.size, 0) > 1048576
  )
    throw new Error("Choose a skill folder with at most 128 files and 1 MiB total.");
  const root = files[0]!.webkitRelativePath.split("/")[0];
  if (!root) throw new Error("Choose a whole skill folder.");
  const entries = [];
  let instructions = "";
  for (const file of files) {
    if (!file.webkitRelativePath.startsWith(`${root}/`))
      throw new Error("Choose one skill folder.");
    const path = file.webkitRelativePath.slice(root.length + 1);
    if (
      path.split("/").some((part) => part === ".git" || part === ".env" || part.startsWith(".env."))
    )
      throw new Error(
        "Remove repository metadata and secret .env files before importing this folder.",
      );
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    const entry = decodeFile({ path, base64: btoa(binary), sha256: await sha256(bytes) });
    entries.push(entry);
    if (path === "SKILL.md") instructions = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  }
  if (!instructions.trim() || instructions.length > 65536)
    throw new Error("The folder must contain a non-empty root SKILL.md of at most 64 KiB.");
  if (new Set(entries.map((file) => file.path.toLowerCase())).size !== entries.length)
    throw new Error("The folder contains colliding file names.");
  return {
    id,
    name: root,
    source: root,
    instructions,
    sha256: entries.find((file) => file.path === "SKILL.md")!.sha256,
    files: entries.sort((a, b) => a.path.localeCompare(b.path)),
  };
}

export function skillFileChanges(
  previous: SkillInventory["copies"][number] | undefined,
  next: SkillInventory["copies"][number],
) {
  const old = new Map(
    (previous?.files ?? (previous ? [{ path: "SKILL.md", sha256: previous.sha256 }] : [])).map(
      (file) => [file.path, file.sha256],
    ),
  );
  const current = new Map(
    (next.files ?? [{ path: "SKILL.md", sha256: next.sha256 }]).map((file) => [
      file.path,
      file.sha256,
    ]),
  );
  return [...new Set([...old.keys(), ...current.keys()])]
    .sort()
    .flatMap((path) =>
      old.get(path) === current.get(path)
        ? []
        : [{ path, change: !current.has(path) ? "Removed" : old.has(path) ? "Changed" : "Added" }],
    );
}
