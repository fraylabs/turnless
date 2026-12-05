// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, TurnlessCompanyDirectory } from "@t3tools/contracts";
import { AsyncResult } from "effect/unstable/reactivity";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";

import { useWorkspaceState } from "../../state/workspace";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { currentCompany } from "./turnlessShell";
import { turnlessHumanEnvironment } from "./useTurnlessHuman";

type Company = TurnlessCompanyDirectory["companies"][number];

/**
 * The company's directory on the paired Mac (`turnless.companies.list`, the call the desktop's
 * company menu uses). The current company is the one picked on this phone, else the first.
 */
export function useTurnlessCompany(environmentId: EnvironmentId | null) {
  const read = useAtomCommand(turnlessHumanEnvironment.companies, { reportFailure: false });
  const preferences = useAtomValue(mobilePreferencesAtom);
  const { environments } = useWorkspaceState();
  const connected = environments.some(
    (environment) =>
      environment.environmentId === environmentId && environment.connectionState === "connected",
  );
  const save = useAtomSet(updateMobilePreferencesAtom);
  const [directory, setDirectory] = useState<{
    environmentId: EnvironmentId;
    companies: ReadonlyArray<Company> | null;
    error: string | null;
  }>();
  const sequence = useRef(0);
  const savedId = AsyncResult.isSuccess(preferences)
    ? (preferences.value.turnlessCompanyId ?? null)
    : null;

  const refresh = useCallback(async () => {
    if (!environmentId) return;
    const request = ++sequence.current;
    setDirectory((previous) =>
      previous?.environmentId === environmentId && previous.companies === null
        ? undefined
        : previous,
    );
    const result = await read({ environmentId, input: {} });
    if (request !== sequence.current) return;
    setDirectory((previous) =>
      result._tag === "Success"
        ? { environmentId, companies: result.value.companies, error: null }
        : {
            environmentId,
            companies: previous?.environmentId === environmentId ? previous.companies : null,
            error: "Your companies couldn't be read.",
          },
    );
  }, [environmentId, read]);

  useEffect(() => {
    void refresh();
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") void refresh();
    });
    return () => {
      sequence.current++;
      subscription.remove();
    };
  }, [connected, refresh]);

  const ready = directory?.environmentId === environmentId ? directory : undefined;
  const companies = ready?.companies ?? [];
  const loading = environmentId !== null && (!ready || preferences._tag === "Initial");
  const error = ready?.error ?? null;
  const blocked = loading || ready?.companies === null;
  const current = blocked ? null : currentCompany(companies, savedId);
  const select = useCallback((id: string) => save({ turnlessCompanyId: id }), [save]);
  return { companies, current, loading, error, blocked, select, refresh } as const;
}
