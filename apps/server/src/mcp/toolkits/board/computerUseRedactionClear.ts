export type SecretRedactionClearState = {
  readonly secretInputActive: boolean;
  readonly secretInputFailed: boolean;
  readonly pendingProviderHandleCount: number;
  readonly providerHandleInFlight: boolean;
  readonly siteApiKeyCaptureArmed: boolean;
  readonly clearSecretRedactions: boolean;
  readonly confirmedNonSecretPage: boolean;
  readonly hasSecretRedactions: boolean;
  readonly lastScreenshotAt?: number | undefined;
  readonly lastScreenshotActionCount?: number | undefined;
  readonly actionCount: number;
  readonly now: number;
  readonly lastScreenshotWasMasked: boolean;
  readonly lastScreenshotWindowFingerprint?: string | undefined;
  readonly currentWindowFingerprint?: string | undefined;
};

export type SecretRedactionClearDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string };

/** Fail closed before an operator-confirmed screenshot can omit stored secret masks. */
export function decideSecretRedactionClear(state: SecretRedactionClearState): SecretRedactionClearDecision {
  if (!state.clearSecretRedactions) return { allowed: true };
  if (state.secretInputActive || state.secretInputFailed)
    return { allowed: false, reason: "private_input_active_or_failed" };
  if (state.pendingProviderHandleCount > 0 || state.providerHandleInFlight)
    return { allowed: false, reason: "provider_handle_pending_or_in_flight" };
  if (state.siteApiKeyCaptureArmed)
    return { allowed: false, reason: "site_api_key_capture_armed" };
  if (!state.confirmedNonSecretPage)
    return { allowed: false, reason: "operator_confirmation_required" };
  if (!state.hasSecretRedactions)
    return { allowed: false, reason: "no_secret_redactions_to_clear" };
  if (!state.lastScreenshotWasMasked || state.lastScreenshotAt === undefined ||
      state.now < state.lastScreenshotAt || state.now - state.lastScreenshotAt > 60_000 ||
      state.lastScreenshotActionCount !== state.actionCount)
    return { allowed: false, reason: "fresh_normal_masked_screenshot_required" };
  if (!state.lastScreenshotWindowFingerprint || !state.currentWindowFingerprint ||
      state.lastScreenshotWindowFingerprint !== state.currentWindowFingerprint)
    return { allowed: false, reason: "active_window_changed_since_confirmation" };
  return { allowed: true };
}
