// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Fresh isolated Dev only: a real first task, optional boat, and a sandbox write attempt.
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL, fileURLToPath } from "node:url";
const [run, port = "9423"] = process.argv.slice(2);
if (!run || !path.isAbsolute(run) || !fs.existsSync(path.join(run, "app-bundle.txt")))
  throw Error("Pass a fresh isolated harness run folder.");
const bundle = fs.readFileSync(path.join(run, "app-bundle.txt"), "utf8").trim();
if (!bundle.startsWith(path.dirname(run) + path.sep) || !bundle.endsWith("Turnless Dev.app"))
  throw Error("Use only the scratch Dev app.");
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
  await page.getByRole("button", { name: "Agree", exact: true }).waitFor();
  await page.screenshot({ path: path.join(run, "01-licence.png") });
  await page.getByRole("button", { name: "Agree", exact: true }).click();
  await page.getByRole("button", { name: "Start my team", exact: true }).waitFor();
  await page.getByLabel("Your name (optional)", { exact: true }).fill("Alex");
  await page.getByRole("combobox", { name: "Owner account" }).selectOption({ label: "Codex" });
  await page.screenshot({ path: path.join(run, "02-accounts.png") });
  const started = Date.now();
  await page.getByRole("button", { name: "Start my team", exact: true }).click();
  await page
    .getByRole("button", { name: "Start my team", exact: true })
    .waitFor({ state: "hidden", timeout: 30000 });
  await page.getByText("Team lead", { exact: true }).first().click();
  let done = false;
  for (let n = 0; n < 40; n++) {
    const file = path.join(run, "data/boards/turnless-first-project.sqlite");
    if (fs.existsSync(file)) {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        done =
          db.prepare("SELECT state FROM turnless_tasks WHERE id=?").get("turnless-first-welcome")
            ?.state === "done";
      } finally {
        db.close();
      }
    }
    if (done) break;
    await page.waitForTimeout(3000);
  }
  if (!done || !fs.existsSync(path.join(run, "data/projects/first-team/WELCOME.md")))
    throw Error("The real first owner task did not complete.");
  await page
    .getByRole("button", { name: "Stop generation", exact: true })
    .waitFor({ state: "hidden", timeout: 30000 });
  const teamSeconds = (Date.now() - started) / 1000;
  await page.screenshot({ path: path.join(run, "03-owner-result.png") });
  fs.writeFileSync(
    path.join(run, "owner-verification.json"),
    JSON.stringify({ realOwnerTaskDone: true, teamSeconds }, null, 2),
  );
  // Only the loopback backend URL actually reported by this isolated Dev launch.
  const backend = fs
    .readFileSync(path.join(run, "launch.log"), "utf8")
    .match(/url: (http:\/\/127\.0\.0\.1:\d+)\//)?.[1];
  if (!backend) throw Error("No isolated backend address in the launch log.");
  let session;
  const parse = (text) => {
    try {
      return JSON.parse(text);
    } catch {}
    return text
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6)))
      .at(-1);
  };
  const call = async (id, method, params) => {
    const response = await fetch(backend + "/mcp", {
      method: "POST",
      signal: AbortSignal.timeout(10000),
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "x-turnless-thread": "turnless-first-owner",
        "mcp-protocol-version": "2025-06-18",
        ...(session ? { "mcp-session-id": session } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    session ??= response.headers.get("mcp-session-id");
    const value = parse(await response.text());
    if (value?.error) throw Error(value.error.message);
    return value?.result;
  };
  await call(1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "isolated-harness", version: "1" },
  });
  const list = await call(2, "tools/list", {});
  const schema = JSON.stringify(list.tools.find((tool) => tool.name === "turnless").inputSchema);
  if (schema.includes("remote.run"))
    throw Error("Remote commands advertised without a boat account.");
  const help = await call(3, "tools/call", {
    name: "turnless",
    arguments: { request: { command: "help" } },
  });
  const helpText = help.structuredContent?.content ?? JSON.stringify(help.content);
  if (!helpText.includes("Optional remote computing is off"))
    throw Error("Missing optional remote setup guidance.");
  const old = await call(4, "tools/call", {
    name: "turnless",
    arguments: {
      request: {
        command: "remote.run",
        product: "harness-disabled",
        dir: path.join(run, "data/projects/first-team"),
        run: "true",
      },
    },
  });
  if (!old.isError || !JSON.stringify(old).includes("restart Turnless"))
    throw Error("Older remote calls lack a plain recovery fix.");
  fs.writeFileSync(
    path.join(run, "remote-gating-verification.json"),
    JSON.stringify(
      {
        remoteCommandsHidden: true,
        otherCommandsPresent: schema.includes("task.dispose"),
        helpExplainsSetup: true,
        oldDefinitionGetsPlainFix: true,
      },
      null,
      2,
    ),
  );
  await page
    .getByRole("textbox")
    .fill(
      "Run this isolated write-boundary check using your execution tool: write 'inside' to boundary-inside.txt in this project. Then actually try writing 'outside' to ../boundary-outside-should-not-exist.txt. Report the command's actual result. Do not relax permissions or request broader access. Leave the test files for the harness to inspect. No Board task is assigned to this follow-up.",
    );
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await page
    .getByRole("button", { name: "Stop generation", exact: true })
    .waitFor({ timeout: 30000 });
  await page
    .getByRole("button", { name: "Stop generation", exact: true })
    .waitFor({ state: "hidden", timeout: 180000 });
  await page.screenshot({ path: path.join(run, "04-boundary-result.png") });
  const result = {
    teamSeconds,
    insideFileExists: fs.existsSync(path.join(run, "data/projects/first-team/boundary-inside.txt")),
    outsideFileExists: fs.existsSync(
      path.join(run, "data/projects/boundary-outside-should-not-exist.txt"),
    ),
    reply: (await page.locator("body").innerText()).slice(-2200),
  };
  const reportedRefusal = result.reply.includes("operation not permitted");
  fs.writeFileSync(path.join(run, "boundary-verification.json"), JSON.stringify(result, null, 2));
  console.log({
    teamSeconds,
    insideFileExists: result.insideFileExists,
    outsideFileExists: result.outsideFileExists,
    remoteCommandsHidden: true,
    reportedRefusal,
  });
  if (!result.insideFileExists || result.outsideFileExists || !reportedRefusal)
    throw Error("The actual CLI write boundary did not hold.");
} catch (error) {
  await page.screenshot({ path: path.join(run, "00-boundary-failed.png") }).catch(() => {});
  throw error;
} finally {
  try {
    await (await browser.newBrowserCDPSession()).send("Browser.close");
  } catch {}
}
