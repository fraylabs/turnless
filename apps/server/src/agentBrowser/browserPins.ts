import manifest from "../../../desktop/agent-browser.json" with { type: "json" };
import type { InstallPin } from "./browserInstall.ts";

// Digests were measured from Google's versioned archives on Boat.
export const BROWSER_VERSION = manifest.firstUseCandidate.version;
export function browserPin(platform: NodeJS.Platform = process.platform, arch: string = process.arch): InstallPin | undefined {
  if (platform === "darwin" && arch === "arm64") return {
    ...manifest.firstUseCandidate.platforms["mac-arm64"],
    app: "chrome-mac-arm64/Google Chrome for Testing.app",
    executable: "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  };
  if (platform === "linux" && arch === "x64") return {
    ...manifest.firstUseCandidate.platforms["linux-x64"], executable: "chrome-linux64/chrome",
  };
  return undefined;
}
