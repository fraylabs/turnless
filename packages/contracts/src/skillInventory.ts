import * as Schema from "effect/Schema";

const Label = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160));

/** How much the skill library holds: several hundred skills, each a whole folder. */
export const SKILL_LIBRARY_LIMITS = {
  copies: 1000,
  roles: 200,
  skillsPerRole: 1000,
  filesPerCopy: 2000,
  /** Characters of SKILL.md text across all copies. */
  instructionChars: 16 * 1024 * 1024,
  /** Base64 characters of folder data across all copies. */
  folderBase64Chars: 64 * 1024 * 1024,
} as const;
export const SkillFile = Schema.Struct({
  path: Schema.String.check(
    Schema.isMaxLength(240),
    Schema.isPattern(
      /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[a-zA-Z0-9_@+., ()-]+(?:\/[a-zA-Z0-9_@+., ()-]+)*$/,
    ),
  ),
  base64: Schema.String.check(
    Schema.isMaxLength(1398104),
    Schema.isPattern(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
  ),
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});
export type SkillFile = typeof SkillFile.Type;
const SkillCopy = Schema.Struct({
  id: Label,
  name: Label,
  source: Schema.String.check(Schema.isMaxLength(1024)),
  // Pinned instructions and optional complete folder bytes; importing never executes them.
  instructions: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(65536)),
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  files: Schema.optionalKey(
    Schema.Array(SkillFile).check(Schema.isMaxLength(SKILL_LIBRARY_LIMITS.filesPerCopy)),
  ),
  /** Set when the copy is a versioned skill's current version (skills.import {copy}). */
  version: Schema.optionalKey(
    Schema.Struct({
      skill: Label,
      number: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      commit: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40,64}$/)),
    }),
  ),
});

export const SkillInventory = Schema.Struct({
  threads: Schema.optionalKey(Schema.Record(Schema.String, Label)),
  copies: Schema.Array(SkillCopy).check(Schema.isMaxLength(SKILL_LIBRARY_LIMITS.copies)),
  roles: Schema.Array(
    Schema.Struct({
      id: Label,
      name: Label,
      skillIds: Schema.Array(Label).check(Schema.isMaxLength(SKILL_LIBRARY_LIMITS.skillsPerRole)),
    }),
  ).check(Schema.isMaxLength(SKILL_LIBRARY_LIMITS.roles)),
}).check(
  Schema.makeFilter(
    (value) => {
      const ids = new Set(value.copies.map((skill) => skill.id));
      return (
        ids.size === value.copies.length &&
        value.copies.reduce((size, copy) => size + copy.instructions.length, 0) <=
          SKILL_LIBRARY_LIMITS.instructionChars &&
        value.copies.reduce(
          (size, copy) =>
            size + (copy.files ?? []).reduce((sum, file) => sum + file.base64.length, 0),
          0,
        ) <= SKILL_LIBRARY_LIMITS.folderBase64Chars &&
        value.copies.every(
          (copy) =>
            !copy.files ||
            (copy.files.some((file) => file.path === "SKILL.md") &&
              new Set(copy.files.map((file) => file.path.toLowerCase())).size ===
                copy.files.length &&
              copy.files.every(
                (file) =>
                  !copy.files!.some((other) =>
                    other.path.toLowerCase().startsWith(`${file.path.toLowerCase()}/`),
                  ),
              )),
        ) &&
        new Set(value.roles.map((role) => role.id)).size === value.roles.length &&
        Object.values(value.threads ?? {}).every((id) =>
          value.roles.some((role) => role.id === id),
        ) &&
        value.roles.every(
          (role) =>
            new Set(role.skillIds).size === role.skillIds.length &&
            role.skillIds.every((id) => ids.has(id)),
        )
      );
    },
    {
      message:
        "Use unique IDs and safe non-colliding file paths, valid role references, at most 16 MiB of instruction text and 64 MiB of folder data.",
    },
  ),
);
export type SkillInventory = typeof SkillInventory.Type;
export const DEFAULT_SKILL_INVENTORY: SkillInventory = { copies: [], roles: [] };

export function removeSkillCopy(inventory: SkillInventory, id: string): SkillInventory {
  return {
    ...inventory,
    copies: inventory.copies.filter((skill) => skill.id !== id),
    roles: inventory.roles.map((role) => ({
      ...role,
      skillIds: role.skillIds.filter((skill) => skill !== id),
    })),
  };
}
