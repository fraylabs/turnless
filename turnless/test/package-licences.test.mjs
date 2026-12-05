// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
const root = path.resolve(import.meta.dirname, "../..");
const company = "Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)";
const readBoard = (file) =>
  execFileSync("tar", ["-xOzf", path.join(root, "turnless/vendor/board.tgz"), `package/${file}`]);

test("Turnless package manifests use Apache and preserve complete notices", () => {
  // Walk the tree rather than ask git: Boat runs the suite on a copy without .git.
  const files = [];
  const walk = (dir) => {
    for (const item of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      if ([".git", "node_modules", "dist", "build", "out", ".turbo"].includes(item.name)) continue;
      const file = dir ? `${dir}/${item.name}` : item.name;
      if (item.isDirectory()) walk(file);
      else if (item.name === "package.json") files.push(file);
    }
  };
  walk("");
  const t3 = fs.readFileSync(path.join(root, "T3-LICENSE"), "utf8");
  for (const file of files) {
    if (file.includes("/notices/")) continue;
    const p = JSON.parse(fs.readFileSync(path.join(root, file)));
    if (p.name.startsWith("@turnless/")) {
      assert.equal(p.license, "Apache-2.0", file);
      assert.equal(p.private, true, file);
      assert.equal(p.copyright, company, file);
    } else {
      assert.equal(p.license, "Apache-2.0", file);
      const licence = fs.readFileSync(path.join(root, path.dirname(file), "LICENSE"), "utf8");
      assert.ok(licence.includes("Apache License"), file);
      assert.ok(fs.readFileSync(path.join(root, "NOTICE"), "utf8").includes("T3 Code"), file);
      assert.ok(t3.includes("T3 Tools Inc."), file);
    }
  }
  const board = JSON.parse(readBoard("package.json"));
  assert.equal(board.license, "Apache-2.0");
  assert.equal(board.private, true);
  assert.equal(board.copyright, company);
});

test("Board release hashes, lockfiles and notices match repackaged legal metadata", () => {
  const release = JSON.parse(readBoard("RELEASE.json"));
  assert.equal(release.license, "Apache-2.0");
  for (const file of release.files) {
    assert.equal(
      createHash("sha256").update(readBoard(file.path)).digest("hex"),
      file.sha256,
      file.path,
    );
  }
  const archive = fs.readFileSync(path.join(root, "turnless/vendor/board.tgz"));
  const integrity = "sha512-" + createHash("sha512").update(archive).digest("base64");
  for (const file of ["pnpm-lock.yaml", "turnless/pnpm-lock.yaml", "turnless/package-lock.json"])
    assert.ok(fs.readFileSync(path.join(root, file), "utf8").includes(integrity), file);
  // The upstream T3 Code licence must stay byte-for-byte as received.
  assert.equal(
    createHash("sha256").update(fs.readFileSync(path.join(root, "T3-LICENSE"))).digest("hex"),
    "935d8f2af0c703f9c39517ee57cc4930b19d02d533be930b63f0e82f93614b43",
  );
});

test("new Turnless source and notices carry the company copyright line", () => {
  const scan = (dir) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      if (["notices", "vendor", "assets", "patches", "node_modules"].includes(item.name)) continue;
      const file = path.join(dir, item.name);
      if (item.isDirectory()) scan(file);
      else if (/\.(?:[cm]js|[cm]?ts|tsx|sh|sql|md)$/.test(item.name))
        assert.ok(fs.readFileSync(file, "utf8").includes(company), file);
    }
  };
  scan(path.join(root, "turnless"));
  for (const file of ["THIRD_PARTY_NOTICES.md", "turnless/notices/README.md"])
    assert.ok(fs.readFileSync(path.join(root, file), "utf8").includes(company));
});
