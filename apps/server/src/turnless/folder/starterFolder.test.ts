import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, expect, it } from "@effect/vitest";

import { productSlug, writeStarterFolder } from "./starterFolder.ts";
import { checkFolder, readFolder } from "./turnlessFolder.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

const starter = {
  companyName: "Stranger & Co.",
  purpose: "Help me plan my week",
  agentName: "Robin",
  instanceId: "claudeAgent",
  model: "claude-sonnet-5-5",
};

it("writes a Starter that passes the folder's own checks, once", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "starter-folder-"));
  roots.push(root);
  expect(writeStarterFolder(root, starter)).toBe(true);
  const folder = readFolder(NodePath.join(root, ".turnless"));
  expect(checkFolder(folder, new Set())).toEqual([]);
  expect(folder.models.get("main")).toEqual({
    model: "claudeAgent/claude-sonnet-5-5",
    options: "",
  });
  expect(folder.products.get("stranger-co")?.text).toContain("Help me plan my week");
  expect([...folder.skills.keys()]).toEqual(["goal-to-delivery"]);
  expect(folder.workflows.size).toBe(0);
  expect(NodeFS.readdirSync(root)).toEqual([".turnless"]);

  NodeFS.writeFileSync(NodePath.join(root, ".turnless", "models"), "mine claudeAgent/x\n");
  expect(writeStarterFolder(root, { ...starter, model: "other" })).toBe(false);
  expect(NodeFS.readFileSync(NodePath.join(root, ".turnless", "models"), "utf8")).toBe(
    "mine claudeAgent/x\n",
  );
});

it("names the product card after the company", () => {
  expect(productSlug("Stranger & Co.")).toBe("stranger-co");
  expect(productSlug("  ")).toBe("company");
});
