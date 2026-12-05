// @effect-diagnostics nodeBuiltinImport:off - A real loopback TLS server and disposable certificate/filesystem fixtures verify native wire headers and cleanup.
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createServer, request as httpsRequest, type Server } from "node:https";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requestActAsNativeCredential, requestActAsNativeEnrollment, requestActAsNativeExtension, requestActAsNativeSeat } from "./ActAsNativeEnrollmentTransport.ts";

// A disposable self-signed loopback server; no production credentials or requests.
let server: Server;
let directory: string;
let origin: string;
const received: Array<{ method: string | undefined; url: string | undefined; headers: Record<string, unknown>; body: string }> = [];
const loopbackRequest: typeof httpsRequest = ((url: URL, options: object, callback: Function) =>
  httpsRequest(url, { ...options, rejectUnauthorized: false }, callback as any)) as typeof httpsRequest;

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "actas-native-transport-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=localhost", "-keyout", join(directory, "key.pem"), "-out", join(directory, "cert.pem")], { stdio: "ignore" });
  server = createServer({ key: readFileSync(join(directory, "key.pem")), cert: readFileSync(join(directory, "cert.pem")) }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString();
      received.push({ method: req.method, url: req.url, headers: req.headers, body });
      const value = body ? JSON.parse(body) : {};
      if (value.fixture === "redirect") { res.writeHead(302, { Location: origin + "/forbidden" }); res.end(); }
      else if (value.fixture === "large") res.end("x".repeat(1024 * 1024 + 1));
      else { res.writeHead(value.fixture === "denied" ? 403 : 200); res.end(JSON.stringify({ data: { accepted: true } })); }
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing loopback address.");
  origin = `https://127.0.0.1:${address.port}`;
});
afterAll(async () => {
  server?.closeAllConnections();
  if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  if (directory) rmSync(directory, { recursive: true, force: true });
});

describe("native enrollment HTTPS transport", () => {
  for (const route of ["/agent-access/roster", "/agent-access/bindings/binding-fixture-1234", "/agent-access/policy"]) {
    it(`sends ${route} without browser headers on the actual wire`, async () => {
      const body = { schemaVersion: 1, fixture: "synthetic" };
      const response = await requestActAsNativeEnrollment({ apiUrl: origin, route, token: "synthetic-test-token", body }, loopbackRequest);
      expect(await response.json()).toEqual({ data: { accepted: true } });
      const actual = received.at(-1)!;
      expect(actual.method).toBe("PUT");
      expect(actual.url).toBe("/api/v1" + route);
      expect(JSON.parse(actual.body)).toEqual(body);
      expect(actual.headers.authorization).toBe("Bearer synthetic-test-token");
      expect(actual.headers["content-type"]).toBe("application/json");
      expect(Object.keys(actual.headers).some(key => key === "origin" || key.startsWith("sec-fetch-"))).toBe(false);
    });
  }
  it("posts Alex's add-secret to /vault/new without browser headers", async () => {
    const body = { ownerId: "owner-fixture", value: "synthetic-value" };
    await requestActAsNativeEnrollment({ apiUrl: origin, route: "/vault/new", token: "synthetic-test-token", body }, loopbackRequest);
    const actual = received.at(-1)!;
    expect(actual.method).toBe("POST");
    expect(actual.url).toBe("/api/v1/vault/new");
    expect(Object.keys(actual.headers).some(key => key === "origin" || key.startsWith("sec-fetch-"))).toBe(false);
    await expect(requestActAsNativeEnrollment({ apiUrl: origin, route: "/vault/set", token: "synthetic", body }, loopbackRequest)).rejects.toThrow();
  });
  it("rejects redirects without following them", async () => {
    const count = received.length;
    await expect(requestActAsNativeEnrollment({ apiUrl: origin, route: "/agent-access/roster", token: "synthetic", body: { fixture: "redirect" } }, loopbackRequest)).rejects.toThrow();
    expect(received.length).toBe(count + 1);
  });
  it("bounds response bytes", async () => {
    await expect(requestActAsNativeEnrollment({ apiUrl: origin, route: "/agent-access/policy", token: "synthetic", body: { fixture: "large" } }, loopbackRequest)).rejects.toThrow();
  });
  it("preserves refusal status for existing response sanitization", async () => {
    const response = await requestActAsNativeEnrollment({ apiUrl: origin, route: "/agent-access/roster", token: "synthetic", body: { fixture: "denied" } }, loopbackRequest);
    expect(response.status).toBe(403);
    expect(response.ok).toBe(false);
  });
  it("refuses non-HTTPS, credentials, origin paths and unvalidated routes before transport", async () => {
    for (const [apiUrl, route] of [["http://127.0.0.1", "/agent-access/roster"], ["https://user@localhost", "/agent-access/roster"], [origin + "/other", "/agent-access/roster"], [origin, "//other.example/roster"], [origin, "/agent-access/jobs"], [origin, "/agent-access/roster?redirect=1"]]) {
      await expect(requestActAsNativeEnrollment({ apiUrl: apiUrl!, route: route!, token: "synthetic", body: {} }, loopbackRequest)).rejects.toThrow();
    }
  });
});

describe("native seat-bearer transport", () => {
  it("sends only the seat credential and documented JSON headers for a job request", async () => {
    const body = { schemaVersion: 1, clientId: "source-client", jobId: "job-1" };
    const response = await requestActAsNativeSeat({ apiUrl: origin, route: "/agent-access/jobs", method: "POST",
      token: "synthetic-seat-bearer", body }, loopbackRequest);
    expect(response.status).toBe(200);
    const actual = received.at(-1)!;
    expect(actual.method).toBe("POST");
    expect(actual.url).toBe("/api/v1/agent-access/jobs");
    expect(JSON.parse(actual.body)).toEqual(body);
    expect(actual.headers.authorization).toBe("Bearer synthetic-seat-bearer");
    expect(actual.headers["content-type"]).toBe("application/json");
    expect(Object.keys(actual.headers).some(key => key === "origin" || key.startsWith("sec-fetch-") )).toBe(false);
  });
  it("allows only the documented uncertainty-reconciliation request shape", async () => {
    const body = { schemaVersion: 1, clientId: "source-client", jobId: "job-1" };
    const response = await requestActAsNativeSeat({ apiUrl: origin, route: "/agent-access/jobs/reconcile", method: "POST",
      token: "synthetic-seat-bearer", body }, loopbackRequest);
    expect(response.status).toBe(200);
    expect(received.at(-1)).toMatchObject({ method: "POST", url: "/api/v1/agent-access/jobs/reconcile", body: JSON.stringify(body) });
    await expect(requestActAsNativeSeat({ apiUrl: origin, route: "/agent-access/jobs/reconcile", method: "GET",
      token: "synthetic-seat-bearer" }, loopbackRequest)).rejects.toThrow();
  });
  it("sends the seat's saved-session get and put", async () => {
    for (const route of ["/vault/session/get", "/vault/session/put"]) {
      const response = await requestActAsNativeSeat({ apiUrl: origin, route, method: "POST",
        token: "synthetic-seat-bearer", body: { path: "/fixture/site/session" } }, loopbackRequest);
      expect(response.status).toBe(200);
      expect(received.at(-1)).toMatchObject({ method: "POST", url: "/api/v1" + route });
    }
    await expect(requestActAsNativeSeat({ apiUrl: origin, route: "/vault/session/delete", method: "POST",
      token: "synthetic-seat-bearer", body: {} }, loopbackRequest)).rejects.toThrow();
  });
  it("sends the seat's use check as a POST only (#99)", async () => {
    const response = await requestActAsNativeSeat({ apiUrl: origin, route: "/vault/use/check", method: "POST",
      token: "synthetic-seat-bearer", body: { ownerId: "owner-1", path: "/fixture/site/login", action: "reveal" } }, loopbackRequest);
    expect(response.status).toBe(200);
    expect(received.at(-1)).toMatchObject({ method: "POST", url: "/api/v1/vault/use/check" });
    const count = received.length;
    await expect(requestActAsNativeSeat({ apiUrl: origin, route: "/vault/use/check", method: "GET",
      token: "synthetic-seat-bearer" }, loopbackRequest)).rejects.toThrow();
    await expect(requestActAsNativeSeat({ apiUrl: origin, route: "/vault/use/check/all", method: "POST",
      token: "synthetic-seat-bearer", body: {} }, loopbackRequest)).rejects.toThrow();
    expect(received.length).toBe(count);
  });
  it("sends the seat's new-key wait as a POST only", async () => {
    const response = await requestActAsNativeSeat({ apiUrl: origin, route: "/vault/new/wait", method: "POST",
      token: "synthetic-seat-bearer", body: { ownerId: "owner-1", timeoutMs: 55_000 } }, loopbackRequest);
    expect(response.status).toBe(200);
    expect(received.at(-1)).toMatchObject({ method: "POST", url: "/api/v1/vault/new/wait" });
    await expect(requestActAsNativeSeat({ apiUrl: origin, route: "/vault/new/wait", method: "GET",
      token: "synthetic-seat-bearer" }, loopbackRequest)).rejects.toThrow();
  });
  it("allows only exact self/job routes and refuses redirects", async () => {
    const count = received.length;
    await expect(requestActAsNativeSeat({ apiUrl: origin, route: "/agent-access/self", method: "GET",
      token: "synthetic-seat-bearer" }, loopbackRequest)).resolves.toHaveProperty("status", 200);
    await expect(requestActAsNativeSeat({ apiUrl: origin, route: "/agent-access/jobs/credential-1", method: "DELETE",
      token: "synthetic-seat-bearer" }, loopbackRequest)).resolves.toHaveProperty("status", 200);
    expect(received.length).toBe(count + 2);
    expect(received.slice(-2).map(item => [item.method, item.url])).toEqual([
      ["GET", "/api/v1/agent-access/self"], ["DELETE", "/api/v1/agent-access/jobs/credential-1"],
    ]);
    for (const bad of [
      { route: "/clients", method: "GET" as const },
      { route: "/agent-access/jobs?x=1", method: "POST" as const, body: {} },
      { route: "/agent-access/jobs/job-1", method: "POST" as const, body: {} },
    ]) await expect(requestActAsNativeSeat({ apiUrl: origin, token: "synthetic", ...bad } as any, loopbackRequest)).rejects.toThrow();
  });
});

describe("native management credential transport", () => {
  it("issues and revokes seat bearers only on the two credential routes, without browser headers", async () => {
    const body = { schemaVersion: 1, idempotencyKey: "k".repeat(32) };
    await expect(requestActAsNativeCredential({ apiUrl: origin, route: "/agent-access/bindings/f0000002-0000-4000-9000-000000000002/credential",
      method: "POST", token: "synthetic-management", body }, loopbackRequest)).resolves.toHaveProperty("status", 200);
    expect(received.at(-1)).toMatchObject({ method: "POST",
      url: "/api/v1/agent-access/bindings/f0000002-0000-4000-9000-000000000002/credential", body: JSON.stringify(body) });
    expect(Object.keys(received.at(-1)!.headers).some(key => key === "origin" || key.startsWith("sec-fetch-"))).toBe(false);
    await expect(requestActAsNativeCredential({ apiUrl: origin, route: "/agent-access/credentials/credential-1",
      method: "DELETE", token: "synthetic-management" }, loopbackRequest)).resolves.toHaveProperty("status", 200);
    expect(received.at(-1)).toMatchObject({ method: "DELETE", url: "/api/v1/agent-access/credentials/credential-1" });
    for (const bad of [
      { route: "/agent-access/bindings/f0000002-0000-4000-9000-000000000002/credential", method: "DELETE" as const },
      { route: "/agent-access/credentials/credential-1", method: "POST" as const, body: {} },
      { route: "/agent-access/bindings/short/credential", method: "POST" as const, body: {} },
      { route: "/clients", method: "POST" as const, body: {} },
    ]) await expect(requestActAsNativeCredential({ apiUrl: origin, token: "synthetic", ...bad } as any, loopbackRequest)).rejects.toThrow();
  });
});

describe("native management revocation routes", () => {
  it("38-D revokes one binding with a bare DELETE and refuses every other binding shape", async () => {
    await expect(requestActAsNativeCredential({ apiUrl: origin, route: "/agent-access/bindings/binding_test_123456",
      method: "DELETE", token: "synthetic-management" }, loopbackRequest)).resolves.toHaveProperty("status", 200);
    const sent = received.at(-1)!;
    expect(sent).toMatchObject({ method: "DELETE", url: "/api/v1/agent-access/bindings/binding_test_123456", body: "" });
    expect(Object.keys(sent.headers).some(key => key === "origin" || key.startsWith("sec-fetch-"))).toBe(false);
    const count = received.length;
    for (const bad of [
      { route: "/agent-access/bindings/binding_test_123456", method: "DELETE" as const, body: {} },
      { route: "/agent-access/bindings/binding_test_123456", method: "GET" as const },
      { route: "/agent-access/bindings/binding_test_123456", method: "POST" as const, body: {} },
      { route: "/agent-access/bindings/", method: "DELETE" as const },
      { route: "/agent-access/bindings/a/b", method: "DELETE" as const },
      { route: "/agent-access/bindings/a.b", method: "DELETE" as const },
      { route: "/agent-access/bindings/binding_test_123456?x=1", method: "DELETE" as const },
      { route: "/agent-access/bindings/" + "x".repeat(161), method: "DELETE" as const },
      { route: "/agent-access/policy", method: "DELETE" as const },
    ]) await expect(requestActAsNativeCredential({ apiUrl: origin, token: "synthetic", ...bad } as any, loopbackRequest)).rejects.toThrow();
    expect(received.length).toBe(count);
  });
});

describe("native extension transport", () => {
  it("reads the manifest with a bare GET and posts screens and actions, without browser headers", async () => {
    await expect(requestActAsNativeExtension({ apiUrl: origin, route: "/turnless/extension", method: "GET",
      token: "synthetic-management" }, loopbackRequest)).resolves.toHaveProperty("status", 200);
    const manifest = received.at(-1)!;
    expect(manifest).toMatchObject({ method: "GET", url: "/api/v1/turnless/extension", body: "" });
    expect(manifest.headers.authorization).toBe("Bearer synthetic-management");
    expect(manifest.headers["content-type"]).toBeUndefined();
    for (const [route, body] of [["/turnless/screen", { screen: "home", params: { q: "x" } }],
      ["/turnless/action", { action: "add-secret", input: { value: "synthetic" } }]] as const) {
      await expect(requestActAsNativeExtension({ apiUrl: origin, route, method: "POST", token: "synthetic-management", body },
        loopbackRequest)).resolves.toHaveProperty("status", 200);
      const actual = received.at(-1)!;
      expect(actual).toMatchObject({ method: "POST", url: "/api/v1" + route, body: JSON.stringify(body) });
      expect(actual.headers["content-type"]).toBe("application/json");
      expect(Object.keys(actual.headers).some(key => key === "origin" || key.startsWith("sec-fetch-"))).toBe(false);
    }
  });
  it("refuses any other route, method, body, query, traversal or origin before transport", async () => {
    const count = received.length;
    for (const bad of [
      { route: "/turnless/extension", method: "POST", body: {} },
      { route: "/turnless/extension", method: "GET", body: {} },
      { route: "/turnless/screen", method: "GET" },
      { route: "/turnless/screen", method: "POST" },
      { route: "/turnless/action", method: "POST", body: [] },
      { route: "/turnless/action", method: "DELETE", body: {} },
      { route: "/turnless/extension?x=1", method: "GET" },
      { route: "/turnless/screen?screen=home", method: "POST", body: {} },
      { route: "/turnless/../vault/new", method: "POST", body: {} },
      { route: "/turnless/screen/../../vault/new", method: "POST", body: {} },
      { route: "/vault/new", method: "POST", body: {} },
      { route: "//other.example/turnless/extension", method: "GET" },
      { route: "/turnless/extension/", method: "GET" },
    ]) await expect(requestActAsNativeExtension({ apiUrl: origin, token: "synthetic", ...bad } as any, loopbackRequest)).rejects.toThrow();
    for (const apiUrl of ["http://127.0.0.1", "https://user@localhost", origin + "/other", origin + "?x=1"])
      await expect(requestActAsNativeExtension({ apiUrl, route: "/turnless/extension", method: "GET", token: "synthetic" },
        loopbackRequest)).rejects.toThrow();
    expect(received.length).toBe(count);
  });
  it("rejects redirects and bounds response bytes", async () => {
    await expect(requestActAsNativeExtension({ apiUrl: origin, route: "/turnless/screen", method: "POST", token: "synthetic",
      body: { fixture: "redirect" } }, loopbackRequest)).rejects.toThrow();
    await expect(requestActAsNativeExtension({ apiUrl: origin, route: "/turnless/action", method: "POST", token: "synthetic",
      body: { fixture: "large" } }, loopbackRequest)).rejects.toThrow();
  });
});
