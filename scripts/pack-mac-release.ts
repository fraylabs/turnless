#!/usr/bin/env node
import { createMacReleaseZip } from "./lib/mac-release-zip.ts";
const [app, archive, ...extra] = process.argv.slice(2);
if (!app || !archive || extra.length)
  throw new Error("Usage: node scripts/pack-mac-release.ts /absolute/App.app /absolute/output.zip");
await createMacReleaseZip(app, archive);
process.stdout.write(`Verified clean macOS release ZIP: ${archive}\n`);
