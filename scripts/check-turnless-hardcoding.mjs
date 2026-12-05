// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  ALLOWLIST_PATH,
  COMPANY_NAMES_FILE,
  REPO_ROOT,
  checkAllowlist,
  scanForbiddenLiterals,
} from "./lib/turnless-hardcoding.ts";

if (!process.env[COMPANY_NAMES_FILE]) {
  console.log(`Company patterns skipped (${COMPANY_NAMES_FILE} is unset).`);
}
const allowlist = JSON.parse(
  await NodeFSP.readFile(NodePath.join(REPO_ROOT, ALLOWLIST_PATH), "utf8"),
);
const problems = checkAllowlist(await scanForbiddenLiterals(), allowlist);
if (problems.length > 0) {
  process.exitCode = 1;
  for (const problem of problems) console.error(problem);
} else {
  console.log("Turnless hardcoding check passed");
}
