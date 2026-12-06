// @effect-diagnostics nodeBuiltinImport:off - synchronous profile setup before a launch.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { AGENT_BROWSER_EXTENSION_FILES } from "./extensionSource.ts";

const COMPANY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** A site's own session name (its `browserProfile`): a short lowercase slug, safe as a folder name. */
export const BROWSER_PROFILE_SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * The browser a site runs in: its company's, or `<companyId>+<slug>` when the site
 * names its own session. Company ids never hold a "+", so the two never collide.
 */
export function siteBrowserId(companyId: string, browserProfile?: string): string {
  if (browserProfile === undefined) return companyId;
  if (!BROWSER_PROFILE_SLUG.test(browserProfile))
    throw new Error("The site's browserProfile can't name a browser profile folder.");
  return `${companyId}+${browserProfile}`;
}

/**
 * `<stateDir>/browsers/<companyId>`: one Chromium profile per company, and
 * `<stateDir>/browsers/<companyId>+<slug>` for sites that name their own session.
 */
export function companyProfileDir(stateDir: string, browserId: string): string {
  const [companyId = "", slug, extra] = browserId.split("+");
  if (!COMPANY_ID.test(companyId) || companyId.includes("..") || extra !== undefined ||
      (slug !== undefined && !BROWSER_PROFILE_SLUG.test(slug)))
    throw new Error("The company id can't name a browser profile folder.");
  return NodePath.join(stateDir, "browsers", browserId);
}

const BLOCK = 2;
const ASK = 3;
const MEDIA_SETTINGS = ["media_stream_camera", "media_stream_mic"] as const;
/**
 * First-run preferences: anything a page could turn into a macOS privacy
 * prompt is blocked by default, and Chromium's own password saving is off.
 */
export const SEEDED_PREFERENCES = {
  profile: {
    default_content_setting_values: {
      notifications: BLOCK,
      geolocation: BLOCK,
      media_stream_camera: BLOCK,
      media_stream_mic: BLOCK,
      usb_guard: BLOCK,
      serial_guard: BLOCK,
      hid_guard: BLOCK,
      bluetooth_guard: BLOCK,
      bluetooth_scanning: BLOCK,
      sensors: BLOCK,
      midi_sysex: BLOCK,
      idle_detection: BLOCK,
      local_network_access: BLOCK,
      window_placement: BLOCK,
    },
    password_manager_enabled: false,
  },
  credentials_enable_service: false,
  credentials_enable_autosignin: false,
  browser: { check_default_browser: false },
} as const;

/** Creates the company's profile (mode 700) and seeds its preferences the first time only. */
export function ensureCompanyProfile(profileDir: string): { readonly created: boolean } {
  const created = !NodeFS.existsSync(profileDir);
  NodeFS.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  NodeFS.chmodSync(profileDir, 0o700);
  const preferences = NodePath.join(profileDir, "Default", "Preferences");
  if (created || !NodeFS.existsSync(preferences)) {
    NodeFS.mkdirSync(NodePath.dirname(preferences), { recursive: true, mode: 0o700 });
    NodeFS.writeFileSync(preferences, JSON.stringify(SEEDED_PREFERENCES), { mode: 0o600 });
  }
  return { created };
}

function objectValue(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Where the agent browser saves downloads: inside its private profile (mode 700). */
export function browserDownloadsDir(profileDir: string): string {
  return NodePath.join(profileDir, "Downloads");
}

/**
 * Called with the private profile offline, before either browser starts: camera and
 * microphone, and downloads saved without a prompt to the profile's Downloads folder.
 */
export function configureBrowserMedia(
  profileDir: string,
  camera: "block" | "ask",
): void {
  ensureCompanyProfile(profileDir);
  const file = NodePath.join(profileDir, "Default", "Preferences");
  const preferences = objectValue(JSON.parse(NodeFS.readFileSync(file, "utf8")));
  const profile = objectValue(preferences.profile);
  const defaults = objectValue(profile.default_content_setting_values);
  const settings = objectValue(profile.content_settings);
  const exceptions = objectValue(settings.exceptions);
  for (const media of MEDIA_SETTINGS) {
    defaults[media] = media === "media_stream_camera" && camera === "ask" ? ASK : BLOCK;
    if (media in exceptions) {
      exceptions[media] = Object.fromEntries(
        Object.entries(objectValue(exceptions[media])).filter(
          ([, value]) => objectValue(value).setting === BLOCK,
        ),
      );
    }
  }
  profile.default_content_setting_values = defaults;
  settings.exceptions = exceptions;
  profile.content_settings = settings;
  preferences.profile = profile;
  const downloads = browserDownloadsDir(profileDir);
  NodeFS.mkdirSync(downloads, { recursive: true, mode: 0o700 });
  preferences.download = {
    ...objectValue(preferences.download),
    default_directory: downloads,
    prompt_for_download: false,
    directory_upgrade: true,
  };
  preferences.savefile = { ...objectValue(preferences.savefile), default_directory: downloads };
  const temporary = `${file}.turnless-writing`;
  NodeFS.rmSync(temporary, { force: true });
  try {
    NodeFS.writeFileSync(temporary, JSON.stringify(preferences), { mode: 0o600, flag: "wx" });
    NodeFS.renameSync(temporary, file);
  } finally {
    NodeFS.rmSync(temporary, { force: true });
  }
}

/**
 * A hash of the extension's files. Chromium keeps an unpacked extension's
 * service worker cached while its manifest version stays the same, so the
 * version carries this hash and bg.js reports it in its hello: a worker still
 * running older code shows up as the wrong build.
 */
export function extensionBuild(files: Readonly<Record<string, string>>): string {
  const hash = NodeCrypto.createHash("sha256");
  for (const name of Object.keys(files).sort()) hash.update(`${name}\0${files[name]}\0`);
  return hash.digest("hex").slice(0, 12);
}

/** Writes this launch's copy of the extension, with its socket port and token, inside the profile. */
export function writeExtensionCopy(
  profileDir: string,
  connection: { readonly port: number; readonly token: string },
  files: Readonly<Record<string, string>> = AGENT_BROWSER_EXTENSION_FILES,
): { readonly dir: string; readonly build: string } {
  const dir = NodePath.join(profileDir, "turnless-extension");
  const build = extensionBuild(files);
  // Manifest version parts are at most 65535, so the hash's first 12 hex digits make three.
  const version = `1.${[0, 4, 8].map((at) => parseInt(build.slice(at, at + 4), 16)).join(".")}`;
  const stamped: Record<string, string> = {
    ...files,
    "manifest.json": JSON.stringify({ ...JSON.parse(files["manifest.json"]!), version }, null, 2),
    "bg.js": files["bg.js"]!.replace('"__TURNLESS_EXTENSION_BUILD__"', JSON.stringify(build)),
  };
  NodeFS.rmSync(dir, { recursive: true, force: true });
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [name, text] of Object.entries(stamped))
    NodeFS.writeFileSync(NodePath.join(dir, name), text, { mode: 0o600 });
  NodeFS.writeFileSync(NodePath.join(dir, "config.json"), JSON.stringify(connection), {
    mode: 0o600,
  });
  return { dir, build };
}

const escape = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
/** RE2 patterns matching top-level URLs on exactly these https origins. */
export function originPatterns(origins: ReadonlyArray<string>, allowHttp = false): string[] {
  return origins.map((value) => {
    const url = new URL(value);
    if (
      (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) ||
      url.origin !== value
    )
      throw new Error("Allowed origins must be exact https origins.");
    return `^${escape(url.origin)}([/?#]|$)`;
  });
}
