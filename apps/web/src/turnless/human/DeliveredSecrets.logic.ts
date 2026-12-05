// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { TurnlessDeliveredSecret } from "@t3tools/contracts";

/** "21 characters: digits, lower" from the list's metadata; never any part of the value. */
export function secretSummary(secret: Pick<TurnlessDeliveredSecret, "length" | "shape">): string {
  const kinds = secret.shape.length > 0 ? `: ${secret.shape.join(", ")}` : "";
  return `${secret.length} character${secret.length === 1 ? "" : "s"}${kinds}`;
}
