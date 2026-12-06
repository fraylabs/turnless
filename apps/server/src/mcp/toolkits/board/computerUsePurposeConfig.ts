// @effect-diagnostics nodeBuiltinImport:off - Read the host-only computer-use config from app userData.
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { BROWSER_PROFILE_SLUG } from "../../../agentBrowser/profile.ts";

/**
 * Where agents sign in: the user's Mac (agent Chrome profile), Turnless's own agent browser, or a throwaway
 * Boat desktop. Unset means throwaway.
 */
export type SiteComputer = "mac" | "turnless-browser" | "throwaway";
const siteComputer = (value: unknown): value is SiteComputer =>
  value === "mac" || value === "turnless-browser" || value === "throwaway";

export type ApplePurposeConfig = {
  readonly accountRef: string;
  readonly runsOn?: SiteComputer;
  readonly vaultPaths: { readonly email: string; readonly password: string };
  readonly codes?: {
    readonly connection: string;
    readonly inboxId: string;
    readonly sender: string;
    readonly subject: string;
  };
};

export type StripeDashboardPurposeConfig = {
  readonly accountRef: string;
  readonly runsOn?: SiteComputer;
  readonly cliProfile: string;
  readonly vaultPaths: {
    /** A single ActAs login item. If present, all sign-in fields come from it. */
    readonly login?: string;
    readonly identifierField?: "email" | "username";
    /** Legacy split-secret paths, retained for existing configurations. */
    readonly email?: string;
    readonly password?: string;
    readonly totpSecret?: string;
    readonly accountId: string;
    readonly testKey: string;
  };
  readonly verificationLink?: {
    readonly connection: string;
    readonly inboxId: string;
    readonly sender: string;
    readonly subject: string;
    readonly urlHost: string;
    readonly urlPathPrefix: string;
  };
};

export type ComputerUseApiKeyConfig = {
  readonly vaultPath: string;
  readonly target: { readonly kind: "app-window"; readonly processName: string };
};

/** A company-configured site profile. This type contains references and policy only, never secrets. */
export type SiteSignInConfig = {
  readonly accountRef: string;
  readonly signIn?: "none";
  readonly runsOn?: SiteComputer;
  readonly startUrl: string;
  readonly allowedOrigins: readonly string[];
  /** Extension IDs the site's browser may load unpacked; listing any turns on Developer mode for that site. */
  readonly unpackedExtensionIds?: readonly string[];
  /**
   * The site's own browser session in Turnless's agent browser: a short slug. Its cookies and
   * storage are kept apart from the company's browser and from other slugs; sites with the
   * same slug share. Unset: the company's browser, as before.
   */
  readonly browserProfile?: string;
  readonly vaultPaths: {
    readonly login?: string;
    readonly identifierField?: "email" | "username";
    readonly identifier?: string;
    readonly password?: string;
    readonly code?: string;
    /** Password change only: where the host generates the new password, beside the login item. Removed after the swap. */
    readonly newPassword?: string;
    /** A card item for a checkout: only browser_secret_fill's card kinds read it, one field at a time. */
    readonly card?: string;
  };
  readonly verification?:
    | { readonly kind: "code"; readonly connection: string; readonly inboxId: string; readonly sender: string; readonly subject?: string;
        /** How many digits the mailed code has: one length (8) or a range ("6-8"), 4..12 digits. Unset means 6. */
        readonly codeLength?: number | string }
    | { readonly kind: "link"; readonly connection: string; readonly inboxId: string; readonly sender: string; readonly subject?: string; readonly urlHost: string; readonly urlPathPrefix: string };
};

/**
 * The owner's details for sign-up forms (#39), set once for the company and used on every site:
 * vault paths of plain items holding the full name, the phone number and the birth date as YYYY-MM-DD.
 */
export type OwnerDetailsConfig = {
  readonly name?: string;
  readonly phone?: string;
  readonly birthDate?: string;
};

export type ComputerUsePurposeConfig = {
  readonly owner?: OwnerDetailsConfig;
  readonly apple?: ApplePurposeConfig;
  readonly stripe?: StripeDashboardPurposeConfig;
  readonly sites?: Readonly<Record<string, SiteSignInConfig>>;
  readonly apiKeys?: Readonly<Record<string, ComputerUseApiKeyConfig>>;
};

export type ComputerUsePurposeConfigRead = {
  readonly path: string;
  readonly config?: ComputerUsePurposeConfig;
  readonly error?: string;
};

const vaultPath = (value: unknown): value is string => typeof value === "string" && /^\/[A-Za-z0-9._/-]{1,240}$/.test(value) && !value.includes("..") && !value.endsWith("/");
const shortName = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(value);
const validSender = (value: unknown): value is string => typeof value === "string" && value.length <= 254 && /^[^\s@]+@(?:[a-z0-9-]+\.)*apple\.com$/i.test(value);
const validSubject = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= 200;
const validStripeSender = (value: unknown): value is string => typeof value === "string" && value.length <= 254 && /^[^\s@]+@(?:[a-z0-9-]+\.)*stripe\.com$/i.test(value);
const validStripeUrlHost = (value: unknown): value is string => typeof value === "string" && value.length <= 253 &&
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*stripe\.com$/i.test(value);
const validStripeUrlPathPrefix = (value: unknown): value is string => typeof value === "string" && value.length >= 2 && value.length <= 101 && value !== "/" &&
  /^\/[A-Za-z0-9._~/-]+$/.test(value) && !value.split("/").some((segment) => segment === "." || segment === "..");
const apiKeyId = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value);
const appProcessName = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}$/.test(value);
const hasOnlyKeys = (value: Record<string, unknown>, allowed: readonly string[]) => Object.keys(value).every((key) => allowed.includes(key));
const validHttpsOrigin = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length > 300 || value.includes("*")) return false;
  try { const url = new URL(value); return url.protocol === "https:" && url.origin === value && !url.username && !url.password && !url.port; }
  catch { return false; }
};
const validHost = (value: unknown): value is string => typeof value === "string" && value.length <= 253 &&
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(value);
const validAnySender = (value: unknown): value is string => typeof value === "string" && value.length <= 254 &&
  /^[^\s@]+@(?:[a-z0-9-]+\.)*[a-z0-9-]+$/i.test(value);
/** ActAs's mail lookup needs a sender whose domain has a dot, and a subject. */
const validMailSender = (value: unknown): value is string => typeof value === "string" && value.length <= 254 &&
  /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(value) && validAnySender(value);
/** The digits a mailed code may have: one length or an inclusive range, each end 4..12 (ActAs refuses anything else). */
export function parseCodeLength(value: unknown): { readonly min: number; readonly max: number } | undefined {
  const bounded = (n: number) => Number.isInteger(n) && n >= 4 && n <= 12;
  if (typeof value === "number") return bounded(value) ? { min: value, max: value } : undefined;
  if (typeof value !== "string") return undefined;
  const single = /^(\d{1,2})$/.exec(value);
  if (single) return bounded(Number(single[1])) ? { min: Number(single[1]), max: Number(single[1]) } : undefined;
  const range = /^(\d{1,2})-(\d{1,2})$/.exec(value);
  if (!range) return undefined;
  const min = Number(range[1]), max = Number(range[2]);
  return bounded(min) && bounded(max) && min <= max ? { min, max } : undefined;
}
/** The ActAs codePattern for a site's code length: `\d{6}` when unset, `\d{n}` for one length, `\d{a,b}` for a range. */
export function codeLengthPattern(codeLength: unknown): string {
  const length = codeLength === undefined ? { min: 6, max: 6 } : parseCodeLength(codeLength) ?? { min: 6, max: 6 };
  return length.min === length.max ? `\\d{${length.min}}` : `\\d{${length.min},${length.max}}`;
}
/** Whether a returned code has only digits and a length the site's code length accepts. */
export function codeHasAcceptedShape(code: string, codeLength: unknown): boolean {
  const length = codeLength === undefined ? { min: 6, max: 6 } : parseCodeLength(codeLength) ?? { min: 6, max: 6 };
  return new RegExp(`^\\d{${length.min},${length.max}}$`).test(code);
}
/**
 * Why a new site entry's mail verification would fail at ActAs, or undefined.
 * Saved files are still read leniently so an older entry never disables the
 * whole config; only `computerUse.site.put` refuses these.
 */
export function siteVerificationProblem(entry: unknown): string | undefined {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
  const v = (entry as Record<string, unknown>).verification;
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const fields = v as Record<string, unknown>;
  if (!validSubject(fields.subject))
    return "verification.subject is required: put the subject line of the site's verification email (1-200 characters, not the code); no change was made.";
  if (!validMailSender(fields.sender))
    return "verification.sender must be the full sender address with a dotted domain, such as name@example.com; no change was made.";
  if (fields.codeLength !== undefined && (fields.kind !== "code" || parseCodeLength(fields.codeLength) === undefined))
    return "verification.codeLength belongs to a code verification and is one number or min-max of digits, each 4 to 12 (for example 8 or \"6-8\"); no change was made.";
  return undefined;
}
const validSitePathPrefix = (value: unknown): value is string => typeof value === "string" && value.length >= 2 && value.length <= 101 && value !== "/" &&
  /^\/[A-Za-z0-9._~/-]+$/.test(value) && !value.split("/").some((segment) => segment === "." || segment === "..");

function decodeSite(value: unknown): SiteSignInConfig | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const root = value as Record<string, unknown>;
  const noSignIn = root.signIn === "none";
  const paths = root.vaultPaths === undefined && noSignIn ? {} : root.vaultPaths;
  if (!hasOnlyKeys(root, ["accountRef", "signIn", "runsOn", "startUrl", "allowedOrigins", "unpackedExtensionIds", "browserProfile", "vaultPaths", "verification"]) ||
      (root.signIn !== undefined && !noSignIn) ||
      (noSignIn && root.verification !== undefined) ||
      (root.runsOn !== undefined && !siteComputer(root.runsOn)) ||
      (root.browserProfile !== undefined && (typeof root.browserProfile !== "string" || !BROWSER_PROFILE_SLUG.test(root.browserProfile))) ||
      typeof paths !== "object" || paths === null || Array.isArray(paths)) return undefined;
  const p = paths as Record<string, unknown>;
  if (noSignIn && Object.keys(p).length !== 0) return undefined;
  const loginItem = p.login !== undefined;
  const splitPaths = p.identifier !== undefined || p.password !== undefined;
  const folder = (path: string) => path.slice(0, path.lastIndexOf("/") + 1);
  // A new password sits in the login item's own folder, so the seat's grant for the login covers it.
  if (p.newPassword !== undefined && (!loginItem || !vaultPath(p.newPassword) || !vaultPath(p.login) ||
      p.newPassword === p.login || folder(p.newPassword) !== folder(p.login))) return undefined;
  // A card path is never also a login, password, code, staging or session path, so no other kind can read it.
  if (p.card !== undefined && (!vaultPath(p.card) || /^(\/.+)\/session(-[A-Za-z0-9-]+)?$/.test(p.card) ||
      [p.login, p.identifier, p.password, p.code, p.newPassword].includes(p.card) ||
      (typeof p.newPassword === "string" && p.card.startsWith(p.newPassword + "-")))) return undefined;
  // Older files named owner details on each site; they are now set once for the company (`owner`), so these keys are ignored.
  if (!hasOnlyKeys(p, ["login", "identifierField", "identifier", "password", "code", "newPassword", "card", "ownerName", "phone", "birthDate"]) || !shortName(root.accountRef) ||
      !Array.isArray(root.allowedOrigins) || root.allowedOrigins.length < 1 || root.allowedOrigins.length > 32 ||
      !root.allowedOrigins.every(validHttpsOrigin) || new Set(root.allowedOrigins).size !== root.allowedOrigins.length ||
      (!noSignIn && (loginItem
        ? (!vaultPath(p.login) || splitPaths)
        : (!vaultPath(p.identifier) || !vaultPath(p.password) || p.identifierField !== undefined))) ||
      (p.code !== undefined && !vaultPath(p.code)) ||
      (p.identifierField !== undefined && p.identifierField !== "email" && p.identifierField !== "username") || typeof root.startUrl !== "string") return undefined;
  const extensionIds = root.unpackedExtensionIds;
  if (extensionIds !== undefined && (!Array.isArray(extensionIds) || extensionIds.length < 1 || extensionIds.length > 4 ||
      !extensionIds.every((id) => typeof id === "string" && /^[a-p]{32}$/.test(id)) || new Set(extensionIds).size !== extensionIds.length)) return undefined;
  let start: URL;
  try { start = new URL(root.startUrl); } catch { return undefined; }
  if (start.protocol !== "https:" || start.username || start.password || (start.port && start.port !== "443") ||
      !root.allowedOrigins.includes(start.origin)) return undefined;
  let verification: SiteSignInConfig["verification"];
  if (root.verification !== undefined) {
    if (typeof root.verification !== "object" || root.verification === null || Array.isArray(root.verification)) return undefined;
    const v = root.verification as Record<string, unknown>;
    const common = ["kind", "connection", "inboxId", "sender", "subject"];
    const codeLength = v.codeLength === undefined ? undefined : parseCodeLength(v.codeLength) ? v.codeLength as number | string : null;
    if (!shortName(v.connection) || typeof v.inboxId !== "string" || !/^[A-Za-z0-9_-]{8,120}$/.test(v.inboxId) ||
        !validAnySender(v.sender) || (v.subject !== undefined && !validSubject(v.subject))) return undefined;
    if (v.kind === "code" && hasOnlyKeys(v, [...common, "codeLength"]) && codeLength !== null) {
      verification = { kind: "code", connection: v.connection, inboxId: v.inboxId, sender: v.sender,
        ...(typeof v.subject === "string" ? { subject: v.subject } : {}), ...(codeLength !== undefined ? { codeLength } : {}) };
    } else if (v.kind === "link" && hasOnlyKeys(v, [...common, "urlHost", "urlPathPrefix"]) &&
        validHost(v.urlHost) && validSitePathPrefix(v.urlPathPrefix)) {
      verification = { kind: "link", connection: v.connection, inboxId: v.inboxId, sender: v.sender,
        ...(typeof v.subject === "string" ? { subject: v.subject } : {}), urlHost: v.urlHost, urlPathPrefix: v.urlPathPrefix };
    } else return undefined;
  }
  return { accountRef: root.accountRef, ...(noSignIn ? { signIn: "none" as const } : {}), ...(siteComputer(root.runsOn) ? { runsOn: root.runsOn } : {}),
    startUrl: root.startUrl, allowedOrigins: [...root.allowedOrigins],
    ...(extensionIds ? { unpackedExtensionIds: [...extensionIds as string[]] } : {}),
    ...(typeof root.browserProfile === "string" ? { browserProfile: root.browserProfile } : {}),
    vaultPaths: { ...(noSignIn ? {} : loginItem ? { login: p.login as string, ...(p.identifierField ? { identifierField: p.identifierField } : {}) }
      : { identifier: p.identifier as string, password: p.password as string }), ...(typeof p.code === "string" ? { code: p.code } : {}),
      ...(typeof p.newPassword === "string" ? { newPassword: p.newPassword } : {}), ...(typeof p.card === "string" ? { card: p.card } : {}) },
    ...(verification ? { verification } : {}) };
}

function decodeApple(value: unknown): ApplePurposeConfig | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const root = value as Record<string, unknown>;
  const paths = root.vaultPaths;
  const codes = root.codes;
  if (typeof paths !== "object" || paths === null || Array.isArray(paths)) return undefined;
  const p = paths as Record<string, unknown>;
  if (!shortName(root.accountRef) || !vaultPath(p.email) || !vaultPath(p.password) ||
      (root.runsOn !== undefined && !siteComputer(root.runsOn))) return undefined;
  const runsOn = siteComputer(root.runsOn) ? { runsOn: root.runsOn } : {};
  if (codes === undefined) return { accountRef: root.accountRef, ...runsOn, vaultPaths: { email: p.email, password: p.password } };
  if (typeof codes !== "object" || codes === null || Array.isArray(codes)) return undefined;
  const c = codes as Record<string, unknown>;
  if (!shortName(c.connection) || typeof c.inboxId !== "string" || !/^[A-Za-z0-9_-]{8,120}$/.test(c.inboxId) ||
      !validSender(c.sender) || !validSubject(c.subject)) return undefined;
  return { accountRef: root.accountRef, ...runsOn, vaultPaths: { email: p.email, password: p.password },
    codes: { connection: c.connection, inboxId: c.inboxId, sender: c.sender, subject: c.subject } };
}

function decodeStripe(value: unknown): StripeDashboardPurposeConfig | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const root = value as Record<string, unknown>;
  const paths = root.vaultPaths;
  const verificationLink = root.verificationLink;
  if (typeof paths !== "object" || paths === null || Array.isArray(paths)) return undefined;
  const p = paths as Record<string, unknown>;
  const loginItem = p.login !== undefined;
  if (!hasOnlyKeys(p, ["login", "identifierField", "email", "password", "totpSecret", "accountId", "testKey"]) ||
      !shortName(root.accountRef) || !shortName(root.cliProfile) || !vaultPath(p.accountId) || !vaultPath(p.testKey) ||
      (loginItem ? !vaultPath(p.login) : (!vaultPath(p.email) || !vaultPath(p.password) || !vaultPath(p.totpSecret))) ||
      (p.email !== undefined && !vaultPath(p.email)) || (p.password !== undefined && !vaultPath(p.password)) ||
      (p.totpSecret !== undefined && !vaultPath(p.totpSecret)) ||
      (p.identifierField !== undefined && p.identifierField !== "email" && p.identifierField !== "username") ||
      (root.runsOn !== undefined && !siteComputer(root.runsOn))) return undefined;
  if (verificationLink !== undefined && (typeof verificationLink !== "object" || verificationLink === null || Array.isArray(verificationLink))) return undefined;
  const link = verificationLink as Record<string, unknown> | undefined;
  if (link && (!shortName(link.connection) || typeof link.inboxId !== "string" || !/^[A-Za-z0-9_-]{8,120}$/.test(link.inboxId) ||
      !validStripeSender(link.sender) || !validSubject(link.subject) || !validStripeUrlHost(link.urlHost) ||
      !validStripeUrlPathPrefix(link.urlPathPrefix))) return undefined;
  return { accountRef: root.accountRef, ...(siteComputer(root.runsOn) ? { runsOn: root.runsOn } : {}), cliProfile: root.cliProfile,
    vaultPaths: { ...(loginItem ? { login: p.login as string, ...(p.identifierField ? { identifierField: p.identifierField as "email" | "username" } : {}) }
      : { email: p.email as string, password: p.password as string, totpSecret: p.totpSecret as string }),
      accountId: p.accountId, testKey: p.testKey },
    ...(link ? { verificationLink: { connection: link.connection as string, inboxId: link.inboxId as string,
      sender: link.sender as string, subject: link.subject as string, urlHost: link.urlHost as string,
      urlPathPrefix: link.urlPathPrefix as string } } : {}) };
}

function decodeApiKey(value: unknown): ComputerUseApiKeyConfig | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const root = value as Record<string, unknown>;
  const target = root.target;
  if (!vaultPath(root.vaultPath) || typeof target !== "object" || target === null || Array.isArray(target)) return undefined;
  const t = target as Record<string, unknown>;
  if (t.kind !== "app-window" || !appProcessName(t.processName)) return undefined;
  return { vaultPath: root.vaultPath, target: { kind: "app-window", processName: t.processName } };
}

/**
 * Why these sites can't be kept as they are, or undefined: two sites that share a vault
 * login (and so its saved session) must run in the same browser session. Names sites only.
 */
export function siteSessionLoginProblem(sites: Readonly<Record<string, SiteSignInConfig>>): string | undefined {
  const byLogin = new Map<string, string>();
  for (const [id, site] of Object.entries(sites)) {
    const login = site.vaultPaths.login;
    if (login === undefined) continue;
    const other = byLogin.get(login);
    if (other === undefined) byLogin.set(login, id);
    else if (sites[other]!.browserProfile !== site.browserProfile)
      return `Sites "${other}" and "${id}" share a vault login but run in different browser sessions (browserProfile); give them the same browserProfile or separate logins. No change was made.`;
  }
  return undefined;
}

/**
 * The company's owner details, or undefined when invalid: each a vault path of its own, never a
 * session path or any path a site reads for signing in, staging a new password or a card.
 */
function decodeOwner(value: unknown, sites: Readonly<Record<string, SiteSignInConfig>> | undefined): OwnerDetailsConfig | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const o = value as Record<string, unknown>;
  const paths = [o.name, o.phone, o.birthDate].filter((path) => path !== undefined);
  if (!hasOnlyKeys(o, ["name", "phone", "birthDate"]) || paths.length === 0 || new Set(paths).size !== paths.length) return undefined;
  const sitePaths = Object.values(sites ?? {}).map((site) => site.vaultPaths);
  if (paths.some((path) => !vaultPath(path) || /^(\/.+)\/session(-[A-Za-z0-9-]+)?$/.test(path) ||
      sitePaths.some((p) => [p.login, p.identifier, p.password, p.code, p.newPassword, p.card].includes(path) ||
        (p.newPassword !== undefined && path.startsWith(p.newPassword + "-"))))) return undefined;
  return { ...(typeof o.name === "string" ? { name: o.name } : {}), ...(typeof o.phone === "string" ? { phone: o.phone } : {}),
    ...(typeof o.birthDate === "string" ? { birthDate: o.birthDate } : {}) };
}

/** Decode a file that contains only account identifiers and vault paths, never credential values. */
export function decodeComputerUsePurposeConfig(value: unknown): ComputerUsePurposeConfig | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const root = value as Record<string, unknown>;
  // `sites` belongs to the separate site-login configuration in the same
  // computer-use.json file. Ignore that namespace here so adding a private
  // app-window key cannot invalidate existing browser-site entries.
  if (Object.keys(root).some((key) => key !== "apple" && key !== "stripe" && key !== "apiKeys" && key !== "sites" && key !== "owner")) return undefined;
  const apple = root.apple === undefined ? undefined : decodeApple(root.apple);
  const stripe = root.stripe === undefined ? undefined : decodeStripe(root.stripe);
  let sites: Record<string, SiteSignInConfig> | undefined;
  if (root.sites !== undefined) {
    if (typeof root.sites !== "object" || root.sites === null || Array.isArray(root.sites) || Object.keys(root.sites).length > 64) return undefined;
    sites = Object.create(null) as Record<string, SiteSignInConfig>;
    for (const [id, value] of Object.entries(root.sites)) {
      const site = decodeSite(value);
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) return undefined;
      // Older computer-use configs also carried browser-site records with a
      // `url` field. Keep ignoring that unrelated namespace while accepting
      // only complete site-sign-in entries here.
      if (!site) {
        const candidate = value as Record<string, unknown> | null;
        if (candidate && typeof candidate === "object" && typeof candidate.url === "string") continue;
        return undefined;
      }
      sites[id] = site;
    }
    if (Object.keys(sites).length === 0) sites = undefined;
    else if (siteSessionLoginProblem(sites)) return undefined;
  }
  let apiKeys: Record<string, ComputerUseApiKeyConfig> | undefined;
  if (root.apiKeys !== undefined) {
    if (typeof root.apiKeys !== "object" || root.apiKeys === null || Array.isArray(root.apiKeys) || Object.keys(root.apiKeys).length > 64) return undefined;
    apiKeys = Object.create(null) as Record<string, ComputerUseApiKeyConfig>;
    for (const [id, value] of Object.entries(root.apiKeys)) {
      const entry = decodeApiKey(value);
      if (!apiKeyId(id) || !entry) return undefined;
      apiKeys[id] = entry;
    }
  }
  const owner = root.owner === undefined ? undefined : decodeOwner(root.owner, sites);
  const emptySitesOnly = root.sites !== undefined && typeof root.sites === "object" && root.sites !== null &&
    !Array.isArray(root.sites) && Object.keys(root.sites).length === 0;
  if ((root.apple !== undefined && !apple) || (root.stripe !== undefined && !stripe) ||
      (root.apiKeys !== undefined && !apiKeys) || (root.owner !== undefined && !owner) ||
      (!apple && !stripe && !sites && !apiKeys && !owner && !emptySitesOnly)) return undefined;
  return { ...(owner ? { owner } : {}), ...(apple ? { apple } : {}), ...(stripe ? { stripe } : {}), ...(sites ? { sites } : {}),
    ...(apiKeys ? { apiKeys } : {}), ...(emptySitesOnly ? { sites: {} } : {}) };
}

/** Validate one entry supplied to the administrator site-config command. */
export function decodeSiteSignInConfig(value: unknown): SiteSignInConfig | undefined {
  return decodeSite(value);
}

/** Read, validate, merge and atomically persist a site entry under app userData. */
export function updateComputerUseSiteConfig(
  stateDir: string,
  action: "put" | "remove",
  siteId: string,
  entry?: unknown,
): ComputerUsePurposeConfigRead {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(siteId))
    return { path: path.join(stateDir, "computer-use.json"), error: "The site ID is invalid; private sign-in actions are disabled." };
  const configPath = path.join(stateDir, "computer-use.json");
  let raw: unknown = {};
  let existed = false;
  try {
    const stat = fs.lstatSync(configPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024)
      return { path: configPath, error: "computer-use.json is not a bounded regular config file; no change was made." };
    raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
    existed = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      return { path: configPath, error: "computer-use.json is invalid or unreadable; no change was made." };
  }
  const current = decodeComputerUsePurposeConfig(raw);
  if (existed && !current)
    return { path: configPath, error: "computer-use.json is invalid; no change was made." };
  const sites: Record<string, SiteSignInConfig> = { ...(current?.sites ?? {}) };
  if (action === "put") {
    const problem = siteVerificationProblem(entry);
    if (problem) return { path: configPath, error: problem };
    const decoded = decodeSite(entry);
    if (!decoded) return { path: configPath, error: "The site entry is incomplete or invalid; no change was made." };
    sites[siteId] = decoded;
    const shared = siteSessionLoginProblem(sites);
    if (shared) return { path: configPath, error: shared };
  } else {
    delete sites[siteId];
  }
  const rawRoot = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const nextDocument = {
    ...(rawRoot.apple !== undefined ? { apple: rawRoot.apple } : {}),
    ...(rawRoot.stripe !== undefined ? { stripe: rawRoot.stripe } : {}),
    ...(rawRoot.apiKeys !== undefined ? { apiKeys: rawRoot.apiKeys } : {}),
    ...(rawRoot.owner !== undefined ? { owner: rawRoot.owner } : {}),
    sites,
  };
  const validated = decodeComputerUsePurposeConfig(nextDocument);
  if (!validated) return { path: configPath, error: "The merged computer-use config is invalid; no change was made." };
  const tempPath = `${configPath}.${randomUUID()}.tmp`;
  try {
    const dir = fs.lstatSync(stateDir);
    if (!dir.isDirectory() || dir.isSymbolicLink()) throw new Error("unsafe state directory");
    fs.writeFileSync(tempPath, `${JSON.stringify(nextDocument, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(tempPath, configPath);
    try { fs.chmodSync(configPath, 0o600); } catch { /* mode is already private on creation */ }
  } catch {
    try { fs.unlinkSync(tempPath); } catch { /* absent */ }
    return { path: configPath, error: "computer-use.json could not be safely updated; no change was made." };
  }
  return { path: configPath, config: Object.keys(sites).length === 0 ? { ...validated, sites: {} } : validated };
}

/** Load the private config from the same state/userData root the app uses for its settings. */
export function readComputerUsePurposeConfig(stateDir: string): ComputerUsePurposeConfigRead {
  const configPath = path.join(stateDir, "computer-use.json");
  return readComputerUsePurposeConfigAtPath(configPath);
}

export function readComputerUsePurposeConfigAtPath(configPath: string): ComputerUsePurposeConfigRead {
  let text: string;
  try {
    const stat = fs.lstatSync(configPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024)
      return { path: configPath, error: "computer-use.json is not a bounded regular config file; private sign-in actions are disabled." };
    text = fs.readFileSync(configPath, "utf8");
  } catch {
    return { path: configPath, error: "computer-use.json is missing or unreadable; private sign-in actions are disabled." };
  }
  try {
    const raw: unknown = JSON.parse(text);
    const config = decodeComputerUsePurposeConfig(raw);
    return config ? { path: configPath, config } : { path: configPath, error: "computer-use.json is invalid; private sign-in actions are disabled." };
  } catch {
    return { path: configPath, error: "computer-use.json is invalid; private sign-in actions are disabled." };
  }
}

/** Every ActAs vault path one purpose, site or API-key entry names. */
export const vaultPathsOf = (
  entry: { readonly vaultPaths?: object; readonly vaultPath?: string } | undefined,
): string[] =>
  [...Object.values(entry?.vaultPaths ?? {}), entry?.vaultPath].filter(
    (path): path is string => typeof path === "string" && path.startsWith("/"),
  );
