import starterSnapshot from "../../../../../turnless/modules/bundled-starter.json" with { type: "json" };
// @effect-diagnostics nodeBuiltinImport:off - Bounded HTTPS downloads never enter the renderer.
import * as FS from "node:fs";
import * as Path from "node:path";
import * as HTTPS from "node:https";
import * as Crypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Schema from "effect/Schema";
import { PackAccountRequest, PackAccountResponse, PackCatalogueItem } from "@t3tools/contracts";
import { DesktopEnvironment } from "../../app/DesktopEnvironment.ts";
import turnlessBrand from "../../../../../turnless/modules/branding/brand.json" with { type: "json" };
import * as DesktopIpc from "../DesktopIpc.ts";
import { PACK_ACCOUNT_CHANNEL } from "../channels.ts";

// Turnless offers free packs only. Selling packs belongs to the stores,
// so the catalogue drops any pack that isn't free and nothing here signs in or checks out.
const STARTER: typeof PackCatalogueItem.Type = {
  slug: "starter",
  name: "Starter",
  summary: starterSnapshot.manifest.description,
  free: true,
  bundled: "starter",
  status: "available",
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
function storage(folder: string) {
  FS.mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (FS.realpathSync(folder) !== folder || !FS.lstatSync(folder).isDirectory())
    throw fail("Pack storage is redirected.");
}
function atomic(file: string, bytes: Uint8Array) {
  storage(Path.dirname(file));
  if (FS.existsSync(file) && (FS.realpathSync(file) !== file || !FS.lstatSync(file).isFile()))
    throw fail("Pack storage is redirected.");
  const pending = `${file}.${Crypto.randomUUID()}.pending`;
  FS.writeFileSync(pending, bytes, { flag: "wx", mode: 0o600 });
  FS.renameSync(pending, file);
}
function httpsUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash)
    throw fail("The catalogue returned an invalid HTTPS link.");
  if (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]")
    throw fail("The catalogue returned a local link.");
  return url;
}
function request(url: URL, limit = 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const req = HTTPS.request(url, { method: "GET" }, (res) => {
      if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        reject(fail("The pack couldn't be downloaded. Try again."));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) {
          res.destroy();
          reject(fail("The download is too large."));
        } else chunks.push(chunk);
      });
      res.on("error", () => reject(fail("The connection was interrupted. Try again.")));
      res.on("end", () => resolve(Buffer.concat(chunks)));
    });
    req.setTimeout(15000, () => req.destroy());
    req.on("error", () => reject(fail("The pack catalogue couldn't be reached. Try again.")));
    req.end();
  });
}
export const packAccount = DesktopIpc.makeIpcMethod({
  channel: PACK_ACCOUNT_CHANNEL,
  payload: PackAccountRequest,
  result: PackAccountResponse,
  handler: Effect.fn("desktop.ipc.packAccount")(function* (input) {
    const environment = yield* DesktopEnvironment;
    const clock = yield* Clock.Clock;
    const now = () => clock.currentTimeMillisUnsafe();
    const site = turnlessBrand.domains.site;
    const folder = Path.join(environment.stateDir, "pack-account");
    const run = async () => {
      if (busy.has(folder)) throw fail("A pack action is still running. Try again in a moment.");
      busy.add(folder);
      try {
        storage(folder);
        let catalogue = cache.get(site);
        if (!catalogue || input.action === "refresh" || now() - catalogue.at > 300000) {
          try {
            if (!site) throw fail("Pack catalogue isn't configured for this build.");
            const raw = JSON.parse(
              (await request(new URL("/packs/catalogue.json", `https://${site}`))).toString("utf8"),
            ) as { packs?: unknown[] };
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
              packs: [STARTER, ...packs.filter((p) => p.free && p.slug !== "starter")],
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
          cache.set(site, catalogue);
        }
        const result: typeof PackAccountResponse.Type = {
          packs: catalogue.packs,
          catalogueError: catalogue.error,
        };
        if (input.action !== "download") return result;
        const pack = catalogue.packs.find((p) => p.slug === input.slug);
        if (!pack || !pack.free || pack.status !== "available" || pack.bundled)
          throw fail("This pack isn't available to download yet.");
        const link = { url: pack.freeUrl, sha256: pack.sha256, size: pack.size, version: pack.version };
        if (
          !link.url ||
          !link.sha256 ||
          !/^[a-f0-9]{64}$/.test(link.sha256) ||
          !link.version ||
          !Number.isInteger(link.size) ||
          !link.size ||
          link.size > 20 * 1024 * 1024
        )
          throw fail("The download doesn't match the catalogue. Refresh and try again.");
        const bytes = await request(httpsUrl(link.url), 20 * 1024 * 1024);
        if (
          bytes.length !== link.size ||
          Crypto.createHash("sha256").update(bytes).digest("hex") !== link.sha256
        )
          throw fail("The downloaded pack didn't pass its integrity check.");
        const download = Path.join(folder, "downloads", `${pack.slug}-${link.sha256}.zip`);
        atomic(download, bytes);
        return { ...result, download: { source: download, slug: pack.slug, version: link.version } };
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
            : "The pack catalogue response could not be read safely. Try again.",
        ),
    });
  }),
});
