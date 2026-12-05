// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect, vi } from "vite-plus/test";

import { ServerConfig } from "../config.ts";
import { browserClose, browserTabs } from "./browserFeed.ts";

const manager = vi.hoisted(() => ({ feed: vi.fn(), close: vi.fn() }));
vi.mock("./service.ts", () => ({ agentBrowserFor: () => manager }));

const companyId = "fixture-company";

it.effect.each([
  ["browserTabs", () => browserTabs({ companyId, thumbnails: "none" }).pipe(Effect.asVoid)],
  [
    "browserClose",
    () =>
      browserClose({ companyId, seat: "fixture-seat", site: "fixture-site" }).pipe(Effect.asVoid),
  ],
] as const)("254 browser feed: %s refuses malformed companies.json", ([_name, action]) =>
  Effect.gen(function* () {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "browser-feed-"));
    try {
      vi.stubEnv("TURNLESS_EXPERIMENT_ROOT", root);
      NodeFS.writeFileSync(NodePath.join(root, "companies.json"), "{");
      const message = yield* action().pipe(
        Effect.provideService(ServerConfig, { stateDir: root } as ServerConfig["Service"]),
        Effect.match({ onFailure: (error) => error.message, onSuccess: () => undefined }),
      );
      expect(message).toBe("Could not read companies.json.");
      expect(manager.feed).not.toHaveBeenCalled();
      expect(manager.close).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      NodeFS.rmSync(root, { recursive: true });
    }
  }),
);
