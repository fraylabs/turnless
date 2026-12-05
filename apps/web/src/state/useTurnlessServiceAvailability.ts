// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { usePrimaryEnvironmentId } from "./environments";
import { useEnvironmentQuery } from "./query";
import { turnlessMobileEnvironment } from "./turnlessMobile";

export function useTurnlessServiceAvailability() {
  const environmentId = usePrimaryEnvironmentId();
  return useEnvironmentQuery(
    environmentId
      ? turnlessMobileEnvironment.serviceAvailability({ environmentId, input: {} })
      : null,
  );
}
