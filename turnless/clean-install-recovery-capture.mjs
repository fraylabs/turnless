// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Deny only a fresh scratch project's creation, then restore it and retry in the same window.
import { cleanInstallProviderLabels } from "./clean-install-provider-labels.mjs";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL, fileURLToPath } from "node:url";

const [run, port = "9423", provider = "Claude"] = process.argv.slice(2);
if (!run || !path.isAbsolute(run) || !fs.existsSync(path.join(run, "app-bundle.txt")))
  throw Error("Pass a fresh isolated harness run folder.");
if (!/^\d+$/.test(port) || !["Codex", "Claude"].includes(provider))
  throw Error("Choose a numeric CDP port and provider Codex or Claude.");
const bundle = fs.readFileSync(path.join(run, "app-bundle.txt"), "utf8").trim();
if (!bundle.startsWith(path.dirname(run) + path.sep) || !bundle.endsWith("Turnless Dev.app"))
  throw Error("Use only a scratch Dev candidate.");
const root = path.join(run, "data");
const projects = path.join(root, "projects");
const receiptFile = path.join(root, "first-team.json");
const boardFile = path.join(root, "boards/turnless-first-project.sqlite");
if (
  !fs.existsSync(root) ||
  fs.realpathSync(root) !== root ||
  fs.existsSync(projects) ||
  fs.existsSync(receiptFile) ||
  fs.existsSync(boardFile)
)
  throw Error("Recovery fixture requires untouched fresh app data.");

const modules = new URL("../node_modules/.pnpm/", import.meta.url);
const installed = fs.readdirSync(modules).find((name) => name.startsWith("playwright-core@"));
if (!installed) throw Error("Install repository dependencies before capturing Electron.");
const { chromium } = await import(
  pathToFileURL(
    path.join(fileURLToPath(modules), installed, "node_modules/playwright-core/index.mjs"),
  )
);
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const context = browser.contexts()[0];
const page = context.pages()[0] ?? (await context.waitForEvent("page", { timeout: 30000 }));
let fixtureCreated = false;
try {
  await page.getByRole("button", { name: "Agree", exact: true }).waitFor();
  await page.getByRole("button", { name: "Agree", exact: true }).click();
  await page.getByRole("button", { name: "Start my team", exact: true }).waitFor();
  await page.getByRole("combobox", { name: "Owner account" }).selectOption({
    label: cleanInstallProviderLabels(provider).agent,
  });
  // No provider folders, existing projects or credentials are changed.
  fs.mkdirSync(projects, { mode: 0o500 });
  fixtureCreated = true;
  let writeDenied = false;
  try {
    fs.accessSync(projects, fs.constants.W_OK);
  } catch {
    writeDenied = true;
  }
  if (!writeDenied) throw Error("This user can still write the permission fixture; aborting.");
  await page.screenshot({ path: path.join(run, "01-before-permission-failure.png") });
  await page.getByRole("button", { name: "Start my team", exact: true }).click();
  const reason =
    "Could not create your project folder. Check disk space and folder permissions, then retry.";
  await page.getByRole("alert").filter({ hasText: reason }).waitFor({ timeout: 30000 });
  const retry = page.getByRole("button", { name: "Retry setup", exact: true });
  await retry.waitFor();
  if (!(await retry.isEnabled())) throw Error("The setup error did not leave Retry available.");
  const pendingReceipt = JSON.parse(fs.readFileSync(receiptFile, "utf8"));
  if (
    pendingReceipt.complete ||
    fs.existsSync(boardFile) ||
    fs.existsSync(path.join(projects, "first-team"))
  )
    throw Error("The failed folder creation unexpectedly created a team.");
  await page.screenshot({ path: path.join(run, "02-permission-error-and-retry.png") });
  fs.chmodSync(projects, 0o700);
  const started = Date.now();
  await retry.click();
  await retry.waitFor({ state: "hidden", timeout: 30000 });
  await page.getByText("Team lead", { exact: true }).first().click();
  let verified;
  for (let attempt = 0; attempt < 40; attempt++) {
    if (fs.existsSync(boardFile)) {
      const db = new DatabaseSync(boardFile, { readOnly: true });
      try {
        const task = db
          .prepare("SELECT state,result FROM turnless_tasks WHERE id=?")
          .get("turnless-first-welcome");
        const next = db
          .prepare("SELECT state FROM turnless_tasks WHERE id=?")
          .get("turnless-first-next");
        const owners = db
          .prepare(
            "SELECT COUNT(*) AS count FROM turnless_agent_roster WHERE role='owner' AND lifecycle='active'",
          )
          .get().count;
        if (task?.state === "done" && next?.state === "waiting")
          verified = { owners, taskResult: task.result };
      } finally {
        db.close();
      }
    }
    if (verified) break;
    await page.waitForTimeout(3000);
  }
  await page
    .getByRole("button", { name: "Stop generation", exact: true })
    .waitFor({ state: "hidden", timeout: 30000 });
  const completeReceipt = JSON.parse(fs.readFileSync(receiptFile, "utf8"));
  const result = {
    provider,
    plainReason: reason,
    retryEnabled: true,
    sameWindow: true,
    sameSelection: JSON.stringify(pendingReceipt.input) === JSON.stringify(completeReceipt.input),
    sameCreatedAt: pendingReceipt.createdAt === completeReceipt.createdAt,
    receiptComplete: completeReceipt.complete === true,
    ownerCount: verified?.owners,
    taskResult: verified?.taskResult,
    welcomeFileExists: fs.existsSync(path.join(projects, "first-team/WELCOME.md")),
    firstDecisionToDo: !!verified,
    retrySeconds: (Date.now() - started) / 1000,
  };
  fs.writeFileSync(path.join(run, "recovery-verification.json"), JSON.stringify(result, null, 2), {
    mode: 0o600,
  });
  await page.screenshot({ path: path.join(run, "03-retry-completed.png") });
  if (
    !result.sameSelection ||
    !result.sameCreatedAt ||
    !result.receiptComplete ||
    result.ownerCount !== 1 ||
    !result.welcomeFileExists ||
    !result.firstDecisionToDo
  )
    throw Error("Retry did not complete exactly one owner and its original welcome task.");
  console.log(result);
} catch (error) {
  await page.screenshot({ path: path.join(run, "00-recovery-failed.png") }).catch(() => {});
  throw error;
} finally {
  if (fixtureCreated && fs.realpathSync(projects) === projects) fs.chmodSync(projects, 0o700);
  try {
    await (await browser.newBrowserCDPSession()).send("Browser.close");
  } catch {}
}
