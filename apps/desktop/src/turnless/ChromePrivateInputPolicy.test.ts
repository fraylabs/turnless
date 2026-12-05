import { expect, it } from "vite-plus/test";
import { chromeSiteRunsOn, resolveChromeSecretPolicy, resolveChromeSiteStartUrl } from "./ChromePrivateInputPolicy.ts";

const site = {
  accountRef: "synthetic-site",
  startUrl: "https://portal.example.invalid/sign-in",
  allowedOrigins: ["https://portal.example.invalid", "https://auth.example.invalid"],
  vaultPaths: { login: "/turnless/test/login", identifierField: "email", code: "/turnless/test/code" },
};

it("opens only a configured HTTPS start page inside the site's allowlist", () => {
  expect(resolveChromeSiteStartUrl({ sites: { test: site } }, "test")).toBe("https://portal.example.invalid/sign-in");
  expect(resolveChromeSiteStartUrl({ sites: { test: site } }, "missing")).toBeUndefined();
  expect(resolveChromeSiteStartUrl({ sites: { test: { ...site, startUrl: "https://outside.example.invalid/sign-in" } } }, "test")).toBeUndefined();
  expect(resolveChromeSiteStartUrl({ sites: { test: { ...site, startUrl: "http://portal.example.invalid/sign-in" } } }, "test")).toBeUndefined();
  expect(resolveChromeSiteStartUrl({ sites: { test: { ...site, allowedOrigins: ["https://portal.example.invalid/path"] } } }, "test")).toBeUndefined();
});

it("derives only configured login fields and an optional vault code path", () => {
  expect(resolveChromeSecretPolicy({ rawConfig: { sites: { test: site }, }, siteId: "test", kind: "email",
    observedOrigin: "https://portal.example.invalid" })).toEqual({ siteId: "test", origin: "https://portal.example.invalid",
    path: "/turnless/test/login", field: "email", kind: "email" });
  expect(resolveChromeSecretPolicy({ rawConfig: { sites: { test: site } }, siteId: "test", kind: "password",
    observedOrigin: "https://auth.example.invalid" })).toEqual({ siteId: "test", origin: "https://auth.example.invalid",
    path: "/turnless/test/login", field: "password", kind: "password" });
  expect(resolveChromeSecretPolicy({ rawConfig: { sites: { test: site } }, siteId: "test", kind: "code",
    observedOrigin: "https://auth.example.invalid" })).toEqual({ siteId: "test", origin: "https://auth.example.invalid",
    path: "/turnless/test/code", kind: "code" });
});

it("accepts a visible page URL but binds private input to its allowlisted HTTPS origin", () => {
  const expo = {
    accountRef: "synthetic-expo",
    startUrl: "https://expo.dev/signup",
    allowedOrigins: ["https://expo.dev"],
    vaultPaths: { login: "/turnless/test/login", identifierField: "email" },
  };
  expect(resolveChromeSecretPolicy({ rawConfig: { sites: { "expo-turnless": expo } }, siteId: "expo-turnless", kind: "email",
    observedOrigin: "https://expo.dev/signup" })).toEqual({ siteId: "expo-turnless", origin: "https://expo.dev",
    path: "/turnless/test/login", field: "email", kind: "email" });
});

it("rejects unlisted origins, credential-bearing URLs, invalid paths and absent code paths", () => {
  expect(resolveChromeSecretPolicy({ rawConfig: { sites: { test: site } }, siteId: "test", kind: "password",
    observedOrigin: "https://outside.example.invalid" })).toBeUndefined();
  expect(resolveChromeSecretPolicy({ rawConfig: { sites: { test: site } }, siteId: "test", kind: "password",
    observedOrigin: "https://user:secret@portal.example.invalid" })).toBeUndefined();
  expect(resolveChromeSecretPolicy({ rawConfig: { sites: { test: site } }, siteId: "test", kind: "password",
    observedOrigin: "https://portal.example.invalid/sign-in?token=private" })).toBeUndefined();
  expect(resolveChromeSecretPolicy({ rawConfig: { sites: { test: { ...site, vaultPaths: { login: "/turnless/../secret" } } } },
    siteId: "test", kind: "email", observedOrigin: "https://portal.example.invalid" })).toBeUndefined();
  expect(resolveChromeSecretPolicy({ rawConfig: { sites: { test: { ...site, vaultPaths: { login: site.vaultPaths.login } } } },
    siteId: "test", kind: "code", observedOrigin: "https://portal.example.invalid" })).toBeUndefined();
  expect(resolveChromeSecretPolicy({ rawConfig: { sites: { test: { ...site, startUrl: "https://user:secret@portal.example.invalid/sign-in" } } },
    siteId: "test", kind: "email", observedOrigin: "https://portal.example.invalid" })).toBeUndefined();
});

it("reads runsOn mac and turnless-browser; unset or anything else is throwaway", () => {
  expect(chromeSiteRunsOn({ sites: { test: { ...site, runsOn: "mac" } } }, "test")).toBe("mac");
  expect(chromeSiteRunsOn({ sites: { test: { ...site, runsOn: "turnless-browser" } } }, "test")).toBe("turnless-browser");
  expect(chromeSiteRunsOn({ sites: { test: site } }, "test")).toBe("throwaway");
  expect(chromeSiteRunsOn({ sites: { test: { ...site, runsOn: "Mac" } } }, "test")).toBe("throwaway");
  expect(chromeSiteRunsOn({ sites: { test: site } }, "missing")).toBeUndefined();
});
