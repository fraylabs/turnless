// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { RuntimeMode } from "@t3tools/contracts";

export const runtimeModeLabels: Record<RuntimeMode, string> = {
  "approval-required": "Supervised",
  "auto-accept-edits": "Auto-accept edits",
  auto: "Auto",
  "full-access": "Full access",
};
