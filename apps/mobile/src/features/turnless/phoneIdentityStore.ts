// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as SecureStore from "expo-secure-store";

import { deviceRandomBytes } from "./deviceRandom.ts";
import { createPhoneIdentity, type PhoneIdentity } from "./phoneKeys.ts";

/**
 * The phone's identity lives in the device's secure store and never leaves it. Only the signed
 * public half (PhoneKeyBody) is published to the account.
 */
const STORE_KEY = "turnless.phone.identity.v1";

const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

const isIdentity = (value: unknown): value is PhoneIdentity =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as PhoneIdentity).ed25519Seed === "string" &&
  typeof (value as PhoneIdentity).x25519Private === "string";

/** Returns the phone's identity, creating and storing it the first time. */
export const loadOrCreatePhoneIdentity = async (): Promise<PhoneIdentity> => {
  const stored = await SecureStore.getItemAsync(STORE_KEY, options);
  if (stored !== null) {
    const parsed: unknown = JSON.parse(stored);
    if (isIdentity(parsed)) return parsed;
  }
  const identity = createPhoneIdentity(deviceRandomBytes);
  await SecureStore.setItemAsync(STORE_KEY, JSON.stringify(identity), options);
  return identity;
};
