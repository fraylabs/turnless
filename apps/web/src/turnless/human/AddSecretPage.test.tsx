import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { AddSecretButton, AddSecretForm } from "./AddSecretPage";

const add = vi.fn();
vi.mock("../../state/environments", () => ({ usePrimaryEnvironmentId: () => "env-1" }));
vi.mock("../../state/turnlessMobile", () => ({ turnlessMobileEnvironment: { addSecret: {} } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => add }));
vi.mock("../../components/ui/input", () => ({ Input: (props: object) => <input {...props} /> }));
vi.mock("../../components/ui/button", () => ({
  Button: ({ children, ...props }: { children?: unknown }) => (
    <button {...props}>{children as never}</button>
  ),
}));
vi.mock("../../components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: unknown }) =>
    open ? <div role="dialog">{children as never}</div> : null,
  DialogHeader: ({ children }: { children: unknown }) => <header>{children as never}</header>,
  DialogPopup: ({ children }: { children: unknown }) => <div>{children as never}</div>,
  DialogTitle: ({ children }: { children: unknown }) => <h2>{children as never}</h2>,
}));

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  add.mockReset();
});
afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  vi.unstubAllGlobals();
});

it("#90-H1 the Inbox has a small Add secret button; the form is closed until it is pressed", () => {
  expect(renderToStaticMarkup(<AddSecretButton vaultAvailable />)).toContain("Add secret");
  expect(renderToStaticMarkup(<AddSecretButton vaultAvailable />)).not.toContain('role="dialog"');
  // /secret opens the Inbox with the form already open.
  expect(renderToStaticMarkup(<AddSecretButton initiallyOpen vaultAvailable />)).toContain('role="dialog"');
});

it("#90-H2 a pasted secret goes to the vault the way the Add secret page sent it, and the form clears", async () => {
  add.mockResolvedValue({ _tag: "Success", value: { path: "/new/abc" } });
  await act(async () => {
    renderer = create(<AddSecretForm />);
  });
  const value = renderer!.root.findByProps({ "aria-label": "Secret value" });
  const note = renderer!.root.findByProps({ "aria-label": "Note" });
  await act(async () => {
    value.props.onChange({
      currentTarget: { value: "made-up-value" },
      target: { value: "made-up-value" },
    });
    note.props.onChange({ currentTarget: { value: "Test key" }, target: { value: "Test key" } });
  });
  await act(async () => {
    renderer!.root.findByType("form").props.onSubmit({ preventDefault() {} });
  });
  expect(add).toHaveBeenCalledWith({
    environmentId: "env-1",
    input: { value: "made-up-value", note: "Test key" },
  });
  expect(JSON.stringify(renderer!.toJSON())).toContain("Saved to /new/abc");
  expect(renderer!.root.findByProps({ "aria-label": "Secret value" }).props.value).toBe("");
});

it("#90-H3 a refused save says Not saved and keeps the value to retry", async () => {
  add.mockResolvedValue({ _tag: "Success", value: { reason: "ActAs is asleep." } });
  await act(async () => {
    renderer = create(<AddSecretForm />);
  });
  await act(async () => {
    renderer!.root.findByProps({ "aria-label": "Secret value" }).props.onChange({
      currentTarget: { value: "made-up-value" },
      target: { value: "made-up-value" },
    });
  });
  await act(async () => {
    renderer!.root.findByType("form").props.onSubmit({ preventDefault() {} });
  });
  const text = JSON.stringify(renderer!.toJSON());
  expect(text).toContain("Not saved");
  expect(text).toContain("ActAs is asleep.");
  expect(renderer!.root.findByProps({ "aria-label": "Secret value" }).props.value).toBe(
    "made-up-value",
  );
});

it("#187 a disconnected Inbox shows the account requirement and cannot send", async () => {
  const availability = { vaultAvailable: false };
  await act(async () => {
    renderer = create(<AddSecretButton initiallyOpen {...availability} />);
  });
  expect(JSON.stringify(renderer!.toJSON()).includes("needs a connected vault account")).toBe(true);
  expect(renderer!.root.findAllByType("form")).toHaveLength(0);
  expect(add).not.toHaveBeenCalled();
});
