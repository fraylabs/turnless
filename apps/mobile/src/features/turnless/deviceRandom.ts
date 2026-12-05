// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as Crypto from "expo-crypto";

import type { RandomBytes } from "./phoneKeys.ts";

/**
 * The device's secure random source. The phone's engine (Hermes) has no global `crypto`, so key
 * and nonce bytes come from the native module instead.
 */
export const deviceRandomBytes: RandomBytes = (length) => Crypto.getRandomBytes(length);
