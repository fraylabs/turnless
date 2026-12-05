// @effect-diagnostics cryptoRandomUUID:off - upload cancellation tokens need cryptographic uniqueness across the browser bridge.
import { companyDirectoryUnreadable } from "../../../board/CompanyDirectoryFile.ts";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

import { type ClickMapping, safeClickMapping } from "../../../agentBrowser/clickMapping.ts";
import { AgentBrowserError } from "../../../agentBrowser/AgentBrowserManager.ts";
import { SeatVaultError } from "../../../agentBrowser/seatVault.ts";
import { holdsSite, holdsVaultPath, runHolds, withRunHolds, type RunHolds } from "../../agentRunSeats.ts";
import * as seatTools from "../../../agentBrowser/seatTools.ts";
import { agentBrowserFor } from "../../../agentBrowser/service.ts";
import { ServerConfig } from "../../../config.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { companyForProject } from "./agentBrowser.ts";
import { AgentBrowserToolkit } from "./agentBrowserTool.ts";
import { computerUseSecretProvider } from "./computerUse.ts";
import { readComputerUsePurposeConfig, vaultPathsOf } from "./computerUsePurposeConfig.ts";
import { BrowserUploadPathError, stageBrowserUploadPaths } from "./browserUploadPaths.ts";
import { reportUploadError } from "./uploadDiagnostics.ts";

/** A refusal carrying only a fixed code and Turnless's own sentence. */
export class AgentBrowserToolError extends Data.TaggedError("AgentBrowserToolError")<{
  readonly code: string;
  readonly message: string;
  readonly mapping?: ClickMapping;
}> {}

const STEP_REFUSALS: Readonly<Record<string, string>> = {
  path_denied: "That file is blocked by the sensitive-file policy. Choose an allowed project file.",
  path_outside_project: "Choose a file inside this seat's project or its own registered worktree.",
  path_symlink_escape: "The file path contains a symlink or changed during validation. Choose a regular project file.",
  invalid_paths: "Choose between one and 32 files.",
  project_unavailable: "The seat's project folder is unavailable. Stop and report it.",
  path_changed: "The file changed during validation. Inspect it before trying again.",
  upload_snapshot_too_large: "The files exceed the upload size limit.",
  path_unavailable: "The file could not be read. Check that it is a regular, accessible project file.",
  path_not_regular: "Choose a regular file inside this seat's project or its own registered worktree.",
  remote_output_not_owned: "Choose a completed remote job output created by this seat.",
  upload_snapshot_limit: "The upload snapshot limit is full; close a tab or wait for expiry before trying another upload.",
  upload_snapshot_changed: "The staged upload changed before it could be selected. Stop and report it.",
  upload_snapshot_location_invalid: "The upload storage overlaps the project. Stop and report it.",
  upload_internal_error: "The upload encountered a Turnless error. Stop and report it.",
  site_not_open: "Open the site first with browser_open.",
  save_before_navigation_failed: "The session save failed before this action; the action was not sent. Check the session save failure before continuing.",
  tab_off_site: "Your tab isn't on one of the site's allowed origins.",
  page_unavailable: "The page couldn't be reached (it may be loading or not a web page).",
  page_changed: "The page changed; take a fresh screenshot and try again.",
  viewport_changed: "The viewport changed since the screenshot; take a fresh screenshot before clicking.",
  target_changed: "The target changed. Inspect the page before any further action.",
  target_detached: "The original target is no longer connected. Inspect the page before any further action.",
  target_replaced: "The original target was replaced. Inspect the page before any further action.",
  key_target_changed: "The key target changed. Inspect the page before any further action.",
  target_geometry_invalid: "The target's geometry is invalid. Inspect the page before any further action.",
  target_shrank: "The target shrank and its click position is meaningful. Inspect the page before any further action.",
  target_offscreen: "The original target is outside the viewport. Inspect the page before any further action.",
  target_covered: "Another element covers the original target. Inspect the page before any further action.",
  layout_unstable: "The target's layout did not settle. Inspect the page before any further action.",
  guard_unarmed: "The target guard did not arm. Inspect the page before any further action.",
  target_button_unsupported: "Right and middle clicks are not supported; use a left click.",
  debugger_busy: "The browser could not attach for this step. Try it again.",
  click_may_have_landed: "The click may have landed. Take a screenshot to see whether it did before clicking again.",
  key_sent_not_activated: "Key events reached the page, but the button was not clicked. Take a screenshot and carry on from what the page shows.",
  key_sent_debugger_busy: "Key events reached the page, but the browser could not attach for the click. Take a screenshot and carry on from what the page shows.",
  native_picker_refused: "This control opens a native picker the agent browser cannot use. Use browser_upload for a file input; a date or time input is focused by browser_click and filled by browser_type with its ISO value; a dropdown is focused by browser_click (not inside a keyboard or follow-up click)",
  browser_timeout: "The agent browser didn't answer.",
  window_minimized: "The agent browser window is minimized; screenshots need it on screen",
  window_not_on_screen: "Turnless could not take a screenshot of the agent browser while its window was off screen. Bring it on screen and try again.",
  submit_pending: "One submit at a time: take a screenshot to see the last one first.",
  nothing_at_point: "Nothing is at that point.",
  inside_frame: "That point is inside a frame from another origin, which can't be clicked.",
  select_may_have_landed: "The selection may have landed or its picker may remain open. Take a screenshot and carry on from what the page shows.",
  key_may_have_landed: "The browser action may have changed the page. Take a screenshot and carry on from what the page shows.",
  scroll_may_have_landed: "The browser action may have changed the page. Take a screenshot and carry on from what the page shows.",
  drag_may_have_landed: "The drag may have landed or remain active. Take a screenshot and carry on from what the page shows.",
  select_target_changed: "The browser action was refused or its target changed. Take a screenshot and carry on from what the page shows.",
  select_focus_changed: "The browser action was refused or its target changed. Take a screenshot and carry on from what the page shows.",
  select_value_unchanged: "The browser action was refused or its target changed. Take a screenshot and carry on from what the page shows.",
  select_target_unavailable: "The browser action was refused or its target changed. Take a screenshot and carry on from what the page shows.",
  select_point_invalid: "The browser action was refused or its target changed. Take a screenshot and carry on from what the page shows.",
  key_blocked_password_field: "That key cannot be used in a password field. Use Tab, Enter or click the submit control.",
  key_blocked_private_field: "That key cannot be used in a private field. Use Tab, Enter or click the submit control.",
  key_target_frame: "The browser action was refused or its target changed. Take a screenshot and carry on from what the page shows.",
  key_unsupported: "The browser action was refused or its target changed. Take a screenshot and carry on from what the page shows.",
  private_field: "Password, card and privately filled fields require browser_secret_fill. Use the matching card-number, card-expiry, card-cvc or card-name handle for card fields.",
  scroll_target_unavailable: "The browser action was refused or its target changed. Take a screenshot and carry on from what the page shows.",
  scroll_target_changed: "The browser action was refused or its target changed. Take a screenshot and carry on from what the page shows.",
  scroll_point_invalid: "The browser action was refused or its target changed. Take a screenshot and carry on from what the page shows.",
  drag_target_unavailable: "The browser action was refused or its target changed. Take a screenshot and carry on from what the page shows.",
  drag_target_changed: "The browser action was refused or its target changed. Take a screenshot and carry on from what the page shows.",
  drag_submit_refused: "The browser action was refused or its target changed. Take a screenshot and carry on from what the page shows.",
  drag_point_invalid: "The browser action was refused or its target changed. Take a screenshot and carry on from what the page shows.",
  select_observed_unverified: "The selection was sent but could not be verified. Take a screenshot and carry on from what the page shows.",
  input_recovery_required: "An earlier drag, selection or upload may still be active. Input for this tab is held until it is closed; close the site with browser.close and open it again.",
  select_popup_closed: "The selection menu closed before the next key. Take a screenshot and carry on from what the page shows.",
  select_popup_open: "The selection menu opened when it had to stay closed. Take a screenshot and carry on from what the page shows.",
  select_observed_after_interruption: "Selection changed while the operation was interrupted. Take a screenshot and carry on from what the page shows.",
  select_not_found: "There is no native select or ARIA listbox at that point.",
  select_disabled: "The select is disabled.",
  select_multiple: "Multi-select controls are not supported.",
  select_native_list_unsupported: "This visible native list cannot be selected in one step. Take a screenshot and carry on from what the page shows.",
  select_requires_multiple_steps: "This option cannot be selected in one step. Take a screenshot and carry on from what the page shows.",
  select_in_frame: "Selects inside frames are not supported.",
  option_disabled: "That option is disabled.",
  option_not_found: "No visible option has that exact label.",
  option_ambiguous: "More than one visible option has that exact label.",
  file_input_unresolved: "No uniquely associated file input was found at that point.",
  file_chooser_not_opened: "The button did not open one file chooser. Inspect the page before continuing.",
  file_chooser_cancelled: "The click opened a file chooser; it was cancelled, so no dialog is open. Use browser_upload at the same point to choose the files.",
  chooser_input_unsupported: "The chooser could not be matched to an input in the main document. The click may have changed the page; inspect it before continuing.",
  file_input_disabled: "The file input is disabled.",
  file_input_single: "That input accepts one file only.",
  upload_cancelled: "The upload was cancelled before the browser set the files.",
  upload_mismatch: "The input's file names or count differ; inspect it before doing anything else.",
  upload_consumed_by_page: "The files were set and the page's own handler took them and emptied the input. Check the page shows them; do not upload again.",
  upload_may_have_landed: "The upload may have landed; inspect the page before doing anything else.",
  upload_tab_closed: "The upload's browser tab was closed after an interrupted or uncertain chooser action. Inspect before retrying.",
  debugger_cleanup_unconfirmed: "Debugger cleanup and tab closure could not be confirmed. Take a screenshot and carry on from what the page shows.",
  upload_cleanup_failed: "The upload snapshot could not be removed. The upload may have landed. Take a screenshot and carry on from what the page shows.",
  upload_recovery_failed: "A previous upload snapshot could not be recovered. Try the upload again.",
  no_focused_field: "No text field is focused; click it first.",
  field_read_only: "The focused field is read-only.",
  typing_mismatch: "The field text differs from the requested text. Take a screenshot and carry on from what the page shows.",
  picker_value_format: "A date or time input takes one ISO value: date YYYY-MM-DD, month YYYY-MM, week YYYY-Www, time HH:MM or HH:MM:SS, datetime-local YYYY-MM-DDTHH:MM. Nothing was typed.",
  picker_value_rejected: "The date or time input did not keep that value (out of range or invalid). Take a screenshot and carry on from what the page shows.",
  typing_may_have_landed: "Some text may have been typed; inspect the field before doing anything else.",
  password_field: "A password field takes only browser_secret_fill.",
  focused_field_not_supported: "The focused field isn't one this kind fills: a text, email, number or phone field; for birth-date a native date field with no dateFormat; for birth-month, birth-day or birth-year a dropdown, an open option list, or a text, number or phone field.",
  card_field_mismatch:
    "A card kind goes only into its own card field (card-number into the card number box, card-expiry into expiry, card-cvc into CVC, card-name into the cardholder name), and nothing else goes into a card field. Nothing was filled; create a new handle, click the right field and fill again. Separate month and year expiry boxes can't be filled this way.",
  focus_changed: "The focus or page changed before the fill; the handle is used up.",
  list_not_open: "The focused control's option list isn't open. Click the control once so its list shows, then create a new handle and fill again.",
  list_fill_in_frame: "A custom option list inside a frame can't be filled privately yet. Nothing was chosen.",
  fill_may_have_landed: "The option click was sent but the choice couldn't be confirmed. Take a screenshot (the field stays blacked out) and carry on from what it shows.",
  code_boxes_mismatch: "The focused box is one of a split code group, and the group doesn't have one box per code character (found and want are in the detail). Nothing was typed.",
  code_may_have_landed: "Some code characters were typed into the split boxes but the code couldn't be confirmed in every box. Take a screenshot (the boxes stay blacked out) and carry on from what it shows.",
  origin_not_allowed: "The page isn't on one of the site's allowed origins.",
  page_key_not_found: "No new key is on the page (shown before arming, or not shown yet).",
  page_key_ambiguous:
    "Several new candidates show; the arming is kept. Try again once only one shows.",
  last_tab: "That's your site's last tab; nothing was closed.",
};

export function toolError(cause: unknown): AgentBrowserToolError {
  if (cause instanceof BrowserUploadPathError) return new AgentBrowserToolError({ code: cause.code, message: STEP_REFUSALS[cause.code] ?? `Upload refused (${cause.code}).` });
  if (cause instanceof SeatVaultError && cause.code === "vault_not_held")
    return new AgentBrowserToolError({
      code: cause.code,
      message: "This agent run doesn't hold that vault item (agent.run holds.vaultPaths); nothing was filled or stored.",
    });
  if (cause instanceof SeatVaultError && cause.code === "vault_backup_count_mismatch")
    return new AgentBrowserToolError({code:cause.code, message:"The existing recovery-code count differs; nothing was stored. Check the complete list."});
  if (cause instanceof SeatVaultError)
    return new AgentBrowserToolError({
      code: cause.code,
      message: `ActAs refused or couldn't answer the vault step (${cause.code}${cause.reason ? `, ActAs said ${cause.reason}` : ""}); nothing was filled or stored.`,
    });
  if (cause instanceof AgentBrowserError) {
    const message =
      STEP_REFUSALS[cause.code] ??
      (cause.message === cause.code
        ? `The agent browser refused (${cause.code}).`
        : cause.message);
    return new AgentBrowserToolError({
      code: cause.code,
      message: cause.detail ? `${message} (${cause.detail})` : message,
      ...(cause.mapping ? {mapping: cause.mapping} : {}),
    });
  }
  return new AgentBrowserToolError({
    code: "browser_failed",
    message: "The agent browser step failed.",
  });
}

/** The calling seat in its company's browser, or a refusal when this build bundles none. */
const seatBrowser = Effect.gen(function* () {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  const config = yield* ServerConfig;
  const manager = agentBrowserFor(config);
  if (!manager)
    return yield* new AgentBrowserToolError({
      code: "browser_unavailable",
      message: "This Turnless build has no agent browser.",
    });
  const snapshot = yield* (yield* ProjectionSnapshotQuery)
    .getShellSnapshot()
    .pipe(
      Effect.mapError(
        () =>
          new AgentBrowserToolError({
            code: "seat_unavailable",
            message: "Could not read your seat.",
          }),
      ),
    );
  const thread = snapshot.threads.find((item) => item.id === invocation.threadId);
  if (!thread)
    return yield* new AgentBrowserToolError({
      code: "seat_unavailable",
      message: "Could not read your seat.",
    });
  const companyId = yield* Effect.try({
    try: () => companyForProject(process.env.TURNLESS_EXPERIMENT_ROOT, thread.projectId),
    catch: () =>
      new AgentBrowserToolError({
        code: "seat_unavailable",
        message: companyDirectoryUnreadable,
      }),
  });
  return {
    manager,
    companyId,
    seat: invocation.threadId,
    seatName: thread.title?.trim() || "Seat",
    projectRoot: snapshot.projects?.find((item) => item.id === thread.projectId)?.workspaceRoot,
    worktreeRoot: thread.worktreePath ?? undefined,
    otherWorktreeRoots: snapshot.threads.filter((item) => item.id !== invocation.threadId && item.worktreePath && item.worktreePath !== thread.worktreePath).map((item) => item.worktreePath as string),
    projectRoots: [...(snapshot.projects?.map((item) => item.workspaceRoot) ?? []), ...snapshot.threads.map((item) => item.worktreePath)].filter((root): root is string => typeof root === "string"),
    siteConfig: (site: string) =>
      readComputerUsePurposeConfig(config.stateDir).config?.sites?.[site],
  } satisfies seatTools.SeatBrowser;
});

/** Every vault path a site's sign-in config names. */
const siteVaultPaths = (browser: seatTools.SeatBrowser, site: string): string[] =>
  vaultPathsOf(browser.siteConfig(site));

/**
 * The secret provider as a run holding a vault list may use it: ActAs resolves a
 * site's items itself there, so the run must hold every item the site names.
 */
const heldProvider = <P extends object>(
  provider: P | undefined,
  browser: seatTools.SeatBrowser,
  holds: RunHolds | undefined,
): P | undefined =>
  provider === undefined || holds?.vaultPaths === undefined
    ? provider
    : new Proxy(provider, {
        get(target, property) {
          const value = Reflect.get(target, property) as unknown;
          if (typeof value !== "function") return value;
          if (property !== "create" && property !== "promoteSitePassword")
            return (value as (...args: unknown[]) => unknown).bind(target);
          return (input: { readonly siteId?: string }) => {
            const paths = input.siteId === undefined ? [] : siteVaultPaths(browser, input.siteId);
            if (paths.length === 0 || !paths.every((path) => holdsVaultPath(holds, path)))
              return Promise.reject(new SeatVaultError("vault_not_held"));
            return (value as (input: unknown) => unknown).call(target, input);
          };
        },
      });

/**
 * One browser step for the calling seat. A run holding a site list reaches only
 * those sites; its vault list is checked at the vault (see seatVault.ts).
 */
const step = <A>(
  site: string | undefined,
  work: (
    browser: seatTools.SeatBrowser,
    signal: AbortSignal,
    held: <P extends object>(provider: P | undefined) => P | undefined,
  ) => A | Promise<A>,
) =>
  Effect.gen(function* () {
    const invocation = yield* McpInvocationContext.McpInvocationContext;
    const holds = runHolds(invocation.agentRunThreadId);
    if (site !== undefined && !holdsSite(holds, site))
      return yield* new AgentBrowserToolError({
        code: "site_not_held",
        message: `This agent run doesn't hold site "${site}" (agent.run holds.sites); nothing was done.`,
      });
    const browser = yield* seatBrowser;
    return yield* Effect.tryPromise({
      try: (signal) =>
        withRunHolds(holds, async () =>
          work(browser, signal, (provider) => heldProvider(provider, browser, holds)),
        ),
      catch: toolError,
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() =>
          Effect.forEach(browser.manager.takeLaunches(), (launch) =>
            Effect.logInfo("agent browser launched", launch),
          ),
        ),
      ),
    );
  });

export const agentBrowserHandlers = {
  browser_open: ({ site, url }) => step(site, (browser) => seatTools.openSite(browser, site, url)),
  browser_screenshot: ({ site }) => step(site, (browser) => seatTools.screenshot(browser, site)),
  browser_click: (input) => step(input.site, (browser) => seatTools.click(browser, input)).pipe(
    Effect.mapError(error => error.mapping ? error : new AgentBrowserToolError({code:error.code, message:error.message, mapping:safeClickMapping({requested:[input.x,input.y]})!})),
  ),
  browser_upload: (input) => step(input.site, async (browser, signal) => {
    if (!browser.projectRoot) throw new BrowserUploadPathError("project_unavailable");
    const target = await seatTools.uploadTab(browser, input.site, signal);
    if (!Number.isSafeInteger(target.tabId) || target.tabId < 0) throw new BrowserUploadPathError("target_changed");
    const source = await stageBrowserUploadPaths({ paths: input.paths, projectRoot: browser.projectRoot, worktreeRoot:browser.worktreeRoot, otherWorktreeRoots:browser.otherWorktreeRoots, projectRoots:browser.projectRoots, threadId: browser.seat, journal:browser.manager.uploadJournal });
    const operationId = globalThis.crypto.randomUUID();
    // Tab ids and upload snapshots belong to the site's own browser.
    const at = seatTools.browserIdForSite(browser, input.site);
    let cancellation: Promise<"ok" | "unconfirmed" | "failed"> | undefined;
    const cancel = () => {
      cancellation ??= Promise.resolve(browser.manager.page(at, "cancelUpload", {seat:browser.seat, site:input.site, operationId})).then(() => "ok", error => error instanceof AgentBrowserError && error.code === "debugger_cleanup_unconfirmed" ? "unconfirmed" : "failed");
    };
    signal.addEventListener("abort", cancel, {once:true});
    let retain = false;
    let reserved = false;
    try {
      if (signal.aborted) throw new BrowserUploadPathError("upload_cancelled");
      await source.verify();
      try {
        await browser.manager.retainUpload(at, target.tabId, {...source, selectionId:operationId});
        reserved = true;
      } catch (error) {
        if (error instanceof Error && error.message === "upload_snapshot_limit") throw new BrowserUploadPathError("upload_snapshot_limit");
        if (error instanceof Error && (error.message === "upload_tab_closed" || error.message === "upload_selection_changed")) throw new BrowserUploadPathError("target_changed");
        reportUploadError("reservation_failed", error);
        throw new BrowserUploadPathError("upload_internal_error");
      }
      if (signal.aborted) throw new BrowserUploadPathError("upload_cancelled");
      try {
        const result = await seatTools.upload(browser, { site: input.site, x: input.x, y: input.y, files: source.paths, names: source.names, operationId, tabId: target.tabId }, signal);
        retain = true;
        return {names:result.names, count:result.count};
      } catch (error) {
        // Backend errors can contain paths; return only fixed codes.
        if (error instanceof AgentBrowserError && (error.code === "upload_mismatch" || error.code === "upload_consumed_by_page" || error.code === "upload_may_have_landed" || error.code === "debugger_cleanup_unconfirmed")) retain = true;
        if (error instanceof AgentBrowserError && error.code !== "browser_timeout" && Object.hasOwn(STEP_REFUSALS, error.code))
          throw new BrowserUploadPathError(error.code);
        if (!(error instanceof AgentBrowserError)) reportUploadError("dispatch_failed", error);
        // Until closure is confirmed, Chrome may still need the staged file.
        retain = true;
        cancel();
        if ((await cancellation) === "unconfirmed") throw new BrowserUploadPathError("debugger_cleanup_unconfirmed");
        throw new BrowserUploadPathError("upload_may_have_landed");
      }
    } finally {
      signal.removeEventListener("abort", cancel);
      if (cancellation) await cancellation;
      try {
        if (!retain && reserved) await browser.manager.releaseUpload(at, target.tabId, operationId);
        else if (!reserved) await source.cleanup();
      }
      catch (error) {
        if (error instanceof Error && (error.message === "upload_tab_closed" || error.message === "upload_selection_changed")) throw new BrowserUploadPathError("upload_may_have_landed");
        reportUploadError("cleanup_failed", error);
        throw new BrowserUploadPathError("upload_cleanup_failed");
      }
    }
  }),

  browser_select: (input) => step(input.site, (browser) => seatTools.select(browser, input)),
  browser_key: (input) => step(input.site, (browser) => seatTools.key(browser, input)),
  browser_scroll: (input) => step(input.site, (browser) => seatTools.scroll(browser, input)),
  browser_drag: (input) => step(input.site, (browser) => seatTools.drag(browser, input)),
  browser_type: (input) => step(input.site, (browser) => seatTools.type(browser, input)),
  browser_secret_create: (input) =>
    step(input.site, (browser, _signal, held) => seatTools.secretCreate(browser, input, held(computerUseSecretProvider()))),
  // The handle's lease names its site, checked when the handle was made.
  browser_secret_fill: ({ handle }) =>
    step(undefined, (browser, signal, held) => seatTools.secretFill(browser, handle, held(computerUseSecretProvider()), signal)),
  browser_password_save: ({ site }) =>
    step(site, (browser, _signal, held) => seatTools.passwordSave(browser, held(computerUseSecretProvider()), site)),
  browser_key_capture_arm: (input) => step(input.site, (browser) => seatTools.keyCaptureArm(browser, input)),
  browser_key_capture: ({ site }) => step(site, (browser) => seatTools.keyCapture(browser, site)),
  browser_secret_open_link: ({ site }) =>
    step(site, (browser, signal, held) => seatTools.secretOpenLink(browser, held(computerUseSecretProvider()), site, signal)),
  browser_tab_close: ({ site }) => step(site, (browser) => seatTools.closeTab(browser, site)),
} satisfies Parameters<typeof AgentBrowserToolkit.toLayer>[0];

export const AgentBrowserToolkitHandlersLive = AgentBrowserToolkit.toLayer(agentBrowserHandlers);
