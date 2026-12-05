// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Shared validation and stable fingerprints for workflow records.
import * as NodeCrypto from "node:crypto";

export const digest = (value) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function requireText(value, label, max = 2000) {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw Error(`${label} must contain 1–${max} characters`);
  return value.trim();
}
