// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { useTurnlessCompany } from "./useTurnlessCompany";

const fixture = vi.hoisted(() => ({
  read: vi.fn(),
  save: vi.fn(),
  connected: false,
  preferenceLoading: false,
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () =>
    fixture.preferenceLoading
      ? { _tag: "Initial" }
      : {
          _tag: "Success",
          value: { turnlessCompanyId: "b" },
        },
  useAtomSet: () => fixture.save,
}));
vi.mock("react-native", () => ({
  AppState: { addEventListener: () => ({ remove: () => undefined }) },
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: {},
  updateMobilePreferencesAtom: {},
}));
vi.mock("../../state/workspace", () => ({
  useWorkspaceState: () => ({
    environments: [
      { environmentId: "one", connectionState: fixture.connected ? "connected" : "connecting" },
    ],
  }),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => fixture.read }));
vi.mock("./useTurnlessHuman", () => ({ turnlessHumanEnvironment: { companies: {} } }));

const a = { id: "a", name: "Company A", projectIds: ["a-project"], teams: [] };
const b = { id: "b", name: "Company B", projectIds: ["b-project"], teams: [] };
const success = (companies: ReadonlyArray<typeof a>) => ({
  _tag: "Success",
  value: { companies },
});

let renderer: ReactTestRenderer | undefined;
let state: ReturnType<typeof useTurnlessCompany>;
function Probe({ id }: { readonly id: string }) {
  state = useTurnlessCompany(id as EnvironmentId);
  return null;
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.read.mockReset();
  fixture.connected = false;
  fixture.preferenceLoading = false;
});
afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

it("#240 review: a failed startup read retries when the session connects", async () => {
  fixture.read.mockResolvedValueOnce({ _tag: "Failure" }).mockResolvedValueOnce(success([a, b]));
  await act(async () => {
    renderer = create(<Probe id="one" />);
  });
  expect(state).toMatchObject({ loading: false, error: expect.any(String), current: null });
  fixture.connected = true;
  await act(async () => renderer!.update(<Probe id="one" />));
  expect(fixture.read).toHaveBeenCalledTimes(2);
  expect(state).toMatchObject({ loading: false, error: null, current: b });
});

it("#240 review: a directory result from an old computer never replaces the current one", async () => {
  let resolveOld!: (result: unknown) => void;
  fixture.read
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOld = resolve;
        }),
    )
    .mockResolvedValueOnce(success([b]));
  await act(async () => {
    renderer = create(<Probe id="one" />);
  });
  expect(state).toMatchObject({ loading: true, error: null, current: null });
  await act(async () => renderer!.update(<Probe id="two" />));
  expect(state).toMatchObject({ loading: false, error: null, current: b });
  await act(() => resolveOld(success([a])));
  expect(state).toMatchObject({ loading: false, error: null, current: b });
});

it("#240 review: an initial preferences read cannot reveal the first company", async () => {
  fixture.preferenceLoading = true;
  fixture.read.mockResolvedValue(success([a, b]));
  await act(async () => {
    renderer = create(<Probe id="one" />);
  });
  expect(state).toMatchObject({ loading: true, error: null, current: null });
  fixture.preferenceLoading = false;
  await act(async () => renderer!.update(<Probe id="one" />));
  expect(state).toMatchObject({ loading: false, error: null, current: b });
});

it("#240 review: a successful empty directory settles with no company and no error", async () => {
  fixture.read.mockResolvedValue(success([]));
  await act(async () => {
    renderer = create(<Probe id="one" />);
  });
  expect(state).toMatchObject({ loading: false, error: null, current: null });
});

it("#240 a previously read empty directory stays available after a failed refresh", async () => {
  fixture.read.mockResolvedValueOnce(success([])).mockResolvedValueOnce({ _tag: "Failure" });
  await act(async () => {
    renderer = create(<Probe id="one" />);
  });
  await act(async () => state.refresh());
  expect(state).toMatchObject({
    blocked: false,
    error: expect.any(String),
    current: null,
    companies: [],
  });
});
