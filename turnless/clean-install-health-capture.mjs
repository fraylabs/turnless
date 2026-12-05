// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Actual isolated Electron: no project and no login required. Never touches live data.
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
const [run, port = "9423"] = process.argv.slice(2);
if (!run || !path.isAbsolute(run) || !fs.existsSync(path.join(run, "app-bundle.txt"))) throw Error("Pass an isolated fresh Dev run.");
const bundle = fs.readFileSync(path.join(run, "app-bundle.txt"), "utf8").trim();
if (!bundle.startsWith(path.dirname(run) + path.sep) || !bundle.endsWith("Turnless Dev.app")) throw Error("Use only a scratch Dev bundle.");
if (!/^\d+$/.test(port)) throw Error("Expected numeric CDP port.");
const modules = new URL("../node_modules/.pnpm/", import.meta.url);
const installed = fs.readdirSync(modules).find(name => name.startsWith("playwright-core@"));
const { chromium } = await import(pathToFileURL(path.join(fileURLToPath(modules), installed, "node_modules/playwright-core/index.mjs")));
const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
const context = browser.contexts()[0];
const page = context.pages()[0] ?? await context.waitForEvent("page", { timeout: 30000 });
const catalog = path.join(run, "data/board-view.json");
let original;
const wire = () => page.evaluate(async () => {
  const primary = window.desktopBridge.getLocalEnvironmentBootstraps().find(endpoint => endpoint.id === "primary");
  if (!primary?.httpBaseUrl) throw Error("Local backend is not ready.");
  const url = new URL(primary.httpBaseUrl);
  if (!["127.0.0.1","localhost","[::1]"].includes(url.hostname)) throw Error("Expected loopback only.");
  url.pathname = "/api/turnless/inbox/status";
  url.search = "";
  url.hash = "";
  // Same native local-backend authentication as DeliveryHealth. The token stays
  // inside the app page; it is never returned, logged or persisted by the test.
  const bearer = await window.desktopBridge.getLocalEnvironmentBearerToken();
  const response = await fetch(url.href, { credentials: "omit", headers: { Authorization: `Bearer ${bearer}` } });
  if (!response.ok) throw Error("Native health request failed: " + response.status);
  return response.json();
});
try {
  await page.getByRole("button", { name: "Agree", exact: true }).waitFor();
  await page.getByRole("button", { name: "Agree", exact: true }).click();
  await page.getByRole("button", { name: "Start my team", exact: true }).waitFor();
  original = fs.readFileSync(catalog, "utf8");
  if (JSON.parse(original).projects.length !== 0) throw Error("Requires an empty Board catalog.");
  await page.screenshot({ path: path.join(run, "01-zero-board.png") });
  const started = Date.now();
  const samples = [];
  for (let n = 0; n < 14; n++) {
    const status = await wire();
    const saved = JSON.parse(fs.readFileSync(path.join(run,"data/coordination-status.json"),"utf8"));
    if (status.state !== "off" || status.problems.length || saved.state !== "idle" || Date.now() - Date.parse(saved.updatedAt) > 10000) throw Error("Empty install lost its healthy heartbeat.");
    samples.push({ at: new Date().toISOString(), heartbeat: status.heartbeat, updatedAt: saved.updatedAt });
    await page.waitForTimeout(5000);
  }
  if (samples.at(-1).heartbeat <= samples[0].heartbeat) throw Error("Heartbeat did not advance.");
  await page.screenshot({ path: path.join(run, "02-zero-board-after-minute.png") });
  fs.writeFileSync(catalog, "invalid isolated catalog fixture", {mode:0o600});
  let failed;
  for (let n=0;n<10;n++) { failed = await wire(); if (failed.state === "problem") break; await page.waitForTimeout(1000); }
  if (failed.state !== "problem" || !failed.problems.some(problem => problem.fix?.id === "reload:all")) throw Error("Startup failure was hidden as off or has no retry.");
  const welcome = page.locator("[data-turnless-welcome]");
  await welcome.getByRole("button", {name:"Try again",exact:true}).waitFor({timeout:15000});
  await page.screenshot({path:path.join(run,"03-early-problem-and-retry.png")});
  fs.writeFileSync(catalog, original, {mode:0o600});
  await welcome.getByRole("button", {name:"Try again",exact:true}).click();
  let resumed;
  for (let n=0;n<10;n++) { resumed=await wire(); if(resumed.state === "off" && !resumed.problems.length) break; await page.waitForTimeout(1000); }
  if(resumed.state !== "off" || resumed.problems.length) throw Error("Same-window retry did not recover.");
  await welcome.getByRole("button", {name:"Try again",exact:true}).waitFor({state:"hidden",timeout:15000});
  await page.screenshot({path:path.join(run,"04-recovered-without-restart.png")});
  const result={noProjects:true, noLoginSubmitted:true, samples, healthySeconds:(Date.now()-started)/1000, earlyFailureState:failed.state, earlyFailureReasons:failed.problems.map(problem=>problem.cause), retryVisible:true, recoveredWithoutRestart:true};
  fs.writeFileSync(path.join(run,"health-verification.json"),JSON.stringify(result,null,2),{mode:0o600});
  console.log({healthySeconds:result.healthySeconds, heartbeatAdvanced:true, earlyFailureState:failed.state,recoveredWithoutRestart:true});
} catch(error) {
  await page.screenshot({path:path.join(run,"00-health-capture-failed.png")}).catch(()=>{});
  throw error;
} finally {
  if(original !== undefined) fs.writeFileSync(catalog,original,{mode:0o600});
  await (await browser.newBrowserCDPSession()).send("Browser.close").catch(()=>{});
}
