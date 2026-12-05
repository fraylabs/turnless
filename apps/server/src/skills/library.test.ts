import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";
import { querySkillLibrary, skillFollowUps, skillModel, turnlessGuide } from "./library.ts";

const sha = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
const file = (path: string, text: string) => ({
  path,
  base64: Buffer.from(text).toString("base64"),
  sha256: sha(text),
});
const copy = {
  id: "engineering",
  name: "Engineering",
  source: "local",
  instructions: "Check changes.",
  sha256: sha("Check changes."),
  files: [file("SKILL.md", "Check changes."), file("references/test.md", "Test it.")],
};
const inventory = {
  copies: [copy],
  roles: [{ id: "engineer", name: "Engineer", skillIds: [copy.id] }],
  threads: { engineer: "engineer" },
};
const run = (
  request: Parameters<typeof querySkillLibrary>[2],
  value: Parameters<typeof querySkillLibrary>[0] = inventory,
  thread = "engineer",
) => querySkillLibrary(value, thread, request);

describe("skill library", () => {
  it.effect("lists metadata and current role selection without instruction bodies", () =>
    Effect.gen(function* () {
      const result = yield* run({ command: "skills.list" });
      expect(result).toMatchObject({
        role: "Engineer",
        skills: [{ id: copy.id, selected: true }],
      });
      if ("skills" in result)
        for (const skill of result.skills) expect(skill).not.toHaveProperty("instructions");
      expect(
        yield* run({ command: "skills.list", search: "engineering" }, inventory, "unassigned"),
      ).toMatchObject({ role: null, skills: [{ selected: false }] });
    }),
  );
  it.effect("reads bundled and supporting text without changing roles", () =>
    Effect.gen(function* () {
      const before = structuredClone(inventory);
      expect(yield* run({ command: "skills.read", id: "turnless:guide" })).toMatchObject({
        content: turnlessGuide.instructions,
        sha256: turnlessGuide.sha256,
        roleChanged: false,
      });
      expect(turnlessGuide.instructions).not.toContain("remote.run");
      expect(
        yield* run({
          command: "skills.read",
          id: copy.id,
          path: "references/test.md",
          expectedSha256: copy.sha256,
        }),
      ).toMatchObject({ content: "Test it." });
      expect(inventory).toEqual(before);
    }),
  );
  it.effect("refuses stale pins, unknown ids and arbitrary paths", () =>
    Effect.gen(function* () {
      for (const request of [
        { command: "skills.read" as const, id: copy.id, expectedSha256: "0".repeat(64) },
        { command: "skills.read" as const, id: "missing" },
        { command: "skills.read" as const, id: copy.id, path: "../../secret" },
      ])
        expect((yield* run(request).pipe(Effect.exit))._tag).toBe("Failure");
    }),
  );
  it.effect("rejects mismatched root and supporting files", () =>
    Effect.gen(function* () {
      for (const files of [
        [file("SKILL.md", "Wrong root")],
        [copy.files[0]!, { ...copy.files[1]!, base64: Buffer.from("changed").toString("base64") }],
      ])
        expect(
          (yield* run(
            { command: "skills.read", id: copy.id, path: "references/test.md" },
            { ...inventory, copies: [{ ...copy, files }] },
          ).pipe(Effect.exit))._tag,
        ).toBe("Failure");
    }),
  );
  it.effect("paginates discovery", () =>
    Effect.gen(function* () {
      const value = {
        copies: Array.from({ length: 25 }, (_, n) => ({ ...copy, id: String(n) })),
        roles: [],
        threads: {},
      };
      expect(yield* run({ command: "skills.list" }, value)).toMatchObject({ nextOffset: 20 });
      const last = yield* run({ command: "skills.list", offset: 20 }, value);
      expect(last).toMatchObject({ nextOffset: null });
      expect("skills" in last && last.skills).toHaveLength(5);
    }),
  );

  it("reads the agent.run model from the SKILL.md header and refuses a malformed one", () => {
    expect(skillModel("---\nname: Cutter\nmodel: codex/gpt-5.5\n---\nCut it.")).toEqual({
      provider: "codex",
      model: "gpt-5.5",
      options: [],
    });
    expect(
      skillModel(
        '---\nmodel: "claudeAgent/claude-opus-4-6"\nmodel-options: effort=high, fastMode=true\n---\n',
      ),
    ).toEqual({
      provider: "claudeAgent",
      model: "claude-opus-4-6",
      options: [
        { id: "effort", value: "high" },
        { id: "fastMode", value: true },
      ],
    });
    expect(skillModel("Check changes.")).toBeNull();
    expect(skillModel("---\nname: Cutter\n---\nmodel: codex/gpt-5.5")).toBeNull();
    for (const header of ["model: gpt-5.5", "model: codex/", "model: codex/gpt-5.5\nmodel-options: effort"]) {
      const refusal = skillModel(`---\n${header}\n---\n`);
      expect(typeof refusal).toBe("string");
      expect(refusal as string).not.toContain("\n");
    }
  });
  it.effect("shows the header model in skills.list and skills.read", () =>
    Effect.gen(function* () {
      const text = "---\nmodel: codex/gpt-5.5\nmodel-options: effort=high\n---\nCut it.";
      const modelled = {
        ...copy,
        instructions: text,
        sha256: sha(text),
        files: [file("SKILL.md", text)],
      };
      const value = { ...inventory, copies: [modelled] };
      expect(yield* run({ command: "skills.list" }, value)).toMatchObject({
        skills: [{ id: copy.id, model: "codex/gpt-5.5 (effort=high)" }],
      });
      expect(yield* run({ command: "skills.read", id: copy.id }, value)).toMatchObject({
        model: "codex/gpt-5.5 (effort=high)",
      });
    }),
  );
});

it("shows the model-name format once for each skill header", () => {
  expect(skillModel("---\nmodel: provider/\n---\n")).toBe(
    'The skill header\'s model must read "model: <provider>/<model id>", for example "model: codex/gpt-5.5".',
  );
  expect(skillFollowUps("---\nreview: check\nreviewModel: /model\n---\n")).toBe(
    'The skill header\'s reviewModel must read "reviewModel: <provider>/<model id>", for example "reviewModel: codex/gpt-5.5".',
  );
});
