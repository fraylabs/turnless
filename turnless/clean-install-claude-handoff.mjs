// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Native Electron only. The separate, authorised Chrome step opens this fresh URL.
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
const [run, port = "9423", phase = "begin"] = process.argv.slice(2);
if (
  !run ||
  !path.isAbsolute(run) ||
  !fs.existsSync(path.join(run, "app-bundle.txt")) ||
  !["begin", "cancel"].includes(phase)
)
  throw Error("Pass an isolated run, CDP port and begin/cancel.");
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
const urlFile = path.join(run, "claude-authorization-url.txt");
const account = page.getByRole("heading", { name: "Claude Code", exact: true }).locator("../..");
const close = async () => {
  const session = await browser.newBrowserCDPSession();
  await session.send("Browser.close").catch(() => {});
};
try {
  if (phase === "begin") {
    const network = await context.newCDPSession(page);
    await network.send("Network.enable");
    const find = (value) => {
      if (!value || typeof value !== "object") return;
      for (const [key, item] of Object.entries(value)) {
        if (
          key === "authorizationUrl" &&
          typeof item === "string" &&
          new URL(item).hostname === "claude.com"
        )
          fs.writeFileSync(urlFile, item, { mode: 0o600 });
        else if (typeof item === "object") find(item);
      }
    };
    network.on("Network.webSocketFrameReceived", (event) => {
      try {
        find(JSON.parse(event.response.payloadData));
      } catch {
        /* Ignore unrelated app frames. */
      }
    });
    await page.getByRole("button", { name: "Agree", exact: true }).waitFor();
    await page.screenshot({ path: path.join(run, "00-licence.png") });
    await page.getByRole("button", { name: "Agree", exact: true }).click();
    await account.getByRole("button", { name: "Sign in", exact: true }).waitFor({ timeout: 30000 });
    await page.screenshot({ path: path.join(run, "01-claude-signed-out.png") });
    await account.getByRole("button", { name: "Sign in", exact: true }).click();
    await page
      .getByRole("button", { name: "Open sign-in page", exact: true })
      .waitFor({ timeout: 30000 });
    for (let i = 0; i < 50 && !fs.existsSync(urlFile); i++) await page.waitForTimeout(100);
    if (!fs.existsSync(urlFile)) throw Error("Native authorization URL was not observed.");
    await page.screenshot({ path: path.join(run, "02-claude-native-handoff.png") });
    fs.writeFileSync(
      path.join(run, "handoff-verification.json"),
      JSON.stringify(
        {
          nativePageButton: true,
          host: "claude.com",
          urlSavedPrivately: true,
          accountSignIn: false,
        },
        null,
        2,
      ),
    );
    console.log(
      "Fresh Claude URL saved privately; open only in the approved Chrome profile, then run cancel.",
    );
    // Disconnect this test client without quitting Electron or cancelling its fresh request.
    process.exit(0);
  }
  await account.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByText("Setup cancelled. You can try again.", { exact: true }).waitFor();
  await page.screenshot({ path: path.join(run, "03-claude-cancelled.png") });
  fs.rmSync(urlFile, { force: true });
  console.log("Claude setup cancelled and private URL removed.");
} finally {
  await close();
}
