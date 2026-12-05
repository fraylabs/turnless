// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { EnvironmentId } from "@t3tools/contracts";
import { createContext, use, useCallback, useMemo, useState, type ReactNode } from "react";

import type { CompanyChatScope } from "../home/homeThreadList";
import { companyProjectIds } from "./turnlessShell";
import { useTurnlessCompany } from "./useTurnlessCompany";
import { useTurnlessEnvironmentIds } from "./useTurnlessHuman";

function useCompanyWorkspaceState() {
  const environmentIds = useTurnlessEnvironmentIds();
  const [requestedEnvironmentId, setRequestedEnvironmentId] = useState<EnvironmentId | null>(null);
  const [requestedProjectKey, setProjectKey] = useState<string | null>(null);
  const hasRequestedEnvironment =
    requestedEnvironmentId !== null && environmentIds.includes(requestedEnvironmentId);
  const environmentId =
    (hasRequestedEnvironment ? requestedEnvironmentId : environmentIds[0]) ?? null;
  const projectKey =
    requestedEnvironmentId === null || hasRequestedEnvironment ? requestedProjectKey : null;
  const company = useTurnlessCompany(environmentId);
  const selectEnvironment = useCallback((id: EnvironmentId, project: string | null = null) => {
    setRequestedEnvironmentId(id);
    setProjectKey(project);
  }, []);
  const selectProject = useCallback(
    (project: string | null) => {
      setRequestedEnvironmentId((previous) => (previous === environmentId ? previous : null));
      setProjectKey(project);
    },
    [environmentId],
  );
  const projectIds = companyProjectIds(company.current);
  const scope = useMemo<CompanyChatScope | null>(
    () =>
      environmentId === null
        ? null
        : { environmentId, projectIds, projectKey, onProjectChange: selectProject },
    [environmentId, projectIds, projectKey, selectProject],
  );
  return {
    company,
    environmentId,
    environmentIds,
    scope,
    selectEnvironment,
    setProjectKey: selectProject,
  };
}

const CompanyWorkspaceContext = createContext<ReturnType<typeof useCompanyWorkspaceState> | null>(
  null,
);

/** The company selection and filter outlive the Company route and its tabs. */
export function CompanyWorkspaceProvider({ children }: { readonly children: ReactNode }) {
  const workspace = useCompanyWorkspaceState();
  return (
    <CompanyWorkspaceContext.Provider value={workspace}>
      {children}
    </CompanyWorkspaceContext.Provider>
  );
}

export function useCompanyWorkspace() {
  return use(CompanyWorkspaceContext);
}
