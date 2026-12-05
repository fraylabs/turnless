import type { EnvironmentId } from "@t3tools/contracts";
import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import * as SecureStore from "expo-secure-store";
import { useEffect, useState } from "react";
import { AppState, Platform } from "react-native";

import { uuidv4 } from "../../lib/uuid";
import { turnlessMobileEnvironment } from "./turnlessMobileAtoms";
import { useAtomCommand } from "../../state/use-atom-command";

/**
 * Push for "needs you" and "done": the phone hands its APNs token to its own Mac
 * (turnless.mobile.registerDevice); the Mac's notifier sends through relay.turnless.sh.
 * No account and no third party sees which Mac the phone belongs to.
 */
const DEVICE_ID_KEY = "turnless.push.device-id";
/** Environments whose Mac accepted this phone's current token. */
const registered = new Map<string, string>();
const activeListeners = new Set<() => void>();

export function isPushActive(environmentId: string): boolean {
  return registered.has(environmentId);
}

async function deviceId(): Promise<string> {
  const existing = await SecureStore.getItemAsync(DEVICE_ID_KEY);
  if (existing) return existing;
  const created = uuidv4();
  await SecureStore.setItemAsync(DEVICE_ID_KEY, created);
  return created;
}

/** The APNs token once notifications are allowed; null otherwise (or off iOS). */
async function pushToken(): Promise<string | null> {
  if (Platform.OS !== "ios") return null;
  const permission = await Notifications.getPermissionsAsync();
  if (!permission.granted) return null;
  const token = await Notifications.getDevicePushTokenAsync();
  return token.type === "ios" && typeof token.data === "string" ? token.data : null;
}

const apsEnvironment = (): "production" | "sandbox" =>
  Constants.expoConfig?.extra?.appVariant === "development" ? "sandbox" : "production";

/** Registers this phone for push with one paired Turnless Mac, and again if the token changes. */
export function useTurnlessPushRegistration(environmentId: EnvironmentId): boolean {
  const register = useAtomCommand(turnlessMobileEnvironment.registerDevice, {
    reportFailure: false,
  });
  const [active, setActive] = useState(() => registered.has(environmentId));

  useEffect(() => {
    let cancelled = false;
    const attempt = async (token: string | null) => {
      if (token === null || registered.get(environmentId) === token) return;
      const result = await register({
        environmentId,
        input: {
          deviceId: await deviceId(),
          pushToken: token,
          apsEnvironment: apsEnvironment(),
          label: Constants.deviceName ?? "iPhone",
        },
      });
      if (result._tag === "Success") {
        registered.set(environmentId, token);
        for (const listener of activeListeners) listener();
      }
    };
    const refresh = () =>
      void pushToken().then((token) => (cancelled ? undefined : attempt(token)));
    refresh();
    const tokenSubscription = Notifications.addPushTokenListener((token) => {
      if (typeof token.data === "string") void attempt(token.data);
    });
    // Notification permission is often granted after the first read: try again on return.
    const appState = AppState.addEventListener("change", (next) => {
      if (next === "active") refresh();
    });
    const listener = () => setActive(registered.has(environmentId));
    activeListeners.add(listener);
    return () => {
      cancelled = true;
      tokenSubscription.remove();
      appState.remove();
      activeListeners.delete(listener);
    };
  }, [environmentId, register]);

  return active;
}
