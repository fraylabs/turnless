// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - streams a pinned browser archive to private staging.
import * as fs from "node:fs";
import * as crypto from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export interface BrowserArchivePin {
  readonly url: string;
  readonly size: number;
  readonly sha256: string;
}

/** Download into a new private file, checking both bounds and digest before use. */
export async function downloadBrowserArchive(pin: BrowserArchivePin, destination: string): Promise<void> {
  let response: Response;
  try {
    response = await fetch(pin.url, { signal: AbortSignal.timeout(300_000) });
    if (!response.ok || !response.body) throw new Error("bad response");
  } catch {
    throw new Error("browser_download_failed");
  }
  const digest = crypto.createHash("sha256");
  let bytes = 0;
  const check = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > pin.size) return done(new Error("browser_download_size_mismatch"));
      digest.update(chunk);
      done(null, chunk);
    },
  });
  let file: fs.promises.FileHandle | undefined;
  let created = false;
  try {
    // The caller supplies an unpredictable staging directory; never replace an existing file.
    file = await fs.promises.open(destination, "wx", 0o600);
    created = true;
    await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), check,
      file.createWriteStream({ autoClose: true }));
    file = undefined;
    if (bytes !== pin.size) throw new Error("browser_download_size_mismatch");
    if (digest.digest("hex") !== pin.sha256) throw new Error("browser_download_checksum_mismatch");
  } catch (error) {
    await file?.close().catch(() => {});
    if (created) await fs.promises.rm(destination, { force: true }).catch(() => {});
    if (error instanceof Error && /^browser_download_(size|checksum)_mismatch$/.test(error.message)) throw error;
    throw new Error("browser_download_failed");
  }
}
