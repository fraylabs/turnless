// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { createCleanInstallTemp } from "../clean-install-temp.mjs";

test("deep capture scratch uses the workspace temp ancestor and enforces its socket limit", (t) => {
  const fixture = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "tl-")));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const parent = path.join(fixture, ".turnless/tmp");
  for (const relative of ["seat", "seat/m3", "seat/m3/deep-capture-with-a-long-name"]) {
    const scratch = path.join(parent, relative);
    fs.mkdirSync(scratch, { recursive: true });
    if (Buffer.byteLength(path.join(parent, "t.XXXXXX/")) > 60) {
      assert.throws(() => createCleanInstallTemp(scratch), /shorter scratch workspace path/);
    } else {
      const directory = createCleanInstallTemp(scratch);
      assert.equal(path.dirname(directory), parent);
      assert.ok(Buffer.byteLength(directory + "/") <= 60);
      assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
    }
  }
});

test("an overly long ordinary scratch path fails before writing elsewhere", (t) => {
  const fixture = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "tl-tmp-")));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const scratch = path.join(fixture, "long-capture-folder".repeat(5));
  fs.mkdirSync(scratch);
  assert.throws(() => createCleanInstallTemp(scratch), /shorter scratch workspace path/);
  assert.deepEqual(fs.readdirSync(scratch), []);
});
