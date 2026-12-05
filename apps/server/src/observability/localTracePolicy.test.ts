import { describe, expect, it } from "vite-plus/test";
import { makeLocalTracePolicy } from "./localTracePolicy.ts";

describe("local trace noise policy", () => {
  const policy = makeLocalTracePolicy(false);
  const fast = { durationMs: 1, failed: false, hasEvents: false };
  it.each(["sql.execute", "RepositoryIdentityResolver.resolve"])(
    "omits successful internal %s spans but retains failures",
    (name) => {
      expect(policy({ ...fast, name })).toBe(false);
      expect(policy({ ...fast, name, durationMs: 20 })).toBe(false);
      expect(policy({ ...fast, name, failed: true })).toBe(true);
      expect(policy({ ...fast, name, hasEvents: true })).toBe(false);
      expect(policy({ ...fast, name, durationMs: NaN })).toBe(true);
      expect(policy({ ...fast, name, durationMs: -1 })).toBe(true);
      expect(makeLocalTracePolicy(true)({ ...fast, name })).toBe(true);
    },
  );
  it("keeps request latency and omits successful internal span detail", () => {
    for (const name of ["sql.transaction", "handleSdkMessage", "server.startup"]) {
      expect(policy({ ...fast, name })).toBe(false);
      expect(policy({ ...fast, name, durationMs: 20 })).toBe(false);
      expect(policy({ ...fast, name, hasEvents: true })).toBe(false);
    }
    for (const name of [
      "ws.rpc.turnless.human.snapshot",
      "turnless.human.snapshot",
      "environment.board.snapshot",
      "environment.board.catalog",
      "environment.board.message",
      "http.server POST",
    ])
      expect(policy({ ...fast, name })).toBe(true);
  });
  it("keeps the small counts-only usage background phases after request cancellation", () => {
    for (const name of [
      "UsageService.scanSummary",
      "UsageService.instanceSummary",
      "UsageService.loadScanCache",
      "UsageService.collectDirs",
      "UsageService.persistScanCache",
      "UsageService.readProvider.claude",
      "UsageService.readProvider.codex",
    ])
      expect(policy({ ...fast, name })).toBe(true);
    expect(policy({ ...fast, name: "UsageService.readSummary" })).toBe(false);
  });
  it("keeps spans that are records, which last no time", () => {
    for (const name of [
      "turnless.event-loop-delay",
      "turnless.loop-freeze",
      "turnless.slow-turn-start",
      "turnless.slow-sql",
      "provider.session.fingerprint",
      "claude.capacity.stage",
      "claude.session-directory.startup",
    ])
      expect(policy({ ...fast, name, durationMs: 0 })).toBe(true);
  });
});
