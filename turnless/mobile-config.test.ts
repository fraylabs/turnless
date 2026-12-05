// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vitest";

import {
  applyTurnlessMobileConfig,
  isTurnlessMobileBuild,
  resolveTurnlessMobileOptions,
  googleIosUrlScheme,
  scrubUpstreamMobileEnvironment,
  turnlessBuildEnvironment,
  TURNLESS_MOBILE_DEFAULT_BUNDLE_ID,
  type TurnlessMobileConfigInput,
  type TurnlessMobilePlugin,
} from "./mobile-config.ts";

function upstream(): TurnlessMobileConfigInput {
  return {
    name: "T3 Code",
    slug: "t3-code",
    scheme: "t3code",
    owner: "pingdotgg",
    icon: "upstream-icon.png",
    updates: {
      enabled: true,
      url: "https://u.expo.dev/upstream-project",
      checkAutomatically: "ON_LOAD",
    },
    ios: {
      icon: "upstream-ios.icon",
      bundleIdentifier: "com.t3tools.t3code",
      appleTeamId: "ARK85ZXQ4Z",
      associatedDomains: ["applinks:clerk.t3.codes"],
      entitlements: { "keychain-access-groups": ["$(AppIdentifierPrefix)com.t3tools.t3code"] },
      infoPlist: { NSLocalNetworkUsageDescription: "Allow T3 Code to connect." },
    },
    android: {
      package: "com.t3tools.t3code",
      icon: "upstream-icon.png",
      adaptiveIcon: {
        backgroundColor: "#ffffff",
        foregroundImage: "upstream-icon.png",
      },
    },
    plugins: [
      "expo-asset",
      ["@clerk/expo", { theme: "./clerk-theme.json", appleSignIn: true }],
      ["expo-sharing", { ios: { enabled: true } }],
      "./plugins/withShareExtensionDisplayName.cjs",
      ["expo-widgets", { bundleIdentifier: "com.t3tools.t3code.widgets" }],
      "./plugins/withWidgetLogoAsset.cjs",
      ["expo-notifications", { icon: "upstream-notification.png", color: "#fff" }],
      ["expo-camera", { cameraPermission: "Allow T3 Code to use the camera." }],
      ["expo-splash-screen", { image: "upstream-splash.png" }],
      ["expo-quick-actions", { androidIcons: {} }],
    ],
    extra: {
      appVariant: "production",
      relay: { url: "https://relay.t3.codes" },
      clerk: { publishableKey: "pk_upstream", jwtTemplate: "upstream-template" },
      EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID: "upstream-web",
      EXPO_PUBLIC_CLERK_GOOGLE_IOS_CLIENT_ID: "upstream-ios",
      EXPO_PUBLIC_CLERK_GOOGLE_ANDROID_CLIENT_ID: "upstream-android",
      EXPO_PUBLIC_CLERK_GOOGLE_IOS_URL_SCHEME: "upstream-scheme",
      observability: {
        tracesUrl: "https://api.axiom.co/v1/traces",
        tracesDataset: "upstream-dataset",
        tracesToken: "upstream-token",
      },
      eas: { projectId: "upstream-project" },
    },
  };
}

function pluginNames(config: TurnlessMobileConfigInput) {
  return config.plugins?.map((plugin) => (typeof plugin === "string" ? plugin : plugin[0]));
}

const mobileProjectRoot = NodeURL.fileURLToPath(new URL("../apps/mobile", import.meta.url));
const requireFromMobile = NodeModule.createRequire(
  new URL("../apps/mobile/package.json", import.meta.url),
);
const { compileModsAsync, withPlugins } = requireFromMobile("expo/config-plugins") as {
  compileModsAsync: (
    config: Record<string, unknown>,
    options: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  withPlugins: (
    config: Record<string, unknown>,
    plugins: ReadonlyArray<TurnlessMobilePlugin>,
  ) => Record<string, unknown>;
};

describe("Turnless mobile config", () => {
  it("preserves the development variant for native dev-client linking", () => {
    const source = upstream();
    const config = applyTurnlessMobileConfig(
      { ...source, extra: { ...source.extra, appVariant: "development" } },
      resolveTurnlessMobileOptions({}),
    );
    expect(config.extra?.appVariant).toBe("development");
  });
  it("is opt-in and resolves a distinct default identity", () => {
    expect(isTurnlessMobileBuild({})).toBe(false);
    expect(isTurnlessMobileBuild({ TURNLESS_BUILD: "1" })).toBe(true);
    expect(resolveTurnlessMobileOptions({})).toEqual({
      bundleIdentifier: TURNLESS_MOBILE_DEFAULT_BUNDLE_ID,
    });
  });

  it("takes the TestFlight build number from the environment", () => {
    expect(resolveTurnlessMobileOptions({ TURNLESS_IOS_BUILD_NUMBER: "7" }).buildNumber).toBe("7");
    expect(() => resolveTurnlessMobileOptions({ TURNLESS_IOS_BUILD_NUMBER: "1.2" })).toThrow();
    const config = applyTurnlessMobileConfig(
      { name: "T3 Code", slug: "t3-code" },
      { bundleIdentifier: TURNLESS_MOBILE_DEFAULT_BUNDLE_ID, buildNumber: "7" },
    );
    expect(config.ios?.buildNumber).toBe("7");
  });

  it("hands Xcode's release bundling the same Turnless selection", () => {
    const config = applyTurnlessMobileConfig(
      { name: "T3 Code", slug: "t3-code", extra: { appVariant: "production" } },
      {
        bundleIdentifier: TURNLESS_MOBILE_DEFAULT_BUNDLE_ID,
        buildNumber: "8",
        googleIosClientId: "123-abc.apps.googleusercontent.com",
      },
    );
    const plugin = config.plugins?.find(
      (entry) => Array.isArray(entry) && entry[0] === "./plugins/withTurnlessXcodeEnv.cjs",
    ) as [string, { exports: Record<string, string | undefined> }] | undefined;
    expect(plugin?.[1].exports).toMatchObject({
      TURNLESS_BUILD: "1",
      APP_VARIANT: "production",
      TURNLESS_IOS_BUNDLE_ID: TURNLESS_MOBILE_DEFAULT_BUNDLE_ID,
      TURNLESS_IOS_BUILD_NUMBER: "8",
      EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID: "123-abc.apps.googleusercontent.com",
    });
  });

  it("keeps the phone's own Google client, which the scrub would otherwise remove", () => {
    const environment: Record<string, string | undefined> = {
      EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID: "123-abc.apps.googleusercontent.com",
    };
    const options = resolveTurnlessMobileOptions(environment);
    scrubUpstreamMobileEnvironment(environment);

    expect(environment).toEqual({});
    expect(options.googleIosClientId).toBe("123-abc.apps.googleusercontent.com");
    expect(googleIosUrlScheme("123-abc.apps.googleusercontent.com")).toBe(
      "com.googleusercontent.apps.123-abc",
    );
    expect(() =>
      resolveTurnlessMobileOptions({ EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID: "not-a-client" }),
    ).toThrow(/Google iOS client ID/);
  });

  it("keeps the app's own link schemes beside Google's return scheme", () => {
    const withGoogle = applyTurnlessMobileConfig(
      upstream(),
      resolveTurnlessMobileOptions({
        EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID: "123-abc.apps.googleusercontent.com",
      }),
    );
    expect(withGoogle.ios).toMatchObject({
      infoPlist: {
        CFBundleURLTypes: [
          { CFBundleURLSchemes: ["turnless", "sh.turnless.mobile"] },
          { CFBundleURLSchemes: ["com.googleusercontent.apps.123-abc"] },
        ],
      },
    });

    const without = applyTurnlessMobileConfig(upstream(), resolveTurnlessMobileOptions({}));
    expect(JSON.stringify(without.ios)).not.toContain("CFBundleURLTypes");
  });

  it("removes upstream ownership, service, signing and update configuration", () => {
    const config = applyTurnlessMobileConfig(upstream(), resolveTurnlessMobileOptions({}));

    expect(config).toMatchObject({
      name: "Turnless",
      slug: "turnless",
      scheme: "turnless",
      icon: "../../turnless/icon.png",
      updates: { enabled: false, checkAutomatically: "NEVER", fallbackToCacheTimeout: 0 },
      ios: {
        bundleIdentifier: "sh.turnless.mobile",
        icon: "../../turnless/icon.png",
        infoPlist: {
          NSLocalNetworkUsageDescription:
            "Allow Turnless to connect to Turnless servers on your local network.",
        },
      },
      android: { package: "sh.turnless.mobile" },
      extra: {
        turnlessBuild: true,
        relay: { url: null },
        clerk: { publishableKey: null, jwtTemplate: null },
      },
    });
    expect(config).not.toHaveProperty("owner");
    expect(config.updates).not.toHaveProperty("url");
    expect(config.ios).not.toHaveProperty("appleTeamId");
    expect(config.ios).not.toHaveProperty("associatedDomains");
    expect(config.extra).not.toHaveProperty("eas");
    expect(config.extra).not.toHaveProperty("observability");
    expect(config.extra).not.toHaveProperty("EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID");
    expect(pluginNames(config)).not.toContain("@clerk/expo");
    expect(pluginNames(config)).not.toContain("expo-sharing");
    expect(pluginNames(config)).not.toContain("expo-widgets");
    expect(pluginNames(config)).not.toContain("./plugins/withoutIosPersonalTeamCapabilities.cjs");
    expect(pluginNames(config)).toContain("./plugins/withTurnlessCapabilities.cjs");
    expect(pluginNames(config)?.indexOf("./plugins/withTurnlessCapabilities.cjs")).toBeLessThan(
      pluginNames(config)?.indexOf("expo-notifications") ?? -1,
    );
    expect(JSON.stringify(config)).not.toMatch(/pingdotgg|t3tools|clerk\.t3\.codes|u\.expo\.dev/);
  });

  it("publishes under our own EAS project and owner only when both are supplied", () => {
    const projectId = "0b7f2a3e-5c1d-4e8a-9f6b-2d4c8e1a7b93";
    const config = applyTurnlessMobileConfig(
      upstream(),
      resolveTurnlessMobileOptions({
        TURNLESS_EAS_PROJECT_ID: projectId,
        TURNLESS_EXPO_OWNER: "turnless",
      }),
    );

    expect(config).toMatchObject({
      owner: "turnless",
      updates: {
        enabled: true,
        url: `https://u.expo.dev/${projectId}`,
        checkAutomatically: "ON_LOAD",
      },
      extra: { eas: { projectId } },
    });
    expect(JSON.stringify(config)).not.toMatch(/pingdotgg|d763fcb8/);
    expect(() => resolveTurnlessMobileOptions({ TURNLESS_EAS_PROJECT_ID: projectId })).toThrow(
      /supplied together/,
    );
    expect(() =>
      resolveTurnlessMobileOptions({
        TURNLESS_EAS_PROJECT_ID: "d763fcb8-d37c-41ea-a773-b54a0ab4a454",
        TURNLESS_EXPO_OWNER: "turnless",
      }),
    ).toThrow(/upstream T3 Expo project/);
    expect(() =>
      resolveTurnlessMobileOptions({
        TURNLESS_EAS_PROJECT_ID: projectId,
        TURNLESS_EXPO_OWNER: "pingdotgg",
      }),
    ).toThrow(/upstream T3 Expo project/);
  });

  it("takes the accounts service from the build's own environment, HTTPS only", () => {
    expect(
      resolveTurnlessMobileOptions({ TURNLESS_ACCOUNTS_URL: "https://accounts.example.test" })
        .accountsUrl,
    ).toBe("https://accounts.example.test/");
    expect(resolveTurnlessMobileOptions({}).accountsUrl).toBeUndefined();
    expect(() =>
      resolveTurnlessMobileOptions({ TURNLESS_ACCOUNTS_URL: "http://accounts.example.test" }),
    ).toThrow(/TURNLESS_ACCOUNTS_URL must be a credential-free HTTPS URL/);
    expect(
      turnlessBuildEnvironment(
        resolveTurnlessMobileOptions({ TURNLESS_ACCOUNTS_URL: "https://accounts.example.test" }),
        "production",
      ),
    ).toMatchObject({ TURNLESS_ACCOUNTS_URL: "https://accounts.example.test/" });
  });

  it("takes the fault-report address from the build's own environment and checks its shape", () => {
    const dsn = "https://0123456789abcdef@faults.example.test/7";
    expect(resolveTurnlessMobileOptions({ TURNLESS_FAULTS_DSN: dsn }).faultsDsn).toBe(dsn);
    expect(resolveTurnlessMobileOptions({}).faultsDsn).toBeUndefined();
    for (const bad of [
      "http://0123456789abcdef@faults.example.test/7",
      "https://faults.example.test/7",
      "https://key:password@faults.example.test/7",
      "https://key@faults.example.test/project",
      "https://key@faults.example.test/7?x=1",
    ]) {
      expect(() => resolveTurnlessMobileOptions({ TURNLESS_FAULTS_DSN: bad })).toThrow(
        /TURNLESS_FAULTS_DSN must/,
      );
    }
    expect(
      turnlessBuildEnvironment(
        resolveTurnlessMobileOptions({ TURNLESS_FAULTS_DSN: dsn }),
        "production",
      ),
    ).toMatchObject({ TURNLESS_FAULTS_DSN: dsn });
  });

  it("keeps push but no sign-in or app groups when Expo evaluates the iOS mods", async () => {
    const config = applyTurnlessMobileConfig(upstream(), resolveTurnlessMobileOptions({}));
    const plugins = config.plugins ?? [];
    const compiled = await compileModsAsync(
      withPlugins(
        {
          ...config,
          _internal: {
            projectRoot: mobileProjectRoot,
            dynamicConfigPath: null,
            staticConfigPath: null,
            packageJsonPath: NodeURL.fileURLToPath(
              new URL("../apps/mobile/package.json", import.meta.url),
            ),
          },
        },
        plugins,
      ),
      {
        projectRoot: mobileProjectRoot,
        platforms: ["ios"],
        introspect: true,
        ignoreExistingNativeFiles: true,
      },
    );
    const internal = compiled._internal as {
      modResults?: { ios?: { entitlements?: Record<string, unknown> } };
    };

    expect(internal.modResults?.ios?.entitlements).toEqual({
      "aps-environment": "production",
      "keychain-access-groups": ["$(AppIdentifierPrefix)sh.turnless.mobile"],
    });
  });

  it("accepts only complete explicit Turnless relay authentication", () => {
    const options = resolveTurnlessMobileOptions({
      TURNLESS_IOS_BUNDLE_ID: "org.example.turnless.test",
      TURNLESS_IOS_TEAM_ID: "AB12CD34EF",
      TURNLESS_RELAY_URL: "https://relay.turnless.example",
      TURNLESS_CLERK_PUBLISHABLE_KEY: "pk_turnless",
      TURNLESS_CLERK_JWT_TEMPLATE: "turnless-relay",
    });
    const config = applyTurnlessMobileConfig(upstream(), options);

    expect(config.ios).toMatchObject({
      bundleIdentifier: "org.example.turnless.test",
      appleTeamId: "AB12CD34EF",
    });
    expect(config.extra).toMatchObject({
      relay: { url: "https://relay.turnless.example/" },
      clerk: { publishableKey: "pk_turnless", jwtTemplate: "turnless-relay" },
    });
    expect(pluginNames(config)).toContain("@clerk/expo");
    const clerk = config.plugins?.find(
      (plugin) => Array.isArray(plugin) && plugin[0] === "@clerk/expo",
    );
    expect(clerk).toEqual(["@clerk/expo", { theme: "./clerk-theme.json", appleSignIn: false }]);
  });

  it("rejects partial or invalid Turnless identity and cloud values", () => {
    expect(() =>
      resolveTurnlessMobileOptions({ TURNLESS_CLERK_PUBLISHABLE_KEY: "pk_partial" }),
    ).toThrow(/requires TURNLESS_RELAY_URL/);
    expect(() => resolveTurnlessMobileOptions({ TURNLESS_RELAY_URL: "http://localhost" })).toThrow(
      /HTTPS URL/,
    );
    for (const relayUrl of [
      "https://user@relay.turnless.example",
      "https://relay.turnless.example?owner=upstream",
      "https://relay.turnless.example#upstream",
    ]) {
      expect(() => resolveTurnlessMobileOptions({ TURNLESS_RELAY_URL: relayUrl })).toThrow(
        /credential-free HTTPS URL/,
      );
    }
    expect(() => resolveTurnlessMobileOptions({ TURNLESS_IOS_BUNDLE_ID: "not-a-bundle" })).toThrow(
      /reverse-DNS/,
    );
    expect(() =>
      resolveTurnlessMobileOptions({ TURNLESS_IOS_BUNDLE_ID: "com.t3tools.t3code.preview" }),
    ).toThrow(/must not reuse/);
    expect(() => resolveTurnlessMobileOptions({ TURNLESS_IOS_TEAM_ID: "short" })).toThrow(
      /ten-character/,
    );
  });

  it("scrubs upstream public values before Metro evaluates the app", () => {
    const environment: Record<string, string | undefined> = {
      TURNLESS_BUILD: "1",
      TURNLESS_RELAY_URL: "https://relay.turnless.example",
      EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: "pk_upstream",
      EXPO_PUBLIC_CLERK_GOOGLE_IOS_CLIENT_ID: "google-upstream",
      EXPO_PUBLIC_MARKETING_SITE_URL: "https://t3.codes",
      EXPO_PUBLIC_OTLP_TRACES_TOKEN: "telemetry-upstream",
      EXPO_PUBLIC_REVIEW_HIGHLIGHTER_ENGINE: "native",
      EXPO_PUBLIC_SHOWCASE: "1",
      T3CODE_RELAY_URL: "https://relay.t3.codes",
      T3CODE_IOS_PERSONAL_TEAM: "1",
    };
    scrubUpstreamMobileEnvironment(environment);
    expect(environment).toEqual({
      TURNLESS_BUILD: "1",
      TURNLESS_RELAY_URL: "https://relay.turnless.example",
    });
  });
});
