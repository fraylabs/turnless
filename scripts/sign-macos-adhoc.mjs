import { execFileSync } from "node:child_process";
import { join } from "node:path";
import * as osxSign from "@electron/osx-sign";

// Runs after Electron Builder flips fuses and finishes bundle edits. Its Mac
// signApp emits afterSign even when identity:null skips certificate signing.
// Seal developer previews without discovering identities or accessing a Keychain.
export default async function signMacosPreview(context) {
  if (context.electronPlatformName !== "darwin") return;
  const app = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  // v1 exposes signAsync; v2 exposes its Promise API as sign.
  const signApplication = osxSign.signAsync ?? osxSign.sign;
  await signApplication({
    app,
    identity: "-",
    identityValidation: false,
    platform: "darwin",
    preAutoEntitlements: false,
    preEmbedProvisioningProfile: false,
    optionsForFile: () => ({ hardenedRuntime: false, timestamp: "none" }),
  });
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app], { stdio: "pipe" });
}
