// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalTimers:off globalDate:off preferSchemaOverJson:off - a standalone Boat test driver.
// Boat-only check of the bundled agent browser through the real manager and
// extension: Linux, xvfb, local pages on made-up hostnames only (never a real
// site), no sign-ins and no secrets. Run by scripts/agent-browser-boat-check.sh;
// never on a Mac.
//
//   node apps/server/scripts/agent-browser-boat-check.ts <chrome-linux dir> <work dir> <out dir>
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import { AgentBrowserManager } from "../src/agentBrowser/AgentBrowserManager.ts";
import { forbiddenAgentBrowserFlags } from "../src/agentBrowser/argv.ts";
import { AGENT_BROWSER_EXTENSION_ID } from "../src/agentBrowser/extensionId.ts";
import { AGENT_BROWSER_EXTENSION_FILES } from "../src/agentBrowser/extensionSource.ts";
import { companyProfileDir, extensionBuild, originPatterns } from "../src/agentBrowser/profile.ts";
import {
  assertLocalHosts,
  assertLocalUrl,
  localHttps,
  requestHost,
} from "./agent-browser-boat-local.ts";

const [chromeArg, workArg, outArg] = process.argv.slice(2);
if (!chromeArg || !workArg || !outArg)
  throw new Error("usage: <chrome-linux dir> <work dir> <out dir>");
const chromeDir = NodePath.resolve(chromeArg);
const workDir = NodePath.resolve(workArg);
const outDir = NodePath.resolve(outArg);
const executable = NodePath.join(chromeDir, "chrome");
const stateDir = NodePath.join(workDir, "state");
const company = "boat-check";
const profileDir = companyProfileDir(stateDir, company);
NodeFS.mkdirSync(outDir, { recursive: true });

const results: Array<{ check: string; pass: boolean; detail?: unknown }> = [];
const record = (check: string, pass: boolean, detail?: unknown) => {
  results.push({ check, pass, ...(detail === undefined ? {} : { detail }) });
  console.log(
    `${pass ? "PASS" : "FAIL"} ${check}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`,
  );
  // Written after every check so a run cut off by the job timeout still leaves its results.
  NodeFS.writeFileSync(
    NodePath.join(outDir, "results.json"),
    `${JSON.stringify(results, null, 2)}\n`,
  );
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sh = (command: string, args: string[]) =>
  NodeChildProcess.execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
  }).trim();

/** Filled in once the local servers listen. */
const blank = (name: string) => ({ site: name, url: "", allow: [] as string[] });
const SITES = {
  alpha: blank("alpha"),
  beta: blank("beta"),
  // An allowed page that redirects the tab outside the lock, to outside.test.
  escape: blank("escape"),
  // Loopback http, so not via originPatterns.
  cookie: blank("cookie"),
  cookieCheck: blank("cookie-check"),
  // Redirects to widen.test, which a site.put adds to the allow list while the tab is open.
  widen: blank("widen"),
};
let escapeUrl = "";
let outsideOrigin = "";
let widenOrigin = "";
const open = (
  manager: AgentBrowserManager,
  seat: string,
  entry: (typeof SITES)[keyof typeof SITES],
) =>
  manager.open(company, {
    seat,
    title: `${seat} · ${entry.site}`,
    ...entry,
    url: assertLocalUrl(entry.url),
  });

/** The made-up sites: two plain pages, a redirect out of its lock, and where it leads. */
const PAGE_TITLES: Record<string, string> = {
  "alpha.test": "Alpha test page",
  "beta.test": "Beta test page",
  "escape.test": "Escape test page",
  "outside.test": "Outside test page",
  "widen.test": "Widen test page",
};
/** Every request the made-up sites got: what actually loaded, whatever a browser later writes to disk. */
const pageHits: string[] = [];
const localPages = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
  const host = requestHost(request);
  if (!(request.url ?? "").startsWith("/favicon")) pageHits.push(host);
  if (host === "escape.test" && (request.url ?? "").startsWith("/to-widen")) {
    response.writeHead(302, { Location: `${widenOrigin}/` });
    response.end();
    return;
  }
  if (host === "escape.test" && (request.url ?? "").startsWith("/redirect")) {
    response.writeHead(302, { Location: `${outsideOrigin}/` });
    response.end();
    return;
  }
  response.setHeader("Content-Type", "text/html");
  response.end(`<title>${PAGE_TITLES[host] ?? "unknown"}</title><h1>${host}</h1>`);
};

/** Raises one Chromium window (by X id) and grabs the whole xvfb screen. */
async function screenshot(name: string, windowTitle?: string) {
  if (windowTitle) {
    try {
      const ids = sh("xdotool", ["search", "--name", windowTitle]).split("\n").filter(Boolean);
      for (const id of ids) sh("xdotool", ["windowraise", id]);
    } catch {}
    await sleep(500);
  }
  const file = NodePath.join(outDir, `${name}.png`);
  try {
    sh("import", ["-window", "root", file]);
  } catch (error) {
    record(`screenshot ${name}`, false, String(error));
  }
  return file;
}

/** Clicks the middle of the page in the window showing a title, as a person would. */
function clickPage(windowTitle: string) {
  const id = sh("xdotool", ["search", "--name", windowTitle]).split("\n").find(Boolean);
  if (!id) throw new Error(`no window titled ${windowTitle}`);
  // Boat's bare Xvfb has no window manager, so windowactivate refuses; raise and focus directly.
  sh("xdotool", ["windowraise", id]);
  sh("xdotool", ["windowfocus", "--sync", id]);
  sh("xdotool", ["mousemove", "--window", id, "400", "400", "click", "1"]);
}

/** Records that the company browser still has exactly one window. */
async function oneWindow(manager: AgentBrowserManager, stage: string) {
  const seen = await manager.windows(company);
  let xWindows: number | undefined;
  try {
    xWindows = sh("xdotool", ["search", "--onlyvisible", "--class", "chromium"])
      .split("\n")
      .filter(Boolean).length;
  } catch {
    xWindows = 0;
  }
  record(`one window: ${stage}`, seen.windows === 1, { ...seen, xWindows });
  return seen;
}

/** The main browser process for this profile, from its SingletonLock. */
function browserPid(): number | undefined {
  try {
    const target = NodeFS.readlinkSync(NodePath.join(profileDir, "SingletonLock"));
    return Number(target.slice(target.lastIndexOf("-") + 1));
  } catch {
    return undefined;
  }
}
const cmdline = (pid: number) =>
  NodeFS.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
const alive = (pid: number) => NodeFS.existsSync(`/proc/${pid}`);
/** Every process in the browser's process group (renderers, GPU, utilities). */
function groupPids(pgid: number): number[] {
  return NodeFS.readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
    .filter((pid) => {
      try {
        const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
        return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]) === pgid;
      } catch {
        return false;
      }
    });
}

/** A loopback page that sets a persistent cookie and records which requests carried it. */
const cookieRequests: Array<{ path: string; hadCookie: boolean }> = [];
const cookieServer = NodeHttp.createServer((request, response) => {
  const path = (request.url ?? "/").split("?")[0]!;
  cookieRequests.push({
    path,
    hadCookie: /(^|;\s*)turnless_probe=kept(;|$)/.test(request.headers.cookie ?? ""),
  });
  if (path.startsWith("/set"))
    response.setHeader("Set-Cookie", "turnless_probe=kept; Max-Age=86400; Path=/; SameSite=Lax");
  response.setHeader("Content-Type", "text/html");
  const popup = POPUP_PAGES[path];
  response.end(
    popup
      ? `<title>popup probe ${path}</title><style>#go{position:fixed;inset:0;font-size:40px}</style>${popup.replace("OUTSIDE_ORIGIN", outsideOrigin)}`
      : `<title>cookie probe ${path}</title><h1>cookie probe ${path}</h1><script>fetch('/opener'+location.pathname+'/'+(window.opener!==null))</script>`,
  );
});
/** Pages that try to open a second window when clicked anywhere. */
const POPUP_PAGES: Record<string, string> = {
  "/popup-window": `<button id="go" onclick="window.open('/target-window','pop','width=400,height=300')">open</button>`,
  "/popup-link": `<a id="go" href="/target-link" target="_blank" rel="opener">open</a>`,
  // A sign-in style pop-up: opened blank, then sent to its page.
  "/popup-late": `<button id="go" onclick="const w=window.open('','late','width=400,height=300');w.location='/target-late'">open</button>`,
  "/popup-outside": `<button id="go" onclick="window.open('OUTSIDE_ORIGIN/','out','width=400,height=300')">open</button>`,
};
const requested = (path: string) => cookieRequests.some((entry) => entry.path === path);
const sawCookie = (prefix: string) =>
  cookieRequests.some((entry) => entry.path.startsWith(prefix) && entry.hadCookie);

/** Rows from a copy of one of a profile's SQLite files, tab-joined. */
function sqliteRows(profile: string, file: string, query: string): string[] {
  const db = NodePath.join(profile, "Default", file);
  if (!NodeFS.existsSync(db)) return [];
  const copy = NodePath.join(workDir, "sqlite-copy");
  NodeFS.rmSync(copy, { recursive: true, force: true });
  NodeFS.mkdirSync(copy);
  for (const suffix of ["", "-journal", "-wal"])
    if (NodeFS.existsSync(db + suffix))
      NodeFS.copyFileSync(db + suffix, NodePath.join(copy, `db${suffix}`));
  return sh("python3", [
    "-I",
    "-c",
    "import sqlite3,sys;c=sqlite3.connect(sys.argv[1]);print('\\n'.join('\\t'.join(map(str,r)) for r in c.execute(sys.argv[2])))",
    NodePath.join(copy, "db"),
    query,
  ])
    .split("\n")
    .filter(Boolean);
}
/** The probe cookie's metadata. Its value is never read, only the 3-byte encryption version tag. */
const cookieRows = (profile = profileDir) =>
  sqliteRows(
    profile,
    "Cookies",
    "select host_key,name,is_persistent,expires_utc,length(encrypted_value),cast(substr(encrypted_value,1,3) as text) from cookies where name='turnless_probe'",
  );
/** Hosts of every page the profile recorded as visited. Blocked navigations aren't recorded. */
const visitedHosts = (profile = profileDir) => [
  ...new Set(
    sqliteRows(profile, "History", "select url from urls").flatMap((url) => {
      try {
        return [new URL(url).hostname];
      } catch {
        return [];
      }
    }),
  ),
];
/** Which os_crypt keys Local State holds (names only). */
function osCryptKeys(profile = profileDir): string[] {
  try {
    const state = JSON.parse(NodeFS.readFileSync(NodePath.join(profile, "Local State"), "utf8"));
    return Object.keys(state?.os_crypt ?? {});
  } catch {
    return [];
  }
}

/** One upgrade attempt against the manager's socket; returns the HTTP status. */
function upgradeStatus(port: number, query: string, origin: string): Promise<number> {
  return new Promise((resolve) => {
    const request = NodeHttp.request({
      host: "127.0.0.1",
      port,
      path: `/${query}`,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        Origin: origin,
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
      },
    });
    request.on("upgrade", (_response, socket) => {
      socket.destroy();
      resolve(101);
    });
    request.on("response", (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("error", () => resolve(0));
    request.end();
  });
}

async function main() {
  await assertLocalHosts();
  const local = await localHttps(localPages);
  outsideOrigin = local.origin("outside.test");
  widenOrigin = local.origin("widen.test");
  escapeUrl = `${local.origin("escape.test")}/redirect`;
  for (const [name, host] of [
    ["alpha", "alpha.test"],
    ["beta", "beta.test"],
  ] as const)
    Object.assign(SITES[name], {
      url: `${local.origin(host)}/`,
      allow: originPatterns([local.origin(host)]),
    });
  Object.assign(SITES.escape, {
    url: escapeUrl,
    allow: originPatterns([local.origin("escape.test")]),
  });
  Object.assign(SITES.widen, {
    url: `${local.origin("escape.test")}/to-widen`,
    allow: originPatterns([local.origin("escape.test")]),
  });
  await new Promise<void>((resolve) => cookieServer.listen(0, "127.0.0.1", resolve));
  const cookieOrigin = `http://127.0.0.1:${(cookieServer.address() as { port: number }).port}`;
  const cookieAllow = [`^${cookieOrigin.replace(/[.]/g, "\\.")}([/?#]|$)`];
  Object.assign(SITES.cookie, { url: `${cookieOrigin}/set-agent`, allow: cookieAllow });
  Object.assign(SITES.cookieCheck, { url: `${cookieOrigin}/check-agent`, allow: cookieAllow });
  // --- First launch: two seats, as tabs in the company's one window.
  let manager = new AgentBrowserManager({ stateDir, executable });
  const alpha = await open(manager, "seat-one", SITES.alpha);
  await sleep(4000);
  await screenshot("1-seat-one-alpha", "Alpha test page");
  await oneWindow(manager, "first site");
  const beta = await open(manager, "seat-two", SITES.beta);
  await sleep(5000);
  await screenshot("2-seat-two-beta", "Beta test page");
  const again = await open(manager, "seat-one", SITES.alpha);
  record("seats share the one window", alpha.windowId === beta.windowId, {
    alpha: alpha.windowId,
    beta: beta.windowId,
  });
  record("reopening a seat site reuses its tab", again.reused && again.tabId === alpha.tabId);
  await oneWindow(manager, "second seat");

  const escape = await open(manager, "seat-one", SITES.escape);
  record("a seat's second site is in the same window", escape.windowId === alpha.windowId);
  await sleep(8000);
  await screenshot("3-seat-one-escape-blocked", "escape.test");
  await oneWindow(manager, "redirect blocked");

  // --- A site.put that widens the allow list reaches a tab opened before it.
  await open(manager, "seat-two", SITES.widen);
  await sleep(6000);
  const widenBefore = pageHits.includes("widen.test");
  const widened = originPatterns([local.origin("escape.test"), widenOrigin]);
  // Every step carries the site's current list; the scroll itself may land mid-reload.
  await manager
    .page(company, "scroll", {
      seat: "seat-two",
      site: "widen",
      allow: widened,
      x: 10,
      y: 10,
      dx: 0,
      dy: 10,
    } as never)
    .catch(() => {});
  await sleep(6000);
  await screenshot("3b-seat-two-widened", "Widen test page");
  const widenEntry = (await manager.list(company, "seat-two")).find(
    (entry) => entry.site === "widen",
  );
  record(
    "an open tab picks up a widened allow list and loads the page the old one refused",
    !widenBefore && pageHits.includes("widen.test"),
    { widenBefore, origins: widenEntry?.origins },
  );
  await manager.close(company, { seat: "seat-two", site: "widen" });

  // --- Pages that try to open windows: each becomes a tab, or is refused.
  for (const [name, target] of [
    ["popup-window", "/target-window"],
    ["popup-link", "/target-link"],
    ["popup-late", "/target-late"],
    ["popup-outside", undefined],
  ] as const) {
    await open(manager, "seat-one", {
      site: name,
      url: `${cookieOrigin}/${name}`,
      allow: cookieAllow,
    });
    await sleep(3000);
    try {
      clickPage(`popup probe /${name}`);
    } catch (error) {
      record(`clicked ${name}`, false, String(error));
    }
    await sleep(5000);
    await screenshot(`4-${name}`, target ? "cookie probe" : `popup probe /${name}`);
    // A pop-up window that keeps its opener stays a window until its site closes.
    const seen = await manager.windows(company);
    const entry = (await manager.list(company, "seat-one")).find((item) => item.site === name);
    if (target) {
      record(
        `${name} opens as a tab beside its page`,
        entry?.tabs === 2 &&
          requested(target) &&
          (name === "popup-link" || entry.popupsAsTabs >= 1),
        { entry, requested: requested(target) },
      );
      record(
        `${name}: the kept pop-up still has its opener`,
        requested(`/opener${target}/true`) && !requested(`/opener${target}/false`),
        { openerRequests: cookieRequests.filter((item) => item.path.startsWith(`/opener${target}`)) },
      );
    } else
      record(
        "a pop-up outside the site's origins is refused and counted",
        seen.refusedPopups >= 1,
        {
          entry,
          refusedPopups: seen.refusedPopups,
        },
      );
    await manager.close(company, { seat: "seat-one", site: name });
  }
  await oneWindow(manager, "pop-up sites closed");
  const seatOne = await manager.list(company, "seat-one");
  const seatTwo = await manager.list(company, "seat-two");
  const escapeWindow = seatOne.find((entry) => entry.site === "escape");
  record(
    "lists only the caller's windows",
    seatOne.every((entry) => entry.seat === "seat-one") &&
      seatTwo.every((entry) => entry.seat === "seat-two"),
    { seatOne, seatTwo },
  );
  record("the escape tab is still listed under its site", escapeWindow !== undefined, escapeWindow);

  const startRefused = await manager
    .open(company, {
      seat: "seat-two",
      site: "bad",
      title: "seat-two · bad",
      url: `${outsideOrigin}/`,
      allow: SITES.alpha.allow,
    })
    .then(
      () => false,
      (error: Error) => error.message === "start_url_not_allowed",
    );
  record("a start URL outside the site's origins is refused", startRefused);

  // --- Live token and origin refusal on the running socket.
  const config = JSON.parse(
    NodeFS.readFileSync(NodePath.join(profileDir, "turnless-extension", "config.json"), "utf8"),
  );
  const extensionOrigin = `chrome-extension://${AGENT_BROWSER_EXTENSION_ID}`;
  record(
    "socket refuses a connection without the token",
    (await upgradeStatus(config.port, "", extensionOrigin)) === 401,
  );
  record(
    "socket refuses a wrong token",
    (await upgradeStatus(config.port, "?token=wrong", extensionOrigin)) === 401,
  );
  record(
    "socket refuses the right token from another origin",
    (await upgradeStatus(
      config.port,
      `?token=${encodeURIComponent(config.token)}`,
      SITES.alpha.url.replace(/\/$/, ""),
    )) === 403,
  );
  // Another local process can read the token and send the extension's Origin;
  // it still mustn't get the socket, and the browser keeps its connection.
  const takeover = await upgradeStatus(
    config.port,
    `?token=${encodeURIComponent(config.token)}`,
    extensionOrigin,
  );
  const stillAnswers = await manager.list(company, "seat-one").then(
    (sites) => sites.some((entry) => entry.site === "alpha"),
    () => false,
  );
  record(
    "socket refuses a second local client with the right token and origin",
    takeover === 403 && stillAnswers,
    { status: takeover, stillAnswers },
  );

  // --- Command line of every browser process.
  const pid = browserPid();
  record("browser holds the profile lock", pid !== undefined && alive(pid), { pid });
  if (pid !== undefined) {
    const main = cmdline(pid);
    NodeFS.writeFileSync(NodePath.join(outDir, "cmdline.txt"), `${main.join("\n")}\n`);
    const isRoot = process.getuid?.() === 0;
    record(
      "main /proc cmdline has no forbidden flag",
      forbiddenAgentBrowserFlags(main.slice(1), { allowNoSandbox: isRoot }).length === 0,
      main.slice(1),
    );
    const bad = groupPids(pid).flatMap((child) =>
      cmdline(child).filter((arg) =>
        /^--(remote-debugging|enable-automation|headless|user-agent|remote-allow-origins)|AutomationControlled/i.test(
          arg,
        ),
      ),
    );
    record("no child process carries an automation flag", bad.length === 0, {
      processes: groupPids(pid).length,
      bad,
    });
  }

  // --- The extension as Chromium installed it.
  const permissions = installedPermissions();
  record(
    "installed extension has debugger and no nativeMessaging permission",
    permissions !== undefined &&
      permissions.includes("debugger") && !permissions.includes("nativeMessaging"),
    permissions,
  );

  // --- Cookie set, then quit and relaunch. Chromium commits cookies on a 30 s
  // timer and a TERM doesn't flush them (the plain-Chromium control below
  // waits 35 s for that); shutdown closes the windows instead, so Chromium
  // exits the normal way and writes the cookie 5 s after it was set.
  await open(manager, "seat-one", SITES.cookie);
  await sleep(5000);
  // Closing every site keeps the window, on a blank tab.
  for (const seat of ["seat-one", "seat-two"])
    for (const entry of await manager.list(company, seat))
      if (entry.site !== "cookie") await manager.close(company, { seat, site: entry.site });
  await oneWindow(manager, "all but one site closed");
  const stopStarted = Date.now();
  await manager.shutdown();
  const stopSeconds = (Date.now() - stopStarted) / 1000;
  record("shutdown stops the browser", pid === undefined || !alive(pid), {
    seconds: stopSeconds,
  });
  // The TERM fallback only starts after 5 s, so a quicker stop was the window close.
  record("shutdown quits by closing the windows, not TERM", stopSeconds < 5, {
    seconds: stopSeconds,
  });
  const rowsAfterQuit = cookieRows();
  record("cookie written to the profile on quit", rowsAfterQuit.length > 0, {
    rows: rowsAfterQuit,
    osCrypt: osCryptKeys(),
  });
  const hosts = visitedHosts();
  record(
    "a redirect off the site's origins never loads (History)",
    hosts.includes("alpha.test") && !hosts.includes("outside.test"),
    hosts,
  );
  record(
    "a redirect off the site's origins never reaches the outside server",
    pageHits.includes("escape.test") && !pageHits.includes("outside.test"),
    pageHits,
  );

  // --- Plain Chromium beside it: no extension, throwaway profiles. Chromium
  // writes History and cookies on timers, so the controls read the servers'
  // request logs and wait out the cookie store's 30 s commit before the TERM.
  await plainChromium("escape", [escapeUrl], 8000, "Outside test page");
  record(
    "control: plain Chromium follows the same redirect (server hit)",
    pageHits.includes("outside.test"),
    pageHits,
  );
  const plainCookie = await plainChromium(
    "cookie",
    [SITES.cookie.url.replace("-agent", "-plain")],
    35000,
  );
  const plainRowsAfterQuit = cookieRows(plainCookie);
  await plainChromium(
    "cookie",
    [SITES.cookieCheck.url.replace("-agent", "-plain")],
    5000,
    "cookie probe",
    plainCookie,
  );
  record(
    "control: plain Chromium sends the cookie after a TERM and relaunch",
    sawCookie("/check-plain"),
    {
      afterQuit: plainRowsAfterQuit,
      afterRelaunch: cookieRows(plainCookie),
      requests: cookieRequests,
    },
  );

  manager = new AgentBrowserManager({ stateDir, executable });
  await open(manager, "seat-one", SITES.alpha);
  await sleep(4000);
  const rowsBeforeRequest = cookieRows();
  await open(manager, "seat-one", SITES.cookieCheck);
  await sleep(5000);
  await screenshot("9-relaunch-cookie-check", "cookie probe");
  await oneWindow(manager, "after relaunch");
  record("cookie survives quit and relaunch (sent after relaunch)", sawCookie("/check-agent"), {
    requests: cookieRequests,
    beforeRequest: rowsBeforeRequest,
    afterRequest: cookieRows(),
    osCrypt: osCryptKeys(),
  });

  // --- An update: a changed bg.js over this profile must be the code that runs.
  // Chromium keeps an unpacked extension's worker while the manifest version is the
  // same, so an update used to keep running the old worker.
  await manager.shutdown();
  const changedFiles = {
    ...AGENT_BROWSER_EXTENSION_FILES,
    "bg.js": `${AGENT_BROWSER_EXTENSION_FILES["bg.js"]}\n// Boat check: a changed copy.\n`,
  };
  manager = new AgentBrowserManager({ stateDir, executable, extensionFiles: changedFiles });
  const changedOpen = await open(manager, "seat-one", SITES.alpha).then(
    () => "opened",
    (error: { code?: string }) => error.code ?? String(error),
  );
  record(
    "a changed bg.js is the one running after a relaunch over an existing profile",
    changedOpen === "opened",
    {
      changedOpen,
      build: extensionBuild(changedFiles),
      staleRelaunches: manager.staleRelaunches,
      manifestVersion: JSON.parse(
        NodeFS.readFileSync(
          NodePath.join(profileDir, "turnless-extension", "manifest.json"),
          "utf8",
        ),
      ).version,
    },
  );

  // A previous server still owns the profile with a page open.
  const leftover = browserPid();
  const successor = new AgentBrowserManager({ stateDir, executable });
  const refused = await open(successor, "seat-one", SITES.alpha).then(
    () => "opened",
    (error: { code?: string }) => error.code ?? "unknown",
  );
  record(
    "a new server refuses to open while a leftover browser has a page",
    refused === "browser_unavailable" && leftover !== undefined && alive(leftover),
    { refused, leftover },
  );
  await manager.shutdown();
  await open(successor, "seat-one", SITES.alpha);
  const replacement = browserPid();
  record(
    "the next open replaces the leftover after it is quit",
    leftover !== undefined && !alive(leftover) && replacement !== undefined && replacement !== leftover,
    { leftover, replacement, staleRelaunches: successor.staleRelaunches },
  );

  // --- Crash: a status call doesn't relaunch; the next open does, once, no loop.
  if (replacement !== undefined) process.kill(replacement, "SIGKILL");
  await sleep(3000);
  const listedAfterCrash = await successor.list(company, "seat-one").then(
    (sites) => sites.length,
    () => -1,
  );
  const screenshotAfterCrash = await successor
    .page(company, "screenshot", { seat: "seat-one", site: "alpha" })
    .then(
      () => "resolved",
      (error: { code?: string }) => error.code ?? "unknown",
    );
  await sleep(2000);
  const noRelaunch = browserPid();
  record(
    "after a crash, list and page calls don't relaunch the browser",
    listedAfterCrash === 0 &&
      screenshotAfterCrash === "site_not_open" &&
      (noRelaunch === undefined || !alive(noRelaunch)),
    { listedAfterCrash, screenshotAfterCrash, pid: noRelaunch },
  );
  await open(successor, "seat-two", SITES.beta);
  const afterCrash = browserPid();
  record(
    "after a crash the next open relaunches",
    afterCrash !== undefined && afterCrash !== replacement && alive(afterCrash),
    { afterCrash },
  );
  await sleep(3000);
  await oneWindow(successor, "after crash relaunch");
  await successor.shutdown();
  cookieServer.close();
  local.server.close();

  NodeFS.writeFileSync(
    NodePath.join(outDir, "results.json"),
    `${JSON.stringify(results, null, 2)}\n`,
  );
  const failed = results.filter((entry) => !entry.pass).length;
  console.log(`${results.length - failed}/${results.length} checks passed`);
  process.exitCode = failed > 0 ? 1 : 0;
}

function installedPermissions(): string[] | undefined {
  for (const file of ["Secure Preferences", "Preferences"]) {
    try {
      const prefs = JSON.parse(
        NodeFS.readFileSync(NodePath.join(profileDir, "Default", file), "utf8"),
      );
      const entry = prefs?.extensions?.settings?.[AGENT_BROWSER_EXTENSION_ID];
      if (entry) {
        const active = entry.active_permissions ?? entry.granted_permissions ?? {};
        return [...(active.api ?? []), ...(active.manifest_permissions ?? [])].map(String);
      }
    } catch {}
  }
  return undefined;
}

let plainRuns = 0;
/** Plain Chromium with a throwaway profile and no extension, stopped like the manager stops it. */
async function plainChromium(
  name: string,
  urls: string[],
  waitMs: number,
  windowTitle?: string,
  reuseProfile?: string,
): Promise<string> {
  const dir = reuseProfile ?? NodePath.join(workDir, `plain-${name}`);
  NodeFS.mkdirSync(dir, { recursive: true });
  for (const url of urls) assertLocalUrl(url);
  const child = NodeChildProcess.spawn(
    executable,
    [
      `--user-data-dir=${dir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--password-store=basic",
      ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
      ...urls,
    ],
    {
      stdio: "ignore",
      detached: true,
      env: {
        HOME: process.env.HOME ?? workDir,
        PATH: process.env.PATH ?? "",
        DISPLAY: process.env.DISPLAY ?? "",
      },
    },
  );
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  await sleep(waitMs);
  if (windowTitle) await screenshot(`${6 + plainRuns++}-plain-chromium-${name}`, windowTitle);
  child.kill("SIGTERM");
  const graceful = await Promise.race([exited.then(() => true), sleep(10000).then(() => false)]);
  try {
    process.kill(-child.pid!, "SIGKILL");
  } catch {}
  if (!graceful) record(`plain ${name} stopped on TERM`, false);
  await sleep(1000);
  return dir;
}

main().catch((error) => {
  record("driver finished", false, String(error?.stack ?? error));
  NodeFS.writeFileSync(
    NodePath.join(outDir, "results.json"),
    `${JSON.stringify(results, null, 2)}\n`,
  );
  process.exit(1);
});
