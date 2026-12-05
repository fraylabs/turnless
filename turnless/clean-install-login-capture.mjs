// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Exercise only stub CLIs in an isolated Electron Dev, never a real account.
import { cleanInstallProviderLabels } from "./clean-install-provider-labels.mjs";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
const [run, port = "9423", outcome = "success"] = process.argv.slice(2);
if (!run || !path.isAbsolute(run) || !fs.existsSync(path.join(run, "app-bundle.txt")))
  throw Error("Pass an isolated clean-install run folder.");
if (
  !/^\d+$/.test(port) ||
  !["success", "failure", "cancel", "hang", "button-cancel"].includes(outcome)
)
  throw Error("Expected numeric port and success/failure/cancel/hang/button-cancel.");
const scenarioFile = path.join(run, "data/home/.local/bin/scenario.json");
if (!fs.existsSync(scenarioFile)) throw Error("Only stub CLI runs are allowed.");
const fixture = JSON.parse(fs.readFileSync(scenarioFile, "utf8"));
if (
  ![fixture.codex, fixture.claude].every(
    (value) => value === (outcome === "button-cancel" ? "hang" : outcome),
  )
)
  throw Error("Run outcome and stub scenario do not match.");
const modules = new URL("../node_modules/.pnpm/", import.meta.url);
const installed = fs.readdirSync(modules).find((name) => name.startsWith("playwright-core@"));
const { chromium } = await import(
  pathToFileURL(
    path.join(fileURLToPath(modules), installed, "node_modules/playwright-core/index.mjs"),
  )
);
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const context = browser.contexts()[0];
const page = context.pages()[0] ?? (await context.waitForEvent("page", { timeout: 30_000 }));
try {
  const agree = page.getByRole("button", { name: "Agree", exact: true });
  await Promise.race([
    agree.waitFor({ timeout: 30_000 }),
    page.getByRole("button", { name: "Start my team", exact: true }).waitFor({ timeout: 30_000 }),
  ]);
  if (await agree.isVisible()) {
    await page.screenshot({ path: path.join(run, "00-licence.png") });
    await agree.click();
  }
  await page.getByRole("button", { name: "Start my team", exact: true }).waitFor();
  const accounts = ["Codex", "Claude"].map((provider) =>
    page
      .getByRole("heading", { name: cleanInstallProviderLabels(provider).agent, exact: true })
      .locator("../.."),
  );
  for (const account of accounts)
    await account
      .getByRole("button", { name: "Sign in", exact: true })
      .waitFor({ timeout: 45_000 });
  await page.screenshot({ path: path.join(run, "01-accounts.png") });
  const before = page.url();
  const started = Date.now();
  for (const account of accounts)
    await account.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.screenshot({ path: path.join(run, "02-signing-in.png") });
  const expected =
    outcome === "success"
      ? "Ready"
      : outcome === "failure"
        ? "Turnless could not write to its account folder. Check folder permissions, then retry."
        : outcome === "hang"
          ? "Setup timed out. Check your internet connection, then try again."
          : "Setup cancelled. You can try again.";
  if (outcome === "button-cancel") {
    for (const account of accounts)
      await account.getByRole("button", { name: "Cancel", exact: true }).click();
  }
  if (outcome === "hang") console.log("Waiting for the actual five-minute native setup timeout.");
  for (const account of accounts) {
    await account
      .getByText(expected, { exact: true })
      .waitFor({ timeout: outcome === "hang" ? 330_000 : 45_000 });
    await account.getByRole("button", { name: "Cancel", exact: true }).waitFor({ state: "hidden" });
    if (outcome !== "success")
      await account.getByRole("button", { name: "Sign in", exact: true }).waitFor();
  }
  if (page.url() !== before) throw Error("The welcome page unexpectedly navigated during login.");
  await page.screenshot({ path: path.join(run, "03-" + outcome + ".png") });
  if (outcome !== "success") {
    fs.writeFileSync(scenarioFile, JSON.stringify({ codex: "success", claude: "success" }));
    for (const account of accounts)
      await account.getByRole("button", { name: "Sign in", exact: true }).click();
    for (const account of accounts)
      await account.getByText("Ready", { exact: true }).waitFor({ timeout: 45_000 });
    await page.screenshot({ path: path.join(run, "04-retry-ready.png") });
  }
  const result = {
    fixture: true,
    outcome,
    providers: ["codex", "claude"],
    expected,
    stayedOnWelcome: true,
    retryReachedReady: outcome !== "success",
    observedSeconds: (Date.now() - started) / 1000,
  };
  fs.writeFileSync(path.join(run, "login-verification.json"), JSON.stringify(result, null, 2));
  console.log(result);
} catch (error) {
  await page.screenshot({ path: path.join(run, "04-verification-failed.png") }).catch(() => {});
  throw error;
} finally {
  const session = await browser.newBrowserCDPSession();
  await session.send("Browser.close").catch(() => {});
}
