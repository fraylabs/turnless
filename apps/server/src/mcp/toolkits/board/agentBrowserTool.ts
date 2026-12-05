import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/unstable/ai";

import { ServerConfig } from "../../../config.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const deps = [McpInvocationContext.McpInvocationContext, ProjectionSnapshotQuery, ServerConfig];
const site = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/));
const point = {
  x: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3999 })),
  y: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3999 })),
};
const strict = { parseOptions: { onExcessProperty: "error" } } as const;
const where =
  "It acts only on your newest tab for that site in Turnless's own agent browser after an allowed page commits. Steps wait up to 8 seconds for navigation; a stalled navigation returns browser_timeout (navigation hung), and an off-site destination is refused.";
const domInput =
  "Clicks and rich-editor typing use trusted input through a brief debugger attachment; other keys use synthetic page events. A CAPTCHA or human check on a site you are signing up for is yours to solve with ordinary clicks and typing; never use a solving service.";

export const BrowserOpenTool = Tool.make("browser_open", {
  description:
    "Open a configured site (a site ID from computerUse.site.list) at its start page as a tab; with url (a page on one of the site's allowed origins, such as a link from its mail), that page also opens as the site's newest tab, and browser_tab_close goes back. The site opens in Turnless's own agent browser: one browser per company with one window that every seat shares as tabs. If you already have the site open, it shows it again. If ActAs doesn't grant you the site's account, no tab opens (site_grant_denied). Your tabs, and the pages and frames they open, load only from the site's allowed origins; anything else is blocked and counted in browser_screenshot's blocked. A page's pop-up window becomes a tab (it loses its opener) or is closed. Downloads are cancelled. Sign-ins and cookies stay in the company's browser profile; on the Mac the browser runs with --use-mock-keychain (no keychain prompts), so they are effectively unencrypted on disk. On macOS, cookies changed in the last ~30 s before Turnless quits may be lost.",
  parameters: Schema.Struct({ site, url: Schema.optionalKey(Schema.String) }).annotate(strict),
  success: Schema.Struct({
    site: Schema.String,
    startUrl: Schema.String,
    reused: Schema.Boolean,
    storageRestored: Schema.Int,
    sessionRestored: Schema.optionalKey(Schema.Boolean),
    sessionRestore: Schema.optionalKey(Schema.Struct({ failed: Schema.String })),
  }),
  failure: Schema.Unknown,
  dependencies: deps,
}).annotate(Tool.Destructive, true);

export const BrowserScreenshotTool = Tool.make("browser_screenshot", {
  description: `Capture your site's tab only, sized in CSS pixels so its points are browser_click points. Password fields, card fields (number, expiry, CVC and cardholder name), fields filled by browser_secret_fill, and any key-like text or field value (40 or more letters, digits or _ - . / + =, so JWTs and AWS secret keys too) are blacked out before the image leaves the browser, in shadow roots and same-origin frames too; a frame from another origin is blacked out whole. If the tab stops being the active one or leaves the site during the capture, the screenshot is refused (page_changed). A minimized agent browser window is refused (window_minimized); if the window server confirms the browser is off screen, Turnless captures the tab directly in its existing window. If that capture fails, it refuses with window_not_on_screen. Stop and report that refusal. When the window is on screen, Turnless waits for the page to paint first. Returns the tab's origin and URL without query or fragment; private-link and protected enrollment tabs return only the origin. Also returns whether anything was masked, blank (the page is still one flat colour: wait and take another), and blocked: origins the lock refused for this site, with counts. ${where} The image is returned to the calling model and may persist in its transcript.`,
  parameters: Schema.Struct({ site }).annotate(strict),
  success: Schema.Struct({
    mimeType: Schema.Literal("image/png"),
    width: Schema.Number,
    height: Schema.Number,
    data: Schema.String,
    origin: Schema.String,
    url: Schema.String,
    masked: Schema.Boolean,
    blank: Schema.optionalKey(Schema.Boolean),
    walked: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
    blocked: Schema.Record(Schema.String, Schema.Number),
  }),
  failure: Schema.Unknown,
  dependencies: deps,
});

export const BrowserClickTool = Tool.make("browser_click", {
  description: `Click at a point from your latest browser_screenshot of the site; button defaults to left. Left clicks use trusted input. Right and middle clicks are not supported (target_button_unsupported). A click on a form's submit button is one submit: the next submit is refused (submit_pending) until you take a screenshot. target is the tag that was clicked. A point inside a frame from another origin can't be clicked, except a CAPTCHA checkbox in a challenge frame the site allows (the one screenshots show). A date or time input is focused without a click, so its native picker never opens; then browser_type its ISO value. A native dropdown (select) is focused the same way and left closed; then browser_select an option or browser_secret_fill a birth part into it. ${where} ${domInput}`,
  parameters: Schema.Struct({
    site,
    ...point,
    button: Schema.optionalKey(Schema.Literals(["left", "right", "middle"])),
  }).annotate(strict),
  success: Schema.Struct({
    clicked: Schema.Boolean,
    submitted: Schema.Boolean,
    target: Schema.optionalKey(Schema.String),
    mapping: Schema.Unknown,
  }),
  failure: Schema.Unknown,
  dependencies: deps,
}).annotate(Tool.Destructive, true);

export const BrowserUploadTool = Tool.make("browser_upload", {
  description: `Set files on a file input at a point from the latest screenshot. Paths must be regular non-sensitive files inside your project or your own registered worktree. Supports a direct input, its label, an input contained by a button, or the one input that a trusted click on a button, menu item, option or other clickable element opens a file chooser for (in the main page, including shadow roots, or detached). Clicking a button can trigger its page actions even if it opens no chooser; inspect the page after any refusal. Returns only file names and count; the page may still be processing the files, so check it before continuing. Files expire after 30 minutes; submit before then or select them again. A mismatch or uncertain result must be inspected, never retried blindly. A page's change handler may submit; take a screenshot before continuing. ${where}`,
  parameters: Schema.Struct({ site, ...point, paths: Schema.Array(Schema.String) }).annotate(strict),
  success: Schema.Struct({ names: Schema.Array(Schema.String), count: Schema.Number }),
  failure: Schema.Unknown,
  dependencies: deps,
}).annotate(Tool.Destructive, true);

export const BrowserSelectTool = Tool.make("browser_select", {
  description: `Select an option in a native single-select control or visible ARIA listbox at a screenshot point by its exact visible label. Uses trusted input and checks the selected value. Native dropdowns navigate their open menu and commit once; visible native lists and unsupported multi-step cases are refused. An interruption may report the option actually selected; take a screenshot and carry on from what the page shows. An uncertain native picker can hold this tab with input_recovery_required. Refuses missing or ambiguous labels, disabled controls and options, multi-selects and frames. A page's change handler may submit; take a screenshot before continuing. Refused while a submit is pending. ${where} ${domInput}`,
  parameters: Schema.Struct({
    site,
    ...point,
    option: Schema.String.check(Schema.isMaxLength(2000)),
  }).annotate(strict),
  success: Schema.Struct({ selected: Schema.Boolean }),
  failure: Schema.Unknown,
  dependencies: deps,
}).annotate(Tool.Destructive, true);

export const BrowserKeyTool = Tool.make("browser_key", {
  description: `Press one key using trusted input on the focused element of your site's tab: Enter, Tab, Escape, Backspace, Delete, the arrows, PageUp, PageDown, Home, End or Space (shift for Shift+Tab). Enter or Space on a submit control can submit a form, one submit at a time: the next is refused (submit_pending) until you take a screenshot. Editing and navigation keys are refused in private fields; Tab, Enter and Escape remain available. ${where} ${domInput}`,
  parameters: Schema.Struct({
    site,
    key: Schema.Literals([
      "Enter",
      "Tab",
      "Escape",
      "Backspace",
      "Delete",
      "ArrowUp",
      "ArrowDown",
      "ArrowLeft",
      "ArrowRight",
      "PageUp",
      "PageDown",
      "Home",
      "End",
      "Space",
    ]),
    shift: Schema.optionalKey(Schema.Boolean),
  }).annotate(strict),
  success: Schema.Struct({ pressed: Schema.Boolean, submitted: Schema.Boolean }),
  failure: Schema.Unknown,
  dependencies: deps,
}).annotate(Tool.Destructive, true);

export const BrowserScrollTool = Tool.make("browser_scroll", {
  description: `Scroll the scrollable box under a screenshot point in your site's tab, or the page, by dx and dy CSS pixels. ${where}`,
  parameters: Schema.Struct({
    site,
    ...point,
    dx: Schema.Int.check(Schema.isBetween({ minimum: -4000, maximum: 4000 })),
    dy: Schema.Int.check(Schema.isBetween({ minimum: -4000, maximum: 4000 })),
  }).annotate(strict),
  success: Schema.Struct({ scrolled: Schema.Boolean }),
  failure: Schema.Unknown,
  dependencies: deps,
});

export const BrowserDragTool = Tool.make("browser_drag", {
  description: `Drag between two points from your latest screenshot using trusted mouse input. Refuses frame and submit targets; after a possible partial drag, take a screenshot; this tab may refuse input with input_recovery_required until the site is closed and opened again. ${where}`,
  parameters: Schema.Struct({ site, ...point,
    toX: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3999 })),
    toY: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3999 })),
  }).annotate(strict),
  success: Schema.Struct({ dragged: Schema.Boolean }),
  failure: Schema.Unknown,
  dependencies: deps,
}).annotate(Tool.Destructive, true);

export const BrowserTypeTool = Tool.make("browser_type", {
  description: `Type ordinary literal text into the focused field of your site's tab; never into a password, card or privately filled field; use browser_secret_fill for those. After typing, check the field text; a mismatch is reported instead of success. Account emails, passwords and codes, and the owner's name, phone and birth date, go in with browser_secret_create and browser_secret_fill. A field inside a frame types there only when the frame's origin is one of the site's allowed origins; otherwise it refuses (inside_frame). With mask true the field is hidden in every screenshot from before the first character on, as a privately filled field is; use it for personal text such as a first or last name typed by hand; you may type into that field again with mask true, and editing keys still work there. A focused date or time input takes one ISO value (date YYYY-MM-DD, month YYYY-MM, week YYYY-Www, time HH:MM, datetime-local YYYY-MM-DDTHH:MM), set whole and checked without echoing it. ${where} ${domInput}`,
  parameters: Schema.Struct({
    site,
    text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
    mask: Schema.optional(Schema.Boolean),
  }).annotate(strict),
  success: Schema.Struct({ typed: Schema.Boolean }),
  failure: Schema.Unknown,
  dependencies: deps,
}).annotate(Tool.Destructive, true);

const secretKind = Schema.Literals([
  "email",
  "password",
  "code",
  "new-password",
  "card-number",
  "card-expiry",
  "card-cvc",
  "card-name",
  "owner-name",
  "phone",
  "birth-date",
  "birth-month",
  "birth-day",
  "birth-year",
]);

export const BrowserSecretCreateTool = Tool.make("browser_secret_create", {
  description:
    "Request a one-use opaque handle, valid 90 seconds, for a site configured with runsOn \"turnless-browser\": kind email (the site's login item identifier), password (its current password), code (the site's code path, else its configured mailed-code lookup even if the login has TOTP, else the login item's current TOTP code; there is no separate TOTP choice; create the handle before requesting the email) or new-password (a strong password Turnless generates into the site's newPassword item on first fill; fill it again for a confirm field; refused when the site names no newPassword item), or for a checkout one field of the site's card item: card-number, card-expiry ('MM / YY'), card-cvc or card-name (refused when the site names no card item; only a card form on the page itself fills, such as hosted checkout.stripe.com, never card boxes inside an embedded frame like Stripe Elements), or for a sign-up form the owner's details from the site's items: owner-name, phone, birth-date (written in dateFormat: YYYY-MM-DD, the default, MM/DD/YYYY or DD/MM/YYYY; match the field's placeholder), or birth-month, birth-day and birth-year, which each pick one option of a focused birthday dropdown or of a custom option list that is open (click the control first so its list shows; top frame only), while birth-day and birth-year also type their digits into a focused text or number field (day without a leading zero, a 4-digit year) (refused when the site names no ownerName, phone or birthDate item). Turnless resolves the vault path from the site's config; it reads nothing yet and types nothing. Sites with another runsOn are refused.",
  parameters: Schema.Struct({
    site,
    kind: secretKind,
    dateFormat: Schema.optionalKey(Schema.Literals(["YYYY-MM-DD", "MM/DD/YYYY", "DD/MM/YYYY"])),
  }).annotate(strict),
  success: Schema.Struct({
    handle: Schema.String,
    expiresAt: Schema.String,
    kind: secretKind,
  }),
  failure: Schema.Unknown,
  dependencies: deps,
}).annotate(Tool.Destructive, true);

export const BrowserSecretFillTool = Tool.make("browser_secret_fill", {
  description:
    "Consume a browser_secret_create handle: focus the field first with browser_click. Turnless holds the focused field in your site's tab, checks it is a text, email, number or phone field (or, for birth-month, birth-day or birth-year only, a dropdown or an open option list; no option or several matching is refused with nothing changed) in the page itself or in a frame on one of the site's allowed origins (a password field for a password or new password, never for anything else; a card kind only into the page's matching card field, cc-number, cc-exp, cc-csc or cc-name, and nothing else into a card field) on one of the site's allowed origins, then reads the vault value or configured mailed code with your own ActAs access (a card field through Turnless's fill alone; card_field_missing when the card has no such value, before anything is filled) and sets it into that same field, still focused. The value is never returned, logged or shown: browser_screenshot blacks the field out. If copyCleanup is unconfirmed, the field was filled but the temporary mail-copy revoke was not confirmed; stop and report it. It does not submit; press Enter or click the button yourself. If the focus or page changed, it refuses (focus_changed) and the handle is used up; request a new one.",
  parameters: Schema.Struct({
    handle: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{40,64}$/)),
  }).annotate(strict),
  success: Schema.Struct({ filled: Schema.Boolean, copyCleanup: Schema.optionalKey(Schema.Literal("unconfirmed")) }),
  failure: Schema.Unknown,
  dependencies: deps,
}).annotate(Tool.Destructive, true);

export const BrowserKeyCaptureArmTool = Tool.make("browser_key_capture_arm", {
  description:
    'Arm capture before revealing a key, TOTP seed or recovery codes. Set what to key (default), totp or backup-codes. For totp and backup-codes path must be the site\'s configured login item; key uses a named non-payment vault path. Turnless stores fingerprints of candidates already visible, and only captures newly revealed material using your seat bearer. One arming per seat lasts 20 minutes. For totp and backup-codes, screenshots and previews are masked while armed; after capture ends or expires the revealed tab stays masked until it navigates or reloads. Take a screenshot before arming, then make the reveal click and call browser_key_capture.',
  parameters: Schema.Struct({
    site,
    path: Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(241)),
    what: Schema.optionalKey(Schema.Literals(["key", "totp", "backup-codes"])),
  }).annotate(strict),
  success: Schema.Struct({ armed: Schema.Boolean, expiresAt: Schema.String }),
  failure: Schema.Unknown,
  dependencies: deps,
}).annotate(Tool.Destructive, true);

export const BrowserKeyCaptureTool = Tool.make("browser_key_capture", {
  description:
    "Capture the newly revealed material selected at arming. Key mode retains the existing key scan. TOTP accepts a base32 seed or otpauth URI and checks the stored seed internally; backup-codes accepts one unambiguous list and refuses a different existing list count. This count comparison is a pre-write check, not atomic; one seat enrolls a login at a time. Password, card and privately filled fields are excluded. The value is never returned, logged or shown; success returns stored and path only. If the TOTP check fails after storage, stop and report it. Screenshots and previews of the site are masked while enrollment is armed; afterwards the revealed tab remains masked until navigation or reload.",
  parameters: Schema.Struct({ site }).annotate(strict),
  success: Schema.Struct({ stored: Schema.Boolean, path: Schema.String }),
  failure: Schema.Unknown,
  dependencies: deps,
}).annotate(Tool.Destructive, true);

export const BrowserSecretOpenLinkTool = Tool.make("browser_secret_open_link", {
  description:
    "Opens the newest verification link the site emailed in the last 15 minutes as a new tab for that site, without ever showing you the link; browser_tab_close goes back to the page that asked for it.",
  parameters: Schema.Struct({ site }).annotate(strict),
  success: Schema.Struct({ opened: Schema.Boolean }),
  failure: Schema.Unknown,
  dependencies: deps,
}).annotate(Tool.Destructive, true);

export const BrowserTabCloseTool = Tool.make("browser_tab_close", {
  description:
    "Close your newest tab for the site (an opened link or a pop-up that became a tab) while an older one remains; the older one is shown and acted on again. Your site's last tab can't be closed this way (last_tab).",
  parameters: Schema.Struct({ site }).annotate(strict),
  success: Schema.Struct({ closed: Schema.Boolean, tabsLeft: Schema.Number }),
  failure: Schema.Unknown,
  dependencies: deps,
}).annotate(Tool.Destructive, true);

export const BrowserPasswordSaveTool = Tool.make("browser_password_save", {
  description:
    "After a password change with browser_secret_fill kind new-password, once the site has accepted the new password: ActAs copies it into the site's login item, checks the copy and deletes the pending newPassword item. Returns only saved and the login path. Refused before a new-password fill on this site, or on sites with another runsOn.",
  parameters: Schema.Struct({ site }).annotate(strict),
  success: Schema.Struct({ saved: Schema.Boolean, path: Schema.String }),
  failure: Schema.Unknown,
  dependencies: deps,
}).annotate(Tool.Destructive, true);

export const AgentBrowserTools = [
  BrowserOpenTool,
  BrowserScreenshotTool,
  BrowserClickTool,
  BrowserUploadTool,
  BrowserSelectTool,
  BrowserKeyTool,
  BrowserScrollTool,
  BrowserDragTool,
  BrowserTypeTool,
  BrowserSecretCreateTool,
  BrowserSecretFillTool,
  BrowserPasswordSaveTool,
  BrowserKeyCaptureArmTool,
  BrowserKeyCaptureTool,
  BrowserSecretOpenLinkTool,
  BrowserTabCloseTool,
] as const;
export const AgentBrowserToolkit = Toolkit.make(...AgentBrowserTools);

// Keep the registered descriptions intact for connected accounts.
export function browserDescriptionWithoutVault(name: string, description: string): string {
  switch (name) {
    case "browser_open":
      return description.replace("(a site ID from computerUse.site.list)", "by its ID");
    case "browser_screenshot":
      return description.replace("fields filled by browser_secret_fill", "privately filled fields");
    case "browser_click":
      return description.replace(" or browser_secret_fill a birth part into it", "");
    case "browser_type":
      return description
        .replace("; use browser_secret_fill for those", "")
        .replace(
          "Account emails, passwords and codes, and the owner's name, phone and birth date, go in with browser_secret_create and browser_secret_fill.",
          "Account credentials and private identity values require a connected vault account.",
        );
    default:
      return description;
  }
}
