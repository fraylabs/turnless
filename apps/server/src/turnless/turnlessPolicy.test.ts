// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - Reads the turnless sources to compare their literals.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import {
  BOARD_BODY_MAX_CHARS,
  BOARD_TITLE_MAX_CHARS,
  COMPANY_MAX_CHARS,
  COORDINATION_STATUS_FILE,
  COORDINATION_STATUS_STALE_MS,
  NOTES_MAX_BYTES,
  RELAY_HTTP_TIMEOUT_MS,
  RELAY_LOCAL_MARGIN_MS,
  RELAY_LOCAL_TIMEOUT_MS,
} from "@t3tools/contracts";

// The turnless/modules .mjs files and the relay can't import this package, so they
// keep their own literals. These tests read their sources and compare the values.
const repoRoot = NodePath.resolve(NodePath.dirname(fileURLToPath(import.meta.url)), "../../../..");
const read = (relative: string) => NodeFS.readFileSync(NodePath.join(repoRoot, relative), "utf8");

// "16_000", "16 * 1024" and similar plain numeric expressions.
const evaluate = (expression: string) =>
  expression
    .split("*")
    .map((part) => Number(part.trim().replace(/_/g, "")))
    .reduce((product, factor) => product * factor, 1);

const literalOf = (relative: string, name: string) => {
  const match = new RegExp(`(?:const|let)\\s+${name}\\s*=\\s*([^;]+);`).exec(read(relative));
  if (!match) throw new Error(`${name} not found in ${relative}`);
  return evaluate(match[1]!);
};

describe("turnless policy literals", () => {
  it("matches the Board title and body limits in the .mjs modules", () => {
    const agent = "turnless/modules/coordination/agent-lifecycle.mjs";
    expect(literalOf(agent, "TITLE_MAX")).toBe(BOARD_TITLE_MAX_CHARS);
    expect(literalOf(agent, "BODY_MAX")).toBe(BOARD_BODY_MAX_CHARS);
    const brief = "turnless/modules/coordination/onboarding.mjs";
    expect(literalOf(brief, "BRIEF_TITLE_MAX")).toBe(BOARD_TITLE_MAX_CHARS);
    expect(literalOf(brief, "BRIEF_BODY_MAX")).toBe(BOARD_BODY_MAX_CHARS);
  });

  it("matches the company and notes limits in the .mjs modules", () => {
    expect(literalOf("turnless/modules/coordination/company.mjs", "COMPANY_MAX_CHARS")).toBe(
      COMPANY_MAX_CHARS,
    );
    expect(literalOf("turnless/modules/coordination/notes.mjs", "NOTES_MAX_BYTES")).toBe(
      NOTES_MAX_BYTES,
    );
  });

  it("writes and reads the status file under the policy name", () => {
    const source = read("turnless/modules/coordination/delivery-status.mjs");
    const literal = `"${COORDINATION_STATUS_FILE}"`;
    expect(source.split(literal).length - 1).toBe(2);
    expect(read("apps/desktop/src/turnless/alerts/main.ts")).not.toContain(
      `"${COORDINATION_STATUS_FILE}"`,
    );
  });

  it("matches the relay bridge's upstream HTTP timeout", () => {
    expect(literalOf("turnless/relay/src/bridge.ts", "HTTP_TIMEOUT_MS")).toBe(
      RELAY_HTTP_TIMEOUT_MS,
    );
  });
});

describe("turnless policy invariants", () => {
  it("keeps local relay requests inside the relay's own timeout", () => {
    expect(RELAY_LOCAL_TIMEOUT_MS).toBeLessThan(RELAY_HTTP_TIMEOUT_MS);
    expect(RELAY_LOCAL_TIMEOUT_MS).toBe(RELAY_HTTP_TIMEOUT_MS - RELAY_LOCAL_MARGIN_MS);
    expect(RELAY_LOCAL_MARGIN_MS).toBeGreaterThan(0);
  });

  it("treats the status file as stale after a positive interval", () => {
    expect(COORDINATION_STATUS_STALE_MS).toBeGreaterThan(0);
  });
});
