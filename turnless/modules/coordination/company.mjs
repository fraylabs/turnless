// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Company basics: one short text, stored once under the Turnless data root,
// that every seat brief opens with as "How we work here". Anyone may read it;
// only roster administrators may replace it (checked by the caller).
import { join } from "node:path";
import { readPrivateFile, writePrivateFile } from "./notes.mjs";

export const COMPANY_MAX_CHARS = 4000;
/** Once the basics are rules (decisions with a heading), the written text is only their intro. */
export const COMPANY_INTRO_MAX_CHARS = 600;

function companyFolder(root) {
  if (typeof root !== "string" || !root.startsWith("/"))
    throw Error("Company basics need the Turnless data root; none is configured");
  return join(root, "company");
}

/** The company basics, or "" when none are set. */
export function readCompany(root) {
  return readPrivateFile(join(companyFolder(root), "basics.md"), "Company basics");
}

/** Replaces the company basics whole. Empty text clears them. */
export function writeCompany(root, text) {
  if (typeof text !== "string") throw Error("Company basics must be text");
  if (text.length > COMPANY_MAX_CHARS)
    throw Error(
      `Company basics are ${text.length} characters; the limit is ${COMPANY_MAX_CHARS}. Shorten them and write again`,
    );
  const folder = companyFolder(root);
  writePrivateFile(folder, join(folder, "basics.md"), text);
  return { characters: text.length, limit: COMPANY_MAX_CHARS };
}
