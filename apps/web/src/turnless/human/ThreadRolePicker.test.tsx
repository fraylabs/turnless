import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { ThreadRolePicker } from "./ThreadRolePicker";
import { withThreadRole } from "./skillRoles";

const inventory = {
  copies: [],
  roles: [
    { id: "growth", name: "Growth", skillIds: [] },
    { id: "video", name: "Video", skillIds: [] },
  ],
  threads: { other: "video" },
};
const update = vi.fn();
vi.mock("../../hooks/useSettings", () => ({
  useEnvironmentSettings: () => ({ skillInventory: inventory }),
}));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({
    environments: [
      {
        environmentId: "env-1",
        serverConfig: { environment: { capabilities: { skillRoleDelivery: 1 } } },
      },
    ],
  }),
}));
vi.mock("../../state/server", () => ({ serverEnvironment: { updateSettings: {} } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => update }));

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  update.mockReset().mockResolvedValue({ _tag: "Success" });
});
afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

// A character's page and a plain chat's menu mount the same picker.
for (const [place, threadId, title] of [
  ["a character's page", "video-character", "Video"],
  ["a plain chat's menu", "planning-chat", "Planning chat"],
] as const) {
  it(`#90-F1 a role set from ${place} saves the whole inventory the way Settings did`, async () => {
    await act(async () => {
      renderer = create(
        <ThreadRolePicker environmentId={"env-1" as never} threadId={threadId} title={title} />,
      );
    });
    const select = renderer!.root.findByProps({ "aria-label": `Skill role for ${title}` });
    expect(select.props.value).toBe("");
    await act(async () => {
      select.props.onChange({ target: { value: "growth" } });
    });
    // The same patch the old Agent roles list sent on Save: the inventory with `threads` changed.
    expect(update).toHaveBeenCalledWith({
      environmentId: "env-1",
      input: {
        patch: {
          skillInventory: { ...inventory, threads: { other: "video", [threadId]: "growth" } },
        },
      },
    });
    expect(JSON.stringify(renderer!.toJSON())).toContain("Saved.");
  });
}

it("#90-F2 clearing the role removes the conversation from the inventory; a failed save is said", async () => {
  expect(withThreadRole(inventory, "other", "")).toEqual({ ...inventory, threads: {} });
  expect(inventory.threads).toEqual({ other: "video" });
  update.mockResolvedValue({ _tag: "Failure" });
  await act(async () => {
    renderer = create(
      <ThreadRolePicker environmentId={"env-1" as never} threadId="other" title="Video" />,
    );
  });
  const select = renderer!.root.findByProps({ "aria-label": "Skill role for Video" });
  expect(select.props.value).toBe("video");
  await act(async () => {
    select.props.onChange({ target: { value: "" } });
  });
  expect(update).toHaveBeenCalledOnce();
  expect(JSON.stringify(renderer!.toJSON())).toContain("Could not save the role");
});
