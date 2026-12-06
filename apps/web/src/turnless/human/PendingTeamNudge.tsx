import { ACCOUNTS_SETTINGS_PATH } from "../../components/settings/settingsSearch";
import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts";
import { Button } from "../../components/ui/button";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { readPendingTeam } from "./pendingTeam";

/**
 * Shown while a team exists without its lead agent. Signing in to an account
 * starts the lead; until then the Inbox says what is missing.
 */
export function PendingTeamNudge() {
  const environmentId = usePrimaryEnvironmentId();
  return environmentId ? <PendingTeamNudgeFor environmentId={environmentId} /> : null;
}

function PendingTeamNudgeFor({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const ready = (providers ?? []).some((p) => p.enabled && p.status === "ready");
  if (ready || !readPendingTeam(environmentId)) return null;
  return (
    <section
      aria-label="Connect an account"
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card px-4 py-3"
    >
      <div className="grid min-w-0 gap-0.5">
        <h2 className="text-sm font-medium">Connect an account to start your character</h2>
        <p className="text-xs text-muted-foreground">
          Sign in to Claude or Codex to start your character. You can then review its permissions in
          the sidebar.
        </p>
      </div>
      <Button size="sm" render={<Link to={ACCOUNTS_SETTINGS_PATH} />}>
        Connect an account
      </Button>
    </section>
  );
}
