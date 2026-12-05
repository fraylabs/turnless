import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/unstable/reactivity";

import { appAtomRegistry } from "../../state/atom-registry";
import { reportFault } from "../../lib/faults";
import { publishPhoneKey, readAccountSession, type AccountSession } from "./accountClient";

type AccountState =
  | { readonly loaded: false }
  | { readonly loaded: true; readonly session: AccountSession | null };

const accountStateAtom = Atom.make<AccountState>({ loaded: false }).pipe(Atom.keepAlive);

let loading: Promise<void> | null = null;

// Reads the Keychain once per app run; sign-in and sign-out write through setAccountSession.
// A failed read counts as signed out, so the Account row and sheet can never stay on "Checking".
export function ensureAccountSessionLoaded(): Promise<void> {
  if (appAtomRegistry.get(accountStateAtom).loaded) return Promise.resolve();
  loading ??= readAccountSession()
    .catch((error: unknown) => {
      reportFault(error, "read saved sign-in");
      return null;
    })
    .then((session) => {
      setAccountSession(session);
      // A session saved by an earlier run may not have this phone's key on the account yet, and a
      // Mac only links phones the account lists. The PUT is idempotent; a failure waits for the next run.
      if (session) {
        void publishPhoneKey(session).catch((error: unknown) =>
          reportFault(error, "publish phone key"),
        );
      }
    })
    .finally(() => {
      loading = null;
    });
  return loading;
}

export function setAccountSession(session: AccountSession | null): void {
  appAtomRegistry.set(accountStateAtom, { loaded: true, session });
}

/** The signed-in account, read outside React (for example by the relay connection). Null when signed out or not loaded. */
export function currentAccountSession(): AccountSession | null {
  const state = appAtomRegistry.get(accountStateAtom);
  return state.loaded ? state.session : null;
}

export function useAccountSession() {
  const state = useAtomValue(accountStateAtom);
  return {
    loaded: state.loaded,
    session: state.loaded ? state.session : null,
    setSession: setAccountSession,
  };
}
