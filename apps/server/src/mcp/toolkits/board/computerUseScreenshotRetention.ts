// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { inflateSync } from "node:zlib";

export type ScreenshotRecord = { at: string; path: string; sha256: string; bytes?: number; retained?: boolean; expiresAt?: string };
export const MAX_JOB_SCREENSHOT_BYTES = 256 * 1024 * 1024;
const MAX_SCREENSHOT_OUTPUT_BYTES = 8 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let bit = 0; bit < 8; bit++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    table[n] = c >>> 0;
  }
  return table;
})();

/** Table-driven PNG CRC: the bit-by-bit loop held the server for a 1080p image (#14). */
function pngCrc32(bytes: Buffer) {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index++) crc = CRC_TABLE[(crc ^ bytes[index]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Strictly decode the remote stdout as a complete, bounded, non-interlaced PNG. */
export function decodeComputerScreenshot(output: string, expectedWidth: number, expectedHeight: number) {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(output) || output.length === 0)
    throw new Error("invalid screenshot encoding");
  const bytes = Buffer.from(output, "base64");
  if (bytes.length > MAX_SCREENSHOT_OUTPUT_BYTES || bytes.length < 57 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE))
    throw new Error("invalid screenshot PNG");

  let offset = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  let bitDepth = 0;
  let sawHeader = false;
  let sawData = false;
  let dataEnded = false;
  let sawEnd = false;
  const data: Buffer[] = [];
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const chunkEnd = offset + 12 + length;
    if (chunkEnd > bytes.length) throw new Error("truncated screenshot PNG");
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    const chunkData = bytes.subarray(offset + 8, offset + 8 + length);
    if (pngCrc32(bytes.subarray(offset + 4, offset + 8 + length)) !== bytes.readUInt32BE(offset + 8 + length))
      throw new Error("invalid screenshot PNG checksum");

    if (!sawHeader) {
      if (type !== "IHDR" || length !== 13) throw new Error("missing screenshot PNG header");
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8]!;
      const colorType = chunkData[9]!;
      channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
      const allowedDepths: Record<number, number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 4: [8, 16], 6: [8, 16] };
      if (!width || !height || width !== expectedWidth || height !== expectedHeight || !channels || !allowedDepths[colorType]?.includes(bitDepth) || chunkData[10] !== 0 || chunkData[11] !== 0 || chunkData[12] !== 0)
        throw new Error("unexpected screenshot PNG dimensions or format");
      sawHeader = true;
    } else if (type === "IHDR") {
      throw new Error("duplicate screenshot PNG header");
    } else if (type === "IDAT") {
      if (sawEnd || dataEnded) throw new Error("non-contiguous screenshot PNG data");
      sawData = true;
      data.push(chunkData);
    } else if (type === "IEND") {
      if (length !== 0 || !sawData) throw new Error("invalid screenshot PNG end");
      sawEnd = true;
      offset = chunkEnd;
      break;
    } else {
      if (sawData) dataEnded = true;
      if ((type.charCodeAt(0) & 0x20) === 0) throw new Error("unsupported critical screenshot PNG chunk");
    }
    offset = chunkEnd;
  }
  if (!sawHeader || !sawData || !sawEnd || offset !== bytes.length) throw new Error("incomplete screenshot PNG");

  const rowBytes = Math.ceil(width * channels * bitDepth / 8);
  const expectedInflatedBytes = height * (rowBytes + 1);
  if (!Number.isSafeInteger(expectedInflatedBytes) || expectedInflatedBytes > 128 * 1024 * 1024)
    throw new Error("screenshot PNG dimensions exceed decode bounds");
  const decoded = inflateSync(Buffer.concat(data), { maxOutputLength: expectedInflatedBytes });
  if (decoded.length !== expectedInflatedBytes) throw new Error("invalid screenshot PNG image data");
  for (let row = 0; row < height; row++) if (decoded[row * (rowBytes + 1)]! > 4) throw new Error("invalid screenshot PNG filter");
  return { bytes, base64: output, width, height };
}

export function screenshotStorageLimitExceeded(currentBytes: number, nextBytes: number) {
  return currentBytes + nextBytes > MAX_JOB_SCREENSHOT_BYTES;
}

export function xwdCoderPreflightCommand() {
  return "if ! convert -list format 2>/dev/null | grep -Eq '^[[:space:]]*XWD\\*?[[:space:]]'; then echo preflight:no_xwd_coder; exit 1; fi";
}

/** Pixelated masks average 16px blocks: text (a one-time key) is unreadable, but buttons such as Copy stay locatable. */
export const PIXELATED_MASK_BLOCK = 16;

export function buildRedactedScreenshotPipeline(
  redactions: ReadonlyArray<{ x: number; y: number; width: number; height: number }>,
  pixelated: ReadonlyArray<{ x: number; y: number; width: number; height: number }> = [],
) {
  const blocks = pixelated.map((r) => `\\( +clone -crop ${r.width}x${r.height}+${r.x}+${r.y} +repage -scale ${Math.max(1, Math.ceil(r.width / PIXELATED_MASK_BLOCK))}x${Math.max(1, Math.ceil(r.height / PIXELATED_MASK_BLOCK))}! -scale ${r.width}x${r.height}! \\) -geometry +${r.x}+${r.y} -composite`);
  const masks = redactions.map((r) => `-fill black -stroke black -draw 'rectangle ${r.x},${r.y} ${r.x + r.width},${r.y + r.height}'`);
  const edits = [...blocks, ...masks].join(" ");
  return `set -o pipefail; command -v xwd >/dev/null 2>&1 && command -v convert >/dev/null 2>&1 || { echo 'required in-memory screenshot pipeline unavailable' >&2; exit 127; }; xwd -root -silent | MAGICK_TEMPORARY_PATH=/nonexistent-turnless-computer-use convert -limit memory 256MiB -limit map 256MiB -limit disk 0 xwd:- ${edits} png:- | base64 -w0`;
}

function safeScreenshotPath(file: string, directory: string) {
  return path.dirname(path.resolve(file)) === path.resolve(directory) && /^\d{3,}\.png$/.test(path.basename(file));
}

/** Allocate after the highest existing index so a crash never causes an earlier image to be overwritten. */
export function nextScreenshotIndex(screenshotsPath: string, records: ReadonlyArray<ScreenshotRecord>) {
  let highest = records.reduce((max, item) => {
    const match = /^([0-9]{3,})\.png$/.exec(path.basename(item.path));
    return match ? Math.max(max, Number(match[1])) : max;
  }, 0);
  try {
    for (const name of fs.readdirSync(screenshotsPath)) {
      const match = /^([0-9]{3,})\.png$/.exec(name);
      if (match) highest = Math.max(highest, Number(match[1]));
    }
  } catch { /* The subsequent image write reports a missing/unreadable folder. */ }
  return highest + 1;
}

/** Reconcile only metadata: no automatic retention policy removes job images. */
export function reconcileScreenshotFiles(items: ScreenshotRecord[], screenshotsPath: string) {
  let changed = false;
  const indexed = new Set<string>();
  for (const item of items) {
    if (!item || typeof item.path !== "string" || typeof item.at !== "string" || typeof item.sha256 !== "string") continue;
    if (item.expiresAt !== undefined) { delete item.expiresAt; changed = true; }
    if (!safeScreenshotPath(item.path, screenshotsPath)) continue;
    indexed.add(path.basename(item.path));
    try {
      const stat = fs.lstatSync(item.path);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      if (item.bytes !== stat.size) { item.bytes = stat.size; changed = true; }
      if (item.retained !== true) { item.retained = true; changed = true; }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && item.retained !== false) {
        item.retained = false;
        changed = true;
      }
    }
  }

  // A crash can leave a redacted PNG written just before its receipt update. Index it
  // by its filesystem timestamp and digest instead of silently losing the job record.
  let names: string[];
  try { names = fs.readdirSync(screenshotsPath); } catch { return changed; }
  for (const name of names) {
    if (!/^\d{3,}\.png$/.test(name) || indexed.has(name)) continue;
    const file = path.join(screenshotsPath, name);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      const sha256 = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
      items.push({ at: stat.mtime.toISOString(), path: file, sha256, bytes: stat.size, retained: true });
      indexed.add(name);
      changed = true;
    } catch { /* Keep unknown files untouched; never claim they were deleted. */ }
  }
  items.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.path.localeCompare(b.path));
  return changed;
}

/** Disk-health accounting for a single job. Legacy entries are measured from their safe files. */
export function screenshotBytes(items: ReadonlyArray<ScreenshotRecord>, screenshotsPath: string) {
  return items.reduce((total, item) => {
    if (!item || item.retained === false || !safeScreenshotPath(item.path, screenshotsPath)) return total;
    try {
      const stat = fs.lstatSync(item.path);
      return stat.isFile() && !stat.isSymbolicLink() ? total + stat.size : total;
    } catch { return total; }
  }, 0);
}

/** Explicit job deletion only. Callers must first establish an authorized delete request. */
export function deleteScreenshotFiles(items: ScreenshotRecord[], screenshotsPath: string) {
  let deleted = 0;
  for (const item of items) {
    if (!item || item.retained === false || typeof item.path !== "string" || !safeScreenshotPath(item.path, screenshotsPath)) continue;
    try {
      const stat = fs.lstatSync(item.path);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      fs.unlinkSync(item.path);
      item.retained = false;
      deleted += 1;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        item.retained = false;
      }
    }
  }
  return deleted;
}

type DiskReceipt = {
  version?: unknown;
  threadId?: unknown;
  jobId?: unknown;
  machineId?: unknown;
  screenshots?: unknown;
  screenshotRetention?: unknown;
  [key: string]: unknown;
};

function readJson(file: string): DiskReceipt | undefined {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as DiskReceipt : undefined;
  } catch { return undefined; }
}

export function updatePointerIfOwned(pointerPath: string, serializedReceipt: string, owner: { jobId?: string; machineId?: string }) {
  const current = readJson(pointerPath);
  if (!current || !((owner.jobId !== undefined && current.jobId === owner.jobId)
      || (owner.machineId !== undefined && current.machineId === owner.machineId))) return false;
  fs.writeFileSync(pointerPath, serializedReceipt, { mode: 0o600 });
  return true;
}

/** Reconcile every job receipt at startup without expiring or capping retained images. */
export function sweepComputerUseScreenshots(dataRoot: string) {
  const root = path.join(dataRoot, "computer-use");
  let receiptsScanned = 0;
  let receiptsChanged = 0;
  let orphanImagesIndexed = 0;
  let seats: string[];
  try { seats = fs.readdirSync(root); } catch { return { receiptsScanned, receiptsChanged, orphanImagesIndexed }; }

  for (const seat of seats) {
    if (!/^[a-f0-9]{64}$/.test(seat)) continue;
    const seatPath = path.join(root, seat);
    try { if (!fs.lstatSync(seatPath).isDirectory()) continue; } catch { continue; }
    const machinesPath = path.join(seatPath, "machines");
    let machines: string[];
    try { machines = fs.readdirSync(machinesPath); } catch { continue; }
    for (const machine of machines) {
      if (!/^bx_[A-Za-z0-9_-]{4,64}$/.test(machine)) continue;
      const machinePath = path.join(machinesPath, machine);
      try { if (!fs.lstatSync(machinePath).isDirectory()) continue; } catch { continue; }
      const receiptPath = path.join(machinePath, "session.json");
      const receipt = readJson(receiptPath);
      if (!receipt || receipt.machineId !== machine || typeof receipt.threadId !== "string" || !Array.isArray(receipt.screenshots)) continue;
      receiptsScanned += 1;
      const screenshotsPath = path.join(machinePath, "screenshots");
      const priorCount = receipt.screenshots.length;
      let changed = reconcileScreenshotFiles(receipt.screenshots as ScreenshotRecord[], screenshotsPath);
      if (receipt.screenshotRetention !== undefined) { delete receipt.screenshotRetention; changed = true; }
      if (!changed) continue;
      try {
        const serialized = `${JSON.stringify(receipt)}\n`;
        fs.writeFileSync(receiptPath, serialized, { mode: 0o600 });
        const pointerPath = path.join(seatPath, "current.json");
        updatePointerIfOwned(pointerPath, serialized, {
          ...(typeof receipt.jobId === "string" ? { jobId: receipt.jobId } : {}), machineId: machine,
        });
        receiptsChanged += 1;
        orphanImagesIndexed += Math.max(0, receipt.screenshots.length - priorCount);
      } catch { /* Leave files intact and retry reconciliation on the next startup. */ }
    }
  }
  return { receiptsScanned, receiptsChanged, orphanImagesIndexed };
}
