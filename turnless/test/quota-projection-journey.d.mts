// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { OrchestrationThreadDetailSnapshot } from "@t3tools/contracts";
export function assertQuotaProjectionJourney(
  before: OrchestrationThreadDetailSnapshot,
  after: OrchestrationThreadDetailSnapshot,
  observerFirst: boolean,
  stopped: boolean,
): Promise<void>;
