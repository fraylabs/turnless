// Turnless Mobile has no managed-relay sign-in (Clerk is removed), so the cloud screens always
// see a loaded, signed-out session. Nothing here can produce a token.
export function useCloudAuth(): {
  readonly isLoaded: true;
  readonly isSignedIn: false;
  readonly userId: null;
  readonly getToken: (options?: unknown) => Promise<string | null>;
} {
  return {
    isLoaded: true,
    isSignedIn: false,
    userId: null,
    getToken: async () => null,
  };
}
