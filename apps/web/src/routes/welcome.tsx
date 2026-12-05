import { createFileRoute, redirect, useLocation, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import { NoProjectsHero } from "../components/NoProjectsHero";
import { WelcomeWizard } from "../components/onboarding/WelcomeWizard";
import { TurnlessWelcome } from "../components/onboarding/TurnlessWelcome";
import { IS_TURNLESS_BUILD } from "../branding";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import {
  type CompanyRead,
  shouldUseTurnlessWelcome,
  welcomeRedirectTarget,
} from "../onboarding/turnlessWelcome.logic";
import { turnlessHumanEnvironment } from "../state/turnlessHuman";
import { usePrimaryEnvironment } from "../state/environments";
import { useAtomCommand } from "../state/use-atom-command";

/** Onboarding overlays the workspace. Visiting /welcome reopens setup. */
export const Route = createFileRoute("/welcome")({
  validateSearch: (search: Record<string, unknown>): { pack?: boolean } =>
    search.pack === true || search.pack === "true" ? { pack: true } : {},
  beforeLoad: ({ context }) => {
    const { authGateState } = context;
    if (authGateState.status !== "authenticated" && authGateState.status !== "hosted-static") {
      throw redirect({ to: "/pair", replace: true });
    }
  },
  component: WelcomeRouteView,
});

function WelcomeRouteView() {
  const { pack } = Route.useSearch();
  const { authGateState } = Route.useRouteContext();
  const navigate = useNavigate();
  // The root shell can remount this pending outlet after the location changes.
  // Never reopen setup while the destination route is still loading.
  const isWelcomeRoute = useLocation({ select: (location) => location.pathname === "/welcome" });
  const [dismissed, setDismissed] = useState(false);
  const environment = usePrimaryEnvironment();
  const readCompanies = useAtomCommand(turnlessHumanEnvironment.companies, { reportFailure: false });
  const [companies, setCompanies] = useState<CompanyRead>("pending");
  const openNewThread = useNewThreadHandler();
  // An authenticated gate means a primary server is serving this app —
  // desktop, `npx t3`, or a dev server — and that server is "this machine"
  // no matter what hostname the browser used. Only hosted-static has no
  // local server to offer.
  const localAvailable = authGateState.status === "authenticated";
  // Candidate branding may use a display name such as "Turnless Candidate".
  // Select the Turnless first-run flow by build identity, not display name.
  const turnless = shouldUseTurnlessWelcome({
    isTurnlessBuild: IS_TURNLESS_BUILD,
    localAvailable,
  });
  const environmentId = environment?.environmentId;
  // Turnless: a company that already exists goes to its Inbox, not a "Start blank" first run.
  const companyRedirect = turnless ? welcomeRedirectTarget({ companies, pack: pack ?? false }) : null;
  useEffect(() => {
    if (!turnless || environmentId === undefined) return;
    let live = true;
    let retry: number | undefined;
    let failures = 0;
    // A fresh page load can read before the backend socket is up, as CompanyScope also allows for.
    const read = async () => {
      const result = await readCompanies({ environmentId, input: {} });
      if (!live) return;
      if (result._tag === "Success") {
        setCompanies(result.value.companies.length);
        return;
      }
      failures += 1;
      if (failures < 10) {
        retry = window.setTimeout(() => void read(), 1000);
        return;
      }
      setCompanies("failed");
    };
    void read();
    return () => {
      live = false;
      window.clearTimeout(retry);
    };
  }, [readCompanies, turnless, environmentId]);
  useEffect(() => {
    if (companyRedirect) void navigate({ to: companyRedirect, replace: true });
  }, [companyRedirect, navigate]);
  // Hold the dialog until the company read settles, so "Start blank" never flashes over an existing company.
  const companiesSettled = !turnless || environment === null || companies !== "pending";
  return (
    <>
      {/* Turnless: the first-run dialog hands straight to the Inbox, so the
          empty-project hero never shows behind it, not even as it fades. */}
      {isWelcomeRoute && !turnless ? <NoProjectsHero /> : null}
      {isWelcomeRoute && !dismissed && companiesSettled && !companyRedirect ? (
        turnless ? (
          <TurnlessWelcome startFromPack={pack ?? false} />
        ) : (
          <WelcomeWizard
            localAvailable={localAvailable}
            onDone={(projectRef) => {
              setDismissed(true);
              if (projectRef !== undefined) {
                void openNewThread(projectRef, { replace: true }).catch(() => {
                  void navigate({ to: "/", replace: true });
                });
                return;
              }
              void navigate({ to: "/", replace: true });
            }}
          />
        )
      ) : null}
    </>
  );
}
