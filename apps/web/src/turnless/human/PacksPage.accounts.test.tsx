// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { act, type ComponentProps } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, type PackAccountResponse } from "@t3tools/contracts";

import publicBrand from "../../../../../turnless/brands/public.json" with { type: "json" };
import { TurnlessRemoteAccessRow } from "../../components/settings/TurnlessRemoteAccessRow";
import { PacksPage } from "./PacksPage";

const brand = vi.hoisted(() => ({
  name: "Turnless",
  domains: { accounts: "" },
}));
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
  version: null,
  sha256: null,
  size: null,
  freeUrl: null,
} as const;
const catalogue: PackAccountResponse = {
  catalogueError: null,
  packs: [starter, { ...starter, slug: "free", name: "Example Free Pack", bundled: null }],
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

// Turnless offers free packs only; selling packs is the stores' job.
it.each(["", "accounts.example.test"])(
  "the packs page offers free packs and no sign-in, purchase or price (accounts host %j)",
  async (accounts) => {
    const rendered = await renderAccountSurfaces(accounts, catalogue);
    for (const gone of ["Send code", "Buy", "Refresh purchases", "Sign out everywhere", "Owned"])
      expect.soft(rendered.includes(`"${gone}"`), gone).toBe(false);
    expect(rendered).toContain('"Reach from anywhere"');
    expect(rendered).toContain('"Starter"');
    expect(rendered).toContain('"Example Free Pack"');
    expect(rendered).toContain('"Add a local pack"');
    expect(rendered).toContain('"Install"');
  },
);

it("public builds sign in to Turnless accounts and reach phones through the relay", () => {
  expect(publicBrand.domains.accounts).toBe("accounts.turnless.sh");
  expect(publicBrand.domains.relay).toBe("relay.turnless.sh");
  expect(publicBrand.domains.site).toBe("turnless.sh");
});
