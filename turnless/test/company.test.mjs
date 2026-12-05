// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPANY_MAX_CHARS, readCompany, writeCompany } from "../modules/coordination/company.mjs";

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "turnless-company-")));
  t.after(() => rmSync(root, { recursive: true }));
  return root;
}

test("company basics are one private file that writes replace whole", (t) => {
  const root = fixture(t);
  assert.equal(readCompany(root), "");
  assert.deepEqual(writeCompany(root, "first"), { characters: 5, limit: 4000 });
  writeCompany(root, "How we work: plainly.");
  assert.equal(readCompany(root), "How we work: plainly.");
  assert.equal(statSync(join(root, "company")).mode & 0o777, 0o700);
  assert.equal(statSync(join(root, "company", "basics.md")).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(root, "company")), ["basics.md"], "no temporary file is left");
  writeCompany(root, "");
  assert.equal(readCompany(root), "");
});

test("company basics are capped at 4,000 characters and a refused write changes nothing", (t) => {
  const root = fixture(t);
  assert.equal(COMPANY_MAX_CHARS, 4000);
  writeCompany(root, "kept");
  // The cap counts characters, not bytes.
  writeCompany(root, "é".repeat(4000));
  assert.equal(readCompany(root).length, 4000);
  assert.throws(() => writeCompany(root, "x".repeat(4001)), /4001 characters; the limit is 4000/);
  assert.equal(readCompany(root), "é".repeat(4000));
  assert.throws(() => writeCompany(root, 5), /must be text/);
  assert.throws(() => readCompany("relative"), /data root/);
});
