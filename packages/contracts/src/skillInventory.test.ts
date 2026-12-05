import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import {
  DEFAULT_SERVER_SETTINGS,
  ServerSettingsPatch,
  SkillInventory,
  removeSkillCopy,
} from "./settings.ts";

const copy = {
  id: "review",
  name: "Review",
  source: "SKILL.md",
  instructions: "Review the diff.",
  sha256: "a".repeat(64),
};
const inventory = {
  copies: [copy],
  roles: [{ id: "reviewer", name: "Reviewer", skillIds: [copy.id] }],
};
const decode = Schema.decodeUnknownSync(SkillInventory);
const decodePatch = Schema.decodeUnknownSync(ServerSettingsPatch);

describe("skills inventory", () => {
  it("adds an empty inventory without changing default provider configuration", () => {
    expect(DEFAULT_SERVER_SETTINGS.skillInventory).toEqual({ copies: [], roles: [] });
    expect(decodePatch({ skillInventory: inventory })).toEqual({
      skillInventory: inventory,
    });
  });
  it("round-trips exact instruction bytes and the explicit content pin", () => {
    const value = {
      ...inventory,
      copies: [{ ...copy, instructions: "---\nname: review\n---\n\nKeep spaces.  \n" }],
    };
    expect(decode(value)).toEqual(value);
  });
  it("rejects duplicate copies and dangling or duplicate role selections", () => {
    expect(() => decode({ ...inventory, copies: [copy, copy] })).toThrow();
    expect(() =>
      decode({ ...inventory, roles: [{ id: "r", name: "R", skillIds: ["missing"] }] }),
    ).toThrow();
    expect(() =>
      decode({ ...inventory, roles: [{ id: "r", name: "R", skillIds: [copy.id, copy.id] }] }),
    ).toThrow();
  });
  it("bounds instruction storage and rejects malformed content pins", () => {
    expect(() =>
      decode({ copies: [{ ...copy, instructions: "x".repeat(65537) }], roles: [] }),
    ).toThrow();
    expect(() => decode({ copies: [{ ...copy, sha256: "latest" }], roles: [] })).toThrow();
    expect(() =>
      decode({
        copies: Array.from({ length: 257 }, (_, id) => ({
          ...copy,
          id: String(id),
          instructions: "x".repeat(65536),
        })),
        roles: [],
      }),
    ).toThrow();
  });
  it("0491-A: holds hundreds of copies, every one in a role, and stops past 1000", () => {
    const many = (count: number) =>
      Array.from({ length: count }, (_, n) => ({ ...copy, id: `skill-${n}`, name: `Skill ${n}` }));
    const forty = { copies: many(40), roles: [{ id: "all", name: "All", skillIds: many(40).map((c) => c.id) }] };
    expect(decode(forty)).toEqual(forty);
    const thousand = { copies: many(1000), roles: [] };
    expect(decode(thousand).copies).toHaveLength(1000);
    expect(() => decode({ copies: many(1001), roles: [] })).toThrow();
  });
  it("removes a copy and all its role references without mutating the old snapshot", () => {
    expect(removeSkillCopy(inventory, copy.id)).toEqual({
      copies: [],
      roles: [{ id: "reviewer", name: "Reviewer", skillIds: [] }],
    });
    expect(inventory.copies).toEqual([copy]);
    expect(inventory.roles[0]?.skillIds).toEqual([copy.id]);
  });
});
