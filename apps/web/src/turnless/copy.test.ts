// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import { expect, it } from "vite-plus/test";
import { tc, turnlessCopyEntries } from "./copy";

const t3Sources = [
  "../components/Sidebar.tsx",
  "../components/ChatView.tsx",
  "../components/settings/SettingsPanels.tsx",
  "../components/settings/settingsSearch.ts",
  "../components/threadActionMenu.logic.ts",
  "../hooks/useThreadActionMenu.ts",
]
  .map((path) => NodeFS.readFileSync(new URL(path, import.meta.url), "utf8"))
  .join("\n");

it("maps only the banned words and passes everything else through", () => {
  expect(tc("Settle")).toBe("Move to history");
  expect(tc("Woke")).toBe("Snooze ended");
  expect(tc("Monitoring")).toBe("Monitoring");
  for (const [, turnless] of turnlessCopyEntries()) expect(turnless).not.toMatch(/settle|woke/i);
});

// Banners whose text T3 builds from a template: each mapped key must come from this
// exact expression, or the map would silently stop applying.
const TEMPLATES: Record<string, string> = {
  "This thread is snoozed": 'tc(`This thread is ${isSnoozed ? "snoozed" : "settled"}`)',
  "This thread is settled": 'tc(`This thread is ${isSnoozed ? "snoozed" : "settled"}`)',
  "Send a message to wake": 'tc(`Send a message to ${isSnoozed ? "wake" : "unsettle"}`)',
  "Send a message to unsettle": 'tc(`Send a message to ${isSnoozed ? "wake" : "unsettle"}`)',
};

it("keeps every mapped string in use by T3, so a rename can't silently go stale", () => {
  for (const [upstream] of turnlessCopyEntries()) {
    const used = TEMPLATES[upstream]
      ? t3Sources.includes(TEMPLATES[upstream])
      : t3Sources.includes(JSON.stringify(upstream));
    expect(used, upstream).toBe(true);
  }
});
