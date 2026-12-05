// @effect-diagnostics globalFetch:off globalDate:off - synthetic fetch exercises only the native device protocol.
import { describe, expect, it } from "@effect/vitest";
import { createHash } from "node:crypto";
import { createActAsOneClick, decodeConnectResponse, decodeDeviceStart } from "./ActAsOneClick.ts";
const connection = { version: 1, kind: "management", apiUrl: "https://actas.dev", ownerId: "workspace-qa", managementId: "management-qa", token: "synthetic-private-token" };
const management = { id: connection.managementId, ownerId: connection.ownerId, revokedAt: null, expiresAt: Date.now() + 600000, scopes: ["secrets:reveal", "session:use"] };
const device = { deviceCode: "d".repeat(43), userCode: "ABCD1234", verificationUri: "https://actas.dev/app/connect/turnless", verificationUriComplete: "https://actas.dev/app/connect/turnless?user_code=ABCD1234", expiresIn: 300, interval: 5 };
describe("ActAs device authorization host", () => {
  it("validates fixed approval origin/path, displayed code, expiry and duplicate fields", () => {
    expect(decodeDeviceStart({ data: device }).userCode).toBe(device.userCode);
    for (const changes of [{ verificationUri: "https://evil.test" }, { expiresIn: 600 }, { deviceCode: "short" },
      { verificationUriComplete: device.verificationUriComplete + "&deviceCode=secret" },
      { verificationUriComplete: device.verificationUriComplete + "&user_code=ABCD1234" },
      { verificationUriComplete: device.verificationUriComplete + "#secret" }])
      expect(() => decodeDeviceStart({ data: { ...device, ...changes } })).toThrow();
  });
  it("accepts only the bound management response with required access", () => {
    expect(decodeConnectResponse({ data: { connection, management } })).toEqual({ ...connection, expiresAt: management.expiresAt });
    for (const changes of [{ apiUrl: "https://evil.test" }, { kind: "identity" }, { ownerId: "../x" }, { token: "short" }])
      expect(() => decodeConnectResponse({ data: { connection: { ...connection, ...changes }, management } })).toThrow();
    for (const changes of [{ id: "another" }, { ownerId: "another" }, { revokedAt: Date.now() }, { expiresAt: Date.now() - 1 }, { scopes: ["session:use"] }])
      expect(() => decodeConnectResponse({ data: { connection, management: { ...management, ...changes } } })).toThrow();
  });
  it("polls PKCE privately, recovers the identical request once and imports only once", async () => {
    let clock = 0, marker = false, imported = 0, opened = 0, challenge = "";
    const bodies: string[] = [], waits: number[] = [];
    const host = createActAsOneClick({ now: () => clock, delay: async ms => { waits.push(ms); clock += ms; },
      openExternal: async url => { opened++; expect(url).toBe(device.verificationUriComplete); },
      sourceManagementId: async () => "source-exact", expectedOwnerId: async () => connection.ownerId, unresolvedExchange: async () => marker,
      beginExchange: async () => { marker = true; }, finishExchange: async () => { marker = false; },
      importConnection: async value => { imported++; expect(value).toEqual({ ...connection, expiresAt: management.expiresAt }); },
      fetch: (async (url, init) => {
        expect(init?.redirect).toBe("error");
        const body = JSON.parse(String(init?.body));
        if (String(url).endsWith("/device")) {
          expect(body.sourceManagementId).toBe("source-exact"); expect(body.expectedOwnerId).toBe(connection.ownerId); expect(body.codeChallengeMethod).toBe("S256"); challenge = body.codeChallenge;
          return Response.json({ data: device });
        }
        expect(url).toBe("https://actas.dev/api/turnless-connect/device/token");
        expect(createHash("sha256").update(body.codeVerifier).digest("base64url")).toBe(challenge);
        expect(body.deviceCode).toBe(device.deviceCode); bodies.push(String(init?.body));
        if (bodies.length === 1) return Response.json({ error: "authorization_pending", interval: 5 }, { status: 400 });
        if (bodies.length === 2) throw new Error("Synthetic response lost after issuance");
        return Response.json({ data: { connection, management } }, { status: 200 });
      }) as typeof fetch });
    try {
      await host.start(); await expect.poll(() => host.status().state).toBe("connected");
      expect(bodies.length).toBe(3); expect(new Set(bodies).size).toBe(1); expect(waits).toEqual([5000, 5000, 10000]);
      expect(imported).toBe(1); expect(opened).toBe(1); expect(marker).toBe(false);
      for (const secret of [connection.token, device.deviceCode, challenge]) expect(JSON.stringify(host.status())).not.toContain(secret);
    } finally { host.close(); }
  });
  it("blocks reissuance after failed recovery and on restart", async () => {
    let marker = false, starts = 0, polls = 0, clock = 0;
    const options = { now: () => clock, delay: async (ms: number) => { clock += ms; },
      openExternal: async () => {}, sourceManagementId: async () => undefined,
      unresolvedExchange: async () => marker, beginExchange: async () => { marker = true; },
      importConnection: async () => { throw new Error("Must not import"); },
      fetch: (async url => { if (String(url).endsWith("/device")) { starts++; return Response.json({ data: device }); } polls++; throw new Error("Lost response"); }) as typeof fetch };
    const host = createActAsOneClick(options);
    try {
      await host.start(); await expect.poll(() => host.status().state).toBe("uncertain");
      await host.start(); expect(starts).toBe(1); expect(polls).toBe(2); expect(marker).toBe(true);
      const restart = createActAsOneClick(options);
      try { expect((await restart.start()).state).toBe("uncertain"); expect(starts).toBe(1); } finally { restart.close(); }
    } finally { host.close(); }
  });
  it("rejects another workspace before import even when its connection metadata is valid", async () => {
    let imports = 0, marker = false, clock = 0;
    const host = createActAsOneClick({ now: () => clock, delay: async ms => { clock += ms; },
      expectedOwnerId: async () => "original-workspace", sourceManagementId: async () => undefined,
      openExternal: async () => {}, beginExchange: async () => { marker = true; },
      importConnection: async () => { imports++; },
      fetch: (async url => String(url).endsWith("/device") ? Response.json({ data: device })
        : Response.json({ data: { connection, management } }, { status: 201 })) as typeof fetch });
    try {
      await host.start(); await expect.poll(() => host.status().state).toBe("uncertain");
      expect(imports).toBe(0); expect(marker).toBe(true);
    } finally { host.close(); }
  });
  it("cancels before polling without exchanging or exposing private material", async () => {
    let release!: () => void, polls = 0;
    const host = createActAsOneClick({ delay: async (_ms, signal) => { await new Promise<void>(resolve => { release = resolve; signal.addEventListener("abort", () => resolve(), { once: true }); }); },
      openExternal: async () => {}, sourceManagementId: async () => undefined, importConnection: async () => {},
      fetch: (async url => { if (String(url).endsWith("/device")) return Response.json({ data: device }); polls++; throw new Error(); }) as typeof fetch });
    try {
      const status = await host.start(); expect(status.userCode).toBe(device.userCode); expect(status.verificationUri).toBe(device.verificationUri);
      host.cancel(); release?.(); await expect.poll(() => host.status().state).toBe("cancelled"); expect(polls).toBe(0);
    } finally { host.close(); }
  });
});
