import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { EnvironmentId, TurnlessCompanyDirectory } from "@t3tools/contracts";
import { turnlessHumanEnvironment } from "../../state/turnlessHuman";
import { useAtomCommand } from "../../state/use-atom-command";
import { useFinishPendingTeam } from "./pendingTeam";
import { nextCompanySelection } from "./companySelection";

type Company = TurnlessCompanyDirectory["companies"][number];
const selectionKey = (environmentId: string) => `turnless-company:${environmentId}`;
function readSelection(environmentId: string) {
  try {
    return localStorage.getItem(selectionKey(environmentId));
  } catch {
    return null;
  }
}
export function saveCompanySelection(environmentId: string, id: string) {
  try {
    localStorage.setItem(selectionKey(environmentId), id);
  } catch {
    // Selection still works in this window when browser storage is unavailable.
  }
  window.dispatchEvent(new Event("turnless-company-changed"));
}
const CompanyContext = createContext<{
  environmentId: EnvironmentId;
  companies: readonly Company[];
  current: Company | null;
  loading: boolean;
  error: string | null;
  select: (id: string) => void;
  refresh: () => void;
} | null>(null);
export const useCompanyScope = () => useContext(CompanyContext);

export function CompanyScopeProvider({
  environmentId,
  children,
}: {
  environmentId: EnvironmentId;
  children: ReactNode;
}) {
  const read = useAtomCommand(turnlessHumanEnvironment.companies, { reportFailure: false });
  const [companies, setCompanies] = useState<readonly Company[]>([]);
  const [selected, setSelected] = useState<string | null>(() => readSelection(environmentId));
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  useFinishPendingTeam(environmentId);
  useEffect(() => {
    let live = true;
    let retry: number | undefined;
    let failures = 0;
    let preferSaved = true;
    const refresh = async () => {
      window.clearTimeout(retry);
      const result = await read({ environmentId, input: {} });
      if (!live) return;
      if (result._tag !== "Success") {
        // The first read can land before the backend is reachable, so retry soon rather than wait for the poll.
        failures += 1;
        if (failures < 10) {
          retry = window.setTimeout(() => void refresh(), 1000);
          return;
        }
        setLoading(false);
        setError("Your companies couldn't be read. Try again.");
        return;
      }
      failures = 0;
      setLoading(false);
      setError(null);
      setCompanies(result.value.companies);
      const saved = readSelection(environmentId);
      const useSaved = preferSaved;
      preferSaved = false;
      setSelected((previous) =>
        nextCompanySelection(result.value.companies, previous, saved, useSaved),
      );
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 10_000);
    const changed = () => {
      preferSaved = true;
      void refresh();
    };
    window.addEventListener("turnless-company-changed", changed);
    return () => {
      live = false;
      clearInterval(timer);
      window.clearTimeout(retry);
      window.removeEventListener("turnless-company-changed", changed);
    };
  }, [environmentId, read, revision]);
  const current = companies.find((c) => c.id === selected) ?? null;
  return (
    <CompanyContext
      value={{
        environmentId,
        companies,
        current,
        loading,
        error,
        select(id) {
          if (companies.some((c) => c.id === id)) {
            saveCompanySelection(environmentId, id);
            setSelected(id);
          }
        },
        refresh() {
          setRevision((v) => v + 1);
        },
      }}
    >
      {children}
    </CompanyContext>
  );
}
