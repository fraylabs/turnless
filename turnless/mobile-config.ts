// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
type Environment = Record<string, string | undefined>;

export type TurnlessMobilePlugin = string | [string, Record<string, unknown>];

export interface TurnlessMobileConfigInput {
  readonly name: string;
  readonly slug: string;
  readonly scheme?: string;
  readonly owner?: string;
  readonly icon?: string;
  readonly updates?: Record<string, unknown>;
  readonly ios?: Record<string, unknown>;
  readonly android?: Record<string, unknown>;
  readonly web?: Record<string, unknown>;
  readonly plugins?: ReadonlyArray<TurnlessMobilePlugin>;
  readonly extra?: Record<string, unknown>;
  readonly [key: string]: unknown;
}

export interface TurnlessMobileOptions {
  readonly bundleIdentifier: string;
  readonly appleTeamId?: string;
  /** CFBundleVersion for a TestFlight upload; must rise with every upload. */
  readonly buildNumber?: string;
  /** Our own EAS project; its ID also names our update channel. */
  readonly easProjectId?: string;
  readonly expoOwner?: string;
  /** Turnless accounts service the phone signs in through; injected per brand, never in eas.json. */
  readonly accountsUrl?: string;
  readonly relayUrl?: string;
  readonly clerkPublishableKey?: string;
  readonly clerkJwtTemplate?: string;
  /** Our public Google iOS client. The phone shows "Continue with Google" only with it. */
  readonly googleIosClientId?: string;
  /** Where the phone sends fault reports. Without it the phone sends none. */
  readonly faultsDsn?: string;
}

export const TURNLESS_MOBILE_BUILD_ENV = "TURNLESS_BUILD";
export const TURNLESS_MOBILE_DEFAULT_BUNDLE_ID = "sh.turnless.mobile";

const TURNLESS_ICON = "../../turnless/icon.png";
const TURNLESS_XCODE_ENV_PLUGIN = "./plugins/withTurnlessXcodeEnv.cjs";
const TURNLESS_NOTIFICATION_ICON = "../../turnless/icon-32.png";
const BUNDLE_IDENTIFIER_PATTERN = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const APPLE_TEAM_PATTERN = /^[A-Z0-9]{10}$/;
const EAS_PROJECT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EXPO_OWNER_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
/** Upstream T3's EAS project and owner; a Turnless build must never publish under them. */
const UPSTREAM_EAS_PROJECT_ID = "d763fcb8-d37c-41ea-a773-b54a0ab4a454";
const UPSTREAM_EXPO_OWNER = "pingdotgg";
const UPSTREAM_PUBLIC_ENV = [
  "T3CODE_RELAY_URL",
  "VITE_T3CODE_RELAY_URL",
  "T3CODE_CLERK_PUBLISHABLE_KEY",
  "VITE_CLERK_PUBLISHABLE_KEY",
  "EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY",
  "T3CODE_CLERK_JWT_TEMPLATE",
  "VITE_CLERK_JWT_TEMPLATE",
  "EXPO_PUBLIC_CLERK_JWT_TEMPLATE",
  "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
  "VITE_CLERK_CLI_OAUTH_CLIENT_ID",
  "EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID",
  "EXPO_PUBLIC_CLERK_GOOGLE_IOS_CLIENT_ID",
  "EXPO_PUBLIC_CLERK_GOOGLE_ANDROID_CLIENT_ID",
  "EXPO_PUBLIC_CLERK_GOOGLE_IOS_URL_SCHEME",
  "T3CODE_MOBILE_OTLP_TRACES_URL",
  "EXPO_PUBLIC_OTLP_TRACES_URL",
  "T3CODE_MOBILE_OTLP_TRACES_DATASET",
  "EXPO_PUBLIC_OTLP_TRACES_DATASET",
  "T3CODE_MOBILE_OTLP_TRACES_TOKEN",
  "EXPO_PUBLIC_OTLP_TRACES_TOKEN",
  "T3CODE_TELEMETRY_ENABLED",
  "T3CODE_IOS_PERSONAL_TEAM",
  "T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID",
] as const;

const GOOGLE_IOS_CLIENT_ID_PATTERN = /^[0-9a-z-]+\.apps\.googleusercontent\.com$/;

/** Google's iOS sign-in returns to the client ID written backwards. */
export function googleIosUrlScheme(clientId: string): string {
  return `com.googleusercontent.apps.${clientId.replace(/\.apps\.googleusercontent\.com$/, "")}`;
}

function optional(value: string | undefined): string | undefined {
  const result = value?.trim();
  return result ? result : undefined;
}

function requireHttps(name: string, value: string | undefined): string | undefined {
  const result = optional(value);
  if (result === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(result);
  } catch {
    throw new Error(`${name} must be an HTTPS URL`);
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error(`${name} must be a credential-free HTTPS URL without query or hash`);
  }
  return url.toString();
}

/** A fault collector's project address: `https://<public key>@host/<project number>`. */
function requireFaultsDsn(name: string, value: string | undefined): string | undefined {
  const result = optional(value);
  if (result === undefined) return undefined;
  let url: URL;
  try {
    url = new URL(result);
  } catch {
    throw new Error(`${name} must be an HTTPS fault-report address`);
  }
  if (
    url.protocol !== "https:" ||
    url.username === "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    !/^\/\d+\/?$/.test(url.pathname)
  ) {
    throw new Error(
      `${name} must look like https://<public key>@host/<project number>, with no password, query or hash`,
    );
  }
  return result;
}

export function isTurnlessMobileBuild(environment: Environment = process.env): boolean {
  return environment[TURNLESS_MOBILE_BUILD_ENV] === "1";
}

export function resolveTurnlessMobileOptions(environment: Environment): TurnlessMobileOptions {
  const bundleIdentifier =
    optional(environment.TURNLESS_IOS_BUNDLE_ID) ?? TURNLESS_MOBILE_DEFAULT_BUNDLE_ID;
  if (!BUNDLE_IDENTIFIER_PATTERN.test(bundleIdentifier)) {
    throw new Error("TURNLESS_IOS_BUNDLE_ID must be a reverse-DNS identifier");
  }
  if (/^com\.t3tools(?:\.|$)/i.test(bundleIdentifier)) {
    throw new Error("TURNLESS_IOS_BUNDLE_ID must not reuse an upstream T3 bundle identifier");
  }
  const appleTeamId = optional(environment.TURNLESS_IOS_TEAM_ID);
  if (appleTeamId !== undefined && !APPLE_TEAM_PATTERN.test(appleTeamId)) {
    throw new Error("TURNLESS_IOS_TEAM_ID must be a ten-character Apple team identifier");
  }
  const buildNumber = optional(environment.TURNLESS_IOS_BUILD_NUMBER);
  if (buildNumber !== undefined && !/^[1-9]\d{0,8}$/.test(buildNumber)) {
    throw new Error("TURNLESS_IOS_BUILD_NUMBER must be a positive whole number");
  }

  const easProjectId = optional(environment.TURNLESS_EAS_PROJECT_ID);
  const expoOwner = optional(environment.TURNLESS_EXPO_OWNER);
  if ((easProjectId === undefined) !== (expoOwner === undefined)) {
    throw new Error("TURNLESS_EAS_PROJECT_ID and TURNLESS_EXPO_OWNER must be supplied together");
  }
  if (easProjectId !== undefined && !EAS_PROJECT_ID_PATTERN.test(easProjectId)) {
    throw new Error("TURNLESS_EAS_PROJECT_ID must be an Expo project UUID");
  }
  if (expoOwner !== undefined && !EXPO_OWNER_PATTERN.test(expoOwner)) {
    throw new Error("TURNLESS_EXPO_OWNER must be an Expo account slug");
  }
  if (easProjectId === UPSTREAM_EAS_PROJECT_ID || expoOwner === UPSTREAM_EXPO_OWNER) {
    throw new Error("TURNLESS_EAS_PROJECT_ID must not reuse the upstream T3 Expo project");
  }

  const accountsUrl = requireHttps("TURNLESS_ACCOUNTS_URL", environment.TURNLESS_ACCOUNTS_URL);
  // Same name as the other build profiles in eas.json. Read here because the scrub removes it.
  const googleIosClientId = optional(environment.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID);
  if (googleIosClientId !== undefined && !GOOGLE_IOS_CLIENT_ID_PATTERN.test(googleIosClientId)) {
    throw new Error("EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID must be a Google iOS client ID");
  }
  const faultsDsn = requireFaultsDsn("TURNLESS_FAULTS_DSN", environment.TURNLESS_FAULTS_DSN);
  const relayUrl = requireHttps("TURNLESS_RELAY_URL", environment.TURNLESS_RELAY_URL);
  const clerkPublishableKey = optional(environment.TURNLESS_CLERK_PUBLISHABLE_KEY);
  const clerkJwtTemplate = optional(environment.TURNLESS_CLERK_JWT_TEMPLATE);
  const suppliedCloudValues = [relayUrl, clerkPublishableKey, clerkJwtTemplate].filter(
    (value) => value !== undefined,
  ).length;
  if (suppliedCloudValues !== 0 && suppliedCloudValues !== 3) {
    throw new Error(
      "Turnless relay authentication requires TURNLESS_RELAY_URL, " +
        "TURNLESS_CLERK_PUBLISHABLE_KEY and TURNLESS_CLERK_JWT_TEMPLATE together",
    );
  }

  return {
    bundleIdentifier,
    ...(appleTeamId === undefined ? {} : { appleTeamId }),
    ...(buildNumber === undefined ? {} : { buildNumber }),
    ...(easProjectId === undefined ? {} : { easProjectId }),
    ...(expoOwner === undefined ? {} : { expoOwner }),
    ...(accountsUrl === undefined ? {} : { accountsUrl }),
    ...(relayUrl === undefined ? {} : { relayUrl }),
    ...(clerkPublishableKey === undefined ? {} : { clerkPublishableKey }),
    ...(clerkJwtTemplate === undefined ? {} : { clerkJwtTemplate }),
    ...(googleIosClientId === undefined ? {} : { googleIosClientId }),
    ...(faultsDsn === undefined ? {} : { faultsDsn }),
  };
}

/** Remove values Expo could otherwise inline from the upstream repository environment. */
export function scrubUpstreamMobileEnvironment(environment: Environment): void {
  for (const name of UPSTREAM_PUBLIC_ENV) delete environment[name];
  for (const name of Object.keys(environment)) {
    if (name.startsWith("EXPO_PUBLIC_")) delete environment[name];
  }
}

function pluginName(plugin: TurnlessMobilePlugin): string {
  return typeof plugin === "string" ? plugin : plugin[0];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

export const TURNLESS_CAPABILITIES_PLUGIN = "./plugins/withTurnlessCapabilities.cjs";

function turnlessPlugins(
  plugins: TurnlessMobileConfigInput["plugins"],
  cloudEnabled: boolean,
  appVariant: unknown,
): ReadonlyArray<TurnlessMobilePlugin> {
  const capabilityStripPlugin = "./plugins/withoutIosPersonalTeamCapabilities.cjs";
  const removed = new Set([
    "expo-sharing",
    "expo-widgets",
    "./plugins/withShareExtensionDisplayName.cjs",
    "./plugins/withWidgetLogoAsset.cjs",
    capabilityStripPlugin,
  ]);
  const result = (plugins ?? [])
    .filter((plugin) => !removed.has(pluginName(plugin)))
    .filter((plugin) => cloudEnabled || pluginName(plugin) !== "@clerk/expo")
    .map((plugin): TurnlessMobilePlugin => {
      const name = pluginName(plugin);
      if (name === "@clerk/expo") {
        return ["@clerk/expo", { theme: "./clerk-theme.json", appleSignIn: false }];
      }
      if (name === "expo-notifications") {
        // Development builds talk to the APNs sandbox; everything else to production.
        return [
          name,
          {
            icon: TURNLESS_NOTIFICATION_ICON,
            color: "#000000",
            mode: appVariant === "development" ? "development" : "production",
          },
        ];
      }
      if (name === "expo-camera") {
        return [
          name,
          {
            cameraPermission:
              "Allow Turnless to access your camera so you can scan pairing QR codes.",
            microphonePermission: false,
            barcodeScannerEnabled: true,
            recordAudioAndroid: false,
          },
        ];
      }
      if (name === "expo-splash-screen") {
        return [
          name,
          {
            image: TURNLESS_ICON,
            resizeMode: "contain",
            backgroundColor: "#ffffff",
            imageWidth: 220,
            dark: { image: TURNLESS_ICON, backgroundColor: "#0a0a0a" },
          },
        ];
      }
      if (name === "expo-quick-actions") {
        return [
          name,
          {
            androidIcons: {
              shortcut_icon: { foregroundImage: TURNLESS_ICON, backgroundColor: "#000000" },
            },
          },
        ];
      }
      return plugin;
    });

  // Expo evaluates same-type mods in reverse registration order. Register the
  // capabilities plugin before expo-notifications so its entitlements mod runs after
  // the ones that add Sign in with Apple and app groups; push stays.
  const notificationsIndex = result.findIndex(
    (plugin) => pluginName(plugin) === "expo-notifications",
  );
  result.splice(notificationsIndex < 0 ? 0 : notificationsIndex, 0, TURNLESS_CAPABILITIES_PLUGIN);
  return result;
}

/**
 * The environment that selects this identity. Xcode's release bundling step evaluates the
 * app config again, so prebuild hands it the same values through ios/.xcode.env.
 */
export function turnlessBuildEnvironment(
  options: TurnlessMobileOptions,
  appVariant: unknown,
): Record<string, string | undefined> {
  return {
    [TURNLESS_MOBILE_BUILD_ENV]: "1",
    EXPO_NO_DOTENV: "1",
    APP_VARIANT: typeof appVariant === "string" ? appVariant : undefined,
    TURNLESS_IOS_BUNDLE_ID: options.bundleIdentifier,
    TURNLESS_IOS_TEAM_ID: options.appleTeamId,
    TURNLESS_IOS_BUILD_NUMBER: options.buildNumber,
    TURNLESS_EAS_PROJECT_ID: options.easProjectId,
    TURNLESS_EXPO_OWNER: options.expoOwner,
    TURNLESS_ACCOUNTS_URL: options.accountsUrl,
    TURNLESS_RELAY_URL: options.relayUrl,
    TURNLESS_CLERK_PUBLISHABLE_KEY: options.clerkPublishableKey,
    TURNLESS_CLERK_JWT_TEMPLATE: options.clerkJwtTemplate,
    EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID: options.googleIosClientId,
    TURNLESS_FAULTS_DSN: options.faultsDsn,
  };
}

/** Apply private Turnless identity and remove upstream-owned service configuration. */
export function applyTurnlessMobileConfig(
  upstream: TurnlessMobileConfigInput,
  options: TurnlessMobileOptions,
): TurnlessMobileConfigInput {
  const {
    owner: _owner,
    updates: _upstreamUpdates,
    extra: upstreamExtra,
    ios: upstreamIos,
    ...base
  } = upstream;
  const {
    eas: _eas,
    observability: _observability,
    EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID: _googleWeb,
    EXPO_PUBLIC_CLERK_GOOGLE_IOS_CLIENT_ID: _googleIos,
    EXPO_PUBLIC_CLERK_GOOGLE_ANDROID_CLIENT_ID: _googleAndroid,
    EXPO_PUBLIC_CLERK_GOOGLE_IOS_URL_SCHEME: _googleIosScheme,
    ...safeExtra
  } = upstreamExtra ?? {};
  const {
    appleTeamId: _appleTeamId,
    associatedDomains: _associatedDomains,
    entitlements: _upstreamEntitlements,
    infoPlist: upstreamInfoPlist,
    ...safeIos
  } = upstreamIos ?? {};
  const cloudEnabled = options.relayUrl !== undefined;

  return {
    ...base,
    name: "Turnless",
    slug: "turnless",
    scheme: "turnless",
    icon: TURNLESS_ICON,
    // Without our own EAS project a Turnless build has no update channel at all.
    ...(options.easProjectId === undefined || options.expoOwner === undefined
      ? {}
      : { owner: options.expoOwner }),
    updates:
      options.easProjectId === undefined
        ? { enabled: false, checkAutomatically: "NEVER", fallbackToCacheTimeout: 0 }
        : {
            enabled: true,
            url: `https://u.expo.dev/${options.easProjectId}`,
            checkAutomatically: "ON_LOAD",
            fallbackToCacheTimeout: 0,
          },
    ios: {
      ...safeIos,
      icon: TURNLESS_ICON,
      bundleIdentifier: options.bundleIdentifier,
      entitlements: {
        "keychain-access-groups": [`$(AppIdentifierPrefix)${options.bundleIdentifier}`],
      },
      ...(options.appleTeamId === undefined ? {} : { appleTeamId: options.appleTeamId }),
      ...(options.buildNumber === undefined ? {} : { buildNumber: options.buildNumber }),
      infoPlist: {
        ...record(upstreamInfoPlist),
        // A URL type list written here replaces the one Expo makes from `scheme`, so with Google's
        // return scheme the app's own two are listed beside it.
        ...(options.googleIosClientId === undefined
          ? {}
          : {
              CFBundleURLTypes: [
                { CFBundleURLSchemes: ["turnless", options.bundleIdentifier] },
                { CFBundleURLSchemes: [googleIosUrlScheme(options.googleIosClientId)] },
              ],
            }),
        NSLocalNetworkUsageDescription:
          "Allow Turnless to connect to Turnless servers on your local network.",
        NSPhotoLibraryAddUsageDescription: "Allow Turnless to save images to your photo library.",
      },
    },
    android: {
      ...upstream.android,
      icon: TURNLESS_ICON,
      package: options.bundleIdentifier,
      adaptiveIcon: {
        backgroundColor: "#000000",
        foregroundImage: TURNLESS_ICON,
        monochromeImage: TURNLESS_ICON,
      },
    },
    web: { ...upstream.web, favicon: TURNLESS_ICON },
    plugins: [
      ...turnlessPlugins(upstream.plugins, cloudEnabled, safeExtra.appVariant),
      [
        TURNLESS_XCODE_ENV_PLUGIN,
        { exports: turnlessBuildEnvironment(options, safeExtra.appVariant) },
      ],
    ],
    extra: {
      ...safeExtra,
      ...(options.easProjectId === undefined ? {} : { eas: { projectId: options.easProjectId } }),
      iosPersonalTeamBuild: true,
      turnlessBuild: true,
      relay: { url: options.relayUrl ?? null },
      clerk: {
        publishableKey: options.clerkPublishableKey ?? null,
        jwtTemplate: options.clerkJwtTemplate ?? null,
      },
    },
  };
}
