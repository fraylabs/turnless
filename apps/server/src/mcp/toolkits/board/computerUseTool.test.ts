import { expect, it } from "@effect/vitest";
import { Tool } from "effect/unstable/ai";
import * as Schema from "effect/Schema";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpServer } from "effect/unstable/ai";
import * as McpHttpServer from "../../McpHttpServer.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ComputerChromeSecretCreateTool, ComputerChromeSecretTypeTool, ComputerClickTool, ComputerDragTool, ComputerKeyTool, ComputerScreenshotTool, ComputerScrollTool, ComputerSecretTypeTool, ComputerUseTools } from "./computerUseTool.ts";
import { computerChromePrivateInputFailure, computerChromePrivateInputFailureDetail, computerUseCauseFailure, computerUseSafeGuardDetail, computerUseValidationDetail } from "./computerUseErrors.ts";
import { ComputerChromePrivateInputError } from "./computerUseChromeSecret.ts";
import { computerUseHandlers } from "./computerUseHandlers.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { ProjectBoardFailure } from "../../ProjectBoardService.ts";

// Claude discards the entire MCP tool list when any input schema root is not an object.
it.effect("registers retained computer tools but not the retired Boat sign-in routes", () =>
  Effect.scoped(Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const names = server.tools.map(({ tool }) => tool.name);
    for (const name of ["computer_site_api_key_capture_arm", "computer_site_api_key_capture", "computer_site_password_promote", "computer_stripe_pairing_start", "computer_stripe_capture_test_key"])
      expect(names).not.toContain(name);
    for (const name of ["computer_start", "computer_screenshot", "computer_secret_create", "computer_secret_type", "computer_secret_submit", "computer_secret_open_link", "computer_chrome_window_open", "computer_chrome_secret_create", "computer_chrome_secret_type", "computer_chrome_key_capture_arm", "computer_chrome_key_capture", "computer_stop"])
      expect(names).toContain(name);
  })).pipe(Effect.provide(McpHttpServer.__testing.computerUseLive.pipe(
    Layer.provideMerge(McpServer.McpServer.layer),
    Layer.provideMerge(Layer.succeed(ProjectionSnapshotQuery, {} as ProjectionSnapshotQuery["Service"])),
  ))),
);

it("advertises an object input schema root for every computer tool", () => {
  for (const tool of ComputerUseTools) {
    expect(Tool.getJsonSchema(tool), tool.name).toMatchObject({ type: "object" });
  }
});

it("defaults an omitted click button and accepts canonical and single-key calls", () => {
  expect(Schema.decodeUnknownSync(ComputerClickTool.parametersSchema)({ x: 712, y: 325 }))
    .toEqual({ x: 712, y: 325, button: "left" });
  expect(Schema.decodeUnknownSync(ComputerClickTool.parametersSchema)({ x: 712, y: 325, button: "right" }).button).toBe("right");
  expect(Schema.decodeUnknownSync(ComputerKeyTool.parametersSchema)({ key: "Return" })).toEqual({ key: "Return" });
  expect(Schema.decodeUnknownSync(ComputerKeyTool.parametersSchema)({ keys: ["ENTER"] })).toEqual({ keys: ["ENTER"] });
});

it("exposes a bounded drag schema and rejects CAPTCHA-specific usage in its guidance", () => {
  expect(Schema.decodeUnknownSync(ComputerDragTool.parametersSchema)({ startX: 10, startY: 20, endX: 300, endY: 400, steps: 12 }))
    .toEqual({ startX: 10, startY: 20, endX: 300, endY: 400, steps: 12 });
  expect(ComputerDragTool.description).toContain("Never use this to solve CAPTCHA");
  expect(computerUseHandlers.computer_drag).toBeTypeOf("function");
  expect(() => Schema.decodeUnknownSync(ComputerDragTool.parametersSchema)({ startX: -1, startY: 20, endX: 300, endY: 400, steps: 12 })).toThrow();
  expect(() => Schema.decodeUnknownSync(ComputerDragTool.parametersSchema)({ startX: 10, startY: 20, endX: 300, endY: 400, steps: 41 })).toThrow();
});

it("supports only explicit operator-confirmed stale-mask clearing on a screenshot", () => {
  expect(Schema.decodeUnknownSync(ComputerScreenshotTool.parametersSchema)({})).toEqual({});
  expect(Schema.decodeUnknownSync(ComputerScreenshotTool.parametersSchema)({ clearSecretRedactions: true, confirmedNonSecretPage: true }))
    .toEqual({ clearSecretRedactions: true, confirmedNonSecretPage: true });
});

it("exposes host-only Chrome private typing using only an opaque handle", () => {
  const create = Schema.decodeUnknownSync(ComputerChromeSecretCreateTool.parametersSchema)({
    siteId: "synthetic-site", kind: "password", observedOrigin: "https://portal.example.invalid",
  });
  expect(create).toEqual({ siteId: "synthetic-site", kind: "password", observedOrigin: "https://portal.example.invalid" });
  const typed = Schema.decodeUnknownSync(ComputerChromeSecretTypeTool.parametersSchema)({
    handle: "A".repeat(43),
  });
  expect(typed).toEqual({ handle: "A".repeat(43) });
  expect(ComputerChromeSecretTypeTool.description).toContain("no-prompt Accessibility trust");
  expect(ComputerChromeSecretTypeTool.description).toContain("never returned, logged, screenshotted or submitted");
  expect(computerUseHandlers.computer_chrome_secret_create).toBeTypeOf("function");
  expect(computerUseHandlers.computer_chrome_secret_type).toBeTypeOf("function");
  expect(() => Schema.decodeUnknownSync(ComputerChromeSecretCreateTool.parametersSchema)({
    siteId: "synthetic-site", kind: "password", observedOrigin: "https://portal.example.invalid", value: "must-not-appear",
  })).toThrow();
});

it("bounds scroll distance in the schema and shows plain action guards", () => {
  const decode = Schema.decodeUnknownExit(ComputerScrollTool.parametersSchema);
  expect(Exit.isSuccess(decode({ x: 665, y: 830, deltaY: 1200 }))).toBe(true);
  expect(Exit.isFailure(decode({ x: 665, y: 830, deltaY: 2500 }))).toBe(true);
  expect(Exit.isFailure(decode({ x: 665, y: 830, deltaY: -1201 }))).toBe(true);
  expect(computerUseValidationDetail(ComputerScrollTool.name, { x: 665, y: 830, deltaY: 2500 }, Tool.getJsonSchema(ComputerScrollTool)))
    .toContain("Check the advertised field types and bounds.");
  for (const guard of ["Unsupported scroll coordinates or distance.", "Click coordinates are outside the desktop.",
    "A computer action is already running or the job is closing; retry after it finishes."])
    expect(computerUseSafeGuardDetail(guard)).toBe(guard);
});

it("shows computer_start's Mac-only refusal, never a lookalike", () => {
  for (const guard of [
    "Site x can only be signed in to using the configured agent Chrome profile on the Mac (runsOn \"mac\"), not on a throwaway desktop. Use a tab already open in the agent profile window and the computer_chrome_secret tools for it; computer_chrome_window_open is turned off.",
    "Apple can only be signed in to using the configured agent Chrome profile on the Mac (runsOn \"mac\"), not on a throwaway desktop."])
    expect(computerUseSafeGuardDetail(guard)).toBe(guard);
  expect(computerUseSafeGuardDetail(
    "Site sk_live_ABC can only be signed in to using the configured agent Chrome profile on the Mac (runsOn \"mac\"), not on a throwaway desktop.")).toBeUndefined();
});

it("shows API-key capture guards and the failed step, never other text", () => {
  for (const guard of ["This site-sign-in job already armed its one API-key capture.",
    "API-key capture failed at clipboard_command_failed_exit_255; the value was not returned. Stop this machine without retrying.",
    "API-key capture failed at vault_write; the value was not returned. Stop this machine without retrying."])
    expect(computerUseSafeGuardDetail(guard)).toBe(guard);
  expect(computerUseSafeGuardDetail(
    "API-key capture failed at sk_live_abc DEF; the value was not returned. Stop this machine without retrying.")).toBeUndefined();
});

it("names missing private-input fields without rendering arguments or decoder details", () => {
  const payload = { handle: "secret-handle-must-not-leak", observedOrigin: "https://example.invalid", x: 712, y: 325, w: 412, h: 56, focusedFieldConfirmed: true };
  const exit = Schema.decodeUnknownExit(ComputerSecretTypeTool.parametersSchema)(payload);
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) {
    expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toMatchObject({ _tag: "SchemaError" });
  }
  const detail = computerUseValidationDetail(ComputerSecretTypeTool.name, payload, Tool.getJsonSchema(ComputerSecretTypeTool));
  expect(detail).toContain("Missing required fields: focusedField, width, height");
  expect(detail).toContain("width and height, not w/h");
  expect(detail).not.toContain(payload.handle);
  expect(detail).not.toContain(payload.observedOrigin);
  expect(computerUseSafeGuardDetail("Take the required screenshot before another desktop action.")).toBeDefined();
  expect(computerUseSafeGuardDetail("provider returned secret-handle-must-not-leak")).toBeUndefined();
  expect(computerUseSafeGuardDetail("Private input failed at window_display_unrecognized, Error; stop this machine without retrying.")).toBeDefined();
  expect(computerUseSafeGuardDetail("Private input failed at window_profile_check_boat_no_output, Error; stop this machine without retrying.")).toBeDefined();
  expect(computerUseSafeGuardDetail("Private input failed at provider_consume (actas_rejected), Error, ABC123; stop this machine without retrying.")).toBeUndefined();
  // Safe codes and the missing-grant hint reach the caller instead of a bare failure class.
  const missingGrant = "Private input failed at provider_consume (host_vault_rejected), Error, host_grant; this seat has no ActAs vault grant for this site's login path, ask the ActAs custody owner to add it; stop this machine without retrying.";
  expect(computerUseSafeGuardDetail(missingGrant)).toBe(missingGrant);
  const missingItem = "Private input failed at provider_consume (host_vault_rejected), Error, not_found; no login item at this site's vault path, ask the ActAs custody owner to create it; stop this machine without retrying.";
  expect(computerUseSafeGuardDetail(missingItem)).toBe(missingItem);
  const missingField = "Private input failed at provider_consume (host_vault_rejected), Error, field_missing; the login item has no password; stop this machine without retrying.";
  expect(computerUseSafeGuardDetail(missingField)).toBe(missingField);
  expect(computerUseSafeGuardDetail("Private input failed at provider_consume (host_vault_rejected), Error, not_found; no login item at /private/secret, ask the ActAs custody owner to create it; stop this machine without retrying.")).toBeUndefined();
  expect(computerUseSafeGuardDetail("Private input failed at provider_consume (upstream_unavailable), TypeError, ECONNRESET; stop this machine without retrying.")).toBeDefined();
  expect(computerUseSafeGuardDetail("Private input failed at provider_consume (actas_rejected), Error, HTTP_403; inbox scanned=3, fresh=1, sender=match, subject=no-match, freshness=match; stop this machine without retrying.")).toBeDefined();
  expect(computerUseSafeGuardDetail("Private input failed at provider_consume (actas_rejected), Error; inbox query diagnostics unavailable; stop this machine without retrying.")).toBeDefined();
  expect(computerUseSafeGuardDetail("Private input failed at provider_consume, Error, HTTP_403; inbox scanned=3, fresh=1, sender=hunter2; stop this machine without retrying.")).toBeUndefined();
  // A repeat request for the same kind tells the caller to use the handle it already holds.
  expect(computerUseSafeGuardDetail("This machine already issued a handle for that credential kind; type the handle you hold with computer_secret_type. A new machine gets a new one.")).toBeDefined();
});

it("preserves only allowlisted Chrome private-input failure causes", () => {
  expect(computerChromePrivateInputFailureDetail("Private Chrome input was refused (host_grant)."))
    .toBe("Private Chrome input was refused by the host (reason: host_grant).");
  expect(computerChromePrivateInputFailureDetail("Private Chrome input is unavailable for this seat."))
    .toContain("no host capability");
  expect(computerChromePrivateInputFailureDetail("The host could not complete private Chrome input."))
    .toBe("Private Chrome input host connection failed.");
  expect(computerChromePrivateInputFailureDetail("Private Chrome input was refused (host_grant); /private/path"))
    .toBeUndefined();
  expect(computerChromePrivateInputFailureDetail("Private Chrome input was refused (private_detail)."))
    .toBeUndefined();
  expect(computerChromePrivateInputFailureDetail("raw secret or path /private/path"))
    .toBeUndefined();
  expect(computerChromePrivateInputFailure(new ComputerChromePrivateInputError({
    message: "Private Chrome input was refused (host_grant).",
  }))).toEqual({
    failureClass: "private_input_failed",
    detail: "Private Chrome input was refused by the host (reason: host_grant).",
  });
  expect(computerChromePrivateInputFailure(new Error("Private Chrome input was refused (host_grant).")))
    .toBeUndefined();
  expect(computerChromePrivateInputFailure(new ComputerChromePrivateInputError({
    message: "Private Chrome input was refused (unsafe_secret).",
  }))?.detail).toContain("unclassified reason");
});

it("rejects broad private-field masks at the tool boundary", () => {
  const valid = { handle: "opaque-handle", observedOrigin: "https://example.invalid", focusedField: "password", focusedFieldConfirmed: true, x: 50, y: 60, width: 400, height: 48 };
  expect(Schema.decodeUnknownSync(ComputerSecretTypeTool.parametersSchema)(valid).width).toBe(400);
  expect(() => Schema.decodeUnknownSync(ComputerSecretTypeTool.parametersSchema)({ ...valid, width: 801 })).toThrow();
  expect(() => Schema.decodeUnknownSync(ComputerSecretTypeTool.parametersSchema)({ ...valid, height: 97 })).toThrow();
});

it("reports a guard thrown inside Effect.fn by its code, not as internal_error", () => {
  const guard = new ProjectBoardFailure({ code: "work_conflict", detail: "No active computer session. Call computer.start first." });
  expect(computerUseCauseFailure(Cause.die(guard))).toBe(guard);
  expect(computerUseCauseFailure(Cause.fail(guard))).toBe(guard);
  expect(computerUseCauseFailure(Cause.die(new Error("private provider text")))).toBeUndefined();
});

it("names the field-mask guard that blocks scroll, drag and viewport keys", () => {
  for (const detail of [
    "Confirm a known non-secret page and clear the field mask before dragging, which can move page content.",
    "Confirm a known non-secret page and clear the field mask before moving the viewport.",
    "Confirm a known non-secret page and clear the field mask before scrolling; the field may move out of view.",
  ]) expect(computerUseSafeGuardDetail(detail)).toBe(detail);
});

it("refuses computer_chrome_window_open before reaching Chrome while it is turned off", async () => {
  const exit = await Effect.runPromiseExit(
    (computerUseHandlers.computer_chrome_window_open as (input: { siteId: string }) => Effect.Effect<unknown, unknown, never>)({ siteId: "actas-instagram" }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: "env" as never, threadId: "thread-off" as never, providerSessionId: "session",
        providerInstanceId: "provider" as never, capabilities: new Set(), issuedAt: 0,
      }),
    ),
  );
  expect(Exit.isFailure(exit)).toBe(true);
  const failure = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
  expect(failure).toBeInstanceOf(ComputerChromePrivateInputError);
  expect(computerChromePrivateInputFailure(failure as ComputerChromePrivateInputError)?.detail).toBe(
    "Private Chrome input was refused by the host (reason: host_grant; detail: chrome_window_open_disabled). computer_chrome_window_open is turned off until its fix is proven on a real call, because it opened a new Chrome window instead of a tab. Nothing was opened. Do not retry it: use a tab already open in the agent profile window, or ask an administrator to move the site to the Turnless browser.");
});
