import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { reactHookHarness as hooks } from "../../test/reactHookHarness";
import { visitElements } from "../../test/reactElementTree";
import { SkillsInventoryEditor } from "./SkillsPanel";

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: hooks.useState,
}));
vi.mock("react/compiler-runtime", () => ({ c: hooks.useMemoCache }));
vi.mock("../../state/server", () => ({ serverEnvironment: {} }));
vi.mock("../../state/entities", () => ({ useThreadShells: vi.fn(() => []) }));
vi.mock("../../state/environments", () => ({ useEnvironments: vi.fn() }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: vi.fn() }));
vi.mock("../../hooks/useSettings", () => ({ useEnvironmentSettings: vi.fn() }));
vi.mock("./settingsLayout", () => ({ SettingsSection: "section" }));

const initial = {
  copies: [
    {
      id: "review",
      name: "Review",
      source: "SKILL.md",
      instructions: "Read changes.\n",
      sha256: "a".repeat(64),
    },
  ],
  roles: [{ id: "r", name: "Reviewer", skillIds: ["review"] }],
};
const save = vi.fn().mockResolvedValue(true);
function render() {
  hooks.beginRender();
  return SkillsInventoryEditor({
    label: "Test",
    initial,
    providers: [],
    supported: true,
    save,
    threads: [{ id: "agent", title: "Test agent" }],
  });
}
function button(label: string) {
  const found = visitElements(
    render(),
    (element) => element.props.children === label && typeof element.props.onClick === "function",
  );
  if (!found) throw new Error(`Missing button ${label}`);
  return found.props.onClick as () => Promise<void> | void;
}
async function importFile(file: File) {
  const input = visitElements(render(), (element) => element.props.type === "file");
  if (!input) throw new Error("Missing import input");
  await (
    input.props.onChange as (event: { target: { files: File[]; value: string } }) => Promise<void>
  )({ target: { files: [file], value: "" } });
}

describe("Skills inventory editing", () => {
  beforeEach(() => {
    hooks.reset();
    save.mockReset().mockResolvedValue(true);
  });
  it("#90-G1 shows From Codex and Claude, the Library with both imports, and Roles with who has each", () => {
    const text = (tree: unknown): string => JSON.stringify(tree);
    const rendered = text(render());
    for (const heading of ["From Codex and Claude", "Library", "Roles"])
      expect(rendered).toContain(`"children":"${heading}"`);
    expect(rendered).toContain("Import instruction file");
    expect(rendered).toContain("Import skill folder");
    // Agent roles moved to the character's page and the chat's menu.
    expect(rendered).not.toContain("Agent roles");
    expect(rendered).not.toContain("Skill role for");
    expect(rendered).not.toContain("Harness skills");
    expect(rendered).toContain("Nobody has this role yet.");
  });
  it("#90-G2 names the conversations that have a role under that role", () => {
    hooks.reset();
    hooks.beginRender();
    const rendered = JSON.stringify(
      SkillsInventoryEditor({
        label: "Test",
        initial: { ...initial, threads: { agent: "r" } },
        providers: [],
        supported: true,
        save,
        threads: [
          { id: "agent", title: "Test agent" },
          { id: "idle", title: "Idle agent" },
        ],
      }),
    );
    expect(rendered).toContain("Has this role: Test agent");
    expect(rendered).not.toContain("Idle agent");
  });
  it("previews an imported copy, then replaces only on explicit confirmation and save", async () => {
    await importFile(new File(["New review instructions.\n"], "SKILL.md"));
    expect(save).not.toHaveBeenCalled();
    const select = visitElements(
      render(),
      (element) => element.props["aria-label"] === "Import destination",
    );
    if (!select) throw new Error("Missing import destination");
    (select.props.onChange as (event: { target: { value: string } }) => void)({
      target: { value: "review" },
    });
    await button("Use replacement")();
    expect(save).not.toHaveBeenCalled();
    await button("Save inventory")();
    const saved = save.mock.calls[0]?.[0];
    expect(saved.copies).toHaveLength(1);
    expect(saved.copies[0]).toMatchObject({
      id: "review",
      instructions: "New review instructions.\n",
    });
    expect(saved.copies[0].sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(saved.copies[0].sha256).not.toBe(initial.copies[0]?.sha256);
    expect(saved.roles).toEqual(initial.roles);
  });
  it("rejects an oversized file before importing or saving", async () => {
    await importFile(new File(["x".repeat(65537)], "SKILL.md"));
    expect(visitElements(render(), (element) => element.props.role === "alert")).not.toBeNull();
    expect(visitElements(render(), (element) => element.props.children === "Add copy")).toBeNull();
    expect(save).not.toHaveBeenCalled();
  });
  it("saves removal and cleans up role references together", async () => {
    await button("Remove from library and roles")();
    await button("Save inventory")();
    expect(save).toHaveBeenCalledWith({
      copies: [],
      roles: [{ id: "r", name: "Reviewer", skillIds: [] }],
    });
    expect(initial.copies).toHaveLength(1);
  });
  it("discard restores the saved library without writing", async () => {
    await button("Remove from library and roles")();
    await button("Discard changes")();
    expect(
      visitElements(
        render(),
        (element) => element.props.children === "Remove from library and roles",
      ),
    ).not.toBeNull();
    expect(save).not.toHaveBeenCalled();
  });
  it("keeps the draft and reports a failed command rather than claiming success", async () => {
    save.mockResolvedValueOnce(false);
    await button("Remove from library and roles")();
    await button("Save inventory")();
    expect(visitElements(render(), (element) => element.props.role === "alert")).not.toBeNull();
    expect(
      visitElements(
        render(),
        (element) => element.props.children === "Saved. Harness settings unchanged.",
      ),
    ).toBeNull();
    await button("Save inventory")();
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]?.[0].copies).toEqual([]);
  });
});
