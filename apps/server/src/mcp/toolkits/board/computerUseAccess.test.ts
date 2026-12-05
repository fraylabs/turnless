// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Actual handlers use synthetic machines and private temporary receipts only.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import {
  computerUse,
  registerComputerUseSecretProvider,
  type ComputerUseSecretProvider,
} from "./computerUse.ts";
import { computerUseSafeGuardDetail } from "./computerUseErrors.ts";
import type { EphemeralComputerMachine } from "../../../coordination/RemoteRun.ts";
import type { McpInvocationScope } from "../../McpInvocationContext.ts";

const host = vi.hoisted(() => ({ start: vi.fn(), macOnlyHosts: vi.fn() }));
vi.mock("../../../coordination/BoatMacSiteBlock.ts", async (original) => ({
  ...(await original<typeof import("../../../coordination/BoatMacSiteBlock.ts")>()),
  liveMacOnlySiteHosts: host.macOnlyHosts,
}));
vi.mock("../../../coordination/BoatAvailability.ts", () => ({
  boatAvailability: async () => ({ available: true }),
}));
vi.mock("../../../coordination/RemoteRun.ts", () => ({
  startEphemeralComputerMachine: (...args: unknown[]) => host.start(...args),
  stopEphemeralComputerMachineById: vi.fn(() => {
    throw Error("Unexpected real-machine stop path");
  }),
  observeEphemeralComputerMachineById: vi.fn(() => {
    throw Error("Unexpected provider observation");
  }),
}));
// Image codec is irrelevant to these admission tests; the real screenshot handler still writes its private fixture receipt.
vi.mock("./computerUseScreenshotRetention.ts", async (original) => ({
  ...(await original<typeof import("./computerUseScreenshotRetention.ts")>()),
  decodeComputerScreenshot: () => ({
    bytes: Buffer.from("synthetic-image"),
    base64: "c3ludGhldGljLWltYWdl",
    width: 1920,
    height: 1080,
  }),
}));

const fixtures: Array<{ root: string; invocation: McpInvocationScope }> = [];
const temporaryRoots: string[] = [];
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "access-computer-handler-"));
  const invocation: McpInvocationScope = {
    environmentId: EnvironmentId.make("synthetic-environment"),
    threadId: ThreadId.make(`synthetic-seat-${fixtures.length}`),
    providerInstanceId: ProviderInstanceId.make("fixture"),
    providerSessionId: "fixture-session",
    capabilities: new Set<"preview">(),
    issuedAt: 0,
  };
  fixtures.push({ root, invocation });
  temporaryRoots.push(root);
  process.env.TURNLESS_EXPERIMENT_ROOT = root;
  let profileAllowed = true;
  const type = vi.fn(async (_bytes: Uint8Array, _display: string) => undefined);
  const machine: EphemeralComputerMachine = {
    id: "synthetic-machine",
    execute: vi.fn(async (command) => {
      if (command.includes("chrome-profile|"))
        return profileAllowed ? "chrome-profile|:99" : "profile-denied";
      if (command.includes("xdotool getwindowname")) return "a".repeat(64);
      if (command.includes("xwd -root")) return "c3ludGhldGljLWltYWdl";
      return "geometry:1920 1080";
    }),
    verifyPrivateInputTransport: vi.fn(async () => undefined),
    typeTextFromStdin: type,
    uploadFile: vi.fn(async () => {
      throw Error("No upload permitted in this fixture");
    }),
    stop: vi.fn(async () => undefined),
  };
  host.start.mockResolvedValue(machine);
  const consume = vi.fn(async () => new TextEncoder().encode("synthetic-fixture-only"));
  const revoke = vi.fn(async () => true);
  const create = vi.fn(async () => ({
    providerHandle: "synthetic-provider-handle",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  }));
  const provider: ComputerUseSecretProvider = {
    create,
    consume,
    revoke,
    reconcileJobCopies: async () => true,
    accountRefFor: () => "synthetic-account",
    configurationErrorFor: () => undefined,
    siteConfigFor: (siteId) =>
      siteId === "fixture"
        ? {
            accountRef: "synthetic-account",
            startUrl: "https://portal.example.invalid/login",
            allowedOrigins: ["https://portal.example.invalid"],
            vaultPaths: { login: "/acme/synthetic/login" },
            verification: {
              kind: "link",
              connection: "synthetic",
              inboxId: "synthetic",
              sender: "fixture@example.invalid",
              urlHost: "portal.example.invalid",
              urlPathPrefix: "/verify",
            },
          }
        : undefined,
    siteConfigurationErrorFor: (id) =>
      id === "fixture" ? undefined : "No fixture site configured",
    replacePurposeConfig: () => undefined,
    apiKeyConfigFor: () => undefined,
    apiKeyConfigurationErrorFor: (id) => id === "fixture-key" ? undefined : "No fixture API key configured",
  };
  registerComputerUseSecretProvider(provider);
  return {
    root,
    invocation,
    machine,
    create,
    consume,
    revoke,
    type,
    setProfile: (allowed: boolean) => {
      profileAllowed = allowed;
    },
  };
}
afterEach(async () => {
  for (const f of fixtures.splice(0)) {
    process.env.TURNLESS_EXPERIMENT_ROOT = f.root;
    await Effect.runPromiseExit(computerUse.stop(f.invocation));
  }
  // Each fixture normally has one seat; multi-seat cases share this one synthetic root.
  for (const root of new Set(temporaryRoots.splice(0)))
    fs.rmSync(root, { recursive: true, force: true });
  registerComputerUseSecretProvider(undefined);
  delete process.env.TURNLESS_EXPERIMENT_ROOT;
  host.start.mockReset();
  host.macOnlyHosts.mockReset();
});

it.each([
  { label: "public browsing", input: { purpose: "public" as const }, blocked: false },
  { label: "public with an API key", input: { purpose: "public" as const, apiKeyId: "fixture-key" }, blocked: true },
  { label: "site sign-in", input: { purpose: "site-sign-in" as const, siteId: "fixture" }, blocked: true },
])("applies the Mac-only host block at startup and navigation for $label", async ({ input, blocked }) => {
  const f = fixture();
  host.macOnlyHosts.mockReturnValue({ network: [{ host: "x.com", site: "actas-x" }], browserOnly: [] });
  await Effect.runPromise(computerUse.start(f.invocation, input));
  const commands = vi.mocked(f.machine.execute);
  const installedBlock = commands.mock.calls.some(([command]) => command.includes("127.77.0.1 x.com # actas-x Mac-only"));
  commands.mockClear();
  const open = computerUse.openUrl(f.invocation, { url: "https://x.com/actasdev" });
  if (blocked) {
    const denial = await Effect.runPromise(open.pipe(Effect.flip));
    expect(computerUseSafeGuardDetail(denial.detail)).toBe(
      "x.com belongs to the Mac-only site actas-x. Boat machines can't reach Mac-only sites; sign-ins happen on the Mac.",
    );
    expect(commands).not.toHaveBeenCalled();
  } else {
    expect(await Effect.runPromise(open)).toEqual({ accepted: true });
    expect(commands).toHaveBeenCalledWith(expect.stringContaining("https://x.com/actasdev"), 45);
  }
  expect(installedBlock).toBe(blocked);
});

it("reports the real missing code-submit prerequisite without a provider request", async () => {
  const f = fixture();
  await Effect.runPromise(computerUse.start(f.invocation, { purpose: "apple-asc" }));
  const denial = await Effect.runPromise(
    computerUse
      .secretCreate(f.invocation, { kind: "code", observedOrigin: "https://apple.com" })
      .pipe(Effect.flip),
  );
  expect(f.create).not.toHaveBeenCalled();
  expect(denial.detail).toContain("Sign-in code has no recorded submit attempt");
});

it("a local code-submit refusal does not revoke this session's otherwise granted handle creation", async () => {
  const f = fixture();
  await Effect.runPromise(computerUse.start(f.invocation, { purpose: "apple-asc" }));
  await Effect.runPromise(
    computerUse
      .secretCreate(f.invocation, { kind: "code", observedOrigin: "https://apple.com" })
      .pipe(Effect.flip),
  );
  expect(f.create).not.toHaveBeenCalled();
  const granted = await Effect.runPromiseExit(
    computerUse.secretCreate(f.invocation, {
      kind: "identifier",
      observedOrigin: "https://apple.com",
    }),
  );
  expect(Exit.isSuccess(granted)).toBe(true);
  expect(f.create).toHaveBeenCalledTimes(1);
});

it("a known profile refusal does not consume or revoke a private-input handle before any provider read", async () => {
  const f = fixture();
  await Effect.runPromise(computerUse.start(f.invocation, { purpose: "apple-asc" }));
  await Effect.runPromise(computerUse.screenshot(f.invocation));
  const lease = await Effect.runPromise(
    computerUse.secretCreate(f.invocation, {
      kind: "identifier",
      observedOrigin: "https://apple.com",
    }),
  );
  const input = {
    handle: lease.handle,
    observedOrigin: "https://apple.com",
    focusedField: "account-email" as const,
    focusedFieldConfirmed: true,
    x: 100,
    y: 100,
    width: 200,
    height: 40,
  };
  f.setProfile(false);
  await Effect.runPromise(computerUse.secretType(f.invocation, input).pipe(Effect.flip));
  expect(f.consume).not.toHaveBeenCalled();
  expect(f.type).not.toHaveBeenCalled();
  expect(f.revoke).not.toHaveBeenCalled();
  f.setProfile(true);
  const granted = await Effect.runPromiseExit(computerUse.secretType(f.invocation, input));
  expect(Exit.isSuccess(granted)).toBe(true);
  expect(f.consume).toHaveBeenCalledTimes(1);
  expect(f.type).toHaveBeenCalledTimes(1);
});

it("a known profile refusal preserves an owned verification-link handle before provider consumption", async () => {
  const f = fixture();
  const origin = "https://portal.example.invalid";
  await Effect.runPromise(
    computerUse.start(f.invocation, { purpose: "site-sign-in", siteId: "fixture" }),
  );
  await Effect.runPromise(computerUse.screenshot(f.invocation));
  const identifier = await Effect.runPromise(
    computerUse.secretCreate(f.invocation, { kind: "identifier", observedOrigin: origin }),
  );
  await Effect.runPromise(
    computerUse.secretType(f.invocation, {
      handle: identifier.handle,
      observedOrigin: origin,
      focusedField: "account-email",
      focusedFieldConfirmed: true,
      x: 100,
      y: 100,
      width: 200,
      height: 40,
    }),
  );
  await Effect.runPromise(computerUse.secretSubmit(f.invocation));
  await Effect.runPromise(computerUse.screenshot(f.invocation));
  const link = await Effect.runPromise(
    computerUse.secretCreate(f.invocation, {
      kind: "verification-link",
      observedOrigin: origin,
      emailVerificationSentConfirmed: true,
    }),
  );
  f.consume.mockClear();
  f.type.mockClear();
  f.revoke.mockClear();
  f.setProfile(false);
  const input = { handle: link.handle, observedOrigin: origin, verificationPromptConfirmed: true };
  await Effect.runPromise(computerUse.secretOpenLink(f.invocation, input).pipe(Effect.flip));
  expect(f.consume).not.toHaveBeenCalled();
  expect(f.type).not.toHaveBeenCalled();
  expect(f.revoke).not.toHaveBeenCalled();
  f.setProfile(true);
  const granted = await Effect.runPromiseExit(computerUse.secretOpenLink(f.invocation, input));
  expect(Exit.isSuccess(granted)).toBe(true);
  expect(f.consume).toHaveBeenCalledTimes(1);
});

for (const fault of ["consume", "type"] as const) {
  it(`an uncertain ${fault} attempt remains one-use and cannot be retried`, async () => {
    const f = fixture();
    await Effect.runPromise(computerUse.start(f.invocation, { purpose: "apple-asc" }));
    await Effect.runPromise(computerUse.screenshot(f.invocation));
    const lease = await Effect.runPromise(
      computerUse.secretCreate(f.invocation, {
        kind: "identifier",
        observedOrigin: "https://apple.com",
      }),
    );
    if (fault === "consume")
      f.consume.mockRejectedValueOnce(new Error("synthetic provider uncertainty"));
    else f.type.mockRejectedValueOnce(new Error("synthetic input uncertainty"));
    const input = {
      handle: lease.handle,
      observedOrigin: "https://apple.com",
      focusedField: "account-email" as const,
      focusedFieldConfirmed: true,
      x: 100,
      y: 100,
      width: 200,
      height: 40,
    };
    const first = await Effect.runPromiseExit(computerUse.secretType(f.invocation, input));
    expect(Exit.isFailure(first)).toBe(true);
    const retry = await Effect.runPromiseExit(computerUse.secretType(f.invocation, input));
    expect(Exit.isFailure(retry)).toBe(true);
    expect(f.consume).toHaveBeenCalledTimes(1);
    expect(f.type).toHaveBeenCalledTimes(fault === "consume" ? 0 : 1);
    expect(f.revoke).toHaveBeenCalledTimes(1);
  });
}

it("a foreign native seat cannot consume the owner's handle and the owner can still use it", async () => {
  const f = fixture();
  await Effect.runPromise(computerUse.start(f.invocation, { purpose: "apple-asc" }));
  await Effect.runPromise(computerUse.screenshot(f.invocation));
  const lease = await Effect.runPromise(
    computerUse.secretCreate(f.invocation, {
      kind: "identifier",
      observedOrigin: "https://apple.com",
    }),
  );
  const foreign = { ...f.invocation, threadId: ThreadId.make("synthetic-foreign-seat") };
  fixtures.push({ root: f.root, invocation: foreign });
  await Effect.runPromise(computerUse.start(foreign, { purpose: "apple-asc" }));
  await Effect.runPromise(computerUse.screenshot(foreign));
  const input = {
    handle: lease.handle,
    observedOrigin: "https://apple.com",
    focusedField: "account-email" as const,
    focusedFieldConfirmed: true,
    x: 100,
    y: 100,
    width: 200,
    height: 40,
  };
  const denied = await Effect.runPromiseExit(computerUse.secretType(foreign, input));
  expect(Exit.isFailure(denied)).toBe(true);
  expect(f.consume).not.toHaveBeenCalled();
  expect(f.type).not.toHaveBeenCalled();
  expect(f.revoke).not.toHaveBeenCalled();
  const granted = await Effect.runPromiseExit(computerUse.secretType(f.invocation, input));
  expect(Exit.isSuccess(granted)).toBe(true);
  expect(f.consume).toHaveBeenCalledTimes(1);
});
