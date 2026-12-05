import { describe, expect, it } from "@effect/vitest";

import { makeShutdownReasonLogger } from "./shutdownState.ts";

describe("shutdown reason logging", () => {
  it("records a signal and parent pid in one line", () => {
    const lines: Array<string> = [];
    const logger = makeShutdownReasonLogger((line) => lines.push(line), 123);

    logger.signal("SIGTERM");

    expect(lines).toEqual(['{"event":"server.shutdown","reason":"SIGTERM","parentPid":123}']);
  });

  it("records an internal shutdown reason only when no signal was logged", () => {
    const lines: Array<string> = [];
    const logger = makeShutdownReasonLogger((line) => lines.push(line), 123);

    logger.internal("server-scope-close");
    logger.signal("SIGHUP");
    logger.internal("server-scope-close");

    expect(lines).toEqual([
      '{"event":"server.shutdown","reason":"server-scope-close","parentPid":123}',
      '{"event":"server.shutdown","reason":"SIGHUP","parentPid":123}',
    ]);
  });
});
