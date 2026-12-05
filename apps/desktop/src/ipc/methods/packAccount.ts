import starterSnapshot from "../../../../../turnless/modules/bundled-starter.json" with { type: "json" };
// @effect-diagnostics nodeBuiltinImport:off - Native account secrets and bounded HTTPS downloads never enter the renderer.
import * as FS from "node:fs";
import * as Path from "node:path";
import * as HTTPS from "node:https";
import * as Crypto from "node:crypto";
import { safeStorage } from "electron";
import { createLocalSecretStorage } from "../../electron/LocalSecretStorage.ts";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Schema from "effect/Schema";
import { PackAccountRequest, PackAccountResponse, PackCatalogueItem } from "@t3tools/contracts";
import { DesktopEnvironment } from "../../app/DesktopEnvironment.ts";
import turnlessBrand from "../../../../../turnless/modules/branding/brand.json" with { type: "json" };
import { ElectronShell } from "../../electron/ElectronShell.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { PACK_ACCOUNT_CHANNEL } from "../channels.ts";

// Test accounts signing key supplied by ActAs. A production key change requires an app release.
const TEST_PUBLIC_KEY = "D1Pq0e427WuEyXDUgvF1uwteLliBmnpUp0Mokx3asvw=";
const Session = Schema.Struct({
  session: Schema.String,
  accountId: Schema.String,
  expiresAt: Schema.String,
  email: Schema.String,
  origin: Schema.String,
});
const Signed = Schema.Struct({
  accountId: Schema.String,
  issuedAt: Schema.String,
  validUntil: Schema.String,
  signature: Schema.String,
  entitlements: Schema.Struct({
    packs: Schema.Struct({
      owned: Schema.Array(Schema.String),
      allUntil: Schema.NullOr(Schema.String),
    }),
  }),
});
const STARTER: typeof PackCatalogueItem.Type = {
  slug: "starter",
  name: "Starter",
  summary: starterSnapshot.manifest.description,
  free: true,
  bundled: "starter",
  status: "available",
  price: null,
  version: starterSnapshot.manifest.version,
  sha256: null,
  size: null,
  freeUrl: null,
};
class PackRequestError extends Schema.TaggedErrorClass<PackRequestError>()("PackRequestError", {
  message: Schema.String,
}) {}
const fail = (message: string) => new PackRequestError({ message });
const cache = new Map<
  string,
  { packs: readonly (typeof PackCatalogueItem.Type)[]; error: string | null; at: number }
>();
const busy = new Set<string>();
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return (
    "{" +
    Object.keys(value)
      .sort()
      .map((key) => JSON.stringify(key) + ":" + canonical((value as Record<string, unknown>)[key]))
      .join(",") +
    "}"
  );
}
function storage(folder: string) {
  FS.mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (FS.realpathSync(folder) !== folder || !FS.lstatSync(folder).isDirectory())
    throw fail("Account storage is redirected.");
}
function atomic(file: string, bytes: Uint8Array) {
  storage(Path.dirname(file));
  if (FS.existsSync(file) && (FS.realpathSync(file) !== file || !FS.lstatSync(file).isFile()))
    throw fail("Account storage is redirected.");
  const pending = `${file}.${Crypto.randomUUID()}.pending`;
  FS.writeFileSync(pending, bytes, { flag: "wx", mode: 0o600 });
  FS.renameSync(pending, file);
}
function httpsUrl(value: string, local: boolean) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash)
    throw fail("The service returned an invalid HTTPS link.");
  if (
    !local &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]")
  )
    throw fail("The service returned a local link.");
  return url;
}
function request(
  url: URL,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
    limit?: number;
    local?: boolean;
  } = {},
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const data = options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body));
    const req = HTTPS.request(
      url,
      {
        method: options.method ?? "GET",
        headers: {
          ...options.headers,
          ...(data
            ? { "Content-Type": "application/json", "Content-Length": String(data.length) }
            : {}),
        },
        rejectUnauthorized: !(options.local && url.hostname === "127.0.0.1" && url.port === "8787"),
      },
      (res) => {
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          reject(
            fail(
              res.statusCode === 401
                ? "Sign in again to use your packs."
                : res.statusCode === 403
                  ? "This account doesn't own that pack."
                  : res.statusCode === 409
                    ? "This account already owns that pack. Refresh your packs."
                    : "The accounts service couldn't complete the request. Try again.",
            ),
          );
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > (options.limit ?? 1024 * 1024)) {
            res.destroy();
            reject(fail("The service response is too large."));
          } else chunks.push(chunk);
        });
        res.on("error", () => reject(fail("The service connection was interrupted. Try again.")));
        res.on("end", () => resolve(Buffer.concat(chunks)));
      },
    );
    req.setTimeout(15000, () => req.destroy());
    req.on("error", () => reject(fail("The accounts service couldn't be reached. Try again.")));
    req.end(data);
  });
}
export const packAccount = DesktopIpc.makeIpcMethod({
  channel: PACK_ACCOUNT_CHANNEL,
  payload: PackAccountRequest,
  result: PackAccountResponse,
  handler: Effect.fn("desktop.ipc.packAccount")(function* (input) {
    const environment = yield* DesktopEnvironment;
    const shell = yield* ElectronShell;
    const clock = yield* Clock.Clock;
    const now = () => clock.currentTimeMillisUnsafe();
    const context = yield* Effect.context();
    const local =
      environment.appUserModelId === "sh.turnless.desktop.dev" &&
      process.env.TURNLESS_PACKS_LOCAL_PREVIEW === "1";
    const devBuild = environment.appUserModelId === "sh.turnless.desktop.dev";
    const privateStorage = createLocalSecretStorage(environment.stateDir);
    // Service hosts are build-profile inputs, so a renamed build cannot quietly
    // keep contacting the production account service.
    const accountsOrigin = turnlessBrand.domains.accounts
      ? `https://${turnlessBrand.domains.accounts}`
      : "";
    const origin = local ? "https://127.0.0.1:8787" : accountsOrigin;
    const folder = Path.join(environment.stateDir, "pack-account");
    const file = Path.join(folder, local ? "preview-session.enc" : "session.enc");
    const previewHeader = local ? process.env.TURNLESS_PACKS_PREVIEW_HEADER : undefined;
    const headers: Record<string, string> = previewHeader
      ? { "X-Turnless-Preview": previewHeader }
      : {};
    const run = async () => {
      if (busy.has(folder))
        throw fail("An account action is still running. Try again in a moment.");
      busy.add(folder);
      try {
        storage(folder);
        if (!local && !accountsOrigin && ["sendCode", "verifyCode"].includes(input.action))
          throw fail("Account sign-in isn't configured for this build.");
        if (local && !previewHeader)
          throw fail("Set the explicit local preview header before this QA run.");
        let session: typeof Session.Type | null = null;
        if (FS.existsSync(file)) {
          if (!devBuild && (process.platform !== "darwin" || !safeStorage.isEncryptionAvailable()))
            throw fail("Mac Keychain storage is unavailable. Try again when it is unlocked.");
          if (FS.realpathSync(file) !== file || !FS.lstatSync(file).isFile())
            throw fail("Account storage is redirected.");
          session = Schema.decodeUnknownSync(Schema.fromJsonString(Session))(
            devBuild
              ? privateStorage.decrypt(FS.readFileSync(file))
              : safeStorage.decryptString(FS.readFileSync(file)),
          );
          if (session.origin !== origin || Date.parse(session.expiresAt) <= now()) session = null;
        }
        const api = async (path: string, body?: unknown, authenticated = false) => {
          if (authenticated && !session) throw fail("Sign in to your Turnless account first.");
          return JSON.parse(
            (
              await request(new URL(path, origin), {
                method: body === undefined ? "GET" : "POST",
                body,
                headers: {
                  ...headers,
                  ...(authenticated ? { Authorization: `Bearer ${session!.session}` } : {}),
                },
                local,
              })
            ).toString("utf8"),
          ) as unknown;
        };
        if (input.action === "sendCode") {
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email) || input.email.length > 254)
            throw fail("Enter a valid email address.");
          await api("/v1/auth/start", { email: input.email });
        }
        if (input.action === "verifyCode") {
          if (!/^\d{6}$/.test(input.code)) throw fail("Enter the six-digit sign-in code.");
          if (!devBuild && (process.platform !== "darwin" || !safeStorage.isEncryptionAvailable()))
            throw fail("Mac Keychain storage is unavailable. Sign-in was not started.");
          const value = await api("/v1/auth/verify", {
            email: input.email,
            code: input.code,
            device: { name: environment.branding.displayName, platform: "macos" },
          });
          session = Schema.decodeUnknownSync(Session)({
            ...(value as object),
            email: input.email,
            origin,
          });
          if (
            !session.session ||
            !session.accountId.startsWith("acc_") ||
            !Number.isFinite(Date.parse(session.expiresAt))
          )
            throw fail("Sign-in returned an invalid session.");
          atomic(
            file,
            devBuild
              ? privateStorage.encrypt(Schema.encodeSync(Schema.fromJsonString(Session))(session))
              : safeStorage.encryptString(Schema.encodeSync(Schema.fromJsonString(Session))(session)),
          );
        }
        if (input.action === "signOut") {
          if (session) await api("/v1/sessions/revoke", { sessionId: "all" }, true);
          if (FS.existsSync(file)) FS.unlinkSync(file);
          session = null;
        }
        let owned: readonly string[] = [];
        let allUntil: string | null = null;
        if (session) {
          const raw = (await api("/v1/entitlements", undefined, true)) as Record<string, unknown>;
          const value = Schema.decodeUnknownSync(Signed)(raw);
          const { signature, ...payload } = raw;
          let key = TEST_PUBLIC_KEY;
          if (local) {
            const keyFile = process.env.TURNLESS_PACKS_PREVIEW_PUBLIC_KEY_FILE;
            if (!keyFile || !Path.isAbsolute(keyFile) || FS.realpathSync(keyFile) !== keyFile)
              throw fail("Pin the local preview signing key before testing ownership.");
            key = Schema.decodeUnknownSync(Schema.Struct({ publicKey: Schema.String }))(
              JSON.parse(FS.readFileSync(keyFile, "utf8")),
            ).publicKey;
          }
          const issued = Date.parse(value.issuedAt),
            until = Date.parse(value.validUntil);
          const rawKey = Buffer.from(key, "base64");
          if (
            rawKey.length !== 32 ||
            value.accountId !== session.accountId ||
            !Number.isFinite(issued) ||
            until - issued !== 7 * 86400000 ||
            issued > now() + 60000 ||
            until <= now() ||
            !Crypto.verify(
              null,
              Buffer.from(canonical(payload)),
              Crypto.createPublicKey({
                key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), rawKey]),
                format: "der",
                type: "spki",
              }),
              Buffer.from(String(signature), "base64"),
            )
          )
            throw fail("Pack ownership couldn't be verified. Refresh after signing in again.");
          owned = value.entitlements.packs.owned;
          allUntil = value.entitlements.packs.allUntil;
        }
        let catalogue = cache.get(origin);
        if (!catalogue || input.action === "refresh" || now() - catalogue.at > 300000) {
          try {
            if (!local && !turnlessBrand.domains.site)
              throw fail("Pack catalogue isn't configured for this build.");
            const url = local
              ? new URL("/v1/packs", origin)
              : new URL(`/packs/catalogue.json`, `https://${turnlessBrand.domains.site}`);
            const raw = JSON.parse((await request(url, { local, headers })).toString("utf8")) as {
              packs?: unknown[];
            };
            if (!Array.isArray(raw.packs) || raw.packs.length > 100)
              throw fail("Invalid catalogue");
            const packs = raw.packs.map((item) => {
              const v = item as Record<string, unknown>;
              return Schema.decodeUnknownSync(PackCatalogueItem)({
                ...v,
                bundled: v.bundled ?? null,
                status: v.status ?? "available",
                version: v.version ?? null,
                sha256: v.sha256 ?? null,
                size: v.size ?? null,
                freeUrl: v.freeUrl ?? null,
              });
            });
            if (
              packs.some((p) => !/^[a-z0-9-]{1,40}$/.test(p.slug)) ||
              new Set(packs.map((p) => p.slug)).size !== packs.length
            )
              throw fail("Invalid catalogue");
            catalogue = {
              packs: [STARTER, ...packs.filter((p) => p.slug !== "starter")],
              error: null,
              at: now(),
            };
          } catch {
            catalogue = {
              packs: [STARTER],
              error: "The pack catalogue couldn't be loaded. Starter is available offline.",
              at: now(),
            };
          }
          cache.set(origin, catalogue);
        }
        const result: typeof PackAccountResponse.Type = {
          signedIn: session !== null,
          email: session?.email ?? null,
          owned,
          allUntil,
          packs: catalogue.packs,
          catalogueError: catalogue.error,
          preview: local,
        };
        if (input.action === "buy" || input.action === "download") {
          const pack = catalogue.packs.find((p) => p.slug === input.slug);
          if (!pack || pack.status !== "available" || pack.bundled)
            throw fail("This pack isn't available to download yet.");
          if (input.action === "buy") {
            if (
              pack.free ||
              !pack.price ||
              !Number.isFinite(pack.price.amount) ||
              pack.price.amount <= 0
            )
              throw fail("The price isn't available yet.");
            const checkout = Schema.decodeUnknownSync(Schema.Struct({ url: Schema.String }))(
              await api("/v1/checkout", { product: `pack_${pack.slug}` }, true),
            );
            const url = httpsUrl(checkout.url, local);
            if (
              !local &&
              url.hostname !== "checkout.stripe.com" &&
              url.hostname !== new URL(accountsOrigin).hostname
            )
              throw fail("The service returned an unexpected checkout site.");
            if (!(await Effect.runPromiseWith(context)(shell.openExternal(url.href))))
              throw fail("Checkout couldn't open. Try again.");
          } else {
            if (
              !pack.free &&
              !owned.includes(pack.slug) &&
              !(allUntil && Date.parse(allUntil) > now())
            )
              throw fail("This account doesn't own that pack. Refresh after checkout.");
            const link = pack.free
              ? { url: pack.freeUrl, sha256: pack.sha256, size: pack.size, version: pack.version }
              : Schema.decodeUnknownSync(
                  Schema.Struct({
                    url: Schema.String,
                    sha256: Schema.String,
                    size: Schema.Number,
                    version: Schema.String,
                    expiresAt: Schema.String,
                  }),
                )(await api(`/v1/packs/${pack.slug}/download`, {}, true));
            if (
              !link.url ||
              !link.sha256 ||
              !/^[a-f0-9]{64}$/.test(link.sha256) ||
              !link.version ||
              !Number.isInteger(link.size) ||
              !link.size ||
              link.size > 20 * 1024 * 1024 ||
              link.version !== pack.version ||
              link.sha256 !== pack.sha256 ||
              link.size !== pack.size
            )
              throw fail("The download doesn't match the catalogue. Refresh and try again.");
            if (
              "expiresAt" in link &&
              (!Number.isFinite(Date.parse(link.expiresAt)) ||
                Date.parse(link.expiresAt) <= now() ||
                Date.parse(link.expiresAt) > now() + 6 * 60000)
            )
              throw fail("The download link expired. Try again.");
            const bytes = await request(httpsUrl(link.url, local), {
              limit: 20 * 1024 * 1024,
              local,
            }); // Deliberately no bearer or preview headers.
            if (
              bytes.length !== link.size ||
              Crypto.createHash("sha256").update(bytes).digest("hex") !== link.sha256
            )
              throw fail("The downloaded pack didn't pass its integrity check.");
            const download = Path.join(folder, "downloads", `${pack.slug}-${link.sha256}.zip`);
            atomic(download, bytes);
            return {
              ...result,
              download: { source: download, slug: pack.slug, version: link.version },
            };
          }
        }
        return result;
      } finally {
        busy.delete(folder);
      }
    };
    return yield* Effect.tryPromise({
      try: run,
      catch: (cause) =>
        fail(
          Schema.is(PackRequestError)(cause)
            ? cause.message
            : "The pack account response could not be read safely. Try again.",
        ),
    });
  }),
});
