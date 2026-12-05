import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { reactHookHarness as hooks } from "../../test/reactHookHarness";
import { visitElements } from "../../test/reactElementTree";
import { CodexSubscriptionEditor, SubscriptionPoolingEditor } from "./CodexSubscriptionSettings";
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: hooks.useState,
}));
vi.mock("react/compiler-runtime", () => ({ c: hooks.useMemoCache }));
vi.mock("../../hooks/useSettings", () => ({ useEnvironmentSettings: vi.fn() }));
vi.mock("../../state/environments", () => ({ useEnvironments: vi.fn() }));
vi.mock("../../state/server", () => ({ serverEnvironment: {} }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: vi.fn() }));
vi.mock("./settingsLayout", () => ({ SettingsSection: "section" }));
const save = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
let supported = true;
function render() {
  hooks.beginRender();
  return CodexSubscriptionEditor({
    initial: { thresholdPercent: 95, allowCredits: false },
    save,
    supported,
  });
}
function field(label: string) {
  const found = visitElements(
    render(),
    (entry) => entry.props["aria-label"] === label || entry.props.children === label,
  );
  if (!found) throw new Error(`Missing ${label}`);
  return found;
}
const credits = "Allow Codex credits when all subscription quota is exhausted";
async function submit() {
  await (field("Save Codex usage policy").props.onClick as () => Promise<void>)();
}
beforeEach(() => {
  hooks.reset();
  save.mockReset().mockResolvedValue(undefined);
  supported = true;
});
describe("Codex subscription settings", () => {
  it("keeps credits off until an explicit saved opt-in", async () => {
    expect(field(credits).props.checked).toBe(false);
    expect(field("Codex usage threshold").props.value).toBe("95");
    (field(credits).props.onCheckedChange as (v: boolean) => void)(true);
    expect(save).not.toHaveBeenCalled();
    await submit();
    expect(save).toHaveBeenCalledWith({ thresholdPercent: 95, allowCredits: true });
  });
  it("rejects invalid thresholds without saving", async () => {
    (field("Codex usage threshold").props.onChange as (v: unknown) => void)({
      target: { value: "101" },
    });
    expect(field("Save Codex usage policy").props.disabled).toBe(true);
    await submit();
    expect(save).not.toHaveBeenCalled();
  });
  it("reports a failed save without claiming policy is active", async () => {
    save.mockRejectedValueOnce(new Error("Connection lost"));
    await submit();
    expect(visitElements(render(), (entry) => entry.props.role === "alert")?.props.children).toBe(
      "Connection lost",
    );
    expect(visitElements(render(), (entry) => entry.props.role === "status")).toBeNull();
  });
  it("does not offer opt-in on an older server", async () => {
    supported = false;
    expect(field(credits).props.disabled).toBe(true);
    await submit();
    expect(save).not.toHaveBeenCalled();
  });
});

describe("subscription pooling opt-in", () => {
  function pooling(supported = true) {
    hooks.beginRender();
    return SubscriptionPoolingEditor({ initial: false, supported, save });
  }
  function checkbox(supported = true) {
    return visitElements(
      pooling(supported),
      (e) => e.props["aria-label"] === "Pool subscription accounts",
    )!;
  }
  it("stays off until an explicit persisted opt-in", async () => {
    expect(checkbox().props.checked).toBe(false);
    await (checkbox().props.onCheckedChange as (v: boolean) => Promise<void>)(true);
    expect(save).toHaveBeenCalledWith(true);
    expect(checkbox().props.checked).toBe(true);
  });
  it("retains the old setting when persistence fails", async () => {
    save.mockRejectedValueOnce(new Error("Connection lost"));
    await (checkbox().props.onCheckedChange as (v: boolean) => Promise<void>)(true);
    expect(checkbox().props.checked).toBe(false);
    expect(visitElements(pooling(), (e) => e.props.role === "alert")?.props.children).toBe(
      "Connection lost",
    );
  });
  it("cannot opt in on older environments", async () => {
    expect(checkbox(false).props.disabled).toBe(true);
    await (checkbox(false).props.onCheckedChange as (v: boolean) => Promise<void>)(true);
    expect(save).not.toHaveBeenCalled();
  });
});
