import type {
  EnvironmentId,
  TurnlessAccountSignInInput,
  TurnlessAccountState,
  TurnlessRemoteAccessStatus,
} from "@t3tools/contracts";
import { CircleUserRoundIcon, LogInIcon, LogOutIcon, MailIcon } from "lucide-react";
import { memo, useCallback, useEffect, useState } from "react";

import { turnlessAccountsConfigured } from "../../branding";
import { usePrimarySessionState } from "../../environments/primary";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { turnlessMobileEnvironment } from "../../state/turnlessMobile";
import { useAtomCommand } from "../../state/use-atom-command";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { EmailSignInDialog } from "./EmailSignInDialog";
import { accountButtonShown, accountButtonView } from "./SidebarAccountButton.logic";

/** While the browser holds the sign-in, read the stored account this often. */
const SIGNING_IN_POLL_MS = 2_000;
/** Until the first read of the account lands, try again this often. */
const FIRST_READ_POLL_MS = 3_000;

/**
 * The Turnless account, beside Settings in the sidebar: sign in with Apple, Google or an emailed
 * code (the same ways as the phone), see who is signed in,
 * sign out. The icon follows the account stored on the Mac, never a note held by this component.
 */
export const SidebarAccountButton = memo(function SidebarAccountButton() {
  const environmentId = usePrimaryEnvironmentId();
  const session = usePrimarySessionState();
  const shown = accountButtonShown({
    accountsConfigured: turnlessAccountsConfigured(),
    desktop: window.desktopBridge !== undefined,
    scopes: session.data?.authenticated ? (session.data.scopes ?? null) : null,
  });
  if (!shown || environmentId === null) return null;
  return <AccountButton environmentId={environmentId} />;
});

function AccountButton({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const readAccount = useAtomCommand(turnlessMobileEnvironment.account, { reportFailure: false });
  const readReach = useAtomCommand(turnlessMobileEnvironment.remoteAccess, {
    reportFailure: false,
  });
  const signIn = useAtomCommand(turnlessMobileEnvironment.signInToAccount, {
    reportFailure: false,
  });
  const signOut = useAtomCommand(turnlessMobileEnvironment.signOutOfAccount, {
    reportFailure: false,
  });
  const [account, setAccount] = useState<TurnlessAccountState | null>(null);
  const [reach, setReach] = useState<TurnlessRemoteAccessStatus | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [emailOpen, setEmailOpen] = useState(false);

  const refresh = useCallback(async () => {
    const [nextAccount, nextReach] = await Promise.all([
      readAccount({ environmentId, input: {} }),
      readReach({ environmentId, input: {} }),
    ]);
    if (nextAccount._tag === "Success") setAccount(nextAccount.value);
    if (nextReach._tag === "Success") setReach(nextReach.value);
  }, [environmentId, readAccount, readReach]);

  // Coming back from the browser is when the account most likely changed.
  useEffect(() => {
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  // Polls while a sign-in runs, and until the first read lands: the sidebar mounts before the
  // environment's socket connects, which fails that read and would leave a signed-in Mac looking
  // signed out after every start.
  const unread = account === null;
  useEffect(() => {
    if (!signingIn && !unread) return;
    const timer = window.setInterval(
      () => void refresh(),
      signingIn ? SIGNING_IN_POLL_MS : FIRST_READ_POLL_MS,
    );
    return () => window.clearInterval(timer);
  }, [refresh, signingIn, unread]);

  const startSignIn = async (method: "apple" | "google") => {
    setNote(null);
    setSigningIn(true);
    const result = await signIn({ environmentId, input: { method } });
    setSigningIn(false);
    if (result._tag !== "Success") setNote("Couldn't sign in to Turnless. Try again.");
    else if (!result.value.signedIn)
      setNote(result.value.reason ?? "Couldn't sign in to Turnless. Try again.");
    await refresh();
  };

  const sendEmailSignIn = async (input: TurnlessAccountSignInInput) => {
    const result = await signIn({ environmentId, input });
    return result._tag === "Success" ? result.value : null;
  };

  const startSignOut = async () => {
    const result = await signOut({ environmentId, input: {} });
    if (result._tag === "Success") setAccount(result.value);
    await refresh();
  };

  const view = accountButtonView({ account, signingIn, note, reach });

  return (
    <SidebarMenuItem className="shrink-0">
      <Menu onOpenChange={(open) => (open ? void refresh() : undefined)}>
        <Tooltip>
          <TooltipTrigger
            render={
              <MenuTrigger
                render={
                  <SidebarMenuButton
                    aria-label={view.label}
                    data-account-state={typeof view.icon === "string" ? view.icon : "signed-in"}
                    size="icon"
                  />
                }
              />
            }
          >
            {view.icon === "signing-in" ? (
              <Spinner />
            ) : view.icon === "signed-out" ? (
              <CircleUserRoundIcon />
            ) : (
              <span
                aria-hidden="true"
                className="flex size-5 items-center justify-center rounded-full bg-primary font-medium text-[11px] text-primary-foreground leading-none"
              >
                {view.icon.initial}
              </span>
            )}
          </TooltipTrigger>
          <TooltipPopup side="top">{view.label}</TooltipPopup>
        </Tooltip>
        <MenuPopup align="start" className="w-64" side="top">
          <div className="px-2 py-1.5">
            <div className="truncate font-medium text-foreground text-sm">{view.heading}</div>
            <div className="mt-0.5 text-muted-foreground text-xs">{view.detail}</div>
          </div>
          {view.action === null ? null : (
            <>
              <MenuSeparator />
              {view.action === "sign-in" ? (
                <>
                  <MenuItem onClick={() => void startSignIn("apple")}>
                    <LogInIcon />
                    Sign in with Apple
                  </MenuItem>
                  <MenuItem onClick={() => void startSignIn("google")}>
                    <LogInIcon />
                    Sign in with Google
                  </MenuItem>
                  <MenuItem onClick={() => setEmailOpen(true)}>
                    <MailIcon />
                    Sign in with email
                  </MenuItem>
                </>
              ) : (
                <MenuItem onClick={() => void startSignOut()}>
                  <LogOutIcon />
                  Sign out
                </MenuItem>
              )}
            </>
          )}
        </MenuPopup>
      </Menu>
      <EmailSignInDialog
        open={emailOpen}
        onOpenChange={setEmailOpen}
        send={sendEmailSignIn}
        onSignedIn={() => {
          setNote(null);
          void refresh();
        }}
      />
    </SidebarMenuItem>
  );
}
