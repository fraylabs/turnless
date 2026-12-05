// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { expect, it } from "vite-plus/test";
import { resolveDefaultDesktopUpdateChannel } from "./updateChannels.ts";
it("selects the beta track for beta builds and stable for regular builds", () => {
  expect(resolveDefaultDesktopUpdateChannel("0.1.0-beta.1")).toBe("nightly");
  expect(resolveDefaultDesktopUpdateChannel("0.1.0")).toBe("latest");
  expect(resolveDefaultDesktopUpdateChannel("0.1.0-nightly.20261008.1")).toBe("nightly");
});
