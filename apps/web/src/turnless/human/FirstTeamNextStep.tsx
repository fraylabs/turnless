import { ACCOUNTS_SETTINGS_PATH } from "../../components/settings/settingsSearch";
import { Link } from "@tanstack/react-router";
import { Button } from "../../components/ui/button";
import type { HumanReadState } from "./ports";

/**
 * A new team has no agent until an account is ready. Until then the draft composer
 * leads nowhere, so the draft shows this one next step instead.
 */
export function firstTeamNeedsAccount(
  read: HumanReadState,
  providers: ReadonlyArray<{ readonly enabled: boolean; readonly status: string }> | null | undefined,
): boolean {
  // Unknown provider state is not "no account": keep the composer until it loads.
  if (read.status !== "ready" || providers == null) return false;
  if (read.snapshot.agents.length > 0) return false;
  return !providers.some((p) => p.enabled && p.status === "ready");
}

export function FirstTeamNextStep() {
  return (
    <section
      aria-label="Next step"
      className="mx-auto flex w-full max-w-md flex-col items-center gap-3 text-center"
    >
      <h1 className="font-normal text-2xl text-foreground tracking-tight sm:text-3xl">
        Connect an account to start your character
      </h1>
      <p className="text-sm text-muted-foreground">
        Sign in to Claude or Codex. Once your character starts, you can give it work here.
      </p>
      <Button render={<Link to={ACCOUNTS_SETTINGS_PATH} />}>Connect an account</Button>
    </section>
  );
}
