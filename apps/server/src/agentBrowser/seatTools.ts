import { safeClickMapping, type ClickMapping } from "./clickMapping.ts";
import { generateNewPassword } from "./newPasswordValue.ts";
// @effect-diagnostics globalDate:off - handle and arming lifetimes are plain wall-clock values.
// @effect-diagnostics globalTimers:off - one unref'd save timer per signed-in visit, cleared on close.
// @effect-diagnostics globalConsole:off - unexpected private lookup errors log only a sanitized class and source location.
import * as NodeCrypto from "node:crypto";

import type { ThreadId } from "@t3tools/contracts";

import type { SiteSignInConfig } from "../mcp/toolkits/board/computerUsePurposeConfig.ts";
import { ComputerUseHumanStepRequired, ComputerUseSecretProviderFailure } from "../mcp/toolkits/board/computerUse.ts";
import { AgentBrowserError, type AgentBrowserManager } from "./AgentBrowserManager.ts";
import { originPatterns, siteBrowserId } from "./profile.ts";
import {
  type CardField,
  checkSeatVaultUse,
  mergeSeatTotp,
  mergeSeatBackupCodes,
  readSeatCardField,
  readSeatSession,
  readSeatVault,
  SeatVaultError,
  type SeatVaultRead,
  writeSeatSession,
  writeSeatVault,
} from "./seatVault.ts";

/** One seat acting in its company's agent browser. */
export interface SeatBrowser {
  readonly manager: AgentBrowserManager;
  readonly companyId: string;
  readonly seat: ThreadId;
  readonly seatName: string;
  readonly projectRoot?: string | undefined;
  readonly worktreeRoot?: string | undefined;
  readonly otherWorktreeRoots?: readonly string[] | undefined;
  readonly projectRoots?: readonly string[] | undefined;
  /** The site's current config, read for each step. */
  readonly siteConfig: (site: string) => SiteSignInConfig | undefined;
}

/**
 * The browser a site runs in: the company's own, or the site's own session
 * (`browserProfile`), so its cookies and storage never mix with another site's.
 */
export function browserIdForSite(browser: SeatBrowser, site: string): string {
  return siteBrowserId(browser.companyId, browser.siteConfig(site)?.browserProfile);
}

export type SecretKind =
  | "email"
  | "password"
  | "code"
  | "new-password"
  | "card-number"
  | "card-expiry"
  | "card-cvc"
  | "card-name"
  | "owner-name"
  | "phone"
  | "birth-date"
  | "birth-month"
  | "birth-day"
  | "birth-year";
type CardKind = Extract<SecretKind, `card-${string}`>;

/** Kinds that go only into a password field. */
const passwordKinds = new Set<SecretKind>(["password", "new-password"]);

/** Each card kind: the card item fields it reads, and the one card field it goes into. */
const cardKinds: Record<CardKind, { fields: readonly CardField[]; into: string }> = {
  "card-number": { fields: ["number"], into: "cc-number" },
  "card-expiry": { fields: ["expiryMonth", "expiryYear"], into: "cc-exp" },
  "card-cvc": { fields: ["cvc"], into: "cc-csc" },
  "card-name": { fields: ["cardholder"], into: "cc-name" },
};
const isCardKind = (kind: SecretKind): kind is CardKind => Object.hasOwn(cardKinds, kind);

/** The owner's details (#39): plain vault items the site names; never signs anything in. */
export type BirthDateFormat = "YYYY-MM-DD" | "MM/DD/YYYY" | "DD/MM/YYYY";
const ownerKinds = new Set<SecretKind>(["owner-name", "phone", "birth-date", "birth-month", "birth-day", "birth-year"]);
/** Kinds that only pick one option of a focused dropdown. */
const selectParts: Partial<Record<SecretKind, "month" | "day" | "year">> = { "birth-month": "month", "birth-day": "day", "birth-year": "year" };

/** The value an owner kind fills, from the vault text; the birth date item holds YYYY-MM-DD. */
export function ownerValue(kind: SecretKind, stored: string, format: BirthDateFormat = "YYYY-MM-DD"): string {
  const text = stored.trim();
  if (kind === "owner-name" || kind === "phone") {
    if (!text || text.length > 200 || [...text].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127))
      refuse("vault_value_invalid", `The site's ${kind} item is empty or not one line. Nothing was filled.`);
    return text;
  }
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const [year, month, day] = date ? [date[1]!, date[2]!, date[3]!] : ["", "", ""];
  if (!date || Number(month) < 1 || Number(month) > 12 || Number(day) < 1 || Number(day) > 31)
    refuse("vault_value_invalid", "The site's birthDate item is not a YYYY-MM-DD date. Nothing was filled.");
  if (kind === "birth-month") return String(Number(month));
  if (kind === "birth-day") return String(Number(day));
  if (kind === "birth-year") return year;
  return format === "MM/DD/YYYY" ? `${month}/${day}/${year}` : format === "DD/MM/YYYY" ? `${day}/${month}/${year}` : `${year}-${month}-${day}`;
}

const refuse = (code: string, message: string): never => {
  throw new AgentBrowserError(code, message);
};

function configured(browser: SeatBrowser, site: string): SiteSignInConfig {
  return (
    browser.siteConfig(site) ??
    refuse(
      "site_not_configured",
      `No site "${site}" is configured. computerUse.site.list shows the sites.`,
    )
  );
}

/** Private fills and key capture are only for sites set to sign in here. */
function signsInHere(browser: SeatBrowser, site: string): SiteSignInConfig {
  const config = configured(browser, site);
  if (config.runsOn !== "turnless-browser")
    refuse(
      "site_not_on_turnless_browser",
      `Site "${site}" isn't signed in to in Turnless's agent browser (its runsOn isn't "turnless-browser").`,
    );
  return config;
}

/** The site's allow rules from its current config, so a site.put reaches open tabs. */
function siteAllow(config: SiteSignInConfig, site: string): string[] {
  try {
    return originPatterns(config.allowedOrigins);
  } catch {
    return refuse(
      "site_origin_invalid",
      `Site "${site}" has an allowed origin that isn't an exact https origin.`,
    );
  }
}

/**
 * Where a site's signed-in browser state is kept: <folder>/session beside the
 * account's <folder>/login, or session-<suffix> beside login-<suffix>. A suffix
 * with a hyphen-delimited next segment is reserved for staged passwords and keeps no session.
 * Only sites signed in to here; none signed in to at Google
 * while Google sign-in requires the Chrome route (a Google start page, or Sign in with Google). A site that only
 * embeds Google's CAPTCHA (www.google.com, www.gstatic.com) still keeps its session.
 */
export function sessionPath(config: SiteSignInConfig): string | undefined {
  if (config.runsOn !== "turnless-browser") return undefined;
  const match = /^(\/.+)\/login(-[A-Za-z0-9-]+)?$/.exec(config.vaultPaths.login ?? "");
  if (!match || /(?:^|-)next(?:-|$)/.test(match[2] ?? "")) return undefined;
  const hosts = [config.startUrl, ...config.allowedOrigins].map((url) => {
    try {
      return new URL(url).hostname.toLowerCase();
    } catch {
      return "";
    }
  });
  const start = hosts[0]!;
  if (start === "google.com" || start.endsWith(".google.com")) return undefined;
  if (hosts.includes("accounts.google.com")) return undefined;
  const path = `${match[1]}/session${match[2] ?? ""}`;
  if ([config.vaultPaths.card, config.vaultPaths.code, config.vaultPaths.newPassword].includes(path)) return undefined;
  return path;
}

/** A seat site's visit whose browser state is worth saving: it was signed in or restored. */
interface SessionVisit {
  readonly browser: SeatBrowser;
  readonly site: string;
  signedIn: boolean;
  timer: NodeJS.Timeout | undefined;
  saving?: Promise<unknown>;
  notSavedNoted?: boolean;
}
const visits = new Map<string, SessionVisit>();
const visitKey = (browser: SeatBrowser, site: string) =>
  `${browser.companyId}\u0000${browser.seat}\u0000${site}`;
/** A quiet minute after the last step of a sign-in saves the session. */
export const SESSION_SAVE_DELAY_MS = 60_000;
const SESSION_MAX_BYTES = 1024 * 1024;
// ActAs's limits for a saved session (server/vault-sessions.ts sessionValue).
const SESSION_MAX_COOKIES = 512;
const SESSION_MAX_STORAGE_ITEMS = 512;
const SAME_SITE = new Set(["Strict", "Lax", "None"]);

/** A session step that failed for a reason of our own, as a fixed code. */
class SessionStepError extends Error {
  readonly code: string;
  /** What failed underneath, in fixed words (never page text). */
  readonly detail: string | undefined;
  constructor(code: string, detail?: string) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

/** The browser's own reason for a failed page step, as its fixed code and detail words. */
function browserCause(error: unknown): string | undefined {
  if (!(error instanceof AgentBrowserError) || !/^[a-z0-9_]{1,60}$/.test(error.code))
    return undefined;
  const detail = error.detail?.replace(/[^\w .,:()/-]/g, "").slice(0, 120);
  return detail ? `${error.code}: ${detail}` : error.code;
}

const text = (value: unknown, max: number, empty: boolean, control: boolean): value is string =>
  typeof value === "string" &&
  value.length <= max &&
  (empty || value.length > 0) &&
  !(control ? /[\x00-\x1f\x7f]/ : /\0/).test(value);

/**
 * The exported browser state as ActAs accepts it: what ActAs would refuse is dropped (of two
 * cookies it counts as one, the host-only one is kept), and what still can't be saved fails
 * with a named reason. Only counts leave here, never a name or value.
 */
export function sessionStorageState(
  exported: { cookies: unknown; origins: unknown },
  startUrl: string,
): {
  storageState: { cookies: unknown[]; origins: unknown[] };
  dropped: { cookies: number; storage: number };
} {
  const start = new URL(startUrl);
  const host = start.hostname.toLowerCase();
  const raw = Array.isArray(exported.cookies) ? exported.cookies : [];
  const kept = new Map<string, Record<string, unknown>>();
  let droppedCookies = 0;
  for (const item of raw) {
    const c = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const domain = text(c.domain, 254, false, true)
      ? c.domain.replace(/^\./, "").toLowerCase()
      : "";
    if (
      !text(c.name, 1024, false, true) ||
      !text(c.value, 65536, true, false) ||
      !domain ||
      (domain !== host && (!domain.includes(".") || !host.endsWith(`.${domain}`))) ||
      !text(c.path, 2048, false, true) ||
      !c.path.startsWith("/") ||
      typeof c.expires !== "number" ||
      !Number.isFinite(c.expires) ||
      c.expires < -1 ||
      typeof c.httpOnly !== "boolean" ||
      typeof c.secure !== "boolean" ||
      !SAME_SITE.has(c.sameSite as string) ||
      c.partitionKey !== undefined
    ) {
      droppedCookies++;
      continue;
    }
    const cookie = {
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      expires: c.expires,
      httpOnly: c.httpOnly,
      secure: c.secure,
      sameSite: c.sameSite,
    };
    const key = JSON.stringify([domain, c.path, c.name]);
    const other = kept.get(key);
    droppedCookies += other ? 1 : 0;
    if (!other) kept.set(key, cookie);
    else {
      const hostOnly = !(c.domain as string).startsWith(".");
      if (hostOnly === !(other.domain as string).startsWith("."))
        throw new SessionStepError("session_cookie_duplicate");
      if (hostOnly) kept.set(key, cookie);
    }
  }
  if (kept.size > SESSION_MAX_COOKIES) throw new SessionStepError("session_too_many_cookies");

  const origins: unknown[] = [];
  let droppedStorage = 0;
  for (const item of Array.isArray(exported.origins) ? exported.origins : []) {
    const o = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const items = Array.isArray(o.localStorage) ? o.localStorage : [];
    if (o.origin !== start.origin || origins.length > 0) {
      droppedStorage += items.length;
      continue;
    }
    const names = new Set<string>();
    const localStorage: { name: string; value: string }[] = [];
    for (const entry of items) {
      const e = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
      if (
        !text(e.name, 1024, true, false) ||
        !text(e.value, 65536, true, false) ||
        names.has(e.name)
      ) {
        droppedStorage++;
        continue;
      }
      names.add(e.name);
      localStorage.push({ name: e.name, value: e.value });
    }
    if (localStorage.length > SESSION_MAX_STORAGE_ITEMS)
      throw new SessionStepError("session_too_many_storage_items");
    if (localStorage.length > 0) origins.push({ origin: start.origin, localStorage });
  }
  return {
    storageState: { cookies: [...kept.values()], origins },
    dropped: { cookies: droppedCookies, storage: droppedStorage },
  };
}

/** Only a fixed code (ActAs refusal, browser step, or our own), never a value. */
function failureCode(error: unknown, otherwise: string): string {
  const code =
    error instanceof SessionStepError ||
    error instanceof SeatVaultError ||
    error instanceof AgentBrowserError
      ? error.code
      : "";
  if (!/^[a-z0-9_]{1,60}$/.test(code)) return otherwise;
  if (error instanceof SessionStepError && error.detail) return `${code} (${error.detail})`;
  return error instanceof SeatVaultError && error.reason ? `${code} (ActAs said ${error.reason})` : code;
}

/**
 * A signed-in site that keeps no session (its login path isn't <folder>/login or a
 * login-<suffix> without a reserved next segment, or a
 * site.put changed it mid-visit): note it once and stop treating the visit as one to
 * save, so nothing waits on a save that can never happen (#24).
 */
function notSaved(browser: SeatBrowser, site: string) {
  const visit = visitFor(browser, site);
  visit.signedIn = false;
  if (visit.timer) clearTimeout(visit.timer);
  visit.timer = undefined;
  if (!visit.notSavedNoted)
    browser.manager.note(browserIdForSite(browser, site), browser.seat, site, "session_not_saved", "no_session_path");
  visit.notSavedNoted = true;
}

/**
 * Saves the session and notes why when it fails; a failure is never thrown.
 * Undefined: the site keeps no session, so there was nothing to save.
 */
async function trySave(browser: SeatBrowser, site: string): Promise<true | { failed: string } | undefined> {
  const config = browser.siteConfig(site);
  if (!config || !sessionPath(config)) return void notSaved(browser, site);
  try {
    if (!(await saveSession(browser, site))) return void notSaved(browser, site);
    return true;
  } catch (error) {
    const failed = failureCode(error, "save_failed");
    browser.manager.note(browserIdForSite(browser, site), browser.seat, site, "session_save_failed", failed);
    return { failed };
  }
}

function visitFor(browser: SeatBrowser, site: string): SessionVisit {
  const key = visitKey(browser, site);
  const known = visits.get(key);
  if (known) return known;
  const visit: SessionVisit = { browser, site, signedIn: false, timer: undefined };
  visits.set(key, visit);
  return visit;
}

function scheduleSave(visit: SessionVisit) {
  if (!visit.signedIn) return;
  if (visit.timer) clearTimeout(visit.timer);
  visit.timer = setTimeout(() => {
    visit.timer = undefined;
    void trySave(visit.browser, visit.site);
  }, SESSION_SAVE_DELAY_MS);
  visit.timer.unref?.();
}

function signedIn(browser: SeatBrowser, site: string) {
  const config = browser.siteConfig(site);
  if (!config) return;
  // Signed in, but this site keeps no session: say so once, so it can't hide.
  if (!sessionPath(config)) return notSaved(browser, site);
  const visit = visitFor(browser, site);
  visit.signedIn = true;
  scheduleSave(visit);
}

/** Loads the account's saved session into the browser before the site's first tab opens. */
async function restoreSession(browser: SeatBrowser, site: string, config: SiteSignInConfig) {
  const path = sessionPath(config);
  if (!path) return undefined;
  const open = await browser.manager.list(browserIdForSite(browser, site), browser.seat);
  if (open.some((entry) => entry.site === site)) return undefined;
  const saved = await readSeatSession(browser.seat, path);
  const state = saved?.value.storageState;
  if (!saved || typeof state !== "object" || state === null) return undefined;
  const { cookies, origins } = state as { cookies?: unknown; origins?: unknown };
  const cookiesRestored = await browser.manager.restoreCookies(browserIdForSite(browser, site), { url: config.startUrl, cookies });
  const startOrigin = new URL(config.startUrl).origin;
  const storage = Array.isArray(origins)
    ? (origins as Array<{ origin?: unknown; localStorage?: unknown }>).find(
        (entry) => entry?.origin === startOrigin && Array.isArray(entry.localStorage),
      )
    : undefined;
  return { path, storage: storage?.localStorage as unknown[] | undefined, startOrigin, cookiesRestored: cookiesRestored.restored };
}

/**
 * ActAs refusing this seat the site's account (no grant, a refused bearer, a 4xx
 * such as session_grant_denied), as opposed to an outage or nothing saved yet.
 */
const GRANT_DENIALS = new Set(["vault_auth", "vault_host_grant", "vault_upstream_rejected", "vault_refused"]);
const grantDenied = (error: unknown) =>
  error instanceof SeatVaultError && (GRANT_DENIALS.has(error.code) || !!error.reason?.endsWith("_denied"));

/** ActAs's 403 codes meaning "this seat may not use this item" (vault/use/check). */
const USE_DENIALS = new Set(["seat_vault_denied", "scope_denied", "account_secret_private", "session_grant_denied"]);

/** Opening a site can use its account. Check the grant before touching browser state. */
async function checkSiteGrant(browser: SeatBrowser, site: string, config: SiteSignInConfig) {
  if (config.signIn === "none") return;
  const session = sessionPath(config);
  const login = config.vaultPaths.login;
  const item = session ?? login ?? config.vaultPaths.password;
  try {
    if (item === undefined) throw new SeatVaultError("vault_response_invalid");
    await checkSeatVaultUse(
      browser.seat,
      item,
      session ? "session:use" : "reveal",
      session === undefined && login !== undefined ? "password" : undefined,
    );
  } catch (error) {
    if (error instanceof SeatVaultError && error.code === "vault_host_grant" && USE_DENIALS.has(error.reason ?? ""))
      throw new AgentBrowserError(
        "site_grant_denied",
        `ActAs doesn't grant this seat the account for site "${site}" (403 ${error.reason}). No tab was opened. Stop and ask the ActAs custody owner for the grant.`,
      );
    throw new AgentBrowserError(
      "site_grant_unchecked",
      `ActAs couldn't confirm this seat's grant for site "${site}": ${failureCode(error, "check_failed")}. No tab was opened. Try again later; if it repeats, report it to your administrator.`,
    );
  }
}

/** Opens the site (its start page, or the tab it already has); with a url, also opens that page as the site's new tab. */
export async function openSite(browser: SeatBrowser, site: string, url?: string) {
  const config = configured(browser, site);
  const allow = siteAllow(config, site);
  await checkSiteGrant(browser, site, config);
  // A saved session that can't be loaded just means the seat signs in fresh; why is
  // noted and returned (none saved yet stays silent). ActAs refusing this seat the
  // account opens no tab: the shared profile may still hold another seat's sign-in.
  let restoreFailed: string | undefined;
  let storageRestored = 0;
  const restored = await restoreSession(browser, site, config).catch((error) => {
    if (grantDenied(error))
      throw new AgentBrowserError(
        "site_grant_denied",
        `ActAs doesn't grant this seat the account for site "${site}": ${failureCode(error, "denied")}. No tab was opened. Stop and ask the ActAs custody owner for the grant.`,
      );
    restoreFailed = failureCode(error, "restore_failed");
    browser.manager.note(browserIdForSite(browser, site), browser.seat, site, "session_restore_failed", restoreFailed);
    return undefined;
  });
  const opened = await browser.manager.open(browserIdForSite(browser, site), {
    seat: browser.seat,
    site,
    title: `${browser.seatName} · ${site}`,
    url: config.startUrl,
    allow,
  });
  if (restored) {
    try {
      if (restored.storage?.length) {
        const result = await call<{ written: number }>(browser, "restoreStorage", {
          site,
          origin: restored.startOrigin,
          localStorage: restored.storage,
        });
        if (!Number.isSafeInteger(result.written) || result.written < 0 || result.written > restored.storage.length)
          throw new SessionStepError("restore_failed");
        storageRestored = result.written;
      }
      if (restored.cookiesRestored > 0 || storageRestored > 0) {
        browser.manager.note(browserIdForSite(browser, site), browser.seat, site, "session_restored", restored.path);
        visitFor(browser, site).signedIn = true;
      }
    } catch (error) {
      restoreFailed = failureCode(error, "restore_failed");
      browser.manager.note(browserIdForSite(browser, site), browser.seat, site, "session_restore_failed", restoreFailed);
    }
  }
  if (url !== undefined) await call(browser, "goto", { site, url });
  return {
    site,
    startUrl: config.startUrl,
    reused: opened.reused,
    storageRestored,
    ...(restored && !restoreFailed && (restored.cookiesRestored > 0 || storageRestored > 0) ? { sessionRestored: true } : {}),
    ...(restoreFailed ? { sessionRestore: { failed: restoreFailed } } : {}),
  };
}

/**
 * Saves the site's signed-in browser state to the account's <folder>/session or session-<suffix>:
 * its cookies on the start host or a parent domain and the start origin's
 * localStorage. A revision conflict re-reads once and saves over the newer copy.
 */
export async function saveSession(browser: SeatBrowser, site: string) {
  const visit = visits.get(visitKey(browser, site));
  const previous = visit?.saving;
  const saving = (async () => {
    if (previous) await previous.catch(() => {});
    return saveSessionNow(browser, site);
  })();
  if (visit) visit.saving = saving;
  try {
    return await saving;
  } finally {
    if (visit?.saving === saving) delete visit.saving;
  }
}

async function saveSessionNow(browser: SeatBrowser, site: string) {
  const config = browser.siteConfig(site);
  const path = config && sessionPath(config);
  if (!config || !path) return undefined;
  const exported = await call<{ cookies: unknown[]; origins: unknown[]; userAgent: string }>(
    browser,
    "exportSession",
    { site, url: config.startUrl },
  ).catch((error) => {
    throw new SessionStepError("export_failed", browserCause(error));
  });
  const { storageState, dropped } = sessionStorageState(exported, config.startUrl);
  if (dropped.cookies + dropped.storage > 0)
    browser.manager.note(
      browserIdForSite(browser, site),
      browser.seat,
      site,
      "session_trimmed",
      `${dropped.cookies} cookies, ${dropped.storage} storage items ActAs would refuse`,
    );
  const put = async () => {
    const prior = await readSeatSession(browser.seat, path);
    const oldState = prior?.value.storageState as { origins?: unknown } | undefined;
    const origins = storageState.origins.length ? storageState.origins :
      sessionStorageState({ cookies: [], origins: oldState?.origins }, config.startUrl).storageState.origins;
    const value = {
      version: 1,
      loginPath: config.vaultPaths.login!,
      storageState: { cookies: storageState.cookies, origins },
      userAgent: exported.userAgent,
      egressId: "turnless-browser",
    };
    if (Buffer.byteLength(JSON.stringify(value), "utf8") > SESSION_MAX_BYTES)
      throw new SessionStepError("too_large");
    return writeSeatSession(browser.seat, path, prior?.revision ?? 0, value);
  };
  let revision: number;
  try {
    revision = await put();
  } catch (error) {
    if (!(error instanceof SeatVaultError && error.code === "vault_session_conflict")) throw error;
    revision = await put();
  }
  browser.manager.note(browserIdForSite(browser, site), browser.seat, site, "session_saved", path);
  return { path, revision };
}

/** The seat's own close: a signed-in visit's session is saved first, then its tabs close. */
export async function closeSite(browser: SeatBrowser, site: string) {
  const key = visitKey(browser, site);
  const visit = visits.get(key);
  if (visit?.timer) clearTimeout(visit.timer);
  if (visit) visit.timer = undefined;
  // A failed save never keeps the tabs open; the seat is told how it went.
  const saved = visit?.signedIn ? await trySave(browser, site) : undefined;
  visits.delete(key);
  const closed = await browser.manager.close(browserIdForSite(browser, site), { seat: browser.seat, site });
  return {
    ...closed,
    ...(saved === undefined ? {} : { sessionSaved: saved }),
  };
}

/**
 * Whether an action can take the tab off its page: goto, a click, Enter, or
 * typed text with a line break. A failed save before one of these refuses it,
 * so a navigation never loses the signed-in session.
 */
const canLeavePage = (cmd: string, args: Record<string, unknown>) =>
  cmd === "goto" ||
  cmd === "click" ||
  (cmd === "key" && /enter|return/i.test(String(args.key))) ||
  (cmd === "type" && /[\r\n]/.test(String(args.text)));

const call = async <A>(
  browser: SeatBrowser,
  cmd: string,
  args: { readonly site: string } & Record<string, unknown>,
  signal?: AbortSignal,
) => {
  const visit = visits.get(visitKey(browser, args.site));
  if (visit?.signedIn && ["click", "key", "goto", "select", "type", "upload", "drag"].includes(cmd)) {
    if (visit.timer) clearTimeout(visit.timer);
    visit.timer = undefined;
    const saved = await trySave(browser, args.site);
    // Only an action that can leave the page waits on the save; a form step on
    // the same page goes ahead, and the save is tried again after it.
    if (saved !== undefined && saved !== true && canLeavePage(cmd, args)) throw new AgentBrowserError(
      "save_before_navigation_failed",
      "The session could not be saved before the action; no action was sent.",
      `Session save failed (${saved.failed}); no action was sent.`,
    );
  }
  if (visit?.timer) scheduleSave(visit);
  const payload = { seat: browser.seat, allow: siteAllow(configured(browser, args.site), args.site), ...args };
  const at = browserIdForSite(browser, args.site);
  const result = signal ? await browser.manager.page<A>(at, cmd, payload, signal) : await browser.manager.page<A>(at, cmd, payload);
  if (visit?.signedIn && !visit.timer && cmd !== "exportSession" && cmd !== "restoreStorage") scheduleSave(visit);
  return result;

};

export const screenshot = (browser: SeatBrowser, site: string) =>
  call<{
    data: string;
    width: number;
    height: number;
    origin: string;
    url: string;
    masked: boolean;
    blank: boolean;
    walked: Record<string, number>;
    blocked: Record<string, number>;
    /** Names and counts only, for telling a page still booting from a stuck one. */
    page: Record<string, unknown>;
  }>(browser, "screenshot", { site }).then((shot) => ({ mimeType: "image/png" as const, ...shot }));

export const click = (
  browser: SeatBrowser,
  input: { site: string; x: number; y: number; button?: string },
) =>
  call<{ clicked: boolean; submitted: boolean; target?: string; mapping?: ClickMapping }>(browser, "click", {
    ...input,
    button: input.button ?? "left",
  }).then(result => ({...result, mapping: safeClickMapping(result.mapping) ?? safeClickMapping({requested:[input.x, input.y]})!}));

export const uploadTab = (browser: SeatBrowser, site: string, signal?: AbortSignal) =>
  call<{ origin: string; tabId: number }>(browser, "where", { site }, signal);

export const upload = (browser: SeatBrowser, input: { site: string; x: number; y: number; files: string[]; names: string[]; operationId: string; tabId: number }, signal?: AbortSignal) =>
  call<{ names: string[]; count: number; selectionId: string }>(browser, "upload", input, signal);

export const select = (
  browser: SeatBrowser,
  input: { site: string; x: number; y: number; option: string },
) => call<{ selected: boolean }>(browser, "select", input);

export const key = (browser: SeatBrowser, input: { site: string; key: string; shift?: boolean }) =>
  call<{ pressed: boolean; submitted: boolean }>(browser, "key", {
    site: input.site,
    key: input.key === "Space" ? " " : input.key,
    shift: input.shift === true,
  });

export const scroll = (
  browser: SeatBrowser,
  input: { site: string; x: number; y: number; dx: number; dy: number },
) => call<{ scrolled: boolean }>(browser, "scroll", input);

export const drag = (
  browser: SeatBrowser,
  input: { site: string; x: number; y: number; toX: number; toY: number },
) => call<{ dragged: boolean }>(browser, "drag", input);

export const type = (browser: SeatBrowser, input: { site: string; text: string; mask?: boolean | undefined }) =>
  call<{ typed: boolean }>(browser, "type", input);

interface SecretLease {
  readonly seat: ThreadId;
  readonly site: string;
  readonly kind: SecretKind;
  /** The single vault read, card item or bounded mail lookup for this handle. */
  readonly read: SeatVaultRead | { readonly card: string } | { readonly mailAfter: string };
  readonly expiresAt: number;
  readonly format?: BirthDateFormat;
}
const leases = new Map<string, SecretLease>();

/** The one vault read a kind maps to in the site's config. */
export function secretRead(config: SiteSignInConfig, kind: SecretKind): SeatVaultRead | undefined {
  if (isCardKind(kind)) return undefined;
  const paths = config.vaultPaths;
  if (ownerKinds.has(kind)) {
    const path = kind === "owner-name" ? paths.ownerName : kind === "phone" ? paths.phone : paths.birthDate;
    return path ? { path, action: "read" } : undefined;
  }
  if (kind === "email")
    return paths.login
      ? { path: paths.login, action: "reveal", field: paths.identifierField ?? "email" }
      : paths.identifier
        ? { path: paths.identifier, action: "read" }
        : undefined;
  if (kind === "password")
    return paths.login
      ? { path: paths.login, action: "reveal", field: "password" }
      : paths.password
        ? { path: paths.password, action: "read" }
        : undefined;
  if (kind === "new-password")
    return paths.login && paths.newPassword ? { path: paths.newPassword, action: "read" } : undefined;
  return paths.code
    ? { path: paths.code, action: "read" }
    : paths.login
      ? { path: paths.login, action: "totp:code" }
      : undefined;
}

export function secretCreate(browser: SeatBrowser, input: { site: string; kind: SecretKind; dateFormat?: BirthDateFormat }, provider?: LinkProvider) {
  const config = signsInHere(browser, input.site);
  // Card kinds read only the site's card path; no other kind ever does.
  const read =
    (isCardKind(input.kind)
      ? config.vaultPaths.card
        ? { card: config.vaultPaths.card }
        : undefined
      : input.kind === "code" && !config.vaultPaths.code && config.verification?.kind === "code"
        ? { mailAfter: new Date().toISOString() }
        : secretRead(config, input.kind)) ??
    refuse(
      "vault_field_not_configured",
      `Site "${input.site}" has no vault path for ${input.kind}.`,
    );
  if ("mailAfter" in read && !provider)
    return refuse("code_unavailable", "The configured mail code lookup is unavailable; no email should be requested. Stop and report it.");
  const now = Date.now();
  for (const [handle, lease] of leases) if (lease.expiresAt <= now) leases.delete(handle);
  const handle = NodeCrypto.randomBytes(32).toString("base64url");
  const expiresAt = now + 90_000;
  if (input.dateFormat !== undefined && input.kind !== "birth-date")
    return refuse("date_format_unused", "dateFormat goes only with kind birth-date.");
  leases.set(handle, { seat: browser.seat, site: input.site, kind: input.kind, read, expiresAt,
    ...(input.dateFormat ? { format: input.dateFormat } : {}) });
  return { handle, expiresAt: new Date(expiresAt).toISOString(), kind: input.kind };
}

export async function secretFill(browser: SeatBrowser, handle: string, provider?: LinkProvider, signal?: AbortSignal) {
  const lease = leases.get(handle);
  if (!lease || lease.expiresAt <= Date.now())
    return refuse("handle_unusable", "The handle is missing, expired or already used.");
  if (lease.seat !== browser.seat)
    return refuse("handle_wrong_seat", "This seat does not own the handle.");
  // Used up from here on, whatever happens next; an uncertain fill is never retried.
  leases.delete(handle);
  const config = signsInHere(browser, lease.site);
  const held = await call<{
    tabId: number;
    nonce: string;
    type: string;
    origin: string;
    cardField?: string;
  }>(browser, "holdField", { site: lease.site });
  if (!config.allowedOrigins.includes(held.origin))
    return refuse(
      "origin_not_allowed",
      "The focused field isn't on one of the site's allowed origins.",
    );
  if ((held.type === "password") !== passwordKinds.has(lease.kind))
    return refuse(
      "focused_field_not_supported",
      passwordKinds.has(lease.kind)
        ? "A password goes only into a password field."
        : "Only a password goes into a password field.",
    );
  const nativeBirthDate = held.type === "date";
  if (nativeBirthDate && lease.kind !== "birth-date")
    return refuse("focused_field_not_supported", "Only birth-date can fill a native date field.");
  if (nativeBirthDate && lease.format !== undefined)
    return refuse("date_format_unused", "A native date field always uses YYYY-MM-DD. Create a birth-date handle without dateFormat.");
  const part = selectParts[lease.kind];
  // Birth parts can select an option or go into a split date input.
  const pick = held.type === "select" || held.type === "listbox";
  const digits = part !== undefined && ["text", "number", "tel"].includes(held.type);
  if (pick ? part === undefined : part !== undefined && !digits)
    return refuse(
      "focused_field_not_supported",
      part
        ? `A ${lease.kind} goes only into a focused dropdown, an open list, or a text, number or phone field.`
        : "Only birth-month, birth-day or birth-year picks a dropdown or list option.",
    );
  const card = isCardKind(lease.kind) ? cardKinds[lease.kind] : undefined;
  if (card ? held.cardField !== card.into : held.cardField !== undefined) {
    // The detail names the one box this kind needs; the refusal table adds what to do next.
    const which = card
      ? `A ${lease.kind} goes only into the page's ${card.into} card field.`
      : "Only a card kind goes into a card field.";
    throw new AgentBrowserError("card_field_mismatch", which, which);
  }
  let bytes: Uint8Array | undefined;
  let providerHandle: string | undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let cleanupUnconfirmed = false;
  let failed = true;
  let fillAttempted = false;
  let failureCode: string | undefined;
  try {
    let value: string;
    if ("mailAfter" in lease.read) {
      if (config.verification?.kind !== "code" || !provider)
        return refuse("code_unavailable", "The configured mail code lookup is unavailable; nothing was filled. Stop and report it.");
      signal?.throwIfAborted();
      const remaining = Math.floor((lease.expiresAt - Date.now()) / 1000);
      if (remaining <= 0) return refuse("handle_unusable", "The handle expired before the mail lookup. If the sign-up permits another request, create a new handle and request the email once.");
      const deadline = new AbortController();
      deadlineTimer = setTimeout(() => deadline.abort(), lease.expiresAt - Date.now());
      const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
      const creating = provider.create({ threadId: browser.seat,
        jobId: `turnless-browser-code-${NodeCrypto.randomBytes(18).toString("base64url")}`,
        machineId: "turnless-browser", accountRef: config.accountRef, flow: "site-sign-in",
        // The provider rounds mail-copy lifetimes down to minutes and reserves 15 seconds
        // for cleanup. Keep its lease long enough for the whole browser handle lifetime.
        siteId: lease.site, origin: held.origin, kind: "code", ttlSeconds: Math.ceil((remaining + 15) / 60) * 60,
        codeAfter: lease.read.mailAfter }).then(async (created) => {
          if (combined.aborted) {
            if (!(await provider.revoke(created.providerHandle).catch(() => false)))
              browser.manager.note(browserIdForSite(browser, lease.site), browser.seat, lease.site, "mail_copy_revoke_unconfirmed");
            combined.throwIfAborted();
          }
          providerHandle = created.providerHandle;
          return created;
        });
      let onAbort: (() => void) | undefined;
      try {
        const aborted = new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(combined.reason);
          combined.addEventListener("abort", onAbort, { once: true });
          if (combined.aborted) onAbort();
        });
        await Promise.race([creating, aborted]);
      } catch (cause) {
        if (deadline.signal.aborted) return refuse("handle_unusable", "The mail copy did not finish creating before the handle expired. Nothing was filled; create a new handle and fill again.");
        signal?.throwIfAborted();
        return codeRefusal(browser, lease.site, cause);
      } finally {
        if (onAbort) combined.removeEventListener("abort", onAbort);
      }
      signal?.throwIfAborted();
      const left = lease.expiresAt - Date.now();
      if (left <= 0) return refuse("handle_unusable", "The handle expired before the mail lookup. If the sign-up permits another request, create a new handle and request the email once.");
      bytes = await provider.consume(providerHandle!, combined).catch((cause) => {
        if (deadline.signal.aborted) return refuse("handle_unusable", "The handle expired during the mail lookup. If the sign-up permits another request, create a new handle and request the email once.");
        signal?.throwIfAborted();
        return codeRefusal(browser, lease.site, cause);
      });
      signal?.throwIfAborted();
      if (Date.now() >= lease.expiresAt) return refuse("handle_unusable", "The handle expired during the mail lookup. If the sign-up permits another request, create a new handle and request the email once.");
      value = Buffer.from(bytes).toString("utf8");
    } else {
      value = "card" in lease.read
        ? await cardValue(browser.seat, lease.read.card, card!.fields)
        : ownerKinds.has(lease.kind)
          ? ownerValue(lease.kind, await readSeatVault(browser.seat, lease.read), lease.format)
          : await loginValue(browser, lease, lease.read);
    }
    fillAttempted = true;
    await call(browser, "fillField", { site: lease.site, tabId: held.tabId,
      nonce: held.nonce, origin: held.origin, value, ...(part ? { part } : {}), ...(lease.kind === "code" ? { code: true } : {}), ...(nativeBirthDate ? { nativeBirthDate: true } : {}) });
    failed = false;
  } catch (cause) {
    if (cause instanceof AgentBrowserError && /^(?:[a-z0-9_]{1,60}|CODE_[A-Z_]{1,50})$/.test(cause.code)) failureCode = cause.code;
    throw cause;
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    bytes?.fill(0);
    if (providerHandle && !(await provider!.revoke(providerHandle).catch(() => false))) {
      cleanupUnconfirmed = true;
      browser.manager.note(browserIdForSite(browser, lease.site), browser.seat, lease.site, "mail_copy_revoke_unconfirmed");
      if (failed) signal?.throwIfAborted();
      if (failed) return refuse("mail_copy_revoke_unconfirmed", `The mail copy revoke was not confirmed; ${fillAttempted ? "the fill did not complete or may have landed" : "nothing was filled"}${failureCode ? ` (${failureCode})` : ""}. Stop and report it without retrying.`);
    }
  }
  browser.manager.note(browserIdForSite(browser, lease.site), browser.seat, lease.site, "fill_done", lease.kind);
  if (lease.kind === "new-password") newPasswordFilled.add(visitKey(browser, lease.site));
  if (!card && !ownerKinds.has(lease.kind)) signedIn(browser, lease.site);
  return { filled: true, ...(cleanupUnconfirmed ? { copyCleanup: "unconfirmed" as const } : {}) };
}

/** A card kind's value, every field read before anything is filled; an absent field is refused, never sent empty. */
async function cardValue(seat: ThreadId, path: string, fields: readonly CardField[]) {
  const values: string[] = [];
  for (const field of fields) {
    try {
      values.push(await readSeatCardField(seat, path, field));
    } catch (error) {
      if (error instanceof SeatVaultError && error.code === "vault_field_missing")
        return refuse("card_field_missing", "The card item has no value for this field.");
      throw error;
    }
  }
  if (fields.length !== 2) return values[0]!;
  // The single 'MM / YY' expiry box both Stripe card forms use; filled whole, so it is padded here.
  const [month, year] = values as [string, string];
  if (!/^\d{1,2}$/.test(month) || Number(month) < 1 || Number(month) > 12 || !/^(\d{2}|\d{4})$/.test(year))
    return refuse("card_field_missing", "The card item has no valid expiry month and year.");
  return `${month.padStart(2, "0")} / ${year.slice(-2)}`;
}

async function loginValue(browser: SeatBrowser, lease: SecretLease, leaseRead: SeatVaultRead) {
  const read =
    lease.kind === "new-password"
      ? { ...leaseRead, path: stagingPath(visitKey(browser, lease.site), leaseRead.path) }
      : leaseRead;
  if (lease.kind === "new-password") await ensureNewPassword(browser.seat, read.path);
  return readSeatVault(browser.seat, read);
}

/** Seat sites whose new password was filled since the server started: only those may be saved. */
const newPasswordFilled = new Set<string>();
/**
 * Each seat site's staging path for the rotation in progress, kept until it is
 * saved. ActAs retires a deleted path for good, so every rotation stages at a
 * fresh dated name inside a '-staged' folder next to the configured one; ActAs
 * grants cover a folder's descendants but never a name prefix.
 */
const newPasswordPaths = new Map<string, string>();

function stagingPath(key: string, base: string): string {
  const known = newPasswordPaths.get(key);
  if (known) return known;
  const day = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  const path = `${base}-staged/${day}-${NodeCrypto.randomBytes(3).toString("hex")}`;
  newPasswordPaths.set(key, path);
  return path;
}

/**
 * The site's pending new password: the one already at `path` (so a repeat box
 * gets the same value), else a strong generated one, written with the seat's
 * own ActAs access and read back.
 */
async function ensureNewPassword(seat: ThreadId, path: string) {
  try {
    await readSeatVault(seat, { path, action: "read" });
    return;
  } catch (error) {
    if (!(error instanceof SeatVaultError) || error.code !== "vault_not_found") throw error;
  }
  const generated = generateNewPassword();
  await writeSeatVault(seat, path, generated);
  if ((await readSeatVault(seat, { path, action: "read" })) !== generated)
    throw new SeatVaultError("vault_write_unconfirmed");
}

/** The host provider's password promotion: copy into the login item, verify, delete the pending item. */
export interface PasswordProvider {
  promoteSitePassword?(input: {
    threadId: ThreadId;
    siteId: string;
    pendingPath?: string;
  }): Promise<{ promoted: true; path: string; removed: string }>;
}

/** After the site accepted the new password: it becomes the login item's password. */
export async function passwordSave(
  browser: SeatBrowser,
  provider: PasswordProvider | undefined,
  site: string,
) {
  const config = signsInHere(browser, site);
  if (!config.vaultPaths.login || !config.vaultPaths.newPassword)
    return refuse(
      "password_change_not_configured",
      `Site "${site}" has no new-password vault path, so it has no password change.`,
    );
  const key = visitKey(browser, site);
  const pendingPath = newPasswordPaths.get(key);
  if (!newPasswordFilled.has(key) || !pendingPath)
    return refuse(
      "new_password_not_filled",
      "Fill the new password into the site with browser_secret_fill first.",
    );
  if (!provider?.promoteSitePassword)
    return refuse("password_save_unavailable", "This Turnless has no ActAs vault connection.");
  let result: { promoted: true; path: string; removed: string };
  try {
    result = await provider.promoteSitePassword({
      threadId: browser.seat,
      siteId: site,
      pendingPath,
    });
  } catch {
    return refuse(
      "password_save_failed",
      "ActAs didn't confirm the save. The new password stays in its pending item until a save is confirmed, so try once more; if that fails too, stop.",
    );
  }
  newPasswordFilled.delete(key);
  newPasswordPaths.delete(key);
  return { saved: true, path: result.path };
}

/** The ActAs mail lookup for a site's emailed link or code. */
export interface LinkProvider {
  create(input: {
    threadId: ThreadId;
    jobId: string;
    machineId: string;
    accountRef: string;
    flow: "site-sign-in";
    siteId: string;
    origin: string;
    kind: "verification-link" | "code";
    ttlSeconds: number;
    codeAfter: string;
  }): Promise<{ providerHandle: string }>;
  consume(providerHandle: string, signal?: AbortSignal): Promise<Uint8Array>;
  revoke(providerHandle: string): Promise<boolean>;
}

const LINK_WINDOW_MS = 15 * 60_000;

function codeRefusal(browser: SeatBrowser, site: string, cause: unknown): never {
  const code = (cause as { providerErrorCode?: unknown } | null)?.providerErrorCode;
  // The mail's digits never travel; only how many it had, so the site entry's codeLength can be set to it.
  const codeLength = (cause as { codeLength?: unknown } | null)?.codeLength;
  if (code === "CODE_LENGTH_NOT_ACCEPTED" && typeof codeLength === "number" && Number.isInteger(codeLength) && codeLength >= 4 && codeLength <= 12)
    return refuse(code, `The mail code lookup found a code of ${codeLength} digits that this site's entry does not accept (${code}, length ${codeLength}); nothing was filled. Ask a company admin to set the site's verification.codeLength to ${codeLength}.`);
  if (typeof code === "string" && /^CODE_(NO_MAIL_AFTER|SENDER_UNVERIFIED|SENDER_MISMATCH|SUBJECT_MISMATCH|NO_TEXT_PART|NO_PATTERN_MATCH|MESSAGE_HELD|LENGTH_NOT_ACCEPTED|BEFORE_REQUEST|FROM_FUTURE)$/.test(code))
    return refuse(code, `The mail code lookup did not find a usable code (${code}); nothing was filled. ${code === "CODE_NO_MAIL_AFTER" ? "If the sign-up permits another request, create a new handle and request the email once." : "Stop and report the refusal to the account owner."}`);
  if (cause instanceof ComputerUseHumanStepRequired) {
    const known = ["The configured site sign-in entry, account or exact HTTPS origin is unavailable.",
      "The configured site verification request has no fresh sign-in action or sufficient remaining lifetime.",
      "This site has no matching verified code or link configuration; stop and ask the account owner."];
    const reason = known.includes(cause.message) ? cause.message : "The mail code configuration needs the account owner.";
    return refuse("code_lookup_failed", `${reason} Nothing was filled. Stop and report it.`);
  }
  if (cause instanceof ComputerUseSecretProviderFailure) {
    const category = /^[a-z_]{1,40}$/.test(cause.category) ? cause.category : "unknown";
    const safeCode = typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? `, ${code}` : "";
    return refuse("code_lookup_failed", `The mail code lookup failed (${category}${safeCode}); nothing was filled. Stop and report it.`);
  }
  if (!(cause instanceof Error && (cause.name === "AbortError" || cause.name === "TimeoutError"))) {
    const rawName = cause instanceof Error ? cause.constructor.name : "OtherError";
    const name = /^[A-Za-z][A-Za-z0-9_]{0,60}$/.test(rawName) ? rawName : "OtherError";
    const stack = cause instanceof Error && typeof cause.stack === "string" ? cause.stack : "";
    const at = cause instanceof Error ? stack.indexOf(cause.message) : -1;
    const frames = at < 0 || !(cause instanceof Error) ? "" : stack.slice(at + cause.message.length);
    const frame = frames.match(/(?:^|[\/\\])([A-Za-z0-9_.-]+\.(?:ts|js|mjs|cjs)):(\d{1,6}):(\d{1,6})\b/m);
    const detail = `${name} ${frame ? `${frame[1]}:${frame[2]}:${frame[3]}` : "no frame"}`;
    browser.manager.note(browserIdForSite(browser, site), browser.seat, site, "mail_lookup_bug", detail);
    console.error(`Turnless mail lookup bug: ${detail}`);
    return refuse("code_lookup_failed", `Turnless bug in mail lookup: ${detail}; nothing was filled. Stop and report it; do not retry.`);
  }
  return refuse("code_lookup_failed", "The mail code lookup failed; nothing was filled. Stop and report it.");
}

/** A provider failure as a fixed category and code, never mail or link text. */
function linkRefusal(cause: unknown): never {
  if (cause instanceof AgentBrowserError) throw cause;
  const fields = (cause ?? {}) as { category?: unknown; providerErrorCode?: unknown; providerErrorName?: unknown };
  const category =
    typeof fields.category === "string" && /^[a-z_]{1,40}$/.test(fields.category)
      ? fields.category
      : "unknown";
  const code =
    typeof fields.providerErrorCode === "string" && /^[A-Z0-9_]{1,40}$/.test(fields.providerErrorCode)
      ? `, ${fields.providerErrorCode}`
      : "";
  const name =
    typeof fields.providerErrorName === "string" && ["TimeoutError", "AbortError", "TypeError"].includes(fields.providerErrorName)
      ? `, ${fields.providerErrorName}`
      : "";
  return refuse("link_failed", `The mail link lookup failed (${category}${code}${name}); nothing was opened.`);
}

/** Opens the site's newest emailed link from the last 15 minutes as its new tab; the URL is never returned or logged. */
export async function secretOpenLink(
  browser: SeatBrowser,
  provider: LinkProvider | undefined,
  site: string,
  signal?: AbortSignal,
) {
  const config = signsInHere(browser, site);
  if (config.verification?.kind !== "link")
    return refuse("link_not_configured", `Site "${site}" has no emailed-link lookup configured.`);
  if (!provider)
    return refuse("link_unavailable", "This Turnless has no ActAs custody connection for mail.");
  const { origin } = await call<{ origin: string | null }>(browser, "where", { site });
  if (!origin || !config.allowedOrigins.includes(origin))
    return refuse("origin_not_allowed", "Your tab isn't on one of the site's allowed origins.");
  const { providerHandle } = await provider
    .create({
      threadId: browser.seat,
      jobId: `turnless-browser-${NodeCrypto.randomBytes(18).toString("base64url")}`,
      machineId: "turnless-browser",
      accountRef: config.accountRef,
      flow: "site-sign-in",
      siteId: site,
      origin,
      kind: "verification-link",
      ttlSeconds: 300,
      codeAfter: new Date(Date.now() - LINK_WINDOW_MS).toISOString(),
    })
    .catch(linkRefusal);
  let url: Uint8Array | undefined;
  try {
    signal?.throwIfAborted();
    url = await provider.consume(providerHandle, signal).catch(linkRefusal);
    signal?.throwIfAborted();
    await call(browser, "goto", { site, url: Buffer.from(url).toString("utf8"), privateLink: true });
  } finally {
    url?.fill(0);
    await provider.revoke(providerHandle).catch(() => false);
  }
  browser.manager.note(browserIdForSite(browser, site), browser.seat, site, "link_opened");
  signedIn(browser, site);
  return { opened: true };
}

export const closeTab = (browser: SeatBrowser, site: string) =>
  call<{ closed: boolean; tabsLeft: number }>(browser, "closeNewest", { site });

interface KeyArming {
  readonly site: string;
  readonly origin: string;
  readonly path: string;
  readonly baseline: ReadonlyArray<string>;
  readonly expiresAt: number;
  readonly what: "key" | "totp" | "backup-codes";
  readonly tabId?: number;
}
const armings = new Map<ThreadId, KeyArming>();
const capturesInProgress = new Set<ThreadId>();

/** Matches ActAs's supported SHA1, six-digit, 30-second TOTP profile. */
function validEnrollmentTotp(value: string): boolean {
  let seed = value;
  if (value.startsWith("otpauth://")) {
    let uri: URL;
    try { uri = new URL(value); } catch { return false; }
    if (uri.protocol !== "otpauth:" || uri.hostname !== "totp" || uri.username || uri.password || uri.hash) return false;
    const allowed = new Set(["secret", "issuer", "algorithm", "digits", "period"]);
    for (const key of uri.searchParams.keys()) if (!allowed.has(key) || uri.searchParams.getAll(key).length !== 1) return false;
    if ((uri.searchParams.has("algorithm") && uri.searchParams.get("algorithm") !== "SHA1") ||
        (uri.searchParams.has("digits") && uri.searchParams.get("digits") !== "6") ||
        (uri.searchParams.has("period") && uri.searchParams.get("period") !== "30")) return false;
    try {
      const name = decodeURIComponent(uri.pathname.slice(1));
      const colon = name.indexOf(":");
      const prefix = colon < 0 ? "" : name.slice(0, colon);
      const issuer = uri.searchParams.get("issuer") ?? prefix;
      if ((prefix && prefix !== issuer) || issuer.length > 160 || (colon < 0 ? name : name.slice(colon + 1)).length > 160 || /[\x00-\x1f\x7f]/.test(name + issuer)) return false;
    } catch { return false; }
    seed = uri.searchParams.get("secret") ?? "";
  }
  if (seed.length > 1024 || !/^[A-Z2-7]+={0,6}$/i.test(seed)) return false;
  const raw = seed.toUpperCase().replace(/=+$/, "");
  let bits = 0, valueBits = 0, bytes = 0;
  for (const char of raw) { valueBits = (valueBits << 5) | "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(char); bits += 5; if (bits >= 8) { bits -= 8; bytes++; } }
  return bytes >= 10 && (!bits || (valueBits & ((1 << bits) - 1)) === 0);
}

const validVaultPath = (path: string) =>
  /^\/[A-Za-z0-9._/-]{1,240}$/.test(path) &&
  !path.includes("..") &&
  !path.includes("//") &&
  !path.endsWith("/") &&
  // A key capture never writes to payment items.
  !/(?:^|\/)payments(?:\/|$)/i.test(path) &&
  !/payment-card/i.test(path);

export async function keyCaptureArm(browser: SeatBrowser, input: { site: string; path: string; what?: "key" | "totp" | "backup-codes" }) {
  const config = signsInHere(browser, input.site);
  const what = input.what ?? "key";
  if (capturesInProgress.has(browser.seat)) return refuse("key_capture_busy", "A capture is already being saved.");
  capturesInProgress.add(browser.seat);
  try {
  if (what !== "key" && (!config.vaultPaths.login || input.path !== config.vaultPaths.login))
    return refuse("vault_path_invalid", "Use this site's configured login item for enrollment capture.");
  if (!validVaultPath(input.path))
    return refuse(
      "vault_path_invalid",
      "Use a canonical absolute ActAs vault path; payment paths are refused.",
    );
  const { origin } = await call<{ origin: string | null }>(browser, "where", { site: input.site });
  if (!origin || !config.allowedOrigins.includes(origin))
    return refuse("origin_not_allowed", "Your tab isn't on one of the site's allowed origins.");
  armings.delete(browser.seat);
  const expiresAt = Date.now() + 20 * 60_000;
  const { fingerprints, tabId } = await call<{ fingerprints: string[]; tabId?: number }>(browser, what === "key" ? "scanKeys" : "scanEnrollment", {
    site: input.site,
    origin,
    ...(what === "key" ? {} : {what, expiresAt}),
  });
  if (what !== "key" && (!Number.isSafeInteger(tabId) || Number(tabId) < 0)) return refuse("page_unavailable", "The enrollment tab could not be identified.");
  armings.set(browser.seat, {
    site: input.site,
    origin,
    path: input.path,
    baseline: fingerprints,
    expiresAt,
    what,
    ...(what === "key" ? {} : {tabId}),
  });
  browser.manager.note(browserIdForSite(browser, input.site), browser.seat, input.site, "key_capture_armed");
  return { armed: true, expiresAt: new Date(expiresAt).toISOString() };
  } finally { capturesInProgress.delete(browser.seat); }
}

export async function keyCapture(browser: SeatBrowser, site: string) {
  const armed = armings.get(browser.seat);
  if (!armed || armed.expiresAt <= Date.now() || armed.site !== site)
    return refuse(
      "key_capture_not_armed",
      "Arm a key capture for this site before the key is shown.",
    );
  signsInHere(browser, site);
  if (capturesInProgress.has(browser.seat)) return refuse("key_capture_busy", "A capture is already being saved.");
  capturesInProgress.add(browser.seat);
  try {
  if (armed.what !== "key") {
    const config = signsInHere(browser, site);
    if (config.vaultPaths.login !== armed.path) return refuse("vault_path_invalid", "The site's login item changed; arm again.");
    const { value } = await call<{ value: unknown }>(browser, "scanEnrollment", {site, origin:armed.origin, what:armed.what, baseline:armed.baseline, tabId:armed.tabId});
    if (armed.what === "totp") {
      if (typeof value !== "string" || value.length > 4096 || !validEnrollmentTotp(value)) return refuse("page_key_not_found", "No usable enrollment secret was found.");
      armings.delete(browser.seat);
      try { await mergeSeatTotp(browser.seat, armed.path, value); }
      catch { return refuse("enrollment_write_uncertain", "The save may have completed; stop and check the login before any retry."); }
      try { await readSeatVault(browser.seat, {path:armed.path, action:"totp:code"}); }
      catch { return refuse("totp_check_failed", "The seed was saved, but its authenticator check failed; stop and report it."); }
    } else {
      if (!Array.isArray(value) || value.length < 1 || value.length > 64 || !value.every(code => typeof code === "string" && code.length >= 6 && code.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9-]*(?: [A-Za-z0-9-]+)?$/.test(code)) || new Set(value).size !== value.length)
        return refuse("page_key_not_found", "No usable recovery-code list was found.");
      armings.delete(browser.seat);
      try { await mergeSeatBackupCodes(browser.seat, armed.path, value); }
      catch (error) {
        if (error instanceof SeatVaultError && error.code === "vault_backup_count_mismatch") throw error;
        return refuse("enrollment_write_uncertain", "The save may have completed; stop and check the login before any retry.");
      }
    }
    browser.manager.note(browserIdForSite(browser, site), browser.seat, site, "key_saved", armed.path);
    return {stored:true, path:armed.path};
  }
  // A refused scan (no new key, or several) or a refused vault write keeps the arming.
  const { key: found } = await call<{ key: string }>(browser, "scanKeys", {
    site,
    origin: armed.origin,
    baseline: armed.baseline,
  });
  await writeSeatVault(browser.seat, armed.path, found);
  armings.delete(browser.seat);
  browser.manager.note(browserIdForSite(browser, site), browser.seat, site, "key_saved", armed.path);
  return { stored: true, path: armed.path };
  } finally {
    if (armed.what !== "key") {
      armings.delete(browser.seat);
      await call(browser, "finishEnrollment", {site, tabId:armed.tabId}).catch(() => {});
    }
    capturesInProgress.delete(browser.seat);
  }
}

/** Test hook: a server restart forgets every handle and arming. */
export function resetSeatToolsForTests() {
  leases.clear();
  armings.clear();
  capturesInProgress.clear();
  newPasswordFilled.clear();
  newPasswordPaths.clear();
  for (const visit of visits.values()) if (visit.timer) clearTimeout(visit.timer);
  visits.clear();
}
