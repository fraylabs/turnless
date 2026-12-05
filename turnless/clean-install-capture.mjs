// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Capture only the isolated Electron Dev instance. Never drives an external website.
import { cleanInstallProviderLabels } from "./clean-install-provider-labels.mjs";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL, fileURLToPath } from "node:url";
const [
  run,
  port = "9423",
  scenario = "start",
  provider = "Codex",
  displayName = "",
  appearance = "system",
  pick = "",
] = process.argv.slice(2);
if (!run || !path.isAbsolute(run) || !fs.existsSync(path.join(run, "app-bundle.txt")))
  throw Error("Pass the absolute run folder printed by clean-install.sh.");
const bundle = fs.readFileSync(path.join(run, "app-bundle.txt"), "utf8").trim();
if (!bundle.startsWith(path.dirname(run) + path.sep) || !bundle.endsWith("Turnless Dev.app"))
  throw Error("Use only the scratch Dev candidate, never a public or installed app.");
if (!/^\d+$/.test(port) || !["start", "sign-in", "install"].includes(scenario))
  throw Error("Use a numeric CDP port and scenario start, sign-in or install.");
if (!["Codex", "Claude"].includes(provider)) throw Error("Choose Codex or Claude.");
if (!["system", "light", "dark"].includes(appearance))
  throw Error("Choose system, light or dark appearance.");
if (!["", "pick"].includes(pick)) throw Error("Optional final argument is pick.");
const labels = cleanInstallProviderLabels(provider);
const providerLabel = labels.cli;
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
const page = context.pages()[0] ?? (await context.waitForEvent("page", { timeout: 30_000 }));
try {
  // Emulate a Mac appearance preference, retaining the app's actual theme choice.
  if (appearance !== "system") {
    await page.emulateMedia({ colorScheme: appearance });
    await page.reload();
  }
  await page
    .getByRole("button", { name: "Agree", exact: true })
    .or(page.getByRole("button", { name: "Start my team", exact: true }))
    .waitFor();
  if (await page.getByRole("button", { name: "Agree", exact: true }).isVisible()) {
    await page.screenshot({ path: path.join(run, "00-licence.png") });
    await page.getByRole("button", { name: "Agree", exact: true }).click();
  }
  await page.getByRole("button", { name: "Start my team", exact: true }).waitFor();
  await page.waitForTimeout(2500);
  await page.screenshot({ path: path.join(run, "01-accounts.png") });
  if (scenario === "sign-in" || scenario === "install") {
    const account = page.getByRole("heading", { name: labels.agent, exact: true }).locator("../..");
    if (scenario === "install") {
      await account.getByRole("button", { name: labels.install, exact: true }).click();
      await page.screenshot({ path: path.join(run, "02-installing.png") });
      await page
        .getByText(`${providerLabel} installed. Sign in to continue.`, { exact: true })
        .waitFor({ timeout: 120_000 });
      await account.getByRole("button", { name: "Sign in", exact: true }).waitFor();
      await page.screenshot({ path: path.join(run, "03-installed.png") });
      const binary = provider === "Claude" ? "claude" : "codex";
      if (!fs.existsSync(path.join(run, `data/home/.local/bin/${binary}`)))
        throw Error(`Private ${providerLabel} install was not found at its configured path.`);
    }
    await account.getByRole("button", { name: "Sign in", exact: true }).click();
    await page
      .getByRole("button", { name: "Open sign-in page", exact: true })
      .waitFor({ timeout: 30_000 });
    await page.screenshot({ path: path.join(run, "02-sign-in.png") });
    await account.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.getByText("Setup cancelled. You can try again.", { exact: true }).waitFor();
    await page.screenshot({ path: path.join(run, "03-cancelled.png") });
    console.log(
      "Native sign-in reached its browser-page button and was cancelled; browser completion was not tested.",
    );
  } else {
    await page.getByLabel("Your name (optional)", { exact: true }).fill(displayName);
    // Choose the requested existing account explicitly.
    await page
      .getByRole("combobox", { name: "Owner account" })
      .selectOption({ label: labels.agent });
    await page.screenshot({ path: path.join(run, "01-selected-account.png") });
    const started = Date.now();
    await page.getByRole("button", { name: "Start my team", exact: true }).click();
    await page.waitForURL((url) => url.hash === "#/inbox", { timeout: 30_000 });
    await page.screenshot({ path: path.join(run, "02-inbox-arrival.png") });
    // Milestone 3 lands on Inbox. Open the visible Team lead row for its real reply.
    await page.getByText("Team lead", { exact: true }).first().click();
    await page.screenshot({ path: path.join(run, "02-working.png") });
    let done = false;
    let nextQuestion;
    let taskResult;
    for (let elapsed = 0; elapsed < 120_000; elapsed += 3000) {
      const database = path.join(run, "data/boards/turnless-first-project.sqlite");
      if (fs.existsSync(database)) {
        const db = new DatabaseSync(database, { readOnly: true });
        try {
          const welcome = db
            .prepare("SELECT state,result FROM turnless_tasks WHERE id=?")
            .get("turnless-first-welcome");
          done = welcome?.state === "done";
          taskResult = welcome?.result;
          const next = db
            .prepare("SELECT state,question FROM turnless_tasks WHERE id=?")
            .get("turnless-first-next");
          if (next?.state === "waiting" && next.question) nextQuestion = JSON.parse(next.question);
        } finally {
          db.close();
        }
      }
      if (done && nextQuestion) break;
      await page.waitForTimeout(3000);
    }
    if (done)
      await page
        .getByRole("button", { name: "Stop generation", exact: true })
        .waitFor({ state: "hidden", timeout: 30_000 });
    const closeToast = page.locator("[data-sonner-toast] [data-close-button]").first();
    if (await closeToast.isVisible()) await closeToast.click();
    await page.screenshot({ path: path.join(run, "03-result.png") });
    const welcome = path.join(run, "data/projects/first-team/WELCOME.md");
    const visibleText = await page.locator("body").innerText();
    const noHostPaths =
      !visibleText.includes(os.homedir());
    const result = {
      provider,
      displayName,
      appearance,
      renderedAppearance: await page.evaluate(() =>
        document.documentElement.classList.contains("dark") ? "dark" : "light",
      ),
      done,
      taskResult,
      firstDecisionToDo: nextQuestion?.answerer === "human" && nextQuestion.kind === "decision",
      welcomeFileExists: fs.existsSync(welcome),
      noHostPaths,
      observedSeconds: (Date.now() - started) / 1000,
    };
    fs.writeFileSync(path.join(run, "verification.json"), JSON.stringify(result, null, 2));
    console.log(result);
    if (!done || !result.welcomeFileExists || !result.firstDecisionToDo)
      throw Error(
        "Owner's welcome task and first decision To-do were not verified; inspect the screenshots and app logs.",
      );
    if (appearance !== "system" && result.renderedAppearance !== appearance)
      throw Error("The app did not follow the emulated Mac appearance.");
    if (!noHostPaths) throw Error("A private host path is visible in the first-run chat.");
    await page.goto("t3code://app/#/inbox");
    await page.getByText("What should we do first?", { exact: true }).first().waitFor();
    await page.screenshot({ path: path.join(run, "04-first-decision.png") });
    await page.goto("t3code://app/#/outcomes");
    await page.getByRole("region", { name: "Outcomes", exact: true }).waitFor();
    if (!taskResult) throw Error("The completed task has no human-readable result.");
    await page.getByText(taskResult, { exact: true }).first().waitFor();
    await page.screenshot({ path: path.join(run, "05-first-outcome.png") });
    fs.writeFileSync(
      path.join(run, "verification.json"),
      JSON.stringify({ ...result, firstToDoVisible: true, firstOutcomeVisible: true }, null, 2),
    );
    if (pick === "pick") {
      await page.goto("t3code://app/#/inbox");
      await page.getByRole("button", { name: "Start this", exact: true }).click();
      await page.screenshot({ path: path.join(run, "06-pick-started.png") });
      let chosen;
      for (let n = 0; n < 60; n++) {
        const db = new DatabaseSync(path.join(run, "data/boards/turnless-first-project.sqlite"), {
          readOnly: true,
        });
        try {
          chosen = db
            .prepare(
              "SELECT t.state,m.title,t.result FROM turnless_tasks t JOIN messages m ON m.id=t.id WHERE t.id=?",
            )
            .get("turnless-first-next");
        } finally {
          db.close();
        }
        if (chosen?.state === "done") break;
        await page.waitForTimeout(3000);
      }
      if (chosen?.state !== "done" || !chosen.result)
        throw Error("The chosen first task did not finish with a result.");
      await page.goto("t3code://app/#/outcomes");
      await page.getByText(chosen.result, { exact: true }).first().waitFor({ timeout: 15000 });
      await page.screenshot({ path: path.join(run, "07-pick-done.png") });
      const db = new DatabaseSync(path.join(run, "data/boards/turnless-first-project.sqlite"), {
        readOnly: true,
      });
      let rulesFromPick;
      try {
        rulesFromPick = db
          .prepare("SELECT 1 FROM sqlite_schema WHERE name='turnless_decisions'")
          .get()
          ? db
              .prepare("SELECT COUNT(*) AS count FROM turnless_decisions WHERE source=?")
              .get("turnless-first-next").count
          : 0;
      } finally {
        db.close();
      }
      if (rulesFromPick !== 0)
        throw Error("The task choice was incorrectly recorded as a team rule.");
      fs.writeFileSync(
        path.join(run, "pick-verification.json"),
        JSON.stringify({ chosen, done: true, rulesFromPick }, null, 2),
      );
    }
  }
} catch (error) {
  await page.screenshot({ path: path.join(run, "00-capture-failed.png") }).catch(() => {});
  throw error;
} finally {
  const session = await browser.newBrowserCDPSession();
  await session.send("Browser.close").catch(() => {});
}
