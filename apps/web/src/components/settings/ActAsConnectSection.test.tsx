// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { ActAsConnectSection } from "./ActAsConnectSection";

const { read } = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("../../state/useTurnlessServiceAvailability", () => ({
  useTurnlessServiceAvailability: read,
}));
vi.mock("./settingsLayout", () => ({
  SettingsSection: ({ title, children }: { title: string; children: React.ReactNode }) => (
    <section>
      <h2>{title}</h2>
      {children}
    </section>
  ),
  SettingsRow: ({
    description,
    children,
  }: {
    description: React.ReactNode;
    children: React.ReactNode;
  }) => (
    <div>
      {description}
      {children}
    </div>
  ),
}));
vi.mock("../ui/button", () => ({ Button: "button" }));

let renderer: ReactTestRenderer | undefined;
afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  read.mockReset();
  vi.unstubAllGlobals();
});

it.each([
  { vaultAvailable: false, bridge: false, text: "needs a connected vault account", button: false },
  { vaultAvailable: false, bridge: true, text: "needs a connected vault account", button: true },
  { vaultAvailable: true, bridge: false, text: null, button: false },
  { vaultAvailable: true, bridge: true, text: "Connect ActAs", button: true },
])(
  "#187 Connections uses the server account record: $vaultAvailable, bridge: $bridge",
  async ({ vaultAvailable, bridge, text, button }) => {
    const connectActAs = vi.fn(async () => ({
      state: "disconnected",
      message: "Connection fixture",
    }));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("window", { desktopBridge: bridge ? { connectActAs } : undefined });
    read.mockReturnValue({ data: { vaultAvailable, remoteAvailable: false }, refresh: vi.fn() });
    await act(async () => {
      renderer = create(<ActAsConnectSection />);
    });

    if (text === null) expect(renderer!.toJSON()).toBeNull();
    else {
      expect(JSON.stringify(renderer!.toJSON())).toContain(text);
      expect(renderer!.root.findAllByType("button")).toHaveLength(button ? 1 : 0);
      if (button) {
        await act(async () => renderer!.root.findByType("button").props.onClick());
        expect(connectActAs).toHaveBeenCalledWith("start");
      }
    }
  },
);

it.each([
  { state: "failed", message: "Fixture approval expired.", disabled: false },
  { state: "cancelled", message: "Fixture approval cancelled.", disabled: false },
  { state: "uncertain", message: "Fixture approval needs reconciliation.", disabled: true },
])(
  "#187 retains the $state Connect outcome while the vault is absent",
  async ({ state, message, disabled }) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("window", {
      desktopBridge: { connectActAs: vi.fn(async () => ({ state, message })) },
    });
    read.mockReturnValue({
      data: { vaultAvailable: false, remoteAvailable: false },
      refresh: vi.fn(),
    });
    await act(async () => {
      renderer = create(<ActAsConnectSection />);
    });
    const contents = JSON.stringify(renderer!.toJSON());
    expect(contents).toContain("needs a connected vault account");
    expect(contents).toContain(message);
    expect(renderer!.root.findByType("button").props.disabled).toBe(disabled);
  },
);
