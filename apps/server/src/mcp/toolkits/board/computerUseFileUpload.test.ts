// @effect-diagnostics nodeBuiltinImport:off - Validate generated shell scripts and exercise their desktop-window checks with command stubs.
import { expect, it } from "@effect/vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SECRET_FILE } from "./computerUpload.ts";
import {
  buildComputerUploadDragCommand,
  buildComputerUploadFileManagerCommand,
  buildComputerUploadChooserCommand,
  buildComputerUploadSelectionCommand,
  executeComputerUploadChooserOrFallback,
  computerUploadChooserFailure,
  computerUploadFileManagerWindow,
  computerUploadDisplay,
  isAllowedComputerUploadPath,
} from "./computerUseFileUpload.ts";

it("allows ordinary files under the Boat user's home and rejects secret paths", () => {
  expect(isAllowedComputerUploadPath("/home/user/hr/example-game.zip")).toBe(true);
  expect(isAllowedComputerUploadPath("/home/user/.env")).toBe(false);
  for (const name of ["config.local.json", "customer-CREDENTIAL.md", "backup-recovery-codes.txt", ".envproduction"]) {
    expect(isAllowedComputerUploadPath(`/home/user/${name}`)).toBe(false);
  }
  for (const name of ["src/recovery/encode.ts", "docs/disaster-recovery/barcode.png", ".env-samples/readme.md", "credentials-guide/README.md"]) {
    expect(isAllowedComputerUploadPath(`/home/user/${name}`)).toBe(true);
  }
  expect(isAllowedComputerUploadPath("/home/user/../root/secret.zip")).toBe(false);
  expect(isAllowedComputerUploadPath("/etc/hostname")).toBe(false);
  expect(isAllowedComputerUploadPath("/home/user/hr/\u0000.zip")).toBe(false);
});

it("matches sensitive names using the shared shell expression", () => {
  for (const name of ["config.local.json", "customer-CREDENTIAL.md", "backup-recovery-codes.txt", ".envproduction", "photo.png"]) {
    const value = `/home/user/${name}`;
    const grep = spawnSync("grep", ["-Eiq", "--", SECRET_FILE.source], {input:value});
    expect(grep.status === 0).toBe(SECRET_FILE.test(value));
  }
});

it("builds a chooser-only OS-input command without exposing paths in its output", () => {
  const command = buildComputerUploadChooserCommand({
    path: "/home/user/hr/example-game.zip",
    profile: "turnless-cu-site-0123456789abcdef01234567",
    x: 640,
    y: 420,
  });
  expect(() => execFileSync("bash", ["-n", "-c", command])).not.toThrow();
  expect(command).toContain("upload_chooser_not_open");
  expect(command).toContain("upload_chooser_ready|%s");
  expect(command).toContain('Open|"Open File"|"Open Files"');
  expect(command).toContain("[ \"$wid\" != \"$chrome_window\" ]");
  expect(command).not.toContain("upload_file_selected");
  expect(computerUploadDisplay("upload_chooser_ready|:0.0")).toBe(":0.0");
  expect(computerUploadDisplay("/home/user/hr/example-game.zip")).toBeUndefined();
});

it("uses the file-manager fallback after the expected nonzero chooser-miss result", async () => {
  const chooserFailure = Object.assign(new Error("desktop command exited 31"), {
    exitCode: 31,
    stdoutTail: "upload_chooser_not_open",
  });
  expect(computerUploadChooserFailure(chooserFailure)).toEqual({
    exitCode: 31,
    stdoutTail: "upload_chooser_not_open",
  });
  expect(computerUploadChooserFailure(Object.assign(new Error("desktop command exited 31"), {
    exitCode: 31,
    stdoutTail: "some_other_failure",
  }))).toBeUndefined();
  const wrappedBoatChooserFailure = Object.assign(new Error("desktop command exited 1"), {
    exitCode: 1,
    stdoutTail: "upload_chooser_not_open",
  });
  expect(computerUploadChooserFailure(wrappedBoatChooserFailure)).toEqual({
    exitCode: 1,
    stdoutTail: "upload_chooser_not_open",
  });
  expect(computerUploadChooserFailure(Object.assign(new Error("desktop command exited 1"), {
    exitCode: 1,
    stdoutTail: "another_command_failed",
  }))).toBeUndefined();

  let fallbackCalls = 0;
  const recorded: unknown[] = [];
  const result = await executeComputerUploadChooserOrFallback({
    chooser: async () => { throw wrappedBoatChooserFailure; },
    fallback: async () => { fallbackCalls += 1; return "upload_file_manager_opened"; },
    onChooserFailure: (failure) => recorded.push(failure),
  });
  expect(result).toEqual({ kind: "fallback", output: "upload_file_manager_opened" });
  expect(fallbackCalls).toBe(1);
  expect(recorded).toEqual([{ exitCode: 1, stdoutTail: "upload_chooser_not_open" }]);
});

it("does not hide unexpected chooser command failures behind the fallback", async () => {
  let fallbackCalls = 0;
  await expect(executeComputerUploadChooserOrFallback({
    chooser: async () => { throw Object.assign(new Error("desktop command exited 30"), { exitCode: 30, stdoutTail: "managed_chrome_not_active" }); },
    fallback: async () => { fallbackCalls += 1; return "upload_file_manager_opened"; },
    onChooserFailure: () => undefined,
  })).rejects.toThrow("desktop command exited 30");
  expect(fallbackCalls).toBe(0);
});

it("keeps a successful native chooser on the direct private-input path", async () => {
  let fallbackCalls = 0;
  const result = await executeComputerUploadChooserOrFallback({
    chooser: async () => "upload_chooser_ready|:0.0",
    fallback: async () => { fallbackCalls += 1; return "upload_file_manager_opened"; },
    onChooserFailure: () => undefined,
  });
  expect(result).toEqual({ kind: "chooser", display: ":0.0" });
  expect(fallbackCalls).toBe(0);
});

it("confirms selection only after the native chooser closes back to the managed browser", () => {
  const command = buildComputerUploadSelectionCommand("turnless-cu-site-0123456789abcdef01234567");
  expect(() => execFileSync("bash", ["-n", "-c", command])).not.toThrow();
  expect(command).toContain("upload_selection_unconfirmed");
  expect(command).toContain("seq 1 50");
  expect(command).toContain("chooser_title=$(xdotool getwindowname");
  expect(command).toContain("upload_file_selected");
  expect(() => buildComputerUploadSelectionCommand("not-a-managed-profile")).toThrow("invalid computer upload profile");
});

it("opens the requested safe file folder beside the managed browser for visual drag and drop", () => {
  const command = buildComputerUploadFileManagerCommand({
    path: "/home/user/hr/example-game.zip",
    profile: "turnless-cu-site-0123456789abcdef01234567",
  });
  expect(() => execFileSync("bash", ["-n", "-c", command])).not.toThrow();
  expect(command).toContain("upload_file_manager_opened");
  expect(command).toContain("managed_chrome_not_active");
  expect(command).toContain("windowmove");
  expect(() => buildComputerUploadFileManagerCommand({ path: "/home/user/.env" })).toThrow("invalid computer upload request");
});

it("retains only a validated numeric Chrome client window from the fallback reply", () => {
  expect(computerUploadFileManagerWindow("upload_file_manager_opened|77")).toBe(77);
  for (const reply of ["upload_file_manager_opened", "upload_file_manager_opened|0",
    "upload_file_manager_opened|4294967296", "upload_file_manager_opened|77; echo unsafe",
    "upload_file_manager_opened|77\nextra output"]) {
    expect(computerUploadFileManagerWindow(reply)).toBeUndefined();
  }
  expect(() => buildComputerUploadDragCommand({ targetWindowId: -1,
    sourceX: 293, sourceY: 300, targetX: 1250, targetY: 638 })).toThrow();
});

it("resolves a no-PID target only through the saved Chrome window and rejects unsafe alternatives before dragging", () => {
  const command = buildComputerUploadDragCommand({
    profile: "turnless-cu-site-0123456789abcdef01234567",
    targetWindowId: 77, sourceX: 293, sourceY: 300, targetX: 1250, targetY: 638,
  });
  const bin = mkdtempSync(join(tmpdir(), "computer-upload-target-test-"));
  try {
    writeFileSync(join(bin, "xdotool"), [
      "#!/bin/sh",
      'echo "$1" >> "$TEST_TRACE"',
      'case "$1" in',
      '  mousemove) echo "$3" > "$TEST_POINTER";;',
      '  getmouselocation) if [ "$(cat "$TEST_POINTER")" -lt 780 ]; then echo WINDOW=50; else echo "WINDOW=${TEST_TARGET_WINDOW:-99}"; fi;;',
      '  getwindowpid) case "$2" in 50) echo 100;; 77) [ "${TEST_SAVED_MISSING:-0}" = 0 ] || exit 1; echo 200;; 88) echo 300;; *) exit 1;; esac;;',
      '  getwindowgeometry) printf "X=0\nY=40\nWIDTH=%s\nHEIGHT=940\n" "${TEST_CHROME_WIDTH:-1920}";;',
      '  *) exit 0;;',
      'esac',
    ].join("\n"));
    chmodSync(join(bin, "xdotool"), 0o755);
    writeFileSync(join(bin, "ps"), [
      "#!/bin/sh",
      'pid=""; field=""; while [ "$#" -gt 0 ]; do case "$1" in -p) pid=$2; shift 2;; -o) field=$2; shift 2;; *) shift;; esac; done',
      'case "$field:$pid" in',
      '  comm=:100) echo thunar;;',
      '  comm=:200|comm=:300) echo chrome;;',
      '  args=:200) echo "chrome --user-data-dir=/dev/shm/${TEST_PROFILE:-turnless-cu-site-0123456789abcdef01234567}";;',
      '  args=:300) echo "chrome --user-data-dir=/home/user/unmanaged";;',
      '  ppid=:*) echo 1;;',
      'esac',
    ].join("\n"));
    chmodSync(join(bin, "ps"), 0o755);
    const trace = join(bin, "trace");
    const env = { ...process.env, DISPLAY: ":99", PATH: `${bin}:${process.env.PATH ?? ""}`,
      TEST_TRACE: trace, TEST_POINTER: join(bin, "pointer") };
    const run = (extra: Record<string, string>) => {
      writeFileSync(trace, "");
      return spawnSync("bash", ["-c", command], { env: { ...env, ...extra }, encoding: "utf8" });
    };
    const success = run({});
    expect(success.status).toBe(0);
    expect(success.stdout.trim()).toBe("upload_file_dropped");
    expect(readFileSync(trace, "utf8")).toContain("mousedown");
    for (const [extra, marker] of [
      [{ TEST_CHROME_WIDTH: "900" }, "upload_drag_target_invalid"],
      [{ TEST_CHROME_WIDTH: "bad" }, "upload_drag_target_invalid"],
      [{ TEST_SAVED_MISSING: "1" }, "upload_drag_target_invalid"],
      [{ TEST_PROFILE: "unmanaged" }, "managed_chrome_not_active"],
      [{ TEST_TARGET_WINDOW: "88" }, "managed_chrome_not_active"],
    ] as const) {
      const failure = run(extra);
      expect(failure.status).toBe(37);
      expect(failure.stdout.trim()).toBe(marker);
      expect(readFileSync(trace, "utf8")).not.toContain("mousedown");
    }
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

it("only drags from the left file-manager window into the managed browser", () => {
  const command = buildComputerUploadDragCommand({
    profile: "turnless-cu-site-0123456789abcdef01234567",
    sourceX: 420,
    sourceY: 310,
    targetX: 1250,
    targetY: 638,
  });
  expect(() => execFileSync("bash", ["-n", "-c", command])).not.toThrow();
  expect(command).toContain("upload_drag_source_invalid");
  expect(command).toContain("managed_chrome_not_active");
  expect(command).toContain("trap drag_cleanup EXIT HUP INT TERM");
  expect(command).toContain("upload_file_dropped");
  expect(() => buildComputerUploadDragCommand({ sourceX: 790, sourceY: 310, targetX: 1250, targetY: 638 })).toThrow("invalid computer upload drag request");
  expect(() => buildComputerUploadDragCommand({ sourceX: 420, sourceY: 310, targetX: 700, targetY: 638 })).toThrow("invalid computer upload drag request");
});

it("accepts a visible source inside the active file manager when pointer hit-testing returns another window", () => {
  const command = buildComputerUploadDragCommand({
    profile: "turnless-cu-site-0123456789abcdef01234567",
    sourceX: 293,
    sourceY: 300,
    targetX: 1250,
    targetY: 638,
  });
  const bin = mkdtempSync(join(tmpdir(), "computer-upload-window-test-"));
  try {
    const xdotool = join(bin, "xdotool");
    writeFileSync(xdotool, [
      "#!/bin/sh",
      'case "$1" in',
      "  getactivewindow) echo 42;;",
      "  getmouselocation) printf 'X=0\\nY=0\\nSCREEN=0\\nWINDOW=99\\n';;",
      "  getwindowpid) if [ \"$2\" = 42 ]; then echo 100; else echo 200; fi;;",
      '  getwindowgeometry) printf "WINDOW=42\\nX=0\\nY=40\\nWIDTH=%s\\nHEIGHT=980\\nSCREEN=0\\n" "${TEST_MANAGER_WIDTH:-780}";;',
      "  *) exit 0;;",
      "esac",
      "",
    ].join("\n"));
    chmodSync(xdotool, 0o755);
    const ps = join(bin, "ps");
    writeFileSync(ps, [
      "#!/bin/sh",
      'pid=""; field=""; while [ "$#" -gt 0 ]; do case "$1" in -p) pid=$2; shift 2;; -o) field=$2; shift 2;; *) shift;; esac; done',
      'case "$field:$pid" in',
      "  comm=:100) echo thunar;;",
      "  comm=:200) echo chrome;;",
      "  ppid=:*) echo 1;;",
      '  args=:200) echo "chrome --user-data-dir=/dev/shm/turnless-cu-site-0123456789abcdef01234567";;',
      "esac",
      "",
    ].join("\n"));
    chmodSync(ps, 0o755);

    const env = { ...process.env, DISPLAY: ":99", PATH: `${bin}:${process.env.PATH ?? ""}` };
    const output = execFileSync("bash", ["-c", command], { env, encoding: "utf8" }).trim();
    expect(output).toBe("upload_file_dropped");

    expect(() => execFileSync("bash", ["-c", command], {
      env: { ...env, TEST_MANAGER_WIDTH: "200" },
      encoding: "utf8",
      stdio: "pipe",
    })).toThrow(/upload_drag_source_invalid/);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});


it("initiates near the source and moves a held drag through the target before releasing", () => {
  const command = buildComputerUploadDragCommand({ sourceX: 293, sourceY: 300, targetX: 1250, targetY: 638 });
  const bin = mkdtempSync(join(tmpdir(), "computer-upload-motion-test-"));
  try {
    writeFileSync(join(bin, "xdotool"), [
      "#!/bin/sh",
      'echo "$*" >> "$TEST_TRACE"',
      'case "$1" in',
      ' getmouselocation) echo WINDOW=50;;',
      ' getwindowpid) if [ "$(cat "$TEST_POINTER")" -lt 780 ]; then echo 100; else echo 200; fi;;',
      ' mousedown) touch "$TEST_HELD";;',
      ' mouseup) rm -f "$TEST_HELD";;',
      ' mousemove) echo "$3" > "$TEST_POINTER"; if [ -f "$TEST_HELD" ] && [ "${TEST_FAIL_MOTION:-0}" = 1 ] && [ "$3" -gt 780 ]; then exit 43; fi;;',
      'esac',
    ].join("\n"));
    writeFileSync(join(bin, "ps"), [
      "#!/bin/sh",
      'case "$*" in *100*comm=*) echo nautilus;; *200*comm=*) echo chrome;; *ppid=*) echo 1;; esac',
    ].join("\n"));
    // Record pacing without making this protocol-sequence test wait in real time.
    writeFileSync(join(bin, "sleep"), '#!/bin/sh\necho "sleep $1" >> "$TEST_TRACE"\n');
    for (const name of ["xdotool", "ps", "sleep"]) chmodSync(join(bin, name), 0o755);
    const trace = join(bin, "trace");
    const held = join(bin, "held");
    const env = { ...process.env, DISPLAY: ":99", PATH: `${bin}:${process.env.PATH ?? ""}`,
      TEST_TRACE: trace, TEST_POINTER: join(bin, "pointer"), TEST_HELD: held };
    const success = spawnSync("bash", ["-c", command], { env, encoding: "utf8" });
    expect(success.status).toBe(0);
    expect(success.stdout.trim()).toBe("upload_file_dropped");
    const actions = readFileSync(trace, "utf8").trim().split("\n");
    const down = actions.indexOf("mousedown 1");
    const up = actions.indexOf("mouseup 1");
    const drag = actions.slice(down + 1, up);
    const moves = drag.filter((line) => line.startsWith("mousemove")).map((line) => line.split(" ").slice(2).map(Number));
    // Unlike the old direct warp, the first motion can initiate DND inside Files.
    expect(moves[0]![0]).toBeLessThan(780);
    expect(Math.abs(moves[0]![0]! - 293)).toBeGreaterThan(8);
    expect(Math.abs(moves[0]![0]! - 293)).toBeLessThanOrEqual(32);
    expect(moves.filter(([x]) => x! >= 780).length).toBeGreaterThan(2);
    expect(moves.at(-1)).toEqual([1250, 638]);
    for (let i = 1; i < moves.length; i++) {
      expect(Math.abs(moves[i]![0]! - moves[i - 1]![0]!)).toBeLessThanOrEqual(48);
      expect(Math.abs(moves[i]![1]! - moves[i - 1]![1]!)).toBeLessThanOrEqual(48);
    }
    expect(drag[0]).toBe("sleep 0.25");
    expect(drag[2]).toBe("sleep 0.25");
    expect(drag.filter((line) => line === "sleep 0.04").length).toBe(moves.length - 1);
    expect(drag.at(-1)).toBe("sleep 0.25");

    writeFileSync(trace, "");
    const failure = spawnSync("bash", ["-c", command], { env: { ...env, TEST_FAIL_MOTION: "1" }, encoding: "utf8" });
    expect(failure.status).toBe(43);
    expect(failure.stdout).not.toContain("upload_file_dropped");
    expect(readFileSync(trace, "utf8")).toContain("mouseup 1");
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});
