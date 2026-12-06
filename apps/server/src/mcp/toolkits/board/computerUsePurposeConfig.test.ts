// @effect-diagnostics nodeBuiltinImport:off - Test the host-only state-directory config loader.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { decodeSiteSignInConfig, decodeComputerUsePurposeConfig, readComputerUsePurposeConfig, updateComputerUseSiteConfig } from "./computerUsePurposeConfig.ts";

it("S35: validates an explicit no-sign-in entry and rejects conflicting credential config", () => {
  const site = {
    accountRef: "synthetic-public", startUrl: "https://public.example.invalid",
    allowedOrigins: ["https://public.example.invalid"],
  };
  expect(decodeSiteSignInConfig({ ...site, signIn: "none" })).toMatchObject({
    signIn: "none", vaultPaths: {},
  });
  expect(decodeSiteSignInConfig(site)).toBeUndefined();
  expect(
    decodeSiteSignInConfig({ ...site, signIn: "none", vaultPaths: siteConfig.vaultPaths }),
  ).toBeUndefined();
  expect(decodeSiteSignInConfig({ ...siteConfig, signIn: "none" })).toBeUndefined();
});

it("#238 refuses verification on a no-sign-in site without vault paths", () => {
  const { vaultPaths: _vaultPaths, ...site } = siteConfig;
  expect(decodeSiteSignInConfig({ ...site, signIn: "none" })).toBeUndefined();
});

const config = {
  apple: {
    accountRef: "apple-ops",
    vaultPaths: { email: "/example/apple/ACCOUNT_EMAIL", password: "/example/apple/ACCOUNT_PASSWORD" },
    codes: { connection: "apple-codes", inboxId: "inbox_example_01", sender: "codes@example.apple.com", subject: "Example sign-in code" },
  },
  stripe: {
    accountRef: "product-stripe",
    cliProfile: "product-test",
    vaultPaths: {
      email: "/example/stripe/OPS_EMAIL",
      password: "/example/stripe/OPS_PASSWORD",
      totpSecret: "/example/stripe/OPS_TOTP_SECRET",
      accountId: "/example/stripe/ACCOUNT_ID_TEST",
      testKey: "/example/stripe/SECRET_KEY_TEST",
    },
  },
  apiKeys: {
    "example-anthropic-key": {
      vaultPath: "/acme-operations/prod/shared/ANTHROPIC_API_KEY",
      target: { kind: "app-window", processName: "Turnless" },
    },
  },
} as const;
const siteConfig = {
  accountRef: "synthetic-site-account",
  startUrl: "https://portal.example.invalid/sign-in",
  allowedOrigins: ["https://portal.example.invalid", "https://auth.example.invalid"],
  vaultPaths: { identifier: "/synthetic/site/identifier", password: "/synthetic/site/password" },
  verification: { kind: "link", connection: "synthetic-mail-links", inboxId: "inbox_synthetic_03",
    sender: "security@example.invalid", subject: "Synthetic sign-in link", urlHost: "auth.example.invalid", urlPathPrefix: "/verify/" },
} as const;

const tempDirs: string[] = [];
afterEach(() => { for (const directory of tempDirs.splice(0)) fs.rmSync(directory, { recursive: true, force: true }); });

describe("computer-use purpose configuration", () => {
  it("accepts up to four exact unpacked extension IDs on a site", () => {
    const withExtension = { ...siteConfig, unpackedExtensionIds: ["gbdeaknplhpabmkbmaoacnfmjcjmcfja"] };
    expect(decodeComputerUsePurposeConfig({ sites: { synthetic: withExtension } })).toEqual({ sites: { synthetic: withExtension } });
    for (const bad of [[], ["*"], ["GBDEAKNPLHPABMKBMAOACNFMJCJMCFJA"], ["gbdeaknplhpabmkbmaoacnfmjcjmcfja", "gbdeaknplhpabmkbmaoacnfmjcjmcfja"]]) {
      expect(decodeComputerUsePurposeConfig({ sites: { synthetic: { ...siteConfig, unpackedExtensionIds: bad } } })).toBeUndefined();
    }
  });

  it("accepts a site's own browser session only as a short safe slug", () => {
    const own = { ...siteConfig, browserProfile: "jobboard" };
    expect(decodeComputerUsePurposeConfig({ sites: { synthetic: own } })).toEqual({ sites: { synthetic: own } });
    expect(decodeComputerUsePurposeConfig({ sites: { synthetic: siteConfig } })?.sites?.synthetic).not.toHaveProperty("browserProfile");
    for (const bad of ["", "../x", "a/b", "A", "-a", "a+b", "a.b", "a b", "x".repeat(41), 7, null])
      expect(decodeComputerUsePurposeConfig({ sites: { synthetic: { ...siteConfig, browserProfile: bad } } })).toBeUndefined();
  });

  it("site.put refuses a site whose login is shared with a site in another browser session", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "turnless-cu-site-session-"));
    tempDirs.push(stateDir);
    const file = path.join(stateDir, "computer-use.json");
    const { verification: _verification, vaultPaths: _paths, ...plain } = siteConfig;
    const login = { ...plain, vaultPaths: { login: "/synthetic/site/login" } };
    expect(updateComputerUseSiteConfig(stateDir, "put", "company-one", login).error).toBeUndefined();
    const before = fs.readFileSync(file, "utf8");
    const refused = updateComputerUseSiteConfig(stateDir, "put", "own-one", { ...login, browserProfile: "own" });
    expect(refused.error).toContain('Sites "company-one" and "own-one" share a vault login');
    expect(refused.error).not.toContain("/synthetic/site/login");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    // The same session may share a login; a separate login may use another session.
    expect(updateComputerUseSiteConfig(stateDir, "put", "company-two", login).error).toBeUndefined();
    expect(updateComputerUseSiteConfig(stateDir, "put", "own-one", { ...login, browserProfile: "own", vaultPaths: { login: "/synthetic/own/login" } }).error).toBeUndefined();
    expect(updateComputerUseSiteConfig(stateDir, "put", "own-two", { ...login, browserProfile: "own", vaultPaths: { login: "/synthetic/own/login" } }).error).toBeUndefined();
    expect(updateComputerUseSiteConfig(stateDir, "put", "other", { ...login, browserProfile: "other", vaultPaths: { login: "/synthetic/own/login" } }).error)
      .toContain("share a vault login");
    expect(decodeComputerUsePurposeConfig({ sites: { a: login, b: { ...login, browserProfile: "own" } } })).toBeUndefined();
  });

  it("accepts up to 32 exact https allowed origins on a site, never a wildcard", () => {
    const { verification: _verification, ...plain } = siteConfig;
    const withOrigins = (extra: string[]) => ({ sites: { synthetic: { ...plain, allowedOrigins: [...siteConfig.allowedOrigins, ...extra] } } });
    const more = (count: number) => Array.from({ length: count }, (_, i) => `https://s${i}.example.invalid`);
    expect(decodeComputerUsePurposeConfig(withOrigins(more(30)))).toEqual(withOrigins(more(30)));
    expect(decodeComputerUsePurposeConfig(withOrigins(more(31)))).toBeUndefined();
    expect(decodeComputerUsePurposeConfig(withOrigins(["https://*.example.invalid"]))).toBeUndefined();
  });

  it("keeps where each site, Apple and Stripe signs in, and rejects any other value", () => {
    const mac = { sites: { synthetic: { ...siteConfig, runsOn: "mac" } }, apple: { ...config.apple, runsOn: "mac" },
      stripe: { ...config.stripe, runsOn: "throwaway" } };
    expect(decodeComputerUsePurposeConfig(mac)).toEqual(mac);
    expect(decodeComputerUsePurposeConfig({ apple: { accountRef: "example-apple", runsOn: "mac", vaultPaths: config.apple.vaultPaths } }))
      .toEqual({ apple: { accountRef: "example-apple", runsOn: "mac", vaultPaths: config.apple.vaultPaths } });
    for (const bad of ["Mac", "boat", "", true]) {
      expect(decodeComputerUsePurposeConfig({ sites: { synthetic: { ...siteConfig, runsOn: bad } } })).toBeUndefined();
      expect(decodeComputerUsePurposeConfig({ apple: { ...config.apple, runsOn: bad } })).toBeUndefined();
      expect(decodeComputerUsePurposeConfig({ stripe: { ...config.stripe, runsOn: bad } })).toBeUndefined();
    }
  });

  it("accepts generic Apple and Stripe account records with paths, not credential values", () => {
    expect(decodeComputerUsePurposeConfig(config)).toEqual(config);
    expect(decodeComputerUsePurposeConfig({ stripe: config.stripe })).toEqual({ stripe: config.stripe });
    expect(decodeComputerUsePurposeConfig({ apple: { accountRef: "example-apple", vaultPaths: config.apple.vaultPaths } }))
      .toEqual({ apple: { accountRef: "example-apple", vaultPaths: config.apple.vaultPaths } });
  });

  it("decodes a Stripe verification link alongside configured sites", () => {
    const verificationLink = { connection: "stripe-links", inboxId: "inbox_example_02", sender: "support@stripe.com",
      subject: "Verify your email", urlHost: "dashboard.stripe.com", urlPathPrefix: "/confirm_email" };
    const stripe = { ...config.stripe, verificationLink };
    expect(decodeComputerUsePurposeConfig({ stripe, sites: { synthetic: siteConfig } }))
      .toEqual({ stripe, sites: { synthetic: siteConfig } });
    expect(decodeComputerUsePurposeConfig({ stripe: { ...stripe, verificationLink: { ...verificationLink, sender: "x@example.com" } } }))
      .toBeUndefined();
  });

  it("ignores the separate browser-site namespace while validating API-key settings", () => {
    const withSites = { ...config, sites: { google: { url: "https://accounts.google.com/" } } };
    expect(decodeComputerUsePurposeConfig(withSites)).toEqual(config);
  });

  it("rejects relative, traversing, malformed or incomplete vault paths", () => {
    expect(decodeComputerUsePurposeConfig({ stripe: { ...config.stripe, vaultPaths: { ...config.stripe.vaultPaths, testKey: "relative/key" } } })).toBeUndefined();
    expect(decodeComputerUsePurposeConfig({ stripe: { ...config.stripe, vaultPaths: { ...config.stripe.vaultPaths, totpSecret: "/vault/../secret" } } })).toBeUndefined();
    expect(decodeComputerUsePurposeConfig({ stripe: { ...config.stripe, vaultPaths: { ...config.stripe.vaultPaths, accountId: undefined } } })).toBeUndefined();
    expect(decodeComputerUsePurposeConfig({ ...config, surprise: "ignored?" })).toBeUndefined();
    expect(decodeComputerUsePurposeConfig(undefined)).toBeUndefined();
    expect(decodeComputerUsePurposeConfig({ apiKeys: { bad: { vaultPath: "relative", target: { kind: "app-window", processName: "Turnless" } } } })).toBeUndefined();
    expect(decodeComputerUsePurposeConfig({ apiKeys: { bad: { vaultPath: "/valid/path", target: { kind: "app-window", processName: "Turnless;whoami" } } } })).toBeUndefined();
    expect(decodeComputerUsePurposeConfig({ apiKeys: { "Bad ID": config.apiKeys["example-anthropic-key"] } })).toBeUndefined();
  });

  it("accepts synthetic data-driven site entries and fails closed on unsafe origins or incomplete mail filters", () => {
    expect(decodeComputerUsePurposeConfig({ sites: { "synthetic-portal": siteConfig } }))
      .toEqual({ sites: { "synthetic-portal": siteConfig } });
    expect(decodeComputerUsePurposeConfig({ sites: { "synthetic-portal": { ...siteConfig,
      allowedOrigins: ["https://portal.example.invalid", "https://*.example.invalid"] } } })).toBeUndefined();
    expect(decodeComputerUsePurposeConfig({ sites: { "synthetic-portal": { ...siteConfig,
      startUrl: "https://outside.example.invalid/sign-in" } } })).toBeUndefined();
    expect(decodeComputerUsePurposeConfig({ sites: { "synthetic-portal": { ...siteConfig,
      verification: { ...siteConfig.verification, urlPathPrefix: "/" } } } })).toBeUndefined();
    expect(decodeComputerUsePurposeConfig({ sites: { "synthetic-portal": { ...siteConfig,
      vaultPaths: { ...siteConfig.vaultPaths, password: undefined } } } })).toBeUndefined();
  });

  it("accepts a separately granted vault code path and rejects an unsafe one", () => {
    expect(decodeComputerUsePurposeConfig({ sites: { "synthetic-portal": {
      ...siteConfig, vaultPaths: { ...siteConfig.vaultPaths, code: "/synthetic/site/code" },
    } } })).toMatchObject({ sites: { "synthetic-portal": { vaultPaths: { code: "/synthetic/site/code" } } } });
    expect(decodeComputerUsePurposeConfig({ sites: { "synthetic-portal": {
      ...siteConfig, vaultPaths: { ...siteConfig.vaultPaths, code: "/synthetic/../secret" },
    } } })).toBeUndefined();
  });

  it("accepts login-item paths for Stripe and site sign-in while retaining required key/account paths", () => {
    const stripeLogin = { ...config.stripe, vaultPaths: { login: "/acme-operations/stripe/login", accountId: "/acme-operations/stripe/account-id",
      testKey: "/actas/prod/stripe/STRIPE_SECRET_KEY_TEST" } };
    expect(decodeComputerUsePurposeConfig({ stripe: stripeLogin })).toEqual({ stripe: stripeLogin });
    expect(decodeComputerUsePurposeConfig({ stripe: { ...stripeLogin,
      vaultPaths: { ...stripeLogin.vaultPaths, login: "/bad/../path" } } })).toBeUndefined();
    const siteLogin = { ...siteConfig, vaultPaths: { login: "/acme/google/team/login", identifierField: "email" as const } };
    expect(decodeComputerUsePurposeConfig({ sites: { google: siteLogin } })).toEqual({ sites: { google: siteLogin } });
    expect(decodeComputerUsePurposeConfig({ sites: { google: { ...siteLogin,
      vaultPaths: { login: "/acme/google/team/login", identifierField: "phone" } } } })).toBeUndefined();
  });

  it("accepts a password-change item only beside the site's login item", () => {
    const change = { ...siteConfig, vaultPaths: { login: "/acme-operations/cloudflare/login", newPassword: "/acme-operations/cloudflare/login-next" } };
    expect(decodeComputerUsePurposeConfig({ sites: { cloudflare: change } })).toEqual({ sites: { cloudflare: change } });
    for (const newPassword of ["/acme-operations/other/login-next", "/acme-operations/cloudflare/login", "/acme-operations/cloudflare/sub/login-next"])
      expect(decodeComputerUsePurposeConfig({ sites: { cloudflare: { ...change, vaultPaths: { ...change.vaultPaths, newPassword } } } })).toBeUndefined();
    // Split identifier/password paths have no login item to swap into.
    expect(decodeComputerUsePurposeConfig({ sites: { cloudflare: { ...siteConfig,
      vaultPaths: { identifier: "/acme-operations/cloudflare/email", password: "/acme-operations/cloudflare/pw", newPassword: "/acme-operations/cloudflare/login-next" } } } })).toBeUndefined();
  });

  it("takes the owner's details once for the company, and ignores older per-site owner keys (#39)", () => {
    const login = "/acme-operations/apple/login";
    const site = { ...siteConfig, vaultPaths: { login, newPassword: login + "-next", card: "/acme-operations/cards/company" } };
    const owner = { name: "/acme-operations/owner/name", phone: "/acme-operations/owner/phone", birthDate: "/acme-operations/owner/birth-date" };
    expect(decodeComputerUsePurposeConfig({ owner, sites: { cloudflare: site } })).toEqual({ owner, sites: { cloudflare: site } });
    expect(decodeComputerUsePurposeConfig({ owner: { phone: owner.phone } })).toEqual({ owner: { phone: owner.phone } });
    const older = { ...site, vaultPaths: { ...site.vaultPaths, phone: "/acme-operations/owner/phone", birthDate: "/x/../y" } };
    expect(decodeComputerUsePurposeConfig({ sites: { cloudflare: older } })).toEqual({ sites: { cloudflare: site } });
    for (const path of [login, login + "-next", login + "-next-x", "/acme-operations/cards/company", "/acme-operations/apple/session", owner.phone, "relative", "/x/../y"])
      expect(decodeComputerUsePurposeConfig({ owner: { ...owner, name: path }, sites: { cloudflare: site } })).toBeUndefined();
    for (const bad of [{}, [], "x", { ...owner, email: "/acme-operations/owner/email" }])
      expect(decodeComputerUsePurposeConfig({ owner: bad, sites: { cloudflare: site } })).toBeUndefined();
  });

  it("accepts a card item path that no other kind reads", () => {
    const login = "/acme-operations/cloudflare/login";
    const card = {
      ...siteConfig,
      vaultPaths: { login, newPassword: login + "-next", card: "/acme-operations/cards/company" },
    };
    expect(decodeComputerUsePurposeConfig({ sites: { cloudflare: card } })).toEqual({
      sites: { cloudflare: card },
    });
    for (const path of [
      login,
      login + "-next",
      login + "-next-20261102-abcdef",
      "/acme-operations/cloudflare/session",
      "/acme-operations/cloudflare/session-b",
      "/co/other/session-b",
      "relative",
      "/x/../card",
    ])
      expect(
        decodeComputerUsePurposeConfig({
          sites: { cloudflare: { ...card, vaultPaths: { ...card.vaultPaths, card: path } } },
        }),
      ).toBeUndefined();
    expect(
      decodeComputerUsePurposeConfig({
        sites: {
          cloudflare: {
            ...siteConfig,
            vaultPaths: {
              identifier: "/a/email",
              password: "/a/pw",
              code: "/a/code",
              card: "/a/code",
            },
          },
        },
      }),
    ).toBeUndefined();
  });

  it("rejects a card at a suffixed session path", () => {
    const site = { accountRef: "synthetic", startUrl: "https://example.test/", allowedOrigins: ["https://example.test"], vaultPaths: { login: "/co/site/login", card: "/co/site/session-b" } };
    expect(decodeComputerUsePurposeConfig({ sites: { example: { ...site, vaultPaths: { ...site.vaultPaths, card: "/co/site/card" } } } })).toBeDefined();
    expect(decodeComputerUsePurposeConfig({ sites: { example: site } })).toBeUndefined();
    expect(decodeComputerUsePurposeConfig({ sites: { example: { ...site, vaultPaths: { ...site.vaultPaths, card: "/co/site/session-b-next" } } } })).toBeUndefined();
  });

  it("reads computer-use.json from the app state directory and returns a clear missing/invalid status", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "turnless-cu-config-"));
    tempDirs.push(stateDir);
    expect(readComputerUsePurposeConfig(stateDir)).toMatchObject({ error: expect.stringContaining("missing or unreadable") });
    fs.writeFileSync(path.join(stateDir, "computer-use.json"), JSON.stringify(config));
    expect(readComputerUsePurposeConfig(stateDir)).toMatchObject({ config, path: path.join(stateDir, "computer-use.json") });
    fs.writeFileSync(path.join(stateDir, "computer-use.json"), "{bad json");
    expect(readComputerUsePurposeConfig(stateDir)).toMatchObject({ error: expect.stringContaining("invalid") });
  });

  it("atomically puts/removes a site while preserving existing dashboard sections and rejecting invalid entries", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "turnless-cu-site-mutation-"));
    tempDirs.push(stateDir);
    const owner = { phone: "/synthetic/owner/phone" };
    fs.writeFileSync(path.join(stateDir, "computer-use.json"), JSON.stringify({ ...config, owner }), { mode: 0o600 });
    const put = updateComputerUseSiteConfig(stateDir, "put", "synthetic-portal", siteConfig);
    expect(put.error).toBeUndefined();
    expect(put.config).toMatchObject({ owner, apple: config.apple, stripe: config.stripe, apiKeys: config.apiKeys, sites: { "synthetic-portal": siteConfig } });
    expect(JSON.parse(fs.readFileSync(path.join(stateDir, "computer-use.json"), "utf8"))).toMatchObject({
      owner, apple: config.apple, stripe: config.stripe, apiKeys: config.apiKeys,
    });
    expect(fs.statSync(path.join(stateDir, "computer-use.json")).mode & 0o777).toBe(0o600);
    const beforeInvalid = fs.readFileSync(path.join(stateDir, "computer-use.json"), "utf8");
    expect(updateComputerUseSiteConfig(stateDir, "put", "synthetic-portal", { ...siteConfig, startUrl: "http://portal.example.invalid" }).error)
      .toContain("incomplete or invalid");
    expect(fs.readFileSync(path.join(stateDir, "computer-use.json"), "utf8")).toBe(beforeInvalid);
    expect(updateComputerUseSiteConfig(stateDir, "remove", "synthetic-portal").config)
      .toMatchObject({ apple: config.apple, stripe: config.stripe, apiKeys: config.apiKeys, sites: {} });
  });

  it("site.put refuses mail verification ActAs would reject, but still reads older saved entries", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "turnless-cu-site-verify-"));
    tempDirs.push(stateDir);
    const file = path.join(stateDir, "computer-use.json");
    const { subject: _subject, ...noSubject } = siteConfig.verification;
    const codeVerification = { kind: "code", connection: "synthetic-mail-codes", inboxId: "inbox_synthetic_04", sender: "noreply@example.invalid" };
    const older = { ...siteConfig, verification: codeVerification };
    fs.writeFileSync(file, JSON.stringify({ ...config, sites: { older } }), { mode: 0o600 });
    // An older entry without a subject must not disable the whole file.
    expect(readComputerUsePurposeConfig(stateDir).config?.sites?.older).toBeDefined();
    const before = fs.readFileSync(file, "utf8");
    for (const verification of [codeVerification, noSubject, { ...codeVerification, subject: "   " }]) {
      expect(updateComputerUseSiteConfig(stateDir, "put", "older", { ...siteConfig, verification }).error).toContain("verification.subject is required");
    }
    for (const sender of ["noreply@localhost", "noreply@example-invalid"]) {
      expect(updateComputerUseSiteConfig(stateDir, "put", "older", { ...siteConfig, verification: { ...codeVerification, sender, subject: "Your code" } }).error)
        .toContain("dotted domain");
    }
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    const fixed = updateComputerUseSiteConfig(stateDir, "put", "older", { ...siteConfig, verification: { ...codeVerification, subject: "Your code" } });
    expect(fixed.error).toBeUndefined();
    expect(fixed.config?.sites?.older?.verification).toMatchObject({ kind: "code", subject: "Your code" });
  });

  it("always uses the app runtime config path rather than an environment override", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "turnless-cu-state-"));
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "turnless-cu-company-"));
    tempDirs.push(stateDir, configDir);
    const configPath = path.join(configDir, "site-config.json");
    fs.writeFileSync(configPath, JSON.stringify({ sites: { "synthetic-portal": siteConfig } }));
    const previous = process.env.TURNLESS_COMPUTER_USE_CONFIG_PATH;
    process.env.TURNLESS_COMPUTER_USE_CONFIG_PATH = configPath;
    try {
      expect(readComputerUsePurposeConfig(stateDir)).toMatchObject({ path: path.join(stateDir, "computer-use.json"), error: expect.stringContaining("missing") });
    } finally {
      if (previous === undefined) delete process.env.TURNLESS_COMPUTER_USE_CONFIG_PATH;
      else process.env.TURNLESS_COMPUTER_USE_CONFIG_PATH = previous;
    }
  });
});
