// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as NodeFS from "node:fs";
import { seedCompanySeatSettings } from "../turnless/modules/company-seat-settings.mjs";

const args = process.argv.slice(2);
const withSettings = args.at(-1) === "--settings-stdin";
if (withSettings) args.pop();
const [root, lead, recovery, vault, renderProbe, renderLoginDigest, ...extra] = args;
if (!root || !lead || !recovery || !vault || extra.length > 0) {
  console.error(
    "Usage: node scripts/seed-company-seat-settings.mjs <company data root> <issue lead ID> <recovery seat ID> <vault seat ID> [diagnostic seat ID and login path fingerprint] [--settings-stdin]",
  );
  process.exitCode = 1;
} else {
  try {
    const { meetingProfile, mailCodeConnection } = withSettings
      ? JSON.parse(NodeFS.readFileSync(0, "utf8"))
      : {};
    seedCompanySeatSettings(root, {
      lead,
      recovery,
      vault,
      renderProbe,
      renderLoginDigest,
      meetingProfile,
      mailCodeConnection,
    });
  } catch {
    console.error(
      "Could not save the company settings. Check the seat IDs, settings and company folder permissions.",
    );
    process.exitCode = 1;
  }
}
