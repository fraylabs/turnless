// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import {
  createFaultReporter,
  reportUncaughtFaults,
  type UncaughtErrorHooks,
} from "@t3tools/shared/faultReport";
import * as Device from "expo-device";
import { Platform } from "react-native";

import { deviceRandomBytes } from "../features/turnless/deviceRandom";
import { phoneAppVersion } from "./authClientMetadata";
import { reportFault, setFaultReporter } from "./faults";

function randomHex(): string {
  return Array.from(deviceRandomBytes(16), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Call once at start: turns fault reports on and reports errors nothing caught. */
export function startFaultReports(): void {
  setFaultReporter(
    createFaultReporter({
      dsn: process.env.EXPO_PUBLIC_TURNLESS_FAULTS_DSN,
      context: {
        app: "phone",
        release: phoneAppVersion() ?? "unknown",
        platform: Platform.OS,
        osVersion: Device.osVersion ?? undefined,
      },
      fetch: (url, init) => fetch(url, init),
      randomHex,
      now: () => Date.now(),
    }),
  );
  reportUncaughtFaults((globalThis as { ErrorUtils?: UncaughtErrorHooks }).ErrorUtils, reportFault);
}
