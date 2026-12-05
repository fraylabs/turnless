import { createTurnlessHumanEnvironmentAtoms } from "@t3tools/client-runtime/state/turnless-human";

import { connectionAtomRuntime } from "../connection/runtime";

export const turnlessHumanEnvironment = createTurnlessHumanEnvironmentAtoms(connectionAtomRuntime);
