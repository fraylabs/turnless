import { chromeRunHoldRefusal, chromeRunHoldRequired } from "@t3tools/shared/browserAccessHolds";
import { chromePrivateInputReasonCodes, ComputerChromePrivateInputError } from "./computerUseChromeSecret.ts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ProjectBoardFailure } from "../../ProjectBoardService.ts";

// A mistyped, already-used or revoked handle. Says what to do next, so a copy slip
// is retried with the exact handle instead of read as a fatal failure.
// A website private-input call sent without observedOrigin. Says what to pass, so the
// omission isn't misread as the site redirecting off its allowlist.
export const missingObservedOrigin =
  "observedOrigin is missing. Nothing was requested or typed. For a website field, pass observedOrigin: the HTTPS origin you see in the address bar of the fresh screenshot (for example https://dashboard.stripe.com), then call this again with the same handle.";

export const unknownPrivateHandle =
  "This private-input handle is not known on this machine: it was mistyped, already used, or revoked. Nothing was requested or typed. If it is unused, pass it again exactly as computer_secret_create returned it on this machine; otherwise create a new handle.";

// computer_start refusals from before `boat new`; nothing was created and the receipt is settled.
export const computerStartRefusedBeforeCreate =
  "Boat says it cannot start a new machine right now; nothing was created and this seat's receipt is settled. Call computer_start again later; Boat's reason is in the private receipt.";
export const computerStartLimitsUnreadable =
  "Boat's start limits could not be read; nothing was created and this seat's receipt is settled. Call computer_start again; the reason is in the private receipt.";

// Caller-visible reasons must be fixed host guard text, never provider diagnostics
// or a SchemaError's rendering (which can include the submitted secret handle).
const safeGuards = new Set([
  // Fixed computer_secret_type refusals; none carries a handle or value.
  "The private-input handle is expired, used, or outside its seat, job, machine, field, or origin scope.",
  unknownPrivateHandle,
  missingObservedOrigin,
  "Private input is already pending or this handle is no longer available.",
  "Take the required masked screenshot immediately after private API-key input.",
  "Use the visible secret field rectangle only; the mask must be small and inside the desktop.",
  "Use the visible repeat-password field rectangle only; the mask must be small and inside the desktop.",
  "confirmField is accepted only with a password handle.",
  "Private input requires visual confirmation of the configured HTTPS origin and focused field.",
  "This site sign-in job can navigate only to its configured HTTPS origins.",
  'Supply either keys:["Return"] or key:"Return", not both.',
  "Unsupported key combination.",
  "Developer Tools shortcuts are disabled for this private dashboard job.",
  "Private input is uncertain; only stop this machine.",
  "Private input is pending submission; screenshots and ordinary actions are paused. Call computer_secret_submit (presses Enter) or stop the machine.",
  "Take the required screenshot before another desktop action.",
  "There is no safe private field awaiting submission; stop the machine if the previous action failed.",
  "That private field was already submitted; take a screenshot to see the page and do not submit again.",
  "Private field submission is uncertain; stop the machine.",
  "A computer action is already running or the job is closing.",
  "A computer action is already running or the job is closing; retry after it finishes.",
  "Unsupported scroll coordinates or distance.",
  "Click coordinates are outside the desktop.",
  "Pointer coordinates are outside the desktop.",
  "No approved private-input route is active for this job.",
  "A prior private-input step is still pending or uncertain; stop this machine.",
  "The visual field mask is outside the desktop bounds.",
  "Private input failed or became uncertain; stop this machine without retrying.",
  "siteId is accepted only with site-sign-in purpose.",
  "No active computer session. Call computer.start first.",
  "Computer use is unavailable because this Turnless seat has no data root.",
  "A computer-use receipt is unreadable; do not start or act until its machine is reconciled.",
  "A previous computer machine has a pending receipt; call computer.stop to reconcile it before starting another.",
  "A previous computer machine has a pending receipt; call computer_stop to reconcile it before starting another.",
  "The previous computer machine has an unresolved cleanup receipt; reconcile it before starting another.",
  "The previous computer-use receipt is unreadable; do not start another machine until reconciled.",
  "This seat already owns a computer session; reuse it or call computer_stop.",
  "The computer-use receipt is unreadable; do not assume the machine stopped.",
  "Boat creation has an unresolved receipt with no machine ID; do not replay the start. Reconcile the provider inventory or wait for its TTL.",
  "A configured site id is required for site sign-in.",
  "Host-only verification links are available only in a configured sign-in purpose.",
  "Take a fresh screenshot of the verification-sent prompt immediately before opening its private link.",
  "Visually confirm the verification-sent prompt before opening a private link.",
  "Private input is pending or uncertain; stop this machine before opening a link.",
  "The verification-link handle is expired, used, or outside its seat, job, machine, or origin scope.",
  "The private verification-link action failed or became uncertain; stop this machine without retrying.",
  "The private verification-link action failed (private screenshot window unavailable); stop this machine without retrying.",
  "The private verification-link action failed (private Chrome profile unavailable); stop this machine without retrying.",
  "The private verification-link action failed (managed Chrome window unavailable); stop this machine without retrying.",
  "The private verification-link action failed (link consume or type failed); stop this machine without retrying.",
  "The private verification-link action failed (link lookup failed); stop this machine without retrying.",
  "The private verification-link action failed (link payload invalid); stop this machine without retrying.",
  "The private verification-link action failed (link typing failed); stop this machine without retrying.",
  "The private verification-link action failed (link opened but revoke unconfirmed); stop this machine without retrying.",
  "The private verification-link action failed (link_open_uncertain); stop this machine without retrying.",
  "Take a fresh screenshot and verify the address bar and focused field immediately before private input.",
  "Private input requires visual confirmation of the allowed HTTPS dashboard origin and focused field.",
  "The visually confirmed origin is outside this job's HTTPS allowlist.",
  "Screenshots are paused until the private field has been submitted.",
  "The visually observed origin is outside this purpose's HTTPS allowlist.",
  "The configured site sign-in entry is unavailable for this computer job.",
  "This credential kind is not available for the active sign-in purpose.",
  "A fresh screenshot must confirm that the site sent the verification email before requesting its link handle.",
  "Take the required screenshot before requesting another private handle.",
  "Private input must be submitted or the machine stopped before requesting another value.",
  "A previous private step on this machine failed; its error names the cause. Stop this machine before requesting another value.",
  "This machine already issued a handle for that credential kind; type the handle you hold with computer_secret_type. A new machine gets a new one.",
  "The computer job has expired.",
  "Private masks remain in place; private input active or failed.",
  "Private masks remain in place; provider handle pending or in flight.",
  "Private masks remain in place; site api key capture armed.",
  "Private masks remain in place; operator confirmation required.",
  "Private masks remain in place; no secret redactions to clear.",
  "Private masks remain in place; fresh normal masked screenshot required.",
  "Private masks remain in place; active window changed since confirmation.",
  "Private masks remain in place; the active window changed during the screenshot.",
  "observedAppWindow is accepted only for an API-key handle; for a website field pass observedOrigin only.",
  "observedAppWindow is accepted only for an API-key handle.",
  "A fresh screenshot must confirm the configured app window and focused API-key field.",
  "The configured app-window API-key entry is unavailable or does not match this desktop.",
  "Confirm a known non-secret page and clear the field mask before dragging, which can move page content.",
  "Confirm a known non-secret page and clear the field mask before moving the viewport.",
  "Confirm a known non-secret page and clear the field mask before scrolling; the field may move out of view.",
  "API-key capture requires a configured site-sign-in desktop.",
  "This site-sign-in job already armed its one API-key capture.",
  "Finish pending private input or stop the machine before API-key capture.",
  "Choose a canonical non-payment vault path already granted for writing.",
  "Visually confirm an exact allowed HTTPS origin before API-key capture.",
  "Take a fresh screenshot of the allowed site before arming API-key capture.",
  "The API-key display mask is outside the desktop bounds.",
  "API-key capture could not be safely armed; do not reveal the key.",
  "Arm API-key capture on a configured site-sign-in job before creating or copying the key.",
  "API-key capture is already used or another private action is pending; stop the machine.",
  "The masked screenshot must still show the same configured HTTPS origin.",
  "Choose the visible Copy-key control from the fresh masked screenshot.",
  "Take a fresh masked screenshot and verify the Copy-key control before capture.",
  "The configured private Chrome profile is unavailable.",
  "API-key capture or vault write failed; the value was not returned. Stop this machine without retrying.",
  computerStartRefusedBeforeCreate,
  computerStartLimitsUnreadable,
  "A computer start never recorded its machine ID and its private-input record is inconsistent; do not replay the start until it is reconciled.",
]);

// A start whose machine ID is unknown; names only the fixed time Boat's TTL ends any machine it made.
const noMachineIdUntil =
  /^(?:A computer start never recorded its machine ID|Boat did not confirm a new computer machine); Boat ends any machine it made by \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\. Call computer_stop after that, then computer_start\.$/;

// API-key capture failures name only a host step (window_check, clipboard_*, vault_write).
const apiKeyCaptureStepFailure =
  /^API-key capture failed at [a-z0-9_]{1,48}; the value was not returned\. Stop this machine without retrying\.$/;

// Private-input failures built only from host step names, provider categories, error class names,
// the fixed safe error codes from safeProviderErrorCode and the counts-only inbox summary.
// Pre-typing refusals name only a host step (window checks, field_focus_click).
const privateInputStepRefusal = /^Private input refused at [a-z_]{1,48}; no value was requested or typed\.$/;

const verificationLinkFailure = /^The private verification-link action failed \((?:private screenshot window unavailable|private Chrome profile unavailable|managed Chrome window unavailable|link consume or type failed|link lookup failed|link payload invalid|link typing failed|link opened but revoke unconfirmed|link_open_uncertain)\)(?:, (?:Error|TypeError|SyntaxError|AbortError|TimeoutError|ComputerUseSecretProviderFailure|OtherError))?(?:, (?:LINK_[A-Z_]{1,32}|HTTP_[45]\d\d|E[A-Z_]{2,24}|UND_ERR_[A-Z_]{1,24}|auth|host_grant|request_shape|not_found|field_missing|upstream_rejected|upstream_unavailable))?; stop this machine without retrying\.$/;

const privateInputStepFailure =
  /^Private input failed at [a-z_]{1,48}(?: \([a-z_]{1,48}\))?(?:, (?:Error|TypeError|SyntaxError|AbortError|TimeoutError|ComputerUseSecretProviderFailure|OtherError))?(?:, (?:auth|host_grant|request_shape|not_found|field_missing|upstream_rejected|upstream_unavailable|E[A-Z_]{2,24}|UND_ERR_[A-Z_]{1,24}|HTTP_[45]\d\d|LINK_[A-Z_]{1,32}|CODE_(?:NO_MAIL_AFTER|SENDER_UNVERIFIED|SENDER_MISMATCH|SUBJECT_MISMATCH|NO_TEXT_PART|NO_PATTERN_MATCH|MESSAGE_HELD|LENGTH_NOT_ACCEPTED|BEFORE_REQUEST|FROM_FUTURE)))?(?: \(the mailed code has (?:[4-9]|1[0-2]) digits; set the site's verification\.codeLength\))?(?:; this seat has no ActAs vault grant for this site's login path, ask the ActAs custody owner to add it|; no login item at this site's vault path, ask the ActAs custody owner to create it|; the login item has no (?:email|username|password))?(?:; inbox scanned=\d{1,2}, fresh=\d{1,2}, sender=(?:match|no-match), subject=(?:match|no-match), freshness=(?:match|no-match)|; inbox query diagnostics unavailable)?; stop this machine without retrying\.$/;

// Handle-creation failures name only the provider category, error class, safe error code and,
// for an ungranted connection, the configured connection ID.
const privateHandleCreateFailure =
  /^Private handle creation failed \(provider_handle_create, [a-z_]{1,48}, (?:Error|TypeError|SyntaxError|AbortError|TimeoutError|ComputerUseSecretProviderFailure|OtherError)(?:, (?:auth|host_grant|request_shape|not_found|field_missing|upstream_rejected|upstream_unavailable|E[A-Z_]{2,24}|UND_ERR_[A-Z_]{1,24}|HTTP_[45]\d\d|LINK_[A-Z_]{1,32}))?; inbox query not started\)\. Stop this machine without retrying\.$/;
const privateHandleConnectionNotGranted =
  /^Private handle creation failed \(provider_handle_create, connection_not_granted\): this seat has no ActAs grant for the (?:connection [a-z0-9][a-z0-9-]{0,79}|connection this step needs); ask the ActAs custody owner to approve it\. Stop this machine without retrying\.$/;
// computer_start's refusal for a site, Apple or Stripe configured with runsOn "mac".
const macOnlyRefusal =
  /^(?:Site [a-z0-9][a-z0-9_-]{0,63}|Apple|Stripe) can only be signed in to using the configured agent Chrome profile on the Mac \(runsOn "mac"\), not on a throwaway desktop\.(?: Use a tab already open in the agent profile window and the computer_chrome_secret tools for it; computer_chrome_window_open is turned off\.)?$/;
const macOnlyNavigationRefusal =
  /^[a-z0-9.-]{1,253} belongs to the Mac-only site [a-z0-9][a-z0-9_-]{0,63}\. Boat machines can't reach Mac-only sites; sign-ins happen on the Mac\.$/;

const agentBrowserOnlyRefusal =
  /^(?:Site [a-z0-9][a-z0-9_-]{0,63}|Apple|Stripe) can only be signed in to using Turnless's own agent browser \(runsOn "turnless-browser"\), not on a throwaway desktop\. Use browser_open and the browser_secret tools for it\.$/;

/**
 * The typed failure behind a computer tool error. Guards such as `active()` throw synchronously
 * inside `Effect.fn`, which makes them defects, so a thrown ProjectBoardFailure counts too.
 */
export function computerUseCauseFailure(cause: Cause.Cause<unknown>): unknown {
  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
  if (error !== undefined) return error;
  const defect = Cause.squash(cause);
  return Schema.is(ProjectBoardFailure)(defect) ? defect : undefined;
}

export function computerUseSafeGuardDetail(detail: string | undefined): string | undefined {
  return detail && (safeGuards.has(detail) || verificationLinkFailure.test(detail) || privateInputStepFailure.test(detail) || privateInputStepRefusal.test(detail) || apiKeyCaptureStepFailure.test(detail) ||
    privateHandleCreateFailure.test(detail) || privateHandleConnectionNotGranted.test(detail) || macOnlyRefusal.test(detail) || noMachineIdUntil.test(detail) ||
    agentBrowserOnlyRefusal.test(detail) || macOnlyNavigationRefusal.test(detail))
    ? detail : undefined;
}

const chromePrivateInputRefusalReasons = new Set([
  "auth", "host_grant", "request_shape", "upstream_rejected", "upstream_unavailable",
]);

/** Expose only the short, allowlisted host refusal category; drop all other exception text. */
export function computerChromePrivateInputFailureDetail(message: string | undefined): string | undefined {
  if (!message) return undefined;
  if (message === chromeRunHoldRefusal ||
      message === `Private Chrome input was refused (host_grant:${chromeRunHoldRequired}).`)
    return chromeRunHoldRefusal;
  const refused = /^Private Chrome input was refused \(([a-z_]{1,32})(?::([a-z_]{1,48}))?\)\.$/.exec(message);
  if (refused && chromePrivateInputRefusalReasons.has(refused[1]!) &&
      (!refused[2] || chromePrivateInputReasonCodes.has(refused[2])))
    return `Private Chrome input was refused by the host (reason: ${refused[1]}${refused[2] ? `; detail: ${refused[2]}` : ""}).${
      refused[2] === "chrome_window_not_on_current_space"
        ? " Turnless found no Chrome window on any of the Mac's Spaces, full screen included. Stop and report it."
        : refused[2] === "chrome_profile_window_unconfirmed"
          ? " No open agent profile window could be confirmed; nothing was opened. Stop and report it."
        : refused[2] === "chrome_window_open_disabled"
          ? " computer_chrome_window_open is turned off until its fix is proven on a real call, because it opened a new Chrome window instead of a tab. Nothing was opened. Do not retry it: use a tab already open in the agent profile window, or ask an administrator to move the site to the Turnless browser."
        : refused[2] === "chrome_tab_count_unavailable"
          ? " Turnless could not count the agent profile window's tabs, so it could not prove where a page would land; nothing was opened. Stop and report it."
        : refused[2]?.startsWith("chrome_profile_")
          ? " Turnless found no single Chrome profile matching the agent browser settings that it could use, and opened nothing. Stop and report it; never use another profile."
        : refused[2] === "site_runs_on_throwaway"
          ? " Sign in to this site on a throwaway desktop: call computer_start with purpose site-sign-in and its siteId."
        : refused[2] === "site_runs_on_turnless_browser"
          ? " Sign in to this site in Turnless's agent browser: call browser_open with its site ID and use the browser_ tools."
          : ""}`;
  if (message === "Private Chrome input is unavailable for this seat.")
    return "Private Chrome input is unavailable for this seat (no host capability).";
  if (message === "The host could not complete private Chrome input.")
    return "Private Chrome input host connection failed.";
  if (message === "The host returned an invalid private Chrome input response.")
    return "The private Chrome input host returned an invalid response.";
  if (message === "The host did not issue a private Chrome input handle." ||
      message === "The host did not issue a valid private Chrome input handle.")
    return "The private Chrome input host refused to issue a handle.";
  if (message === "The host did not confirm private Chrome input.")
    return "The private Chrome input host did not confirm completion.";
  if (message === "Private Chrome input could not be completed.")
    return "Private Chrome input failed for an unclassified reason; inspect the private host receipt.";
  return undefined;
}

/** Recognize only the private Chrome tool's typed failure; never trust arbitrary Error text. */
export function computerChromePrivateInputFailure(failure: unknown): { readonly failureClass: "private_input_failed"; readonly detail: string } | undefined {
  if (!(failure instanceof ComputerChromePrivateInputError)) return undefined;
  return {
    failureClass: "private_input_failed",
    detail: computerChromePrivateInputFailureDetail(failure.message) ??
      "Private Chrome input failed for an unclassified reason; inspect the private host receipt.",
  };
}

export function computerUseValidationDetail(
  toolName: string,
  payload: unknown,
  schema: { readonly required?: ReadonlyArray<string>; readonly properties?: object },
): string {
  const fields = Object.keys(schema.properties ?? {});
  const input = typeof payload === "object" && payload !== null && !Array.isArray(payload)
    ? payload as Record<string, unknown> : {};
  const missing = (schema.required ?? []).filter((field) => input[field] === undefined);
  const guidance = toolName === "computer_secret_type"
    ? "Use focusedField: account-email, password or verification-code; pass width and height, not w/h."
    : toolName === "computer_key" ? 'Use keys:["Return"] or key:"Return", with one field only.' : "Check the advertised field types and bounds.";
  return `Invalid arguments for ${toolName}.${missing.length ? ` Missing required fields: ${missing.join(", ")}.` : ""} Allowed fields: ${fields.join(", ")}. ${guidance} No desktop action ran.`;
}
