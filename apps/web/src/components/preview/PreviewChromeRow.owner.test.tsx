// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { ReactNode } from "react";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vite-plus/test";
import { Button } from "~/components/ui/button";
import { PreviewChromeRow } from "./PreviewChromeRow";

vi.mock("~/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipTrigger: ({ render }: { render?: ReactNode }) => render ?? null,
  TooltipPopup: () => null,
}));

it("280 offers Open in Turnless browser and calls it only on a press", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const open = vi.fn();
  let renderer: ReactTestRenderer | undefined;
  try {
    await act(() => {
      renderer = create(
        <PreviewChromeRow
          url="https://fixture.test/"
          loading={false}
          canGoBack={false}
          canGoForward={false}
          refreshDisabled={false}
          onBack={() => {}}
          onForward={() => {}}
          onRefresh={() => {}}
          onSubmit={() => {}}
          onOpenInTurnlessBrowser={open}
        />,
      );
    });
    const button = renderer!.root
      .findAllByType(Button)
      .find((node) => node.props.children === "Open in Turnless browser");
    expect(button).toBeDefined();
    expect(open).not.toHaveBeenCalled();
    await act(() => button!.props.onClick());
    expect(open).toHaveBeenCalledOnce();
  } finally {
    if (renderer) await act(() => renderer?.unmount());
    vi.unstubAllGlobals();
  }
});
