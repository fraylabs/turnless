// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Native HTTPS and a cancellable request deadline prevent fetch from adding browser metadata at the Electron transport boundary.
import { request as httpsRequest } from "node:https";
import { isSeatVaultPostRoute, seatVaultPostRoutes } from "./ActAsSeatVaultRoutes.ts";

const maxResponseBytes = 1024 * 1024;
const timeoutMs = 30_000;

/** Native enrollment must not use fetch: Undici adds Sec-Fetch-Mode on the wire. */
export async function requestActAsNativeEnrollment(input: {
  apiUrl: string;
  route: string;
  token: string;
  body: unknown;
}, request: typeof httpsRequest = httpsRequest): Promise<Response> {
  const origin = new URL(input.apiUrl);
  if (origin.protocol !== "https:" || origin.username || origin.password || origin.search || origin.hash ||
      origin.pathname !== "/" || input.route !== "/vault/new" &&
      !/^\/agent-access\/(roster|policy|bindings\/[A-Za-z0-9_-]{16,160})$/.test(input.route))
    throw new Error("Invalid native ActAs enrollment destination.");
  const url = new URL("/api/v1" + input.route, origin);
  if (url.origin !== origin.origin) throw new Error("Invalid native ActAs enrollment origin.");
  const body = JSON.stringify(input.body);
  return new Promise((resolve, reject) => {
    // Adding a secret is the only management POST. Enrollment uses PUT.
    const req = request(url, { method: input.route === "/vault/new" ? "POST" : "PUT", headers: {
      Authorization: "Bearer " + input.token, "Content-Type": "application/json",
    } }, res => {
      const status = res.statusCode ?? 502;
      if (status >= 300 && status < 400) {
        clearTimeout(timer);
        reject(new Error("Native ActAs enrollment redirects are forbidden."));
        res.destroy();
        req.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxResponseBytes) {
          clearTimeout(timer);
          reject(new Error("Native ActAs enrollment response is too large."));
          res.destroy();
          req.destroy();
        } else chunks.push(chunk);
      });
      res.on("error", error => { clearTimeout(timer); reject(error); });
      res.on("aborted", () => { clearTimeout(timer); reject(new Error("Native ActAs enrollment response was interrupted.")); });
      res.on("end", () => {
        clearTimeout(timer);
        resolve(new Response(status === 204 || status === 205 ? null : Buffer.concat(chunks), { status }));
      });
    });
    const timer = setTimeout(() => req.destroy(new Error("Native ActAs enrollment timed out.")), timeoutMs);
    req.on("error", error => { clearTimeout(timer); reject(error); });
    req.end(body);
  });
}

/** Seat-bearer requests are limited to the current-seat read, seat vault, session and use-check routes and connection-job lifecycle routes. */
export async function requestActAsNativeSeat(input: {
  apiUrl: string;
  route: string;
  method: "GET" | "POST" | "DELETE";
  token: string;
  body?: unknown;
  /** Optional assertions ActAs checks against the bearer's binding. */
  seat?: { seatId: string; installationId?: string | undefined };
}, request: typeof httpsRequest = httpsRequest): Promise<Response> {
  const origin = new URL(input.apiUrl);
  const validRoute = input.route === "/agent-access/self" && input.method === "GET" && input.body === undefined ||
    /^\/vault\/entries\?[A-Za-z0-9%._~=&-]{1,2000}$/.test(input.route) && input.method === "GET" && input.body === undefined ||
    (input.route === "/agent-access/jobs" || input.route === "/agent-access/jobs/reconcile" ||
      isSeatVaultPostRoute(input.route)) &&
      input.method === "POST" && input.body !== undefined ||
    /^\/agent-access\/jobs\/[A-Za-z0-9._:-]{1,200}$/.test(input.route) && input.method === "DELETE" && input.body === undefined;
  if (origin.protocol !== "https:" || origin.username || origin.password || origin.search || origin.hash ||
      origin.pathname !== "/" || !validRoute)
    throw new Error("Invalid native ActAs seat-access destination.");
  const url = new URL("/api/v1" + input.route, origin);
  if (url.origin !== origin.origin) throw new Error("Invalid native ActAs seat-access origin.");
  const body = input.body === undefined ? undefined : JSON.stringify(input.body);
  return new Promise((resolve, reject) => {
    const req = request(url, { method: input.method, headers: {
      Authorization: "Bearer " + input.token,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(input.seat ? { "X-Turnless-Seat-Id": input.seat.seatId } : {}),
      ...(input.seat?.installationId ? { "X-Turnless-Installation-Id": input.seat.installationId } : {}),
    } }, res => {
      const status = res.statusCode ?? 502;
      if (status >= 300 && status < 400) {
        clearTimeout(timer);
        reject(new Error("Native ActAs seat-access redirects are forbidden."));
        res.destroy();
        req.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxResponseBytes) {
          clearTimeout(timer);
          reject(new Error("Native ActAs seat-access response is too large."));
          res.destroy();
          req.destroy();
        } else chunks.push(chunk);
      });
      res.on("error", error => { clearTimeout(timer); reject(error); });
      res.on("aborted", () => { clearTimeout(timer); reject(new Error("Native ActAs seat-access response was interrupted.")); });
      res.on("end", () => {
        clearTimeout(timer);
        resolve(new Response(status === 204 || status === 205 ? null : Buffer.concat(chunks), { status }));
      });
    });
    // The new-key wait holds for up to 55 s on ActAs.
    const timer = setTimeout(() => req.destroy(new Error("Native ActAs seat-access request timed out.")),
      input.route === seatVaultPostRoutes["vault-new-wait"] ? 70_000 : timeoutMs);
    req.on("error", error => { clearTimeout(timer); reject(error); });
    if (body === undefined) req.end();
    else req.end(body);
  });
}

/** Management-token seat-bearer lifecycle: issue for one binding, revoke one credential, or revoke one binding with its bearers. */
export async function requestActAsNativeCredential(input: {
  apiUrl: string;
  route: string;
  method: "POST" | "DELETE";
  token: string;
  body?: unknown;
}, request: typeof httpsRequest = httpsRequest): Promise<Response> {
  const origin = new URL(input.apiUrl);
  const validRoute = /^\/agent-access\/bindings\/[A-Za-z0-9_-]{16,160}\/credential$/.test(input.route) &&
      input.method === "POST" && input.body !== undefined ||
    /^\/agent-access\/credentials\/[A-Za-z0-9._:-]{1,200}$/.test(input.route) && input.method === "DELETE" && input.body === undefined ||
    /^\/agent-access\/bindings\/[A-Za-z0-9_-]{1,160}$/.test(input.route) && input.method === "DELETE" && input.body === undefined;
  if (origin.protocol !== "https:" || origin.username || origin.password || origin.search || origin.hash ||
      origin.pathname !== "/" || !validRoute)
    throw new Error("Invalid native ActAs credential destination.");
  const url = new URL("/api/v1" + input.route, origin);
  if (url.origin !== origin.origin) throw new Error("Invalid native ActAs credential origin.");
  const body = input.body === undefined ? undefined : JSON.stringify(input.body);
  return new Promise((resolve, reject) => {
    const req = request(url, { method: input.method, headers: {
      Authorization: "Bearer " + input.token,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    } }, res => {
      const status = res.statusCode ?? 502;
      if (status >= 300 && status < 400) {
        clearTimeout(timer);
        reject(new Error("Native ActAs credential redirects are forbidden."));
        res.destroy();
        req.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxResponseBytes) {
          clearTimeout(timer);
          reject(new Error("Native ActAs credential response is too large."));
          res.destroy();
          req.destroy();
        } else chunks.push(chunk);
      });
      res.on("error", error => { clearTimeout(timer); reject(error); });
      res.on("aborted", () => { clearTimeout(timer); reject(new Error("Native ActAs credential response was interrupted.")); });
      res.on("end", () => {
        clearTimeout(timer);
        resolve(new Response(status === 204 || status === 205 ? null : Buffer.concat(chunks), { status }));
      });
    });
    const timer = setTimeout(() => req.destroy(new Error("Native ActAs credential request timed out.")), timeoutMs);
    req.on("error", error => { clearTimeout(timer); reject(error); });
    if (body === undefined) req.end();
    else req.end(body);
  });
}

/** Extension routes (docs/turnless-extension-blocks.md): the management key reads the manifest and posts screens and actions, nothing else. */
export async function requestActAsNativeExtension(input: {
  apiUrl: string;
  route: string;
  method: "GET" | "POST";
  token: string;
  body?: unknown;
}, request: typeof httpsRequest = httpsRequest): Promise<Response> {
  const origin = new URL(input.apiUrl);
  const validRoute = input.route === "/turnless/extension" && input.method === "GET" && input.body === undefined ||
    (input.route === "/turnless/screen" || input.route === "/turnless/action") && input.method === "POST" &&
      input.body !== null && typeof input.body === "object" && !Array.isArray(input.body);
  if (origin.protocol !== "https:" || origin.username || origin.password || origin.search || origin.hash ||
      origin.pathname !== "/" || !validRoute)
    throw new Error("Invalid native ActAs extension destination.");
  const url = new URL("/api/v1" + input.route, origin);
  if (url.origin !== origin.origin || url.pathname !== "/api/v1" + input.route)
    throw new Error("Invalid native ActAs extension origin.");
  const body = input.body === undefined ? undefined : JSON.stringify(input.body);
  return new Promise((resolve, reject) => {
    const req = request(url, { method: input.method, headers: {
      Authorization: "Bearer " + input.token,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    } }, res => {
      const status = res.statusCode ?? 502;
      if (status >= 300 && status < 400) {
        clearTimeout(timer);
        reject(new Error("Native ActAs extension redirects are forbidden."));
        res.destroy();
        req.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxResponseBytes) {
          clearTimeout(timer);
          reject(new Error("Native ActAs extension response is too large."));
          res.destroy();
          req.destroy();
        } else chunks.push(chunk);
      });
      res.on("error", error => { clearTimeout(timer); reject(error); });
      res.on("aborted", () => { clearTimeout(timer); reject(new Error("Native ActAs extension response was interrupted.")); });
      res.on("end", () => {
        clearTimeout(timer);
        resolve(new Response(status === 204 || status === 205 ? null : Buffer.concat(chunks), { status }));
      });
    });
    const timer = setTimeout(() => req.destroy(new Error("Native ActAs extension request timed out.")), timeoutMs);
    req.on("error", error => { clearTimeout(timer); reject(error); });
    if (body === undefined) req.end();
    else req.end(body);
  });
}
