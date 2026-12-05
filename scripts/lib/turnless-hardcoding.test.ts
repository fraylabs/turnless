// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - Reads the allowlist from the repository checkout.
import { assert, it, vi } from "vite-plus/test";
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  ALLOWLIST_PATH,
  COMPANY_NAMES_FILE,
  REPO_ROOT,
  checkAllowlist,
  scanForbiddenLiterals,
  type AllowlistEntry,
} from "./turnless-hardcoding.ts";

// Guardrail G1: no new person, company or vendor literals in shipped Turnless code.
it("keeps shipped Turnless code within the hardcoding allowlist", async () => {
  const allowlist = JSON.parse(
    await NodeFSP.readFile(NodePath.join(REPO_ROOT, ALLOWLIST_PATH), "utf8"),
  ) as AllowlistEntry[];
  const problems = checkAllowlist(await scanForbiddenLiterals(), allowlist);
  assert.strictEqual(problems.length, 0, problems.join("\n\n"));
});

it("reads outside policy and redacts policy matches in shipped scripts", async () => {
  const temp = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "literal-policy-"));
  const root = NodePath.join(temp, "product");
  const policy = NodePath.join(temp, "policy.json");
  const marker = `SyntheticSeatMarker${NodeCrypto.randomBytes(12).toString("hex")}`;
  try {
    await NodeFSP.mkdir(NodePath.join(root, "scripts"), { recursive: true });
    const inbox = `eml_${NodeCrypto.randomBytes(16).toString("hex")}`;
    const legal = "// Copyright (c) Fictional MarkerCo";
    await NodeFSP.writeFile(
      NodePath.join(root, "scripts", "demo.mjs"),
      [
        `// Copyright (c) ${marker} ${inbox}`,
        legal,
        `// Copyright (c) Fictional MarkerCo ${marker}`,
      ].join("\n"),
    );
    await NodeFSP.writeFile(
      policy,
      JSON.stringify([
        { name: "company-test-marker", regex: marker },
        {
          name: "company-test-name",
          regex: "MarkerCo",
          ignore: { "^// Copyright [(]c[)] Fictional MarkerCo$": "Exact licence header" },
        },
      ]),
    );
    vi.stubEnv(COMPANY_NAMES_FILE, policy);
    const findings = await scanForbiddenLiterals(root);
    assert.deepEqual(
      findings.map(({ text, ...finding }) => ({ ...finding, redacted: text === "" })),
      [
        { path: "scripts/demo.mjs", pattern: "company-test-marker", line: 1, redacted: true },
        { path: "scripts/demo.mjs", pattern: "company-test-marker", line: 3, redacted: true },
        { path: "scripts/demo.mjs", pattern: "company-test-name", line: 3, redacted: true },
        { path: "scripts/demo.mjs", pattern: "hardcoded-mail-inbox", line: 1, redacted: true },
      ],
    );
    assert.isFalse(checkAllowlist(findings, []).join("\n").includes(marker));
  } finally {
    vi.unstubAllEnvs();
    await NodeFSP.rm(temp, { recursive: true });
  }
});
