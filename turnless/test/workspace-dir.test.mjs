// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import assert from "node:assert/strict";
import * as path from "node:path";
import test from "node:test";
import {
  DEFAULT_WORKSPACE_DIR,
  escapeRegExp,
  workspaceDirName,
  workspacePath,
} from "../modules/workspace-dir.mjs";
import { composeSeatBrief } from "../modules/coordination/onboarding.mjs";

test("the workspace folder defaults to .turnless and takes a valid brand override", () => {
  assert.equal(DEFAULT_WORKSPACE_DIR, ".turnless");
  assert.equal(workspaceDirName({}), ".turnless");
  assert.equal(workspaceDirName({ TURNLESS_WORKSPACE_DIR: ".turnless" }), ".turnless");
  assert.equal(workspaceDirName({ TURNLESS_WORKSPACE_DIR: ".turnless" }), ".turnless");
  assert.equal(workspaceDirName({ TURNLESS_WORKSPACE_DIR: ".my-dir2" }), ".my-dir2");
});

test("an invalid workspace folder name throws rather than falling back", () => {
  for (const value of [
    "",
    "../x",
    "example",
    ".",
    "..",
    ".Example",
    ".a/b",
    ".-x",
    " .turnless",
    ".turnless/",
  ])
    assert.throws(
      () => workspaceDirName({ TURNLESS_WORKSPACE_DIR: value }),
      /TURNLESS_WORKSPACE_DIR must be a dot folder name/,
      JSON.stringify(value),
    );
});

test("workspacePath builds paths inside the active folder name", () => {
  const workspace = path.join("/", "company");
  assert.equal(
    workspacePath(workspace, "tmp", "thread-1"),
    path.join(workspace, process.env.TURNLESS_WORKSPACE_DIR ?? ".turnless", "tmp", "thread-1"),
  );
});

test("escapeRegExp escapes a folder name for use in a pattern", () => {
  const pattern = new RegExp(`(^|/)${escapeRegExp(".turnless")}(/|$)`);
  assert.ok(pattern.test("repo/.turnless/work"));
  assert.ok(!pattern.test("repo/xturnless/work"));
});

test("the seat brief names the workspace folder the server is using", () => {
  const previous = process.env.TURNLESS_WORKSPACE_DIR;
  try {
    for (const name of [".turnless", ".turnless"]) {
      process.env.TURNLESS_WORKSPACE_DIR = name;
      const brief = composeSeatBrief({
        seat: { kind: "worker", outcome: "Ship it." },
        title: "Builder",
        agentId: "new",
        reportsTo: null,
        members: [],
      });
      const folder = escapeRegExp(name);
      assert.match(brief.body, new RegExp(`repos and ${folder}/work\\)`));
      assert.match(brief.body, new RegExp(`${folder}/tmp/<your thread ID>`));
    }
  } finally {
    if (previous === undefined) delete process.env.TURNLESS_WORKSPACE_DIR;
    else process.env.TURNLESS_WORKSPACE_DIR = previous;
  }
});
