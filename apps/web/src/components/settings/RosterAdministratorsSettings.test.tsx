import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { reactHookHarness as hooks } from "../../test/reactHookHarness";
import { visitElements } from "../../test/reactElementTree";
import { RosterAdministratorsSettings } from "./RosterAdministratorsSettings";
const fixture = vi.hoisted(() => ({ admins: ["other-project-admin"], update: vi.fn() }));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: hooks.useState,
  useRef: hooks.useRef,
}));
vi.mock("react/compiler-runtime", () => ({ c: hooks.useMemoCache }));
vi.mock("../../hooks/useSettings", () => ({
  useEnvironmentSettings: () => ({ rosterAdministrators: fixture.admins }),
}));
vi.mock("../../state/server", () => ({ serverEnvironment: { updateSettings: {} } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => fixture.update }));
vi.mock("../../state/entities", () => ({
  useThreadShells: () => [
    { id: "agent", title: "Builder", projectId: "p", environmentId: "e", archivedAt: null },
    { id: "foreign", title: "Foreign", projectId: "q", environmentId: "e", archivedAt: null },
    { id: "archived", title: "Archived", projectId: "p", environmentId: "e", archivedAt: "date" },
  ],
}));
vi.mock("./settingsLayout", () => ({ SettingsSection: "section", SettingsRow: "row" }));
vi.mock("../ui/switch", () => ({ Switch: "switch" }));
function render() {
  hooks.beginRender();
  return RosterAdministratorsSettings({
    environmentId: EnvironmentId.make("e"),
    projectId: ProjectId.make("p"),
  });
}
function toggle() {
  const control = visitElements(render(), (x) => x.props.title === "Builder")!.props.control as {
    props: { onCheckedChange: (value: boolean) => Promise<void> };
  };
  return control.props.onCheckedChange;
}
describe("Company administrators", () => {
  beforeEach(() => {
    hooks.reset();
    fixture.admins = ["other-project-admin"];
    fixture.update.mockReset().mockResolvedValue({ _tag: "Success" });
  });
  it("offers current project agents and grants only after an explicit choice", async () => {
    expect(
      visitElements(render(), (x) => x.props.title === "Foreign" || x.props.title === "Archived"),
    ).toBeNull();
    expect(fixture.update).not.toHaveBeenCalled();
    await toggle()(true);
    expect(fixture.update).toHaveBeenCalledWith({
      environmentId: "e",
      input: { patch: { rosterAdministrators: ["other-project-admin", "agent"] } },
    });
  });
  it("revokes only the chosen administrator and preserves other projects", async () => {
    fixture.admins.push("agent");
    await toggle()(false);
    expect(fixture.update).toHaveBeenCalledWith({
      environmentId: "e",
      input: { patch: { rosterAdministrators: ["other-project-admin"] } },
    });
  });
  it("shows an unconfirmed save without claiming success", async () => {
    fixture.update.mockResolvedValue({ _tag: "Failure" });
    await toggle()(true);
    expect(visitElements(render(), (x) => x.props.role === "alert")!.props.children).toContain(
      "not confirmed",
    );
  });
});
