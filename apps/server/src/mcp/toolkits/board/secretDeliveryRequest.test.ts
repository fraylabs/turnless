// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)

import { expect, it } from "vite-plus/test";

import { turnlessRequestRefusal } from "./turnlessRequest.ts";

it("184 registers the secret hand-over commands on the Turnless tool", () => {
  expect(
    turnlessRequestRefusal({
      request: { command: "secret.deliver", run: "printf fixture", label: "Fixture", key: "proof" },
    }),
  ).toBeUndefined();
  expect(
    turnlessRequestRefusal({ request: { command: "secret.shape", run: "printf fixture" } }),
  ).toBeUndefined();
});

it("184 exposes no Reveal command to an MCP caller, including agent.run", () => {
  expect(
    turnlessRequestRefusal({ request: { command: "secret.reveal", id: "fixture" } }),
  ).toContain("Unknown command 'secret.reveal'");
});
