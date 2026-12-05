// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Probe the actual first-use licence button in both Mac appearances; leave Dev open for setup.
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
const [run, port = "9423"] = process.argv.slice(2);
if (!run || !path.isAbsolute(run)) throw Error("Pass a fresh isolated harness run.");
const bundle = fs.readFileSync(path.join(run, "app-bundle.txt"), "utf8").trim();
if (!bundle.startsWith(path.dirname(path.dirname(run)) + path.sep) || !bundle.endsWith("Turnless Dev.app"))
  throw Error("Use only a scratch Dev bundle.");
const modules = new URL("../node_modules/.pnpm/", import.meta.url);
const installed = fs.readdirSync(modules).find((name) => name.startsWith("playwright-core@"));
const { chromium } = await import(pathToFileURL(
  path.join(fileURLToPath(modules), installed, "node_modules/playwright-core/index.mjs"),
));
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const context = browser.contexts()[0];
const page = context.pages()[0] ?? (await context.waitForEvent("page", { timeout: 30000 }));
const palette = JSON.parse(fs.readFileSync(new URL("./modules/branding/turnless.json", import.meta.url)));
const verification = {};
try {
  for (const appearance of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: appearance });
    await page.reload();
    const agree = page.getByRole("button", { name: "Agree", exact: true });
    await agree.waitFor();
    await page.waitForFunction(() => !document.querySelector("button:disabled")?.textContent?.includes("Agree"));
    await page.mouse.move(0, 0);
    const expected = appearance === "dark" ? palette.variants.dark.accent : palette.colors.accent;
    const rgb = expected.slice(1).match(/../g).map((part) => parseInt(part, 16));
    const actual = await agree.evaluate((element) => getComputedStyle(element).backgroundColor);
    const actualRgb = await agree.evaluate((element) => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d", { colorSpace: "srgb" });
      context.fillStyle = getComputedStyle(element).backgroundColor;
      context.fillRect(0, 0, 1, 1);
      return Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3);
    });
    if (rgb.some((channel, index) => Math.abs(channel - actualRgb[index]) > 1))
      throw Error(`Unexpected ${appearance} primary: ${actual}`);
    await page.screenshot({ path: path.join(run, `00-licence-${appearance}.png`) });
    verification[appearance] = { expected, actual, actualRgb };
  }
  verification.noThemePreferenceWritten = await page.evaluate(() =>
    localStorage.getItem("t3code:theme") === null && localStorage.getItem("t3code:theme-halves:v1") === null,
  );
  if (!verification.noThemePreferenceWritten) throw Error("Licence colour changed the saved theme.");
  fs.writeFileSync(path.join(run, "licence-colour-verification.json"), JSON.stringify(verification, null, 2));
  console.log(verification);
} catch (error) {
  await page.screenshot({ path: path.join(run, "00-licence-colour-failed.png") }).catch(() => {});
  try { await (await browser.newBrowserCDPSession()).send("Browser.close"); } catch {}
  throw error;
} finally {
  // End only this CDP connection on success; the next capture continues the same fresh app.
  await browser.close().catch(() => {});
}
