import { describe, expect, it } from "vite-plus/test";
import { importSkillFolder, skillFileChanges } from "./skillFolderImport";

function entry(path: string, text: string | Uint8Array<ArrayBuffer>) {
  const file = new File([text], path.split("/").at(-1)!);
  Object.defineProperty(file, "webkitRelativePath", { value: path });
  return file;
}
describe("skill folders", () => {
  it("retains scripts, references, and binary assets with exact content pins", async () => {
    const copy = await importSkillFolder(
      [
        entry("review/SKILL.md", "Review changes."),
        entry("review/scripts/check.py", "print('check')"),
        entry("review/assets/test.bin", new Uint8Array([0, 255])),
      ],
      "review",
    );
    expect(copy.files).toHaveLength(3);
    expect(copy.files?.find((file) => file.path === "assets/test.bin")?.base64).toBe("AP8=");
    expect(copy.instructions).toBe("Review changes.");
    expect(skillFileChanges(undefined, copy).map((change) => change.change)).toEqual([
      "Added",
      "Added",
      "Added",
    ]);
    const next = {
      ...copy,
      files: copy.files!.filter((file) => !file.path.startsWith("scripts/")),
    };
    expect(skillFileChanges(copy, next)).toEqual([{ path: "scripts/check.py", change: "Removed" }]);
  });
  it("rejects missing instructions, traversal, and secret files rather than partially importing", async () => {
    await expect(importSkillFolder([entry("review/x.txt", "x")], "x")).rejects.toThrow();
    await expect(
      importSkillFolder([entry("review/SKILL.md", "x"), entry("review/../bad", "x")], "x"),
    ).rejects.toThrow();
    await expect(
      importSkillFolder([entry("review/SKILL.md", "x"), entry("review/.env", "secret")], "x"),
    ).rejects.toThrow();
  });
});
