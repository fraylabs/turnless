import { createTurnlessMobileEnvironmentAtoms } from "@t3tools/client-runtime/state/turnless-mobile";

import { connectionAtomRuntime } from "../../connection/runtime";

/** The Mac's Turnless Mobile RPCs (push registration) over the paired connection. */
export const turnlessMobileEnvironment =
  createTurnlessMobileEnvironmentAtoms(connectionAtomRuntime);
