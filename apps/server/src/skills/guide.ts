// @effect-diagnostics nodeBuiltinImport:off - synchronous source asset import, replaced with a literal by the production pack.
import * as NodeFS from "node:fs";

// Native dev loads the source file; the production pack inlines the same bytes.
export default NodeFS.readFileSync(new URL("./turnless-help.md", import.meta.url), "utf8");
