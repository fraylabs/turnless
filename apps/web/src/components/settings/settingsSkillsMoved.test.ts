import { expect, it } from "vite-plus/test";
import { SETTINGS_SEARCH_ITEMS, SETTINGS_SECTION_LABELS } from "./settingsSearch";

it("#90-L Settings no longer lists Skills: it is its own page now", () => {
  expect(Object.keys(SETTINGS_SECTION_LABELS)).not.toContain("/settings/skills");
  expect(Object.values(SETTINGS_SECTION_LABELS)).not.toContain("Company skills");
  expect(SETTINGS_SEARCH_ITEMS.map((item) => item.to)).not.toContain("/settings/skills");
});
