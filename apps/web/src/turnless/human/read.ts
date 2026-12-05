import { validateHumanSnapshot } from "./model";
import type { HumanPorts, HumanReadState, HumanSnapshot } from "./ports";

/** All consumers (Team, Inbox, sidebar, native badge bridge) use this validated boundary. */
export async function readHumanState(
  ports: HumanPorts,
  signal: AbortSignal,
  previous?: HumanSnapshot,
): Promise<HumanReadState> {
  try {
    const snapshot = validateHumanSnapshot(await ports.read(signal));
    return { status: "ready", snapshot };
  } catch {
    // Do not show raw transport/protocol errors in the human screens.
    return {
      status: "unavailable",
      reason: "Couldn’t load Team and Inbox. Try Refresh to reconnect.",
      ...(previous ? { previous } : {}),
    };
  }
}
