// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import test from "node:test";
import assert from "node:assert/strict";
import { cleanInstallProviderLabels } from "../clean-install-provider-labels.mjs";
test("capture selectors use agent names while installers name the actual CLI", () => {
  assert.deepEqual(cleanInstallProviderLabels("Claude"), {
    agent: "Claude",
    cli: "Claude Code",
    install: "Install Claude Code",
  });
  assert.deepEqual(cleanInstallProviderLabels("Codex"), {
    agent: "Codex",
    cli: "Codex",
    install: "Install Codex",
  });
  assert.throws(() => cleanInstallProviderLabels("Unknown"));
});
