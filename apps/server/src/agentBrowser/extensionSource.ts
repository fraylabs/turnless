// @effect-diagnostics nodeBuiltinImport:off - synchronous source asset import, replaced with literals by the production pack.
import * as NodeFS from "node:fs";

const read = (name: string) =>
  NodeFS.readFileSync(new URL(`./extension/${name}`, import.meta.url), "utf8");

// Native dev loads the source files; the production pack inlines the same bytes.
export const AGENT_BROWSER_EXTENSION_FILES: Readonly<Record<string, string>> = {
  "manifest.json": read("manifest.json"),
  "bg.js": read("bg.js"),
  "page.js": read("page.js"),
  "rules.js": read("rules.js"),
  "upload.js": read("upload.js"),
};
