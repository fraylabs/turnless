// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Screenshot fixtures use isolated filesystem state.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { buildRedactedScreenshotPipeline, decodeComputerScreenshot, deleteScreenshotFiles, MAX_JOB_SCREENSHOT_BYTES, nextScreenshotIndex, reconcileScreenshotFiles, screenshotBytes, screenshotStorageLimitExceeded, sweepComputerUseScreenshots, updatePointerIfOwned, xwdCoderPreflightCommand, type ScreenshotRecord } from "./computerUseScreenshotRetention.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const makeDir = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-shots-"));
  roots.push(root);
  const screenshots = path.join(root, "screenshots");
  fs.mkdirSync(screenshots);
  return screenshots;
};
const record = (file: string, at = "2026-10-09T00:00:00.000Z", expiresAt?: string): ScreenshotRecord => ({ at, path: file, sha256: "a".repeat(64), retained: true, ...(expiresAt ? { expiresAt } : {}) });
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

describe("computer-use screenshot job records", () => {
  it("returns only a fully decoded PNG with the configured dimensions", () => {
    const valid = makePng(1920, 1080);
    const decoded = decodeComputerScreenshot(valid, 1920, 1080);
    expect([decoded.width, decoded.height]).toEqual([1920, 1080]);
    expect(decoded.bytes.length).toBeGreaterThan(24);
    for (const invalid of ["PATH=/secret", `${valid}garbage`, makePng(1, 1)])
      expect(() => decodeComputerScreenshot(invalid, 1920, 1080)).toThrow();
    const corrupt = Buffer.from(valid, "base64");
    const corruptAt = corrupt.length - 8;
    corrupt[corruptAt] = corrupt[corruptAt]! ^ 0xff;
    expect(() => decodeComputerScreenshot(corrupt.toString("base64"), 1920, 1080)).toThrow();
  });

  it("keeps old and excess images and removes only legacy expiry metadata", () => {
    const screenshots = makeDir();
    const images = Array.from({ length: 25 }, (_, index) => {
      const file = path.join(screenshots, `${String(index + 1).padStart(3, "0")}.png`);
      fs.writeFileSync(file, `png-${index}`);
      return record(file, "2020-01-01T00:00:00.000Z", "2020-01-02T00:00:00.000Z");
    });

    expect(reconcileScreenshotFiles(images, screenshots)).toBe(true);
    expect(images).toHaveLength(25);
    expect(images.every((image) => fs.existsSync(image.path) && image.retained === true && image.expiresAt === undefined)).toBe(true);
  });

  it("keeps unindexed files after a crash and allocates a new screenshot number", () => {
    const screenshots = makeDir();
    const first = path.join(screenshots, "001.png");
    const orphan = path.join(screenshots, "009.png");
    fs.writeFileSync(first, "redacted");
    fs.writeFileSync(orphan, "also-redacted");
    const images = [record(first)];

    expect(reconcileScreenshotFiles(images, screenshots)).toBe(true);
    expect(images).toHaveLength(2);
    expect(images[1]?.path).toBe(orphan);
    expect(images[1]?.retained).toBe(true);
    expect(images[1]?.sha256).toBe(crypto.createHash("sha256").update("also-redacted").digest("hex"));
    expect(nextScreenshotIndex(screenshots, images)).toBe(10);
  });

  it("uses a stdout-only screenshot pipeline and applies masks before encoding", () => {
    const command = buildRedactedScreenshotPipeline([{ x: 10, y: 20, width: 30, height: 40 }]);
    expect(command).toContain("xwd -root -silent | MAGICK_TEMPORARY_PATH=/nonexistent-turnless-computer-use convert -limit memory 256MiB -limit map 256MiB -limit disk 0 xwd:- -fill black -stroke black -draw 'rectangle 10,20 40,60' png:- | base64 -w0");
    expect(command).not.toMatch(/mktemp|\.png\b|scrot|import -window/);
  });

  it("pixelates armed key regions in 16px blocks before drawing black masks", () => {
    const command = buildRedactedScreenshotPipeline([{ x: 10, y: 20, width: 30, height: 40 }], [{ x: 38, y: 140, width: 820, height: 750 }]);
    expect(command).toContain("xwd:- \\( +clone -crop 820x750+38+140 +repage -scale 52x47! -scale 820x750! \\) -geometry +38+140 -composite -fill black -stroke black -draw 'rectangle 10,20 40,60' png:-");
  });

  it("reports retained bytes without counting deleted or unsafe paths", () => {
    const screenshots = makeDir();
    const one = path.join(screenshots, "001.png");
    const two = path.join(screenshots, "002.png");
    fs.writeFileSync(one, "redacted-one");
    fs.writeFileSync(two, "redacted-two");
    const outside = path.join(path.dirname(screenshots), "outside.png");
    fs.writeFileSync(outside, "outside");
    expect(screenshotBytes([record(one), { ...record(two), retained: false }, record(outside)], screenshots)).toBe(Buffer.byteLength("redacted-one"));
  });

  it("accepts the exact per-job byte limit and fails loudly before exceeding it", () => {
    expect(screenshotStorageLimitExceeded(MAX_JOB_SCREENSHOT_BYTES - 8, 8)).toBe(false);
    expect(screenshotStorageLimitExceeded(MAX_JOB_SCREENSHOT_BYTES - 8, 9)).toBe(true);
  });

  it("preflights the ImageMagick XWD coder", () => {
    expect(xwdCoderPreflightCommand()).toContain("convert -list format 2>/dev/null | grep -Eq '^[[:space:]]*XWD\\*?[[:space:]]'");
    expect(xwdCoderPreflightCommand()).toContain("preflight:no_xwd_coder");
  });

  it("does not let an older job update the current seat pointer", () => {
    const screenshots = makeDir();
    const pointer = path.join(path.dirname(screenshots), "current.json");
    const current = JSON.stringify({ jobId: "job-b", machineId: "bx_jobb" });
    fs.writeFileSync(pointer, current);

    expect(updatePointerIfOwned(pointer, JSON.stringify({ jobId: "job-a", machineId: "bx_joba" }), { jobId: "job-a", machineId: "bx_joba" })).toBe(false);
    expect(fs.readFileSync(pointer, "utf8")).toBe(current);
  });

  it("reconciles every machine receipt without pruning images or replacing a different pointer", () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "computer-use-sweep-"));
    roots.push(dataRoot);
    const seat = path.join(dataRoot, "computer-use", "a".repeat(64));
    const machine = path.join(seat, "machines", "bx_old1");
    const screenshots = path.join(machine, "screenshots");
    fs.mkdirSync(screenshots, { recursive: true });
    const image = path.join(screenshots, "001.png");
    const orphan = path.join(screenshots, "002.png");
    fs.writeFileSync(image, "old-redacted-png");
    fs.writeFileSync(orphan, "orphan-redacted-png");
    const receipt = {
      version: 3, threadId: "test-thread", jobId: "job-a", machineId: "bx_old1", screenshotRetention: { maxImages: 20, ttlHours: 24 }, screenshots: [
        record(image, "2020-01-01T00:00:00.000Z", "2020-01-02T00:00:00.000Z"),
      ],
    };
    fs.writeFileSync(path.join(machine, "session.json"), JSON.stringify(receipt));
    const pointerPath = path.join(seat, "current.json");
    fs.writeFileSync(pointerPath, JSON.stringify({ jobId: "job-b", machineId: "bx_new1" }));

    expect(sweepComputerUseScreenshots(dataRoot)).toEqual({ receiptsScanned: 1, receiptsChanged: 1, orphanImagesIndexed: 1 });
    expect(fs.existsSync(image)).toBe(true);
    expect(fs.existsSync(orphan)).toBe(true);
    const updated = JSON.parse(fs.readFileSync(path.join(machine, "session.json"), "utf8"));
    expect(updated.screenshots).toHaveLength(2);
    expect(updated.screenshots[0].expiresAt).toBeUndefined();
    expect(updated.screenshotRetention).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(pointerPath, "utf8")).machineId).toBe("bx_new1");
  });

  it("unlinks only safe regular files for explicit deletion and records actual outcomes", () => {
    const screenshots = makeDir();
    const removable = path.join(screenshots, "001.png");
    const linked = path.join(screenshots, "002.png");
    const outside = path.join(path.dirname(screenshots), "outside.png");
    fs.writeFileSync(removable, "redacted");
    fs.writeFileSync(outside, "outside");
    fs.symlinkSync(outside, linked);
    const images = [record(removable), record(linked), record(outside)];

    expect(deleteScreenshotFiles(images, screenshots)).toBe(1);
    expect(fs.existsSync(removable)).toBe(false);
    expect(fs.existsSync(outside)).toBe(true);
    expect(images[0]?.retained).toBe(false);
    expect(images[1]?.retained).toBe(true);
    expect(images[2]?.retained).toBe(true);
  });
});
