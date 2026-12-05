export type ChromeSecretKind = "email" | "password" | "code";
export type ChromeSecretPolicy = { readonly siteId: string; readonly origin: string; readonly path: string; readonly field?: "email" | "username" | "password"; readonly kind: ChromeSecretKind };
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const validPath = (value: unknown): value is string => typeof value === "string" && /^\/[A-Za-z0-9._/-]{1,240}$/.test(value) &&
  !value.includes("..") && !value.endsWith("/") && !value.includes("//");

/** Where a configured site is signed in to; undefined when the site is not configured. Unset runsOn means throwaway. */
export function chromeSiteRunsOn(rawConfig: unknown, siteId: string): "mac" | "turnless-browser" | "throwaway" | undefined {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(siteId) || !object(rawConfig) || !object(rawConfig.sites)) return undefined;
  const site = rawConfig.sites[siteId];
  if (!object(site)) return undefined;
  return site.runsOn === "mac" || site.runsOn === "turnless-browser" ? site.runsOn : "throwaway";
}

/** The configured site's HTTPS start URL, only when it sits inside the site's origin allowlist. */
export function resolveChromeSiteStartUrl(rawConfig: unknown, siteId: string): string | undefined {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(siteId) || !object(rawConfig) || !object(rawConfig.sites)) return undefined;
  const site = rawConfig.sites[siteId];
  if (!object(site) || !Array.isArray(site.allowedOrigins) || site.allowedOrigins.length < 1 || site.allowedOrigins.length > 32 ||
      !site.allowedOrigins.every(value => {
        if (typeof value !== "string" || value.length > 300) return false;
        try { const url = new URL(value); return url.protocol === "https:" && url.origin === value && !url.port; } catch { return false; }
      }) || typeof site.startUrl !== "string") return undefined;
  let start: URL;
  try { start = new URL(site.startUrl); } catch { return undefined; }
  if (start.protocol !== "https:" || start.username || start.password || start.port ||
      !site.allowedOrigins.includes(start.origin)) return undefined;
  return start.href;
}

/** Derive the only host vault path a private Chrome typing handle may use. */
export function resolveChromeSecretPolicy(input: {
  readonly rawConfig: unknown;
  readonly siteId: string;
  readonly kind: ChromeSecretKind;
  readonly observedOrigin: string;
}): ChromeSecretPolicy | undefined {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(input.siteId)) return undefined;
  let observed: URL;
  try { observed = new URL(input.observedOrigin); } catch { return undefined; }
  // Callers often have the visible page URL rather than location.origin. Reduce
  // that URL to its origin here, then compare only that canonical origin against
  // the configured allowlist used by the native typing helper.
  if (observed.protocol !== "https:" || observed.username || observed.password || observed.port || observed.search || observed.hash)
    return undefined;
  const root = input.rawConfig;
  if (!object(root) || !object(root.sites)) return undefined;
  const sites = root.sites;
  const siteValue = sites[input.siteId];
  if (!object(siteValue)) return undefined;
  const site = siteValue;
  if (!Array.isArray(site.allowedOrigins) || site.allowedOrigins.length < 1 || site.allowedOrigins.length > 32 ||
      !site.allowedOrigins.every(value => {
        if (typeof value !== "string" || value.length > 300) return false;
        try { const url = new URL(value); return url.protocol === "https:" && url.origin === value && !url.port; } catch { return false; }
      }) || !site.allowedOrigins.includes(observed.origin) || typeof site.startUrl !== "string" || !object(site.vaultPaths))
    return undefined;
  let start: URL;
  try { start = new URL(site.startUrl); } catch { return undefined; }
  if (start.protocol !== "https:" || start.username || start.password || start.port ||
      !site.allowedOrigins.includes(start.origin)) return undefined;
  const paths = site.vaultPaths;
  const login = paths.login === undefined ? undefined : validPath(paths.login) ? paths.login : null;
  if (login === null) return undefined;
  const identifierField = paths.identifierField === undefined ? "email"
    : paths.identifierField === "email" || paths.identifierField === "username" ? paths.identifierField : undefined;
  if (login && !identifierField) return undefined;
  let path: unknown;
  let field: ChromeSecretPolicy["field"];
  if (input.kind === "email") {
    path = login ?? paths.identifier;
    if (login) field = identifierField;
  } else if (input.kind === "password") {
    path = login ?? paths.password;
    if (login) field = "password";
  } else path = paths.code;
  if (!validPath(path)) return undefined;
  return { siteId: input.siteId, origin: observed.origin, path, ...(field ? { field } : {}), kind: input.kind };
}

/** The canonical origin of an observed page URL, only when it is in the configured site's allowlist. */
export function resolveChromeSiteOrigin(rawConfig: unknown, siteId: string, observedOrigin: string): string | undefined {
  if (!resolveChromeSiteStartUrl(rawConfig, siteId) || !object(rawConfig) || !object(rawConfig.sites)) return undefined;
  const site = rawConfig.sites[siteId];
  let observed: URL;
  try { observed = new URL(observedOrigin); } catch { return undefined; }
  if (observed.protocol !== "https:" || observed.username || observed.password || observed.port || observed.search || observed.hash)
    return undefined;
  return object(site) && Array.isArray(site.allowedOrigins) && site.allowedOrigins.includes(observed.origin) ? observed.origin : undefined;
}
