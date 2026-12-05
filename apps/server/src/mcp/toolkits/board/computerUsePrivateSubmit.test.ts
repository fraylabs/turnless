// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Synthetic private-input transport and isolated receipt state.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { deflateSync } from "node:zlib";
import * as Effect from "effect/Effect";
import { it as effectIt } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/unstable/ai";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type { ThreadId } from "@t3tools/contracts";
import { ComputerUseSecretProviderFailure, computerUse, reconcileComputerUseReceipt, registerComputerUseSecretProvider, type ComputerUseSecretProvider } from "./computerUse.ts";
import { clearMcpProviderSession, setMcpProviderSession } from "../../McpProviderSession.ts";
import { computerUseCauseFailure, computerUseSafeGuardDetail, missingObservedOrigin, unknownPrivateHandle } from "./computerUseErrors.ts";
import { createComputerUseActAsSecretProvider } from "./computerUseActAsSecretProvider.ts";
import { ProjectBoardService } from "../../ProjectBoardService.ts";
import { ServerConfig } from "../../../config.ts";

import { clearAgentRunSeat, setAgentRunHolds, setAgentRunSeat } from "../../agentRunSeats.ts";

const host = vi.hoisted(() => ({ start: vi.fn(), observe: vi.fn() }));
vi.mock(import("../../../coordination/BoatAvailability.ts"), async (original) => ({ ...await original(), boatAvailability: async () => ({ available: true as const, reason: "available", binary: "/approved/boat", home: "/approved/boat-home" }) }));
vi.mock(import("../../../coordination/RemoteRun.ts"), async (original) => ({ ...await original(), startEphemeralComputerMachine: (...args: unknown[]) => host.start(...args), stopEphemeralComputerMachineById: vi.fn(), observeEphemeralComputerMachineById: (...args: unknown[]) => host.observe(...args) }));
const threadId = "a1b2c3d4-e5f6-4789-8abc-abcdefabcdef" as ThreadId;
const machineId = "bx_synthetic_submit";
const invocation = { threadId } as never;
const roots: string[] = [];
afterEach(async () => {
  try { await Effect.runPromise(computerUse.stop(invocation)); } catch { /* preserve test failure */ }
  clearMcpProviderSession(threadId);
  registerComputerUseSecretProvider(undefined);
  host.start.mockReset();
  host.observe.mockReset();
  delete process.env.TURNLESS_EXPERIMENT_ROOT;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const makePng = (width: number, height: number) => {
  const crc32 = (bytes: Buffer) => {
    let crc = 0xffffffff;
    for (const byte of bytes) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0); }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const name = Buffer.from(type); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([name, data])));
    return Buffer.concat([length, name, data, crc]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  const raw = Buffer.alloc(height * (1 + width * 3));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
};

async function setup(site?: ReturnType<ComputerUseSecretProvider["siteConfigFor"]>) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "private-submit-regression-")));
  roots.push(root); process.env.TURNLESS_EXPERIMENT_ROOT = root;
  setMcpProviderSession({ environmentId: "env" as never, threadId, providerSessionId: "session", providerInstanceId: "provider" as never, endpoint: "http://127.0.0.1/mcp", authorizationHeader: "Bearer synthetic", actasVault: { url: "http://127.0.0.1/vault", token: "synthetic" } });
  const execute = vi.fn(async (command: string) => command.includes("xwd -root") ? makePng(1920, 1080)
    : command.includes("sha256sum") ? "a".repeat(64)
      : command.includes("getactivewindow") ? "chrome-profile|:0"
      : command.includes("api_key_clipboard_cleared") ? "api_key_clipboard_cleared" : "geometry:1920 1080");
  const stdin = vi.fn(async () => undefined);
  host.start.mockResolvedValue({ id: machineId, execute, verifyPrivateInputTransport: async () => true, typeTextFromStdin: stdin,
    stop: async () => undefined });
  const provider: ComputerUseSecretProvider = {
    create: async ({ kind, ttlSeconds }) => ({ providerHandle: `synthetic-${kind}`, expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString() }),
    reconcileJobCopies: async () => true,
    consume: async () => Buffer.from("synthetic-value"), revoke: async () => true,
    accountRefFor: () => undefined, configurationErrorFor: () => undefined,
    apiKeyConfigFor: () => undefined, apiKeyConfigurationErrorFor: () => undefined,
    siteConfigFor: () => site ?? ({ accountRef: "synthetic", startUrl: "https://portal.example.invalid/login", allowedOrigins: ["https://portal.example.invalid"], vaultPaths: { identifier: "/synthetic/email", password: "/synthetic/password" },
      verification: { kind: "code", connection: "synthetic-codes", inboxId: "synthetic-inbox", sender: "security@example.invalid", subject: "Synthetic sign-in code" } }),
    siteConfigurationErrorFor: () => undefined, replacePurposeConfig: () => undefined,
  };
  registerComputerUseSecretProvider(provider);
  await Effect.runPromise(computerUse.start(invocation, { purpose: "site-sign-in", siteId: "synthetic" }));
  return { execute, stdin, root, provider };
}
effectIt.effect("S6: only a run holding the open desktop target can act on its receipt", () =>
  Effect.gen(function* () {
    const { execute } = yield* Effect.promise(() => setup());
    const runThreadId = "agent-run-computer-holds";
    const heldInvocation = { threadId, agentRunThreadId: runThreadId } as never;
    setAgentRunSeat(runThreadId, threadId);
    try {
      const screenshot = () => computerUse.screenshot(heldInvocation);
      setAgentRunHolds(runThreadId, { sites: ["synthetic"] });
      expect(yield* screenshot()).toMatchObject({ screenshotCount: 1 });
      setAgentRunHolds(runThreadId, { sites: [] });
      const before = execute.mock.calls.length;
      expect(yield* screenshot().pipe(Effect.flip)).toMatchObject({
        detail: expect.stringContaining("doesn't hold"),
      });
      expect(yield* computerUse.stop(heldInvocation).pipe(Effect.flip)).toMatchObject({
        detail: expect.stringContaining("doesn't hold"),
      });
      expect(execute.mock.calls).toHaveLength(before);
      setAgentRunHolds(runThreadId, { sites: ["synthetic"] });
      expect(yield* computerUse.stop(heldInvocation)).toMatchObject({ stopped: true });
    } finally {
      clearAgentRunSeat(runThreadId);
    }
  }),
);

async function typePrivate(kind: "identifier" | "password") {
  await Effect.runPromise(computerUse.screenshot(invocation));
  const { handle } = await Effect.runPromise(computerUse.secretCreate(invocation, { kind, observedOrigin: "https://portal.example.invalid" }));
  await Effect.runPromise(computerUse.click(invocation, { x: 100, y: 100, button: "left" }));
  await Effect.runPromise(computerUse.screenshot(invocation));
  expect(await Effect.runPromise(computerUse.secretType(invocation, { handle, observedOrigin: "https://portal.example.invalid", focusedField: kind === "identifier" ? "account-email" : "password", focusedFieldConfirmed: true, x: 100, y: 100, width: 350, height: 50 }))).toMatchObject({ typed: true });
}
async function reason<A, E>(effect: Effect.Effect<A, E>) {
  const exit = await Effect.runPromiseExit(effect);
  expect(Exit.isFailure(exit)).toBe(true);
  return Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined;
}
it("records a fixed sanitized category when private handle creation fails", async () => {
  const { root, provider } = await setup();
  provider.create = async () => { throw new ComputerUseSecretProviderFailure("connection_not_granted"); };
  await Effect.runPromise(computerUse.screenshot(invocation));
  const error = await reason(computerUse.secretCreate(invocation, { kind: "identifier", observedOrigin: "https://portal.example.invalid" }));
  expect(error?.detail).toContain("connection_not_granted");
  // The agent sees the category instead of a bare work_conflict.
  expect(computerUseSafeGuardDetail(error?.detail)).toBe(error?.detail);
  const files = fs.readdirSync(root, { recursive: true }).filter((file): file is string => typeof file === "string" && file.endsWith("session.json"));
  const receipt = JSON.parse(fs.readFileSync(path.join(root, files[0]!), "utf8"));
  expect(receipt.operations.some((entry: { operation?: string }) => entry.operation === "secret_create")).toBe(true);
  expect(receipt.failures.at(-1)).toMatchObject({ operation: "secret_create", detail: "provider_handle_creation_failed", providerCategory: "connection_not_granted" });
  expect(receipt.failures.at(-1).providerErrorName).toBe("ComputerUseSecretProviderFailure");
  expect(JSON.stringify(receipt)).not.toContain("private secret");
});
it("retains a named mail miss in the private-input refusal", () => {
  const detail = "Private input failed at provider_consume (mail_code_unavailable), ComputerUseSecretProviderFailure, CODE_MESSAGE_HELD; stop this machine without retrying.";
  expect(computerUseSafeGuardDetail(detail)).toBe(detail);
});
it("refuses a mistyped handle with a retryable message and keeps the real handle usable", async () => {
  await setup();
  await Effect.runPromise(computerUse.screenshot(invocation));
  const { handle } = await Effect.runPromise(computerUse.secretCreate(invocation, { kind: "identifier", observedOrigin: "https://portal.example.invalid" }));
  // Short handles are copied back wrong less often than the old 43-character ones.
  expect(handle).toMatch(/^[A-Za-z0-9_-]{24}$/);
  // Infra's 0.0.338 retry dropped one character of the handle; nothing may be requested or typed.
  const field = { observedOrigin: "https://portal.example.invalid", focusedField: "account-email", focusedFieldConfirmed: true, x: 100, y: 100, width: 350, height: 50 } as const;
  const error = await reason(computerUse.secretType(invocation, { handle: handle.slice(0, 12) + handle.slice(13), ...field }));
  expect(error?.detail).toBe(unknownPrivateHandle);
  expect(computerUseSafeGuardDetail(error?.detail)).toBe(error?.detail);
  // The slip neither consumes the lease nor blocks the machine: the exact handle still types.
  await Effect.runPromise(computerUse.screenshot(invocation));
  expect(await Effect.runPromise(computerUse.secretType(invocation, { handle, ...field }))).toMatchObject({ typed: true });
  expect(computerUseSafeGuardDetail("Private input refused at field_focus_click; no value was requested or typed.")).toBeDefined();
  expect(computerUseSafeGuardDetail(`Private input refused at ${handle}; no value was requested or typed.`)).toBeUndefined();
});
it("names a missing observedOrigin instead of calling it off-allowlist, and the handle still types", async () => {
  await setup();
  await Effect.runPromise(computerUse.screenshot(invocation));
  expect((await reason(computerUse.secretCreate(invocation, { kind: "identifier" })))?.detail).toBe(missingObservedOrigin);
  const { handle } = await Effect.runPromise(computerUse.secretCreate(invocation, { kind: "identifier", observedOrigin: "https://portal.example.invalid" }));
  // Infra's Stripe try sent secret_type with no observedOrigin; nothing may be requested or typed.
  const field = { focusedField: "account-email", focusedFieldConfirmed: true, x: 100, y: 100, width: 350, height: 50 } as const;
  // secret_type's guard throws, so it surfaces as a defect; read it the way the MCP layer does.
  const exit = await Effect.runPromiseExit(computerUse.secretType(invocation, { handle, ...field }));
  const error = Exit.isFailure(exit) ? computerUseCauseFailure(exit.cause) as { detail?: string } | undefined : undefined;
  expect(error?.detail).toBe(missingObservedOrigin);
  expect(computerUseSafeGuardDetail(error?.detail)).toBe(error?.detail);
  // A real off-allowlist origin keeps its own text.
  const offList = await Effect.runPromiseExit(computerUse.secretType(invocation, { handle, observedOrigin: "https://elsewhere.example.invalid", ...field }));
  expect(Exit.isFailure(offList) ? (computerUseCauseFailure(offList.cause) as { detail?: string } | undefined)?.detail : undefined)
    .toBe("The visually confirmed origin is outside this job's HTTPS allowlist.");
  await Effect.runPromise(computerUse.screenshot(invocation));
  expect(await Effect.runPromise(computerUse.secretType(invocation, { handle, observedOrigin: "https://portal.example.invalid", ...field }))).toMatchObject({ typed: true });
});
it("names the ungranted mail connection when a code handle is refused", async () => {
  const { provider } = await setup();
  provider.create = async ({ kind, ttlSeconds }) => {
    // A name unlike the configured synthetic-codes proves the message uses the refused connection.
    if (kind === "code") throw new ComputerUseSecretProviderFailure("connection_not_granted", undefined, undefined, "refused-links");
    return { providerHandle: `synthetic-${kind}`, expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString() };
  };
  await typePrivate("password");
  await Effect.runPromise(computerUse.secretSubmit(invocation));
  await Effect.runPromise(computerUse.screenshot(invocation));
  const error = await reason(computerUse.secretCreate(invocation, { kind: "code", observedOrigin: "https://portal.example.invalid" }));
  expect(error?.detail).toBe("Private handle creation failed (provider_handle_create, connection_not_granted): this seat has no ActAs grant for the connection refused-links; ask the ActAs custody owner to approve it. Stop this machine without retrying.");
  expect(computerUseSafeGuardDetail(error?.detail)).toBe(error?.detail);
});
it("classifies failed code-handle creation and marks the inbox lookup as not started", async () => {
  const { root, provider } = await setup();
  provider.create = async ({ kind, ttlSeconds }) => {
    if (kind === "code") throw new Error("Bearer synthetic-token-must-not-escape");
    return { providerHandle: `synthetic-${kind}`, expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString() };
  };
  await typePrivate("password");
  await Effect.runPromise(computerUse.secretSubmit(invocation));
  await Effect.runPromise(computerUse.screenshot(invocation));
  let error: unknown;
  try { error = await reason(computerUse.secretCreate(invocation, { kind: "code", observedOrigin: "https://portal.example.invalid" })); }
  catch (cause) { error = cause; }
  const errorText = error instanceof Error ? error.message : String(error);
  expect(errorText).toContain("provider_handle_create, unknown, Error");
  expect(errorText).toContain("inbox query not started");
  expect(errorText).not.toContain("synthetic-token-must-not-escape");
  expect(computerUseSafeGuardDetail("Private handle creation failed (provider_handle_create, unknown, Error; inbox query not started). Stop this machine without retrying.")).toBeDefined();
  expect(computerUseSafeGuardDetail("Private handle creation failed (provider_handle_create, unknown, Bearer x; inbox query not started). Stop this machine without retrying.")).toBeUndefined();
  const files = fs.readdirSync(root, { recursive: true }).filter((file): file is string => typeof file === "string" && file.endsWith("session.json"));
  const receiptText = fs.readFileSync(path.join(root, files[0]!), "utf8");
  const receipt = JSON.parse(receiptText);
  expect(receipt.failures.at(-1)).toMatchObject({ operation: "secret_create", providerCategory: "unknown", providerErrorName: "Error",
    step: "provider_handle_create", inboxQueryState: "not_started" });
  expect(receiptText).not.toContain("synthetic-token-must-not-escape");
});
it("keeps the Mac route's receipt and safe refusal when the real provider rejects its origin", async () => {
  const { root, provider } = await setup();
  const real = createComputerUseActAsSecretProvider({ custodyUrl: "http://127.0.0.1/custody", custodyToken: "synthetic-only",
    purposeConfig: { sites: { synthetic: { ...provider.siteConfigFor("synthetic")!, allowedOrigins: ["https://elsewhere.example.invalid"] } } } });
  const normalCreate = provider.create;
  provider.create = (input) => input.kind === "code" ? real.create(input) : normalCreate(input);
  await typePrivate("password");
  await Effect.runPromise(computerUse.secretSubmit(invocation));
  await Effect.runPromise(computerUse.screenshot(invocation));
  const error = await reason(computerUse.secretCreate(invocation, { kind: "code", observedOrigin: "https://portal.example.invalid" }));
  expect(error?.detail).toContain("provider_handle_create, unknown, Error");
  expect(computerUseSafeGuardDetail(error?.detail)).toBe(error?.detail);
  const files = fs.readdirSync(root, { recursive: true }).filter((file): file is string => typeof file === "string" && file.endsWith("session.json"));
  const receipt = JSON.parse(fs.readFileSync(path.join(root, files[0]!), "utf8"));
  expect(receipt.failures.at(-1)).toMatchObject({ operation: "secret_create", providerCategory: "unknown", providerErrorName: "Error", step: "provider_handle_create" });
});
it("records a post-login click as the lower bound for a configured site verification link", async () => {
  const { provider } = await setup();
  provider.siteConfigFor = () => ({ accountRef: "synthetic", startUrl: "https://portal.example.invalid/login",
    allowedOrigins: ["https://portal.example.invalid", "https://auth.example.invalid"],
    vaultPaths: { identifier: "/synthetic/email", password: "/synthetic/password" },
    verification: { kind: "link", connection: "synthetic-links", inboxId: "synthetic-link-inbox", sender: "security@example.invalid",
      subject: "Synthetic account verification", urlHost: "auth.example.invalid", urlPathPrefix: "/verify/" } });
  const create = vi.spyOn(provider, "create");
  await typePrivate("password");
  await Effect.runPromise(computerUse.secretSubmit(invocation));
  await Effect.runPromise(computerUse.screenshot(invocation));
  await Effect.runPromise(computerUse.click(invocation, { x: 420, y: 380, button: "left" }));
  await Effect.runPromise(computerUse.screenshot(invocation));
  await Effect.runPromise(computerUse.secretCreate(invocation, { kind: "verification-link", observedOrigin: "https://auth.example.invalid",
    emailVerificationSentConfirmed: true }));
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ kind: "verification-link", codeAfter: expect.stringMatching(/^2026-/) }));
});
it("lets a submitted private email field count as the email request for a reset or magic link", async () => {
  const { provider } = await setup();
  provider.siteConfigFor = () => ({ accountRef: "synthetic", startUrl: "https://portal.example.invalid/login",
    allowedOrigins: ["https://portal.example.invalid", "https://auth.example.invalid"],
    vaultPaths: { identifier: "/synthetic/email", password: "/synthetic/password" },
    verification: { kind: "link", connection: "synthetic-links", inboxId: "synthetic-link-inbox", sender: "security@example.invalid",
      subject: "Synthetic password reset", urlHost: "auth.example.invalid", urlPathPrefix: "/reset/" } });
  const create = vi.spyOn(provider, "create");
  await typePrivate("identifier");
  await Effect.runPromise(computerUse.secretSubmit(invocation));
  await Effect.runPromise(computerUse.screenshot(invocation));
  await Effect.runPromise(computerUse.secretCreate(invocation, { kind: "verification-link", observedOrigin: "https://auth.example.invalid",
    emailVerificationSentConfirmed: true }));
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ kind: "verification-link", codeAfter: expect.stringMatching(/^2026-/) }));
});
it("keeps a verification-link lease that ActAs set a few seconds past the requested TTL", async () => {
  const { provider } = await setup();
  provider.siteConfigFor = () => ({ accountRef: "synthetic", startUrl: "https://portal.example.invalid/login",
    allowedOrigins: ["https://portal.example.invalid", "https://auth.example.invalid"],
    vaultPaths: { identifier: "/synthetic/email", password: "/synthetic/password" },
    verification: { kind: "link", connection: "synthetic-links", inboxId: "synthetic-link-inbox", sender: "security@example.invalid",
      subject: "Synthetic account verification", urlHost: "auth.example.invalid", urlPathPrefix: "/verify/" } });
  const create = provider.create;
  provider.create = async (input) => input.kind === "verification-link"
    ? { providerHandle: "synthetic-link", expiresAt: new Date(Date.now() + input.ttlSeconds * 1000 + 5_000).toISOString() }
    : create(input);
  await typePrivate("password");
  await Effect.runPromise(computerUse.secretSubmit(invocation));
  await Effect.runPromise(computerUse.screenshot(invocation));
  await Effect.runPromise(computerUse.click(invocation, { x: 420, y: 380, button: "left" }));
  await Effect.runPromise(computerUse.screenshot(invocation));
  const handle = await Effect.runPromise(computerUse.secretCreate(invocation, { kind: "verification-link", observedOrigin: "https://auth.example.invalid",
    emailVerificationSentConfirmed: true }));
  expect(handle.kind).toBe("verification-link");
});
it("does not retain a verification-click timestamp when the desktop click fails", async () => {
  const { provider, execute } = await setup();
  provider.siteConfigFor = () => ({ accountRef: "synthetic", startUrl: "https://portal.example.invalid/login",
    allowedOrigins: ["https://portal.example.invalid", "https://auth.example.invalid"],
    vaultPaths: { identifier: "/synthetic/email", password: "/synthetic/password" },
    verification: { kind: "link", connection: "synthetic-links", inboxId: "synthetic-link-inbox", sender: "security@example.invalid",
      subject: "Synthetic account verification", urlHost: "auth.example.invalid", urlPathPrefix: "/verify/" } });
  const create = vi.spyOn(provider, "create");
  await typePrivate("password");
  await Effect.runPromise(computerUse.secretSubmit(invocation));
  await Effect.runPromise(computerUse.screenshot(invocation));
  execute.mockRejectedValueOnce(new Error("synthetic click transport failure"));
  await reason(computerUse.click(invocation, { x: 420, y: 380, button: "left" }));
  await Effect.runPromise(computerUse.screenshot(invocation));
  expect((await reason(computerUse.secretCreate(invocation, { kind: "verification-link", observedOrigin: "https://auth.example.invalid",
    emailVerificationSentConfirmed: true })))?.detail).toContain("fresh screenshot must confirm");
  expect(create.mock.calls.some(([input]) => input.kind === "verification-link")).toBe(false);
});
it("records and returns the safe provider-consume category without typing or exposing provider text", async () => {
  const { root, provider, stdin } = await setup();
  provider.consume = async () => { const cause = Object.assign(new TypeError("private provider response"), { code: "ETIMEDOUT" });
    throw new ComputerUseSecretProviderFailure("host_vault_rejected", undefined, cause); };
  await Effect.runPromise(computerUse.screenshot(invocation));
  const { handle } = await Effect.runPromise(computerUse.secretCreate(invocation, { kind: "identifier", observedOrigin: "https://portal.example.invalid" }));
  const receiptFiles = fs.readdirSync(root, { recursive: true }).filter((file): file is string => typeof file === "string" && file.endsWith("session.json"));
  const issuedReceipt = JSON.parse(fs.readFileSync(path.join(root, receiptFiles[0]!), "utf8"));
  expect(issuedReceipt).toMatchObject({ secretLeaseIssuance: "issued", issuedPrivateHandleCount: 1,
    secretLeaseIssuedAt: expect.stringMatching(/^2026-/) });
  await Effect.runPromise(computerUse.click(invocation, { x: 100, y: 100, button: "left" }));
  await Effect.runPromise(computerUse.screenshot(invocation));
  const error = await reason(computerUse.secretType(invocation, { handle, observedOrigin: "https://portal.example.invalid",
    focusedField: "account-email", focusedFieldConfirmed: true, x: 100, y: 100, width: 350, height: 50 }));
  expect(error?.detail).toContain("provider_consume (host_vault_rejected)");
  expect(error?.detail).toContain("TypeError, ETIMEDOUT");
  expect(error?.detail).not.toContain("private provider response");
  expect(stdin).not.toHaveBeenCalled();
  const files = fs.readdirSync(root, { recursive: true }).filter((file): file is string => typeof file === "string" && file.endsWith("session.json"));
  const receipt = JSON.parse(fs.readFileSync(path.join(root, files[0]!), "utf8"));
  expect(receipt.failures.at(-1)).toMatchObject({ operation: "secret_type", detail: "private input failed at provider_consume",
    step: "provider_consume", providerCategory: "host_vault_rejected", providerErrorName: "TypeError", providerErrorCode: "ETIMEDOUT" });
  expect(JSON.stringify(receipt)).not.toContain("synthetic-value");
});
it("classifies an unexpected provider-consume exception as unknown without retaining its message", async () => {
  const { root, provider, stdin } = await setup();
  provider.consume = async () => { throw new Error("Bearer secret-token-must-not-escape"); };
  await Effect.runPromise(computerUse.screenshot(invocation));
  const { handle } = await Effect.runPromise(computerUse.secretCreate(invocation, { kind: "identifier", observedOrigin: "https://portal.example.invalid" }));
  await Effect.runPromise(computerUse.click(invocation, { x: 100, y: 100, button: "left" }));
  await Effect.runPromise(computerUse.screenshot(invocation));
  const error = await reason(computerUse.secretType(invocation, { handle, observedOrigin: "https://portal.example.invalid",
    focusedField: "account-email", focusedFieldConfirmed: true, x: 100, y: 100, width: 350, height: 50 }));
  expect(error?.detail).toContain("provider_consume (unknown)");
  expect(error?.detail).not.toContain("secret-token-must-not-escape");
  expect(stdin).not.toHaveBeenCalled();
  const files = fs.readdirSync(root, { recursive: true }).filter((file): file is string => typeof file === "string" && file.endsWith("session.json"));
  const receiptText = fs.readFileSync(path.join(root, files[0]!), "utf8");
  const receipt = JSON.parse(receiptText);
  expect(receipt.failures.at(-1)).toMatchObject({ operation: "secret_type", step: "provider_consume", providerCategory: "unknown" });
  expect(receiptText).not.toContain("secret-token-must-not-escape");
});
it.each(["CODE_NO_MAIL_AFTER", "CODE_NO_TEXT_PART", "CODE_NO_PATTERN_MATCH", "CODE_MESSAGE_HELD"])("returns and records only aggregate inbox match diagnostics for %s", async (missCode) => {
  const { root, provider, stdin } = await setup();
  provider.consume = async (handle) => {
    if (handle !== "synthetic-code") return Buffer.from("synthetic-value");
    throw Object.assign(new ComputerUseSecretProviderFailure("mail_code_unavailable"), {
    providerErrorCode: missCode,
    inboxQuery: { messagesScanned: 3, freshMessageCount: 2, senderMatchCount: 1, subjectMatchCount: 1,
      authenticatedSenderMatchCount: 1, codeMatchCount: 0, freshnessMatched: true, senderMatched: true, subjectMatched: true },
    });
  };
  await typePrivate("password");
  await Effect.runPromise(computerUse.secretSubmit(invocation));
  await Effect.runPromise(computerUse.screenshot(invocation));
  const { handle } = await Effect.runPromise(computerUse.secretCreate(invocation, { kind: "code", observedOrigin: "https://portal.example.invalid" }));
  await Effect.runPromise(computerUse.click(invocation, { x: 100, y: 100, button: "left" }));
  await Effect.runPromise(computerUse.screenshot(invocation));
  const input = { handle, observedOrigin: "https://portal.example.invalid", focusedField: "verification-code", focusedFieldConfirmed: true, x: 100, y: 100, width: 350, height: 50 };
  const client = McpSchema.McpServerClient.of({ clientId: 1, protocolVersion: "2025-06-18", initializePayload: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mail-test", version: "1" } }, getClient: Effect.die("unused") });
  const response = await Effect.runPromise(Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server.callTool({ name: "computer_secret_type", arguments: input }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation), Effect.provideService(McpSchema.McpServerClient, client));
  }).pipe(Effect.provide(McpHttpServer.__testing.computerUseLive.pipe(
    Layer.provideMerge(McpServer.McpServer.layer), Layer.provide(Layer.succeed(ProjectionSnapshotQuery, {} as never)),
    Layer.provideMerge(Layer.succeed(ServerConfig, { stateDir: root } as ServerConfig["Service"]))))));
  expect(response.isError).toBe(true);
  const detail = (response.structuredContent as { detail?: string }).detail;
  expect(detail).toContain(missCode);
  expect(computerUseSafeGuardDetail(detail)).toBe(detail);
  expect(response.content).toEqual([{ type: "text", text: detail }]);
  expect(detail).toContain("sender=match, subject=match, freshness=match");
  expect(detail).toContain("inbox scanned=3, fresh=2");
  expect(stdin).toHaveBeenCalledTimes(1); // password was typed before the code handle was consumed
  const files = fs.readdirSync(root, { recursive: true }).filter((file): file is string => typeof file === "string" && file.endsWith("session.json"));
  const receiptText = fs.readFileSync(path.join(root, files[0]!), "utf8");
  const receipt = JSON.parse(receiptText);
  expect(receipt.failures.at(-1)).toMatchObject({ operation: "secret_type", providerCategory: "mail_code_unavailable",
    providerErrorName: "ComputerUseSecretProviderFailure", inboxQueryState: "queried", inboxQuery: { messagesScanned: 3,
      freshMessageCount: 2, senderMatchCount: 1, subjectMatchCount: 1, authenticatedSenderMatchCount: 1, codeMatchCount: 0,
      freshnessMatched: true, senderMatched: true, subjectMatched: true } });
  expect(receiptText).not.toContain("123456");
});
it.each(["identifier", "password"] as const)("submits %s with a single Return alias, then requires a masked screenshot", async (kind) => {
  const { execute, stdin } = await setup();
  await typePrivate(kind);
  const before = execute.mock.calls.length;
  expect(await reason(computerUse.key(invocation, { keys: ["CTRL", "Return"] }))).toMatchObject({ detail: expect.stringContaining("pending submission") });
  expect(execute).toHaveBeenCalledTimes(before);
  expect(await Effect.runPromise(computerUse.key(invocation, { key: "Return" }))).toEqual({ accepted: true });
  expect(execute.mock.calls.at(-1)?.[0]).toBe("xdotool key --clearmodifiers Return");
  expect(await reason(computerUse.click(invocation, { x: 100, y: 100, button: "left" }))).toMatchObject({ detail: "Take the required screenshot before another desktop action." });
  await Effect.runPromise(computerUse.screenshot(invocation));
  expect(execute.mock.calls.at(-1)?.[0]).toContain("rectangle 100,100 450,150");
  expect(await Effect.runPromise(computerUse.key(invocation, { keys: ["ESC"] }))).toEqual({ accepted: true });
  expect(stdin).toHaveBeenCalledTimes(1);
});
it("shares explicit submit behavior and refuses ambiguous key forms before input", async () => {
  const { execute } = await setup();
  const before = execute.mock.calls.length;
  for (const input of [{}, { keys: ["Return"], key: "Return" }])
    expect(await reason(computerUse.key(invocation, input))).toMatchObject({ detail: expect.stringContaining("Supply either") });
  expect(execute).toHaveBeenCalledTimes(before);
  await typePrivate("password");
  expect(await Effect.runPromise(computerUse.secretSubmit(invocation))).toEqual({ submitted: true, screenshotFieldRedactionActive: true });
  expect(await reason(computerUse.secretSubmit(invocation))).toMatchObject({ detail: expect.stringContaining("already submitted") });
});
it("says a second submit after Return was already submitted, then falls back once another action runs", async () => {
  const { execute } = await setup();
  await typePrivate("identifier");
  expect(await Effect.runPromise(computerUse.key(invocation, { key: "Return" }))).toEqual({ accepted: true });
  const before = execute.mock.calls.length;
  expect(await reason(computerUse.secretSubmit(invocation))).toMatchObject({ detail: "That private field was already submitted; take a screenshot to see the page and do not submit again." });
  expect(execute).toHaveBeenCalledTimes(before);
  await Effect.runPromise(computerUse.screenshot(invocation));
  expect(await reason(computerUse.secretSubmit(invocation))).toMatchObject({ detail: expect.stringContaining("already submitted") });
  await Effect.runPromise(computerUse.key(invocation, { keys: ["ESC"] }));
  expect(await reason(computerUse.secretSubmit(invocation))).toMatchObject({ detail: expect.stringContaining("no safe private field") });
});
it("types one password into a repeat-password box by clicking its center without submitting, masking both boxes", async () => {
  const { execute, stdin } = await setup();
  await Effect.runPromise(computerUse.screenshot(invocation));
  const { handle } = await Effect.runPromise(computerUse.secretCreate(invocation, { kind: "password", observedOrigin: "https://portal.example.invalid" }));
  await Effect.runPromise(computerUse.click(invocation, { x: 100, y: 100, button: "left" }));
  await Effect.runPromise(computerUse.screenshot(invocation));
  expect(await Effect.runPromise(computerUse.secretType(invocation, { handle, observedOrigin: "https://portal.example.invalid", focusedField: "password", focusedFieldConfirmed: true,
    x: 100, y: 100, width: 350, height: 50, confirmField: { x: 100, y: 200, width: 350, height: 50 } }))).toMatchObject({ typed: true });
  expect(stdin).toHaveBeenCalledTimes(2);
  const typed = stdin.mock.calls as unknown as unknown[][];
  expect(typed[0]?.[0]).toEqual(typed[1]?.[0]);
  const commands = execute.mock.calls.map((call) => call[0]);
  expect(commands).not.toContain("xdotool key --clearmodifiers Tab");
  expect(commands).toContain("xdotool mousemove 275 225 click 1");
  expect(commands).not.toContain("xdotool key --clearmodifiers Return");
  expect(await Effect.runPromise(computerUse.secretSubmit(invocation))).toEqual({ submitted: true, screenshotFieldRedactionActive: true });
  await Effect.runPromise(computerUse.screenshot(invocation));
  expect(execute.mock.calls.at(-1)?.[0]).toContain("rectangle 100,100 450,150");
  expect(execute.mock.calls.at(-1)?.[0]).toContain("rectangle 100,200 450,250");
});
it("clicks the password box before typing and keeps the submitted email box masked on the same page", async () => {
  const { execute, stdin } = await setup();
  await typePrivate("identifier");
  expect(await Effect.runPromise(computerUse.secretSubmit(invocation))).toEqual({ submitted: true, screenshotFieldRedactionActive: true });
  await Effect.runPromise(computerUse.screenshot(invocation));
  const { handle } = await Effect.runPromise(computerUse.secretCreate(invocation, { kind: "password", observedOrigin: "https://portal.example.invalid" }));
  // No agent click: focus would still be in the email box after Return.
  const before = execute.mock.calls.length;
  expect(await Effect.runPromise(computerUse.secretType(invocation, { handle, observedOrigin: "https://portal.example.invalid", focusedField: "password", focusedFieldConfirmed: true,
    x: 100, y: 200, width: 350, height: 50 }))).toMatchObject({ typed: true });
  const commands = execute.mock.calls.slice(before).map((call) => call[0]);
  expect(commands).toContain("xdotool mousemove 275 225 click 1");
  expect(stdin).toHaveBeenCalledTimes(2);
  expect(await Effect.runPromise(computerUse.secretSubmit(invocation))).toEqual({ submitted: true, screenshotFieldRedactionActive: true });
  await Effect.runPromise(computerUse.screenshot(invocation));
  expect(execute.mock.calls.at(-1)?.[0]).toContain("rectangle 100,100 450,150");
  expect(execute.mock.calls.at(-1)?.[0]).toContain("rectangle 100,200 450,250");
});
it("refuses private input with nothing typed when the field focus click fails", async () => {
  const { execute, stdin } = await setup();
  await Effect.runPromise(computerUse.screenshot(invocation));
  const { handle } = await Effect.runPromise(computerUse.secretCreate(invocation, { kind: "password", observedOrigin: "https://portal.example.invalid" }));
  await Effect.runPromise(computerUse.click(invocation, { x: 100, y: 100, button: "left" }));
  await Effect.runPromise(computerUse.screenshot(invocation));
  const original = execute.getMockImplementation()!;
  execute.mockImplementation(async (command: string) => {
    if (command === "xdotool mousemove 275 125 click 1") throw new Error("synthetic focus click failure");
    return original(command);
  });
  expect(await reason(computerUse.secretType(invocation, { handle, observedOrigin: "https://portal.example.invalid", focusedField: "password", focusedFieldConfirmed: true,
    x: 100, y: 100, width: 350, height: 50 }))).toMatchObject({ detail: expect.stringContaining("field_focus_click; no value was requested or typed") });
  expect(stdin).not.toHaveBeenCalled();
});
const changeSite = { accountRef: "synthetic", startUrl: "https://portal.example.invalid/login", allowedOrigins: ["https://portal.example.invalid"],
  vaultPaths: { login: "/synthetic/site/login", newPassword: "/synthetic/site/login-next" } };
it("replays sign-in, then current, new and confirm password boxes on one machine", async () => {
  const { execute, stdin, provider } = await setup(changeSite);
  provider.consume = async (providerHandle) => Buffer.from(`value-of-${providerHandle}`);
  // Copy each value as it is typed: the host zeroes the buffer afterwards.
  const typed: string[] = [];
  stdin.mockImplementation(async (...args: unknown[]) => { typed.push(Buffer.from(args[0] as Uint8Array).toString("utf8")); });
  const origin = "https://portal.example.invalid";
  // Sign in: email, then password, each submitted with Enter.
  await typePrivate("identifier");
  await Effect.runPromise(computerUse.secretSubmit(invocation));
  await typePrivate("password");
  await Effect.runPromise(computerUse.secretSubmit(invocation));
  // Change-password form: a second handle for the login password goes in the current-password box.
  await Effect.runPromise(computerUse.screenshot(invocation));
  const current = await Effect.runPromise(computerUse.secretCreate(invocation, { kind: "current-password", observedOrigin: origin }));
  await Effect.runPromise(computerUse.click(invocation, { x: 100, y: 300, button: "left" }));
  await Effect.runPromise(computerUse.screenshot(invocation));
  const returnsBefore = execute.mock.calls.filter((call) => call[0] === "xdotool key --clearmodifiers Return").length;
  expect(await Effect.runPromise(computerUse.secretType(invocation, { handle: current.handle, observedOrigin: origin, focusedField: "password", focusedFieldConfirmed: true,
    x: 100, y: 300, width: 350, height: 50 }))).toMatchObject({ typed: true, screenshotPaused: false });
  // No Enter: the form has more boxes. A masked screenshot comes first, then the next box.
  expect(await reason(computerUse.click(invocation, { x: 100, y: 400, button: "left" }))).toMatchObject({ detail: expect.stringContaining("required") });
  await Effect.runPromise(computerUse.screenshot(invocation));
  expect(execute.mock.calls.at(-1)?.[0]).toContain("rectangle 100,300 450,350");
  const next = await Effect.runPromise(computerUse.secretCreate(invocation, { kind: "new-password", observedOrigin: origin }));
  // At most one of each per machine.
  expect(await reason(computerUse.secretCreate(invocation, { kind: "new-password", observedOrigin: origin }))).toMatchObject({ detail: expect.stringContaining("already issued") });
  expect(await reason(computerUse.secretCreate(invocation, { kind: "current-password", observedOrigin: origin }))).toMatchObject({ detail: expect.stringContaining("already issued") });
  await Effect.runPromise(computerUse.click(invocation, { x: 100, y: 400, button: "left" }));
  await Effect.runPromise(computerUse.screenshot(invocation));
  // The new-password handle only fits a new-password box.
  expect(await reason(computerUse.secretType(invocation, { handle: next.handle, observedOrigin: origin, focusedField: "password", focusedFieldConfirmed: true,
    x: 100, y: 400, width: 350, height: 50 }))).toMatchObject({ detail: expect.stringContaining("outside its seat") });
  expect(await Effect.runPromise(computerUse.secretType(invocation, { handle: next.handle, observedOrigin: origin, focusedField: "new-password", focusedFieldConfirmed: true,
    x: 100, y: 400, width: 350, height: 50, confirmField: { x: 100, y: 500, width: 350, height: 50 } }))).toMatchObject({ typed: true, screenshotPaused: false });
  expect(execute.mock.calls.filter((call) => call[0] === "xdotool key --clearmodifiers Return")).toHaveLength(returnsBefore);
  expect(typed).toEqual(["value-of-synthetic-identifier", "value-of-synthetic-password", "value-of-synthetic-current-password",
    "value-of-synthetic-new-password", "value-of-synthetic-new-password"]);
  // Every typed box stays masked; the agent then clicks the site's own save button.
  await Effect.runPromise(computerUse.screenshot(invocation));
  for (const box of ["rectangle 100,300 450,350", "rectangle 100,400 450,450", "rectangle 100,500 450,550"]) expect(execute.mock.calls.at(-1)?.[0]).toContain(box);
  await Effect.runPromise(computerUse.click(invocation, { x: 200, y: 600, button: "left" }));

});
it("types the same new-password handle into a repeat box that moved, in its own call after a fresh screenshot", async () => {
  const { execute, stdin, provider } = await setup(changeSite);
  // Like the live host: each issuance gets its own lease, typing consumes it and it is revoked straight after,
  // and an issuance ID already used returns its spent lease as expired.
  const issuances = new Set<string>();
  const revoked = new Set<string>();
  provider.create = async ({ kind, ttlSeconds, issuanceId }) => {
    if (!issuanceId || issuances.has(issuanceId)) throw new ComputerUseSecretProviderFailure("provider_lease_expired");
    issuances.add(issuanceId);
    return { providerHandle: `synthetic-${kind}#${issuances.size}`, expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString() };
  };
  provider.consume = async (providerHandle) => {
    if (revoked.has(providerHandle)) throw new ComputerUseSecretProviderFailure("provider_lease_expired");
    return Buffer.from(`value-of-${providerHandle.split("#")[0]}`);
  };
  provider.revoke = async (providerHandle) => { revoked.add(providerHandle); return true; };
  const typed: string[] = [];
  stdin.mockImplementation(async (...args: unknown[]) => { typed.push(Buffer.from(args[0] as Uint8Array).toString("utf8")); });
  const origin = "https://portal.example.invalid";
  await Effect.runPromise(computerUse.screenshot(invocation));
  const next = await Effect.runPromise(computerUse.secretCreate(invocation, { kind: "new-password", observedOrigin: origin }));
  await Effect.runPromise(computerUse.click(invocation, { x: 100, y: 400, button: "left" }));
  await Effect.runPromise(computerUse.screenshot(invocation));
  expect(await Effect.runPromise(computerUse.secretType(invocation, { handle: next.handle, observedOrigin: origin, focusedField: "new-password", focusedFieldConfirmed: true,
    x: 100, y: 400, width: 350, height: 50 }))).toMatchObject({ typed: true, screenshotPaused: false });
  // The form grew a requirements panel; the repeat box is now lower. Screenshot, click it, screenshot.
  await Effect.runPromise(computerUse.screenshot(invocation));
  await Effect.runPromise(computerUse.click(invocation, { x: 100, y: 700, button: "left" }));
  await Effect.runPromise(computerUse.screenshot(invocation));
  // Only into a new-password box, without another repeat box.
  expect(await reason(computerUse.secretType(invocation, { handle: next.handle, observedOrigin: origin, focusedField: "password", focusedFieldConfirmed: true,
    x: 100, y: 700, width: 350, height: 50 }))).toMatchObject({ detail: expect.stringContaining("only into the repeat box") });
  expect(await reason(computerUse.secretType(invocation, { handle: next.handle, observedOrigin: origin, focusedField: "new-password", focusedFieldConfirmed: true,
    x: 100, y: 700, width: 350, height: 50, confirmField: { x: 100, y: 800, width: 350, height: 50 } }))).toMatchObject({ detail: expect.stringContaining("only into the repeat box") });
  expect(await Effect.runPromise(computerUse.secretType(invocation, { handle: next.handle, observedOrigin: origin, focusedField: "new-password", focusedFieldConfirmed: true,
    x: 100, y: 700, width: 350, height: 50 }))).toMatchObject({ typed: true, screenshotPaused: false });
  expect(typed).toEqual(["value-of-synthetic-new-password", "value-of-synthetic-new-password"]);
  // Both copies were spent and revoked, as on the live host.
  expect([...revoked].sort()).toEqual(["synthetic-new-password#1", "synthetic-new-password#2"]);
  // Once only.
  await Effect.runPromise(computerUse.screenshot(invocation));
  for (const box of ["rectangle 100,400 450,450", "rectangle 100,700 450,750"]) expect(execute.mock.calls.at(-1)?.[0]).toContain(box);
  await Effect.runPromise(computerUse.click(invocation, { x: 100, y: 700, button: "left" }));
  await Effect.runPromise(computerUse.screenshot(invocation));
  expect(await reason(computerUse.secretType(invocation, { handle: next.handle, observedOrigin: origin, focusedField: "new-password", focusedFieldConfirmed: true,
    x: 100, y: 700, width: 350, height: 50 }))).toMatchObject({ detail: expect.stringContaining("not known") });
  expect(await reason(computerUse.secretCreate(invocation, { kind: "new-password", observedOrigin: origin }))).toMatchObject({ detail: expect.stringContaining("already issued") });
  expect(stdin).toHaveBeenCalledTimes(2);
  await Effect.runPromise(computerUse.click(invocation, { x: 200, y: 900, button: "left" }));
  await Effect.runPromise(computerUse.screenshot(invocation));
});
it("refuses password-change handles for a site without a newPassword item", async () => {
  const { stdin, provider } = await setup();
  let created = 0;
  const create = provider.create;
  provider.create = async (input) => { created += 1; return create(input); };
  await Effect.runPromise(computerUse.screenshot(invocation));
  for (const kind of ["current-password", "new-password"] as const)
    expect(await reason(computerUse.secretCreate(invocation, { kind, observedOrigin: "https://portal.example.invalid" })))
      .toMatchObject({ detail: expect.stringContaining("no newPassword vault item") });
  expect(created).toBe(0);
  expect(stdin).not.toHaveBeenCalled();
});
it("refuses a repeat-password box for a non-password handle", async () => {
  const { stdin } = await setup();
  await Effect.runPromise(computerUse.screenshot(invocation));
  const { handle } = await Effect.runPromise(computerUse.secretCreate(invocation, { kind: "identifier", observedOrigin: "https://portal.example.invalid" }));
  await Effect.runPromise(computerUse.click(invocation, { x: 100, y: 100, button: "left" }));
  await Effect.runPromise(computerUse.screenshot(invocation));
  expect(await reason(computerUse.secretType(invocation, { handle, observedOrigin: "https://portal.example.invalid", focusedField: "account-email", focusedFieldConfirmed: true,
    x: 100, y: 100, width: 350, height: 50, confirmField: { x: 100, y: 200, width: 350, height: 50 } }))).toMatchObject({ detail: expect.stringContaining("only with a password or new-password handle") });
  expect(stdin).not.toHaveBeenCalled();
});
it("never repeats an uncertain private Return", async () => {
  const { execute } = await setup();
  await typePrivate("password");
  execute.mockRejectedValueOnce(new Error("synthetic provider failure"));
  expect(await reason(computerUse.key(invocation, { keys: ["ENTER"] }))).toMatchObject({ detail: "Private field submission is uncertain; stop the machine." });
  const after = execute.mock.calls.length;
  expect(await reason(computerUse.key(invocation, { keys: ["ENTER"] }))).toMatchObject({ detail: expect.stringContaining("no safe private field") });
  expect(execute).toHaveBeenCalledTimes(after);
});
it("releases the in-process guard after confirmed machine removal while lease evidence stays unresolved", async () => {
  const { root, provider } = await setup();
  provider.revoke = async () => false;
  await Effect.runPromise(computerUse.screenshot(invocation));
  await Effect.runPromise(computerUse.secretCreate(invocation, { kind: "identifier", observedOrigin: "https://portal.example.invalid" }));
  const stopped = await Effect.runPromise(computerUse.stop(invocation));
  expect(stopped).toMatchObject({ stopped: false, cleanupPending: true, stopVerified: true });

  host.observe.mockResolvedValue({ machineId, state: "absent", evidenceSha256: "d".repeat(64) });
  const board = { admins: () => Effect.succeed({ administrators: [threadId] }) } as never;
  const result = await Effect.runPromise(reconcileComputerUseReceipt(
    { projectId: "project" as never, invokingThreadId: threadId, threads: [] }, { targetThreadId: threadId, machineId },
  ).pipe(Effect.provideService(ProjectBoardService, board)));

  expect(host.observe).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({ reconciled: false, stopVerified: true, missingEvidence: expect.any(String) });
  const seat = path.join(root, "computer-use", crypto.createHash("sha256").update(threadId).digest("hex"));
  const receipt = JSON.parse(fs.readFileSync(path.join(seat, "machines", machineId, "session.json"), "utf8"));
  expect(receipt).toMatchObject({ status: "cleanup_failed", stopVerified: true, issuedPrivateHandleCount: 1 });
  expect(receipt.privateHandleRevocations).toEqual(expect.arrayContaining([expect.objectContaining({ outcome: "unknown" })]));
});
it("keeps the in-process guard when provider stop is not confirmed", async () => {
  await setup();
  const machine = await host.start.mock.results[0]?.value;
  machine.stop = async () => { throw new Error("synthetic stop unconfirmed"); };
  const stopped = await Effect.runPromise(computerUse.stop(invocation));
  expect(stopped).toMatchObject({ stopped: false, stopVerified: false });
  const error = await reason(reconcileComputerUseReceipt(
    { projectId: "project" as never, invokingThreadId: threadId, threads: [] }, { targetThreadId: threadId, machineId },
  ).pipe(Effect.provideService(ProjectBoardService, { admins: () => Effect.succeed({ administrators: [threadId] }) } as never)));
  expect(error).toMatchObject({ detail: expect.stringContaining("in-process computer session") });
  expect(host.observe).not.toHaveBeenCalled();
  machine.stop = async () => undefined;
  await Effect.runPromise(computerUse.stop(invocation));
});
it.each(["stop", "interrupt"] as const)("%s aborts an in-flight verification lookup", async (mode) => {
  const { provider, stdin } = await setup();
  provider.siteConfigFor = () => ({ accountRef: "synthetic", startUrl: "https://portal.example.invalid/login", allowedOrigins: ["https://portal.example.invalid"],
    vaultPaths: { identifier: "/synthetic/email", password: "/synthetic/password" }, verification: { kind: "link", connection: "synthetic-links", inboxId: "synthetic-link-inbox", sender: "sign-in@example.invalid", subject: "Synthetic sign in", urlHost: "portal.example.invalid", urlPathPrefix: "/app" } });
  await typePrivate("identifier"); await Effect.runPromise(computerUse.secretSubmit(invocation)); await Effect.runPromise(computerUse.screenshot(invocation));
  const { handle } = await Effect.runPromise(computerUse.secretCreate(invocation, { kind: "verification-link", observedOrigin: "https://portal.example.invalid", emailVerificationSentConfirmed: true }));
  await Effect.runPromise(computerUse.screenshot(invocation));
  let entered!: () => void; let received: AbortSignal | undefined; const started = new Promise<void>((resolve) => { entered = resolve; });
  provider.consume = async (_handle, signal) => await new Promise<Uint8Array>((_resolve, reject) => { received = signal; entered(); signal?.addEventListener("abort", () => reject(signal.reason), { once: true }); });
  const before = stdin.mock.calls.length;
  const controller = new AbortController();
  const running = Effect.runPromiseExit(computerUse.secretOpenLink(invocation, { handle, observedOrigin: "https://portal.example.invalid", verificationPromptConfirmed: true }), { signal: controller.signal });
  await started; expect(received?.aborted).toBe(false);
  if (mode === "interrupt") { controller.abort(); await running; await vi.waitFor(() => expect(received?.aborted).toBe(true)); }
  const stopped = await Effect.runPromise(computerUse.stop(invocation));
  expect(stopped).toMatchObject({ stopped: true }); expect(Exit.isFailure(await running)).toBe(true); expect(received?.aborted).toBe(true); expect(stdin).toHaveBeenCalledTimes(before);
});
it.each(["stop", "interrupt"] as const)("%s aborts an in-flight code lookup before typing", async (mode) => {
  const { provider, stdin } = await setup();
  await typePrivate("password"); await Effect.runPromise(computerUse.secretSubmit(invocation)); await Effect.runPromise(computerUse.screenshot(invocation));
  const { handle } = await Effect.runPromise(computerUse.secretCreate(invocation, { kind: "code", observedOrigin: "https://portal.example.invalid" }));
  await Effect.runPromise(computerUse.click(invocation, { x: 100, y: 100, button: "left" })); await Effect.runPromise(computerUse.screenshot(invocation));
  let entered!: () => void; let received: AbortSignal | undefined; const started = new Promise<void>((resolve) => { entered = resolve; });
  provider.consume = async (_handle, signal) => await new Promise<Uint8Array>((_resolve, reject) => { received = signal; entered(); signal?.addEventListener("abort", () => reject(signal.reason), { once: true }); });
  const before = stdin.mock.calls.length; const controller = new AbortController();
  const running = Effect.runPromiseExit(computerUse.secretType(invocation, { handle, observedOrigin: "https://portal.example.invalid", focusedField: "verification-code", focusedFieldConfirmed: true, x: 100, y: 100, width: 350, height: 50 }), { signal: controller.signal });
  await started; expect(received?.aborted).toBe(false);
  if (mode === "interrupt") { controller.abort(); await running; await vi.waitFor(() => expect(received?.aborted).toBe(true)); }
  const stopped = await Effect.runPromise(computerUse.stop(invocation));
  expect(stopped).toMatchObject({ stopped: true }); expect(Exit.isFailure(await running)).toBe(true); expect(received?.aborted).toBe(true); expect(stdin).toHaveBeenCalledTimes(before);
});
it("returns a safe link miss reason through the registered MCP tool", async () => {
  const { root, provider, execute } = await setup();
  provider.siteConfigFor = () => ({ accountRef: "synthetic", startUrl: "https://portal.example.invalid/login", allowedOrigins: ["https://portal.example.invalid"],
    vaultPaths: { identifier: "/synthetic/email", password: "/synthetic/password" }, verification: { kind: "link", connection: "synthetic-links", inboxId: "synthetic-link-inbox", sender: "sign-in@example.invalid", subject: "Synthetic sign in", urlHost: "portal.example.invalid", urlPathPrefix: "/app" } });
  await typePrivate("identifier"); await Effect.runPromise(computerUse.secretSubmit(invocation)); await Effect.runPromise(computerUse.screenshot(invocation));
  const { handle } = await Effect.runPromise(computerUse.secretCreate(invocation, { kind: "verification-link", observedOrigin: "https://portal.example.invalid", emailVerificationSentConfirmed: true }));
  await Effect.runPromise(computerUse.screenshot(invocation));
  provider.consume = async () => { throw new ComputerUseSecretProviderFailure("mail_result_invalid", undefined, { code: "LINK_NO_MAIL_AFTER" }); };
  const client = McpSchema.McpServerClient.of({ clientId: 1, protocolVersion: "2025-06-18", initializePayload: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mail-test", version: "1" } }, getClient: Effect.die("unused") });
  const response = await Effect.runPromise(Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server.callTool({ name: "computer_secret_open_link", arguments: { handle, observedOrigin: "https://portal.example.invalid", verificationPromptConfirmed: true } }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation), Effect.provideService(McpSchema.McpServerClient, client));
  }).pipe(Effect.provide(McpHttpServer.__testing.computerUseLive.pipe(
    Layer.provideMerge(McpServer.McpServer.layer), Layer.provide(Layer.succeed(ProjectionSnapshotQuery, {} as never)),
    Layer.provideMerge(Layer.succeed(ServerConfig, { stateDir: root } as ServerConfig["Service"]))))));
  expect(response.isError).toBe(true); const detail = (response.structuredContent as { detail?: string }).detail;
  expect(detail).toContain("LINK_NO_MAIL_AFTER"); expect(response.content).toEqual([{ type: "text", text: detail }]);
  expect(execute.mock.calls.some(([command]) => command.includes("alt+Return"))).toBe(false);
});
it("does not open a verification link if interrupted while it is being typed", async () => {
  const { provider, stdin, execute } = await setup();
  provider.siteConfigFor = () => ({ accountRef: "synthetic", startUrl: "https://portal.example.invalid/login", allowedOrigins: ["https://portal.example.invalid"],
    vaultPaths: { identifier: "/synthetic/email", password: "/synthetic/password" }, verification: { kind: "link", connection: "synthetic-links", inboxId: "synthetic-link-inbox", sender: "sign-in@example.invalid", subject: "Synthetic sign in", urlHost: "portal.example.invalid", urlPathPrefix: "/app" } });
  await typePrivate("identifier"); await Effect.runPromise(computerUse.secretSubmit(invocation)); await Effect.runPromise(computerUse.screenshot(invocation));
  const { handle } = await Effect.runPromise(computerUse.secretCreate(invocation, { kind: "verification-link", observedOrigin: "https://portal.example.invalid", emailVerificationSentConfirmed: true }));
  await Effect.runPromise(computerUse.screenshot(invocation));
  let release!: () => void; let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; }); const finish = new Promise<void>((resolve) => { release = resolve; });
  stdin.mockImplementationOnce(async () => { entered(); await finish; });
  const revoke = vi.spyOn(provider, "revoke"); const controller = new AbortController();
  const running = Effect.runPromiseExit(computerUse.secretOpenLink(invocation, { handle, observedOrigin: "https://portal.example.invalid", verificationPromptConfirmed: true }), { signal: controller.signal });
  await started; controller.abort(); release(); await running; await vi.waitFor(() => expect(revoke).toHaveBeenCalled());
  expect(execute.mock.calls.some(([command]) => command.includes("alt+Return"))).toBe(false);
});
it.each([false, true])("after a link sign-in, keeps the typed box masked until a confirmed clear, then scroll and drag work (title changes: %s)", async (titleChanges) => {
  const { provider, execute } = await setup();
  provider.siteConfigFor = () => ({ accountRef: "synthetic", startUrl: "https://portal.example.invalid/login",
    allowedOrigins: ["https://portal.example.invalid"],
    vaultPaths: { identifier: "/synthetic/email", password: "/synthetic/password" },
    verification: { kind: "link", connection: "synthetic-links", inboxId: "synthetic-link-inbox", sender: "sign-in@example.invalid",
      subject: "Synthetic sign in", urlHost: "portal.example.invalid", urlPathPrefix: "/app" } });
  await typePrivate("identifier");
  await Effect.runPromise(computerUse.secretSubmit(invocation));
  await Effect.runPromise(computerUse.screenshot(invocation));
  const { handle } = await Effect.runPromise(computerUse.secretCreate(invocation, { kind: "verification-link",
    observedOrigin: "https://portal.example.invalid", emailVerificationSentConfirmed: true }));
  await Effect.runPromise(computerUse.screenshot(invocation));
  await Effect.runPromise(computerUse.secretOpenLink(invocation, { handle, observedOrigin: "https://portal.example.invalid", verificationPromptConfirmed: true }));
  await Effect.runPromise(computerUse.screenshot(invocation));
  if (titleChanges) execute.mockImplementation(async (command: string) => command.includes("xwd -root") ? makePng(1920, 1080)
    : command.includes("sha256sum") ? "b".repeat(64) : command.includes("getactivewindow") ? "chrome-profile|:0" : "geometry:1920 1080");
  expect((await reason(computerUse.scroll(invocation, { x: 960, y: 600, deltaY: 300 })))?.detail)
    .toBe("Confirm a known non-secret page and clear the field mask before scrolling; the field may move out of view.");
  // Step 1: a normal screenshot of the loaded app. Step 2: the clear, with nothing in between.
  await Effect.runPromise(computerUse.screenshot(invocation));
  // The typed email box stays masked even after the page changes; only a confirmed clear removes it.
  expect(execute.mock.calls.at(-1)?.[0]).toContain("rectangle 100,100 450,150");
  const clear = await Effect.runPromiseExit(computerUse.screenshot(invocation, { clearSecretRedactions: true, confirmedNonSecretPage: true }));
  expect(Exit.isSuccess(clear)).toBe(true);
  await Effect.runPromise(computerUse.screenshot(invocation));
  expect(execute.mock.calls.at(-1)?.[0]).not.toContain("rectangle 100,100 450,150");
  await Effect.runPromise(computerUse.scroll(invocation, { x: 960, y: 600, deltaY: 300 }));
  await Effect.runPromise(computerUse.drag(invocation, { startX: 400, startY: 400, endX: 600, endY: 400, steps: 4 }));
});
it("refuses Tab and Shift+Tab while a private field mask could scroll away, and allows them after a confirmed clear", async () => {
  const { execute } = await setup();
  await typePrivate("identifier");
  await Effect.runPromise(computerUse.secretSubmit(invocation));
  await Effect.runPromise(computerUse.screenshot(invocation));
  const before = execute.mock.calls.length;
  for (const keys of [["Tab"], ["Shift", "Tab"]]) {
    expect((await reason(computerUse.key(invocation, { keys })))?.detail)
      .toBe("Confirm a known non-secret page and clear the field mask before moving the viewport.");
  }
  expect(execute.mock.calls.slice(before).some(([command]) => command.includes("xdotool key"))).toBe(false);
  await Effect.runPromise(computerUse.screenshot(invocation));
  expect(execute.mock.calls.at(-1)?.[0]).toContain("rectangle 100,100 450,150");
  await Effect.runPromise(computerUse.screenshot(invocation, { clearSecretRedactions: true, confirmedNonSecretPage: true }));
  expect(await Effect.runPromise(computerUse.key(invocation, { key: "Tab" }))).toMatchObject({ accepted: true });
  expect(execute.mock.calls.some(([command]) => /xdotool key --clearmodifiers Tab/.test(command))).toBe(true);
});
it("does not clear a typed-field mask without confirmation when the window fingerprint changes", async () => {
  const { execute } = await setup();
  await typePrivate("identifier");
  await Effect.runPromise(computerUse.secretSubmit(invocation));
  await Effect.runPromise(computerUse.screenshot(invocation));
  execute.mockImplementation(async (command: string) => command.includes("xwd -root") ? makePng(1920, 1080)
    : command.includes("sha256sum") ? "b".repeat(64) : command.includes("getactivewindow") ? "chrome-profile|:0" : "geometry:1920 1080");
  expect((await reason(computerUse.screenshot(invocation, { clearSecretRedactions: true })))?.detail)
    .toBe("Private masks remain in place; operator confirmation required.");
  await Effect.runPromise(computerUse.screenshot(invocation));
  expect(execute.mock.calls.at(-1)?.[0]).toContain("rectangle 100,100 450,150");
  expect(Exit.isSuccess(await Effect.runPromiseExit(computerUse.screenshot(invocation, {
    clearSecretRedactions: true, confirmedNonSecretPage: true,
  })))).toBe(true);
});
it("names observedAppWindow as API-key only when a website identifier is typed with it, without typing", async () => {
  const { stdin } = await setup();
  await Effect.runPromise(computerUse.screenshot(invocation));
  const { handle } = await Effect.runPromise(computerUse.secretCreate(invocation, { kind: "identifier", observedOrigin: "https://portal.example.invalid" }));
  await Effect.runPromise(computerUse.click(invocation, { x: 100, y: 100, button: "left" }));
  await Effect.runPromise(computerUse.screenshot(invocation));
  const exit = await Effect.runPromiseExit(computerUse.secretType(invocation, { handle, observedOrigin: "https://portal.example.invalid", observedAppWindow: "synthetic",
    focusedField: "account-email", focusedFieldConfirmed: true, x: 100, y: 100, width: 350, height: 50 }));
  const detail = Exit.isFailure(exit) ? (computerUseCauseFailure(exit.cause) as { detail?: string } | undefined)?.detail : undefined;
  expect(detail).toBe("observedAppWindow is accepted only for an API-key handle; for a website field pass observedOrigin only.");
  expect(computerUseSafeGuardDetail(detail)).toBe(detail);
  expect(stdin).not.toHaveBeenCalled();
});
