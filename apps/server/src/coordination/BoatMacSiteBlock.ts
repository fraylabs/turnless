// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";

import {
  readComputerUsePurposeConfigAtPath,
  type ComputerUsePurposeConfig,
} from "../mcp/toolkits/board/computerUsePurposeConfig.ts";

/**
 * Sites with runsOn "mac" or "turnless-browser" are signed into only on the user's Mac (agent profile
 * Chrome or Turnless's own browser): Boat IPs can get those accounts
 * flagged. Every Boat machine (remote.run jobs and computer_* desktops) points their own hosts at a
 * refusing loopback address, and its browsers refuse their start pages, so a forgotten instruction
 * can't load them. Jobs have passwordless sudo, so a job could undo this for itself; each job's
 * preparation writes it again.
 */

export interface BlockedMacHost {
  readonly host: string;
  readonly site: string;
}

/** Shared hosts that Mac-only sites list but builds and other pages need: captcha, git and Electron downloads, APIs. */
const SHARED_HOSTS = new Set([
  "www.google.com",
  "github.com",
  "api.github.com",
  "challenges.cloudflare.com",
  "api.cloudflare.com",
]);
const APPLE_HOSTS = ["appstoreconnect.apple.com", "idmsa.apple.com"];
const hostOf = (url: string) => new URL(url).hostname.toLowerCase();
const macOnly = (site: { readonly runsOn?: string }) =>
  site.runsOn === "mac" || site.runsOn === "turnless-browser";

/**
 * Each Mac-only site's own hosts: its start page and the allowed origins on the start page's domain,
 * minus shared hosts and anything a Boat-allowed site needs. `browserOnly` holds Mac-only start pages
 * that stay reachable for builds (github.com) but that browsers on Boat refuse.
 */
export function macOnlySiteHosts(config: ComputerUsePurposeConfig | undefined): {
  readonly network: ReadonlyArray<BlockedMacHost>;
  readonly browserOnly: ReadonlyArray<BlockedMacHost>;
} {
  const sites = Object.entries(config?.sites ?? {});
  const boatAllowed = new Set(
    sites
      .filter(([, site]) => !macOnly(site))
      .flatMap(([, site]) => [site.startUrl, ...site.allowedOrigins].map(hostOf)),
  );
  const network = new Map<string, string>();
  const browserOnly = new Map<string, string>();
  const add = (host: string, site: string) => {
    if (boatAllowed.has(host) || network.has(host)) return;
    if (!SHARED_HOSTS.has(host)) network.set(host, site);
  };
  for (const [id, site] of sites) {
    if (!macOnly(site)) continue;
    const start = hostOf(site.startUrl);
    const domain = start.split(".").slice(-2).join(".");
    for (const host of [start, ...site.allowedOrigins.map(hostOf)])
      if (host === domain || host.endsWith(`.${domain}`)) add(host, id);
    if (SHARED_HOSTS.has(start) && !boatAllowed.has(start) && !browserOnly.has(start))
      browserOnly.set(start, id);
  }
  if (config?.apple?.runsOn === "mac") for (const host of APPLE_HOSTS) add(host, "apple");
  const list = (map: Map<string, string>) =>
    [...map].map(([host, site]) => ({ host, site })).sort((a, b) => a.host.localeCompare(b.host));
  return { network: list(network), browserOnly: list(browserOnly) };
}

let purposeConfigPath: string | undefined;
/** computer-use.json; the server registers it at start. Unregistered (tests) means no block. */
export function registerComputerUsePurposeConfigPath(configPath: string | undefined) {
  purposeConfigPath = configPath;
}

/**
 * Read live for each job and desktop, so a newly added Mac-only site is blocked on the next one. No
 * config file means no Mac-only sites; an unreadable one is reported rather than guessed.
 */
export function liveMacOnlySiteHosts(): ReturnType<typeof macOnlySiteHosts> | "unreadable" | undefined {
  if (!purposeConfigPath || !NodeFS.existsSync(purposeConfigPath)) return undefined;
  const read = readComputerUsePurposeConfigAtPath(purposeConfigPath);
  return read.error ? "unreadable" : macOnlySiteHosts(read.config);
}

const shellWord = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;
const validHost = /^[a-z0-9.-]{1,253}$/;
const validSite = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** Loopback, so a connection is refused at once rather than timing out. */
const REFUSING_ADDRESS = "127.77.0.1";
const BEGIN = "# turnless-mac-only-sites begin";
const END = "# turnless-mac-only-sites end";

/**
 * Bash that rewrites the machine's Mac-only block from the live list: a marked /etc/hosts section,
 * a host-to-site list the job log note reads, and a managed browser policy. Exits 4 if it can't.
 * Leave `browserPolicy` off where Chrome already has a stricter URLBlocklist: a second managed file
 * setting the same policy would replace it.
 */
export function boatMacSiteBlockScript(
  hosts: ReturnType<typeof macOnlySiteHosts>,
  { etc = "/etc", browserPolicy = true }: { readonly etc?: string; readonly browserPolicy?: boolean } = {},
): string {
  for (const entry of [...hosts.network, ...hosts.browserOnly])
    if (!validHost.test(entry.host) || !validSite.test(entry.site))
      throw new Error("invalid Mac-only site host");
  const hostLines = hosts.network.flatMap(({ host, site }) => [
    `${REFUSING_ADDRESS} ${host} # ${site} Mac-only`,
    `::1 ${host} # ${site} Mac-only`,
  ]);
  const listLines = hosts.network.map(({ host, site }) => `${host} ${site}`);
  // A leading dot matches that exact host only, not its subdomains.
  const policy = JSON.stringify({
    URLBlocklist: [...hosts.network, ...hosts.browserOnly].map(({ host }) => `.${host}`),
  });
  const policyDirs = ["chromium/policies/managed", "opt/chrome/policies/managed", "opt/chrome_for_testing/policies/managed"]
    .map((dir) => `${etc}/${dir}`);
  const fail = 'echo "could not block Mac-only sites on this machine, so nothing ran" >&2; exit 4';
  return [
    `macblock_tmp=$(mktemp) || { ${fail}; }`,
    `{ sed ${shellWord(`/^${BEGIN}$/,/^${END}$/d`)} ${shellWord(`${etc}/hosts`)} && printf '%s\\n' ${shellWord(BEGIN)} ${hostLines.map(shellWord).join(" ")} ${shellWord(END)}; } > "$macblock_tmp" || { rm -f "$macblock_tmp"; ${fail}; }`,
    // tee keeps the file's inode: a container's /etc/hosts can be a bind mount that refuses a rename.
    `sudo tee ${shellWord(`${etc}/hosts`)} < "$macblock_tmp" > /dev/null || { rm -f "$macblock_tmp"; ${fail}; }`,
    'rm -f "$macblock_tmp"',
    `printf '%s\\n' ${listLines.length ? listLines.map(shellWord).join(" ") : "''"} | sudo tee ${shellWord(`${etc}/turnless-mac-only-hosts`)} > /dev/null || { ${fail}; }`,
    ...(browserPolicy
      ? [
          `sudo install -d -m 0755 ${policyDirs.map(shellWord).join(" ")} || { ${fail}; }`,
          `printf %s ${shellWord(policy)} | sudo tee ${policyDirs.map((dir) => shellWord(`${dir}/turnless-mac-only-sites.json`)).join(" ")} > /dev/null || { ${fail}; }`,
        ]
      : []),
    `echo "Mac-only sites blocked: ${hosts.network.length} hosts, ${hosts.browserOnly.length} browser-only"`,
  ].join("\n");
}

/**
 * Bash for the end of a failed job: name each blocked Mac-only host its log mentions, so the agent
 * knows the refusal was the Boat block. `$log` is the job's log file.
 */
export function boatMacSiteLogNote(etc = "/etc"): string {
  const list = shellWord(`${etc}/turnless-mac-only-hosts`);
  return [
    `if [ -s ${list} ]; then`,
    `  cut -d' ' -f1 ${list} | grep -v '^$' | grep -o -w -F -f - "$log" 2>/dev/null | sort -u | head -10 | while read -r host; do`,
    `    site=$(awk -v h="$host" '$1 == h { print $2; exit }' ${list})`,
    `    echo "turnless: $host belongs to the Mac-only site $site. Boat machines can't reach Mac-only sites; sign-ins happen on the Mac."`,
    `  done >> "$log"`,
    "fi",
  ].join("\n");
}
