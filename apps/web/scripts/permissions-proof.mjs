import { mkdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { chromium } from "../../desktop/node_modules/playwright-core/index.mjs";

const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(webDir, "permissions-proof-artifacts");
const port = 44773;
const origin = `http://127.0.0.1:${port}`;
await mkdir(outDir, { recursive: true });
const vite = spawn("pnpm", ["exec", "vp", "dev", "--host", "127.0.0.1", "--port", String(port), "--strictPort"], {
  cwd: webDir,
  stdio: ["ignore", "pipe", "pipe"],
  detached: true,
});
let viteOutput = "";
for (const stream of [vite.stdout, vite.stderr]) {
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    viteOutput = `${viteOutput}${chunk}`.slice(-6000);
  });
}

let browser;
try {
  let ready = false;
  for (let attempt = 0; attempt < 90; attempt += 1) {
    if (vite.exitCode !== null) throw Error(`Vite exited early (${vite.exitCode}):\n${viteOutput}`);
    try {
      const response = await fetch(`${origin}/permissions-proof.html`);
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!ready) throw Error("Vite did not become ready");
  browser = await chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
      : {}),
  });
  for (const fixture of [
    {
      key: "granted",
      title: "Granted agent",
      expected: [
        "Works on tasks; can't change the roster.",
        "Writes inside ~/work/demo-team. Also: ~/Downloads.",
        "ActAs: Resend, Vault read: /engineering/github/, Vault write: /turnless/",
        "Board, computer use, preview, remote.run",
      ],
    },
    {
      key: "bare",
      title: "Bare agent",
      expected: [
        "Works on tasks; can't change the roster.",
        "Writes inside ~/work/demo-team.",
        "No secrets or connections granted.",
        "Board, computer use",
      ],
    },
  ]) {
    const page = await browser.newPage({ viewport: { width: 960, height: 760 }, deviceScaleFactor: 1 });
    page.on("pageerror", (error) => process.stderr.write(`PAGE ERROR: ${error.stack ?? error.message}\n`));
    page.on("console", (message) => {
      if (message.type() === "error") process.stderr.write(`CONSOLE ERROR: ${message.text()}\n`);
    });
    page.on("response", (response) => {
      if (response.status() >= 400) process.stderr.write(`HTTP ${response.status()}: ${response.url()}\n`);
    });
    await page.goto(`${origin}/permissions-proof.html?agent=${fixture.key}`, { waitUntil: "domcontentloaded" });
    const dialog = page.getByRole("dialog");
    try {
      await dialog.waitFor({ state: "visible", timeout: 5000 });
    } catch (error) {
      throw Error(`No visible dialog for ${fixture.key}. Body: ${(await page.locator("body").innerText()).slice(0, 2000)}\nVite output:\n${viteOutput}\n${error}`);
    }
    const dialogText = await dialog.innerText();
    if (!dialogText.includes(fixture.title)) throw Error(`${fixture.key}: dialog title was not rendered`);
    const section = dialog.getByRole("region", { name: "Permissions" });
    const visibleText = await section.innerText();
    for (const expected of fixture.expected) {
      if (!visibleText.includes(expected)) throw Error(`${fixture.key}: missing expected row text: ${expected}`);
    }
    if (fixture.key === "bare" && /Vault|ActAs|Resend|GitHub/.test(visibleText)) {
      throw Error("bare agent unexpectedly shows a grant name");
    }
    await dialog.screenshot({ path: path.join(outDir, `${fixture.key}.png`) });
    await page.close();
  }
  process.stdout.write(`PASS: two actual AgentPermissionsSection dialog renders and row assertions; ${outDir}\n`);
} finally {
  await browser?.close();
  if (vite.pid) {
    try {
      process.kill(-vite.pid, "SIGTERM");
    } catch {}
    await Promise.race([
      new Promise((resolve) => vite.once("exit", resolve)),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
    if (vite.exitCode === null) {
      try {
        process.kill(-vite.pid, "SIGKILL");
      } catch {}
    }
  }
}
