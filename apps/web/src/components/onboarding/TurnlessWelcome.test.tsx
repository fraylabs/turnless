// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { act, type ComponentProps, type PropsWithChildren } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { TurnlessWelcome } from "./TurnlessWelcome";

const refresh = vi.hoisted(() => vi.fn(async () => ({ _tag: "Success" })));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => [] }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("./AccountSetup", () => ({ AccountSetup: () => null }));
vi.mock("./CompanyPackSetup", () => ({ CompanyPackSetup: () => null }));
vi.mock("../../state/environments", () => ({
  usePrimaryEnvironment: () => ({ environmentId: "fixture-environment" }),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { providersValueAtom: () => null, refreshProviders: refresh },
}));
vi.mock("../../state/turnlessHuman", () => ({ turnlessHumanEnvironment: {} }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("../../onboarding/firstRun", () => ({ useCompleteOnboarding: () => vi.fn() }));
vi.mock("../../localApi", () => ({ ensureLocalApi: vi.fn() }));
vi.mock("../../turnless/branding/ProductWordmark", () => ({ ProductWordmark: () => null }));
vi.mock("../ui/button", () => ({
  Button: (props: ComponentProps<"button">) => <button {...props} />,
}));
vi.mock("../ui/input", () => ({ Input: (props: ComponentProps<"input">) => <input {...props} /> }));
vi.mock("../ui/dialog", () => {
  const Box = ({ children }: PropsWithChildren) => <div>{children}</div>;
  return { Dialog: Box, DialogHeader: Box, DialogPopup: Box, DialogTitle: Box };
});
vi.mock("../../turnless/human/CompanyScope", () => ({ saveCompanySelection: vi.fn() }));
vi.mock("../../turnless/human/DeliveryHealth", () => ({ DeliveryHealth: () => null }));

let renderer: ReactTestRenderer | undefined;
afterEach(async () => {
  await act(() => renderer?.unmount());
  vi.unstubAllGlobals();
});

it("#240 R1-4 shows the composer access labels during first setup", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
  await act(async () => {
    renderer = create(<TurnlessWelcome />);
  });
  expect(
    renderer!.root
      .findByProps({ "aria-label": "Character access" })
      .findAllByType("option")
      .map((node) => node.children.join("")),
  ).toEqual(["Supervised", "Auto-accept edits", "Auto", "Full access"]);
});

it("sets up the company on one screen: no mode choice, no steps", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: vi.fn() });
  await act(async () => {
    renderer = create(<TurnlessWelcome />);
  });
  const root = renderer!.root;
  const labels = root.findAllByType("button").map(({ props }) => props.children);
  expect(labels).not.toContain("Start blank");
  expect(labels).not.toContain("Continue");
  for (const section of ["Your accounts", "Your company", "Your first character"])
    expect(root.findAllByProps({ "aria-label": section }).length).toBeGreaterThan(0);
  const create_ = () =>
    root.findAllByType("button").find(({ props }) => props.children === "Create company")!;
  expect(create_().props.disabled).toBe(true);
  await act(() =>
    root
      .findAllByType("input")
      .find(({ props }) => props.placeholder === "e.g. Acme")!
      .props.onChange({ target: { value: "Sample Company" } }),
  );
  expect(create_().props.disabled).toBe(false);
});
