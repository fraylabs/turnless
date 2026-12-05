import type { AuthClientPresentationMetadata } from "@t3tools/contracts";
import * as Device from "expo-device";
import Constants from "expo-constants";
import { Platform } from "react-native";

/** The app version with the iOS build number, so the server can tell builds apart. */
export function phoneAppVersion(): string | undefined {
  const version = Constants.expoConfig?.version;
  const build = Constants.expoConfig?.ios?.buildNumber;
  if (!version) return undefined;
  return build ? `${version} (${build})` : version;
}

export function authClientMetadata(appVersion?: string): AuthClientPresentationMetadata {
  const osMajorVersion = Number.parseInt(Device.osVersion?.split(".")[0] ?? "", 10);
  const deviceModel = Device.modelName?.trim();

  return {
    label: Constants.expoConfig?.extra?.turnlessBuild ? "Turnless Mobile" : "T3 Code Mobile",
    deviceType:
      Device.deviceType === Device.DeviceType.TABLET
        ? "tablet"
        : Device.deviceType === Device.DeviceType.PHONE
          ? "mobile"
          : "unknown",
    ...(Platform.OS === "ios" ? { os: "iOS" } : Platform.OS === "android" ? { os: "Android" } : {}),
    ...(Number.isFinite(osMajorVersion) && osMajorVersion > 0 ? { osMajorVersion } : {}),
    ...(deviceModel ? { deviceModel } : {}),
    surface: "mobile",
    ...(appVersion ? { appVersion } : {}),
  };
}
