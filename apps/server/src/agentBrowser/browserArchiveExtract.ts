// @effect-diagnostics nodeBuiltinImport:off - extraction of a verified local browser archive.
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import { createWriteStream } from "node:fs";
import type { Readable } from "node:stream";
import * as yauzl from "yauzl";

/** Extract into a new private directory; defer links until all files are written. */
export async function extractBrowserArchive(archive: string, dest: string): Promise<void> {
  const root = path.resolve(dest);
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) => yauzl.open(archive,
    { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true },
    (error, opened) => error || !opened ? reject(error ?? new Error("open")) : resolve(opened)));
  const links: Array<{ file: string; target: string }> = [];
  const seen = new Set<string>();
  let archiveError: Error | undefined;
  zip.on("error", (error: Error) => { archiveError = error; });
  let total = 0;
  try {
    if (zip.entryCount > 100_000) throw new Error("entry limit");
    while (true) {
      if (archiveError) throw archiveError;
      const entry = await new Promise<yauzl.Entry | null>((resolve, reject) => {
        const cleanup = () => { zip.off("entry", onEntry); zip.off("end", onEnd); zip.off("error", onError); };
        const onEntry = (e: yauzl.Entry) => { cleanup(); resolve(e); };
        const onEnd = () => { cleanup(); resolve(null); };
        const onError = (e: Error) => { cleanup(); reject(e); };
        zip.once("entry", onEntry); zip.once("end", onEnd); zip.once("error", onError); zip.readEntry();
      });
      if (!entry) break;
      const name = entry.fileName.replace(/\/$/, "");
      if (!name || name.includes("\\") || name.split("/").some(p => !p || p === "." || p === "..") || path.isAbsolute(name)) throw new Error("unsafe path");
      const target = path.resolve(root, name);
      if (!target.startsWith(root + path.sep) || seen.has(name)) throw new Error("duplicate or outside path");
      seen.add(name);
      total += entry.uncompressedSize;
      if (entry.uncompressedSize > 1_000_000_000 || total > 2_000_000_000) throw new Error("size limit");
      const mode = (entry.externalFileAttributes >>> 16) & 0xffff;
      const kind = mode & 0o170000;
      const directory = entry.fileName.endsWith("/");
      if (directory) { if (kind && kind !== 0o040000) throw new Error("invalid directory"); await fs.mkdir(target, { recursive: true, mode: 0o700 }); continue; }
      if (kind && kind !== 0o100000 && kind !== 0o120000) throw new Error("invalid member type");
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      const stream = await new Promise<Readable>((resolve, reject) => zip.openReadStream(entry, (error, value) => error || !value ? reject(error ?? new Error("read")) : resolve(value)));
      if (kind === 0o120000) {
        if (entry.uncompressedSize > 4096) throw new Error("link too long");
        const chunks: Buffer[] = []; for await (const chunk of stream) chunks.push(Buffer.from(chunk));
        const link = Buffer.concat(chunks).toString("utf8");
        const resolved = path.resolve(path.dirname(target), link);
        if (!link || path.isAbsolute(link) || !resolved.startsWith(root + path.sep)) throw new Error("unsafe link");
        links.push({ file: target, target: link });
      } else {
        await pipeline(stream, createWriteStream(target, { flags: "wx", mode: mode & 0o111 ? 0o700 : 0o600 }));
      }
    }
    if (archiveError) throw archiveError;
    const linkPaths = new Set(links.map(link => link.file));
    for (const link of links) {
      for (let parent = path.dirname(link.file); parent !== root; parent = path.dirname(parent))
        if (linkPaths.has(parent)) throw new Error("link parent");
      await fs.symlink(link.target, link.file);
    }
    for (const link of links) {
      const real = await fs.realpath(link.file);
      if (!real.startsWith(root + path.sep)) throw new Error("link escapes archive");
    }
  } catch {
    throw new Error("browser_extract_failed");
  } finally { zip.close(); }
}
