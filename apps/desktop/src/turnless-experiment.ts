// @effect-diagnostics nodeBuiltinImport:off - Opt-in Electron boundary for the private Turnless runtime.
import { app } from "electron";
import * as NodePath from "node:path";
import * as NodeFS from "node:fs";

import { installCoordinationAlerts } from "./turnless/alerts/main.ts";

const root = process.env.TURNLESS_EXPERIMENT_ROOT;
if (root) {
  if (!NodePath.isAbsolute(root) || !NodeFS.existsSync(NodePath.join(root, ".turnless-experiment")))
    throw new Error("Explicit Turnless root required");
  const chromium = NodePath.join(root, "chromium");
  NodeFS.mkdirSync(chromium, { recursive: true, mode: 0o700 });
  if (NodeFS.lstatSync(chromium).isSymbolicLink()) throw new Error("Redirected Chromium directory");
  const canonicalRoot = NodeFS.realpathSync(root);
  app.setPath("userData", chromium);
  app.setPath("sessionData", chromium);
  installCoordinationAlerts(canonicalRoot);
}
