import {
  AuthRelayWriteScope,
  type TurnlessAccountState,
  type TurnlessRemoteAccessStatus,
} from "@t3tools/contracts";

export const SIGN_IN_PROMISE =
  "Sign in with Google, and your iPhone finds this Mac without a QR code.";

/**
 * The button shows only where it can work: the build names an accounts host, and this window is the
 * Mac's own or its session may manage Reach. A paired browser without that right would be refused.
 */
export function accountButtonShown(input: {
  readonly accountsConfigured: boolean;
  readonly desktop: boolean;
  readonly scopes: ReadonlyArray<string> | null;
}): boolean {
  if (!input.accountsConfigured) return false;
  return input.desktop || (input.scopes?.includes(AuthRelayWriteScope) ?? false);
}

export interface AccountButtonView {
  /** The tooltip and accessible name of the icon. */
  readonly label: string;
  /** What the icon shows: an outline when signed out, the account's initial when signed in. */
  readonly icon: "signed-out" | "signing-in" | { readonly initial: string };
  readonly heading: string;
  readonly detail: string;
  readonly action: "sign-in" | "sign-out" | null;
}

/** Whether a phone on the account can reach this Mac now, in a line. */
export function reachLine(reach: TurnlessRemoteAccessStatus | null): string {
  if (reach === null) return "Your iPhone on this account finds this Mac.";
  if (reach.state === "running") return "Your iPhone on this account reaches this Mac.";
  if (reach.state === "starting") return "Setting up this Mac's private address…";
  if (reach.state === "failed") return reach.reason ?? "This Mac's private address didn't start.";
  return reach.reason ?? "Reach this Mac from anywhere is off in Settings, under Connections.";
}

/**
 * The account button in one place: the icon, the tooltip and the menu all follow the stored account,
 * so a finished sign-in always looks different from no sign-in.
 */
export function accountButtonView(input: {
  readonly account: TurnlessAccountState | null;
  readonly signingIn: boolean;
  readonly note: string | null;
  readonly reach: TurnlessRemoteAccessStatus | null;
}): AccountButtonView {
  if (input.account?.signedIn) {
    const email = input.account.email;
    return {
      label: email ? `Signed in as ${email}` : "Signed in to Turnless",
      icon: { initial: (email ?? "T").slice(0, 1).toUpperCase() },
      heading: email ?? "Signed in to Turnless",
      detail: reachLine(input.reach),
      action: "sign-out",
    };
  }
  if (input.signingIn)
    return {
      label: "Signing in…",
      icon: "signing-in",
      heading: "Finish signing in in your browser",
      detail: "A Google page opened in your browser. This Mac signs in when you finish there.",
      action: null,
    };
  return {
    label: "Sign in",
    icon: "signed-out",
    heading: "Not signed in",
    detail: input.note ?? SIGN_IN_PROMISE,
    action: "sign-in",
  };
}
