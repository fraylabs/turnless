// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Native isolated Dev + guarded setup stubs. No real account or model turn.
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const [run, port = "9423", resume = ""] = process.argv.slice(2);
if (!run || !path.isAbsolute(run)) throw Error("Pass an isolated stub run.");
if (!["", "resume"].includes(resume)) throw Error("Optional final argument is resume.");
const bundle = fs.readFileSync(path.join(run, "app-bundle.txt"), "utf8").trim();
if (
  !bundle.startsWith(path.dirname(run) + path.sep) ||
  !bundle.endsWith("Turnless Dev.app") ||
  !fs.readFileSync(path.join(run, "cli-scenario.txt"), "utf8").includes("stub-success")
)
  throw Error("Scratch Dev with guarded stubs only.");
const modules = new URL("../node_modules/.pnpm/", import.meta.url);
const installed = fs.readdirSync(modules).find((name) => name.startsWith("playwright-core@"));
const { chromium } = await import(
  pathToFileURL(
    path.join(fileURLToPath(modules), installed, "node_modules/playwright-core/index.mjs"),
  )
);
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const context = browser.contexts()[0];
const page = context.pages()[0] ?? (await context.waitForEvent("page", { timeout: 30000 }));
try {
  if (!resume) {
    await page.getByRole("button", { name: "Agree", exact: true }).click();
    const codex = page.getByRole("heading", { name: "Codex", exact: true }).locator("../..");
    await codex.getByRole("button", { name: "Sign in", exact: true }).click();
    await codex.getByText("Ready", { exact: true }).waitFor({ timeout: 30000 });
    await page.getByRole("combobox", { name: "Owner account" }).selectOption({ label: "Codex" });
    await page.getByRole("button", { name: "Start my team", exact: true }).click();
    await page.waitForURL((url) => url.hash === "#/inbox");
  }
  await page.goto("t3code://app/#/inbox");
  const reason = "Team lead can't start: its account's usage limits couldn't be checked.";
  const instruction =
    "Check this agent’s account in Settings > Accounts and refresh its usage limits.";
  await page.getByText(reason, { exact: true }).first().waitFor({ timeout: 240000 });
  for (const theme of ["light", "dark"]) {
    await page.emulateMedia({ colorScheme: theme });
    await page.reload();
    await page.getByText(reason, { exact: true }).first().waitFor({ timeout: 30000 });
    await page.getByText(instruction, { exact: true }).waitFor();
    if (
      (await page.evaluate(() => document.documentElement.classList.contains("dark"))) !==
      (theme === "dark")
    )
      throw Error("The rendered theme did not match the requested appearance.");
    const text = await page.locator("body").innerText();
    if (text.split(reason).length - 1 !== 2)
      throw Error(
        "Expect only the sidebar row and snag card, without a third delivery-health line.",
      );
    if (text.includes("Check its account in Settings."))
      throw Error("Reason still embeds a recovery action.");
    if (await page.getByRole("button", { name: "Try again", exact: true }).isVisible())
      throw Error("Per-agent incident repeated in DeliveryHealth.");
    await page.screenshot({ path: path.join(run, `stuck-${theme}.png`) });
  }
  const wire = await page.evaluate(async () => {
    const primary = window.desktopBridge
      .getLocalEnvironmentBootstraps()
      .find((e) => e.id === "primary");
    const url = new URL("/api/turnless/inbox/status", primary.httpBaseUrl);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw Error("Loopback only.");
    const token = await window.desktopBridge.getLocalEnvironmentBearerToken();
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      credentials: "omit",
    });
    if (!response.ok) throw Error("Local status failed.");
    const status = await response.json();
    return status.problems.map(({ cause, instruction, incident }) => ({
      cause,
      instruction,
      incident,
    }));
  });
  if (!wire.some((p) => p.cause === reason && p.instruction === instruction && p.incident))
    throw Error("Detector incident was not verified.");
  fs.writeFileSync(
    path.join(run, "stuck-verification.json"),
    JSON.stringify(
      { reason, instruction, reasonOccurrences: 2, bothThemes: true, wire, stubOnly: true },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  console.log({ bothThemes: true, reasonOccurrences: 2, stubOnly: true });
} catch (error) {
  await page.screenshot({ path: path.join(run, "00-stuck-capture-failed.png") }).catch(() => {});
  throw error;
} finally {
  await (await browser.newBrowserCDPSession()).send("Browser.close").catch(() => {});
}
