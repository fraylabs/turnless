// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { act, type ComponentProps } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, type PackAccountResponse } from "@t3tools/contracts";

import publicBrand from "../../../../../turnless/brands/public.json" with { type: "json" };
import { TurnlessRemoteAccessRow } from "../../components/settings/TurnlessRemoteAccessRow";
import { PacksPage } from "./PacksPage";

const brand = vi.hoisted(() => ({ name: "Turnless", domains: { accounts: "" } }));
vi.mock("../../../../../turnless/modules/branding/brand.json", () => ({ default: brand }));
vi.mock("../../state/environments", () => ({ usePrimaryEnvironmentId: () => "env-1" }));
vi.mock("../../state/turnlessHuman", () => ({ turnlessHumanEnvironment: { previewPack: {} } }));
vi.mock("../../state/turnlessMobile", () => ({
  turnlessMobileEnvironment: {
    remoteAccess: {},
    setRemoteAccess: {},
    unlinkPhone: {},
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async () => ({ _tag: "Failure" }),
}));
vi.mock("../../components/onboarding/CompanyPackSetup", () => ({
  CompanyPackSetup: () => <div>Pack setup</div>,
}));
vi.mock("../../components/settings/settingsLayout", () => ({
  SettingsRow: ({
    title,
    control,
  }: ComponentProps<typeof import("../../components/settings/settingsLayout").SettingsRow>) => (
    <div>
      {title}
      {control}
    </div>
  ),
}));

const starter = {
  slug: "starter",
  name: "Starter",
  summary: "Bundled starter pack.",
  free: true,
  bundled: "starter",
  status: "available",
  price: null,
  version: null,
  sha256: null,
  size: null,
  freeUrl: null,
} as const;
const catalogue: PackAccountResponse = {
  signedIn: false,
  email: null,
  owned: [],
  allUntil: null,
  catalogueError: null,
  preview: false,
  packs: [
    starter,
    { ...starter, slug: "free", name: "Example Free Pack", bundled: null },
    { ...starter, slug: "paid", name: "Example Paid Pack", bundled: null, free: false },
  ],
};

let renderer: ReactTestRenderer | undefined;
afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

async function renderAccountSurfaces(accounts: string, state: PackAccountResponse) {
  brand.domains.accounts = accounts;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", {
    desktopBridge: { packAccount: vi.fn().mockResolvedValue(state) },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    setInterval,
    clearInterval,
  });
  await act(async () => {
    renderer = create(
      <>
        <TurnlessRemoteAccessRow
          environmentId={EnvironmentId.make("env-1")}
          title="Reach from anywhere"
          onStatus={() => {}}
        />
        <PacksPage />
      </>,
    );
  });
  return JSON.stringify(renderer?.toJSON());
}

it("288 hides email-code sign-in and paid packs with no accounts host", async () => {
  const rendered = await renderAccountSurfaces("", catalogue);
  expect.soft(rendered.includes('"Send code"'), "Send code").toBe(false);
  expect.soft(rendered.includes('"Example Paid Pack"'), "Example Paid Pack").toBe(false);
  expect(rendered).toContain('"Reach from anywhere"');
  expect(rendered).toContain('"Starter"');
  expect(rendered).toContain('"Add a local pack"');
  expect(rendered).toContain('"Example Free Pack"');
});

// Google sign-in lives on the sidebar's account button; SidebarAccountButton.logic.test.ts covers
// that it hides with no accounts host.
it("288 keeps email-code sign-in and paid packs with an accounts host", async () => {
  const rendered = await renderAccountSurfaces("accounts.example.test", catalogue);
  expect(rendered).toContain('"Send code"');
  expect(rendered).toContain('"Example Paid Pack"');
});

it.each([
  { accounts: "", visible: false },
  { accounts: "accounts.example.test", visible: true },
])(
  "288 shows purchase actions only for a configured accounts host ($visible)",
  async ({ accounts, visible }) => {
    const rendered = await renderAccountSurfaces(accounts, {
      ...catalogue,
      signedIn: true,
      email: "buyer@example.test",
      owned: ["paid"],
    });
    expect(rendered.includes('"Refresh purchases"')).toBe(visible);
    expect(rendered.includes('"Sign out everywhere"')).toBe(visible);
    expect(rendered.includes('"Example Paid Pack"')).toBe(visible);
  },
);

it("288 public builds keep the product site without an accounts host", () => {
  expect(publicBrand.domains.accounts).toBe("");
  expect(publicBrand.domains.site).toBe("turnless.sh");
});
