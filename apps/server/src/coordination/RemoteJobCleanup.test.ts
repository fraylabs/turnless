// @effect-diagnostics globalTimers:off -- Real background-writer settlement in private Boat fixtures.
// @effect-diagnostics nodeBuiltinImport:off -- Only private Linux filesystem/process fixtures on Boat.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as cp from "node:child_process";
import { createHash } from "node:crypto";
import { afterEach, expect, it } from "vite-plus/test";
import {
  remoteJobCleanupScript,
  type RemoteCleanupInput,
  type RemoteControlKeyPin,
} from "./RemoteJobCleanup.ts";
import { remoteRunScript, remotePrepScript } from "./RemoteRun.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const publicKey = "ssh-ed25519 AAAA_SYNTHETIC_PROVIDER_PUBLIC_KEY fixture\n";
const pin: RemoteControlKeyPin = {
  exists: true,
  contentBase64: Buffer.from(publicKey).toString("base64"),
  sha256: createHash("sha256").update(publicKey).digest("hex"),
};
const key = "a".repeat(64);
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "job-wipe-")));
  roots.push(root);
  const home = path.join(root, "home");
  const tmp = path.join(root, "tmp");
  const uploads = path.join(root, "var-tmp");
  for (const dir of [home, tmp, uploads]) fs.mkdirSync(dir);
  const put = (file: string, contents = "DUMMY_ONLY_NO_SECRET") => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  };
  put(path.join(home, ".ssh", "authorized_keys"), publicKey);
  const input = {
    jobId: "rj-now",
    workdir: "project",
    cacheKey: key,
    controlKeys: pin,
    roots: { home, temporary: [tmp, uploads], uploads },
  };
  const wipe = (phase: RemoteCleanupInput["phase"], overrides: Partial<RemoteCleanupInput> = {}) =>
    cp.spawnSync("bash", ["-c", remoteJobCleanupScript({ ...input, phase, ...overrides })], {
      env: { ...process.env, HOME: home },
      encoding: "utf8",
      timeout: 10_000,
    });
  return { root, home, tmp, uploads, put, input, wipe };
}

it("removes old job data at start, retains only declared caches and exact current uploads", () => {
  const f = fixture();
  const leftovers = [
    path.join(f.home, ".claude.json"),
    path.join(f.home, ".npmrc"),
    path.join(f.home, ".ssh", "id_rsa"),
    path.join(f.home, ".config", "fixture", "marker"),
    path.join(f.home, "work", "old", ".env"),
    path.join(f.home, "work", ".log-old"),
    path.join(f.home, "work", ".done-old"),
    path.join(f.home, "work", ".hidden", "marker"),
    path.join(f.tmp, "marker"),
    path.join(f.uploads, "old-upload"),
  ];
  for (const file of leftovers) f.put(file);
  const caches = [
    path.join(f.home, ".npm", "_cacache", "marker"),
    path.join(f.home, ".npm", "_npx", "marker"),
    path.join(f.home, ".cache", "pnpm", "marker"),
    path.join(f.home, ".nvm", "versions", "marker"),
    path.join(f.home, ".local", "bin", "uv"),
  ];
  for (const file of caches) f.put(file);
  const uploads = [
    "turnless-src-rj-now.tgz",
    "turnless-run-rj-now.sh",
    "turnless-prep-rj-now.sh",
  ].map((x) => path.join(f.uploads, x));
  for (const file of uploads) f.put(file);
  const result = f.wipe("start");
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  for (const file of leftovers) expect(fs.existsSync(file), file).toBe(false);
  for (const file of [...caches, ...uploads]) expect(fs.existsSync(file), file).toBe(true);
  expect(fs.readFileSync(path.join(f.home, ".ssh", "authorized_keys"), "utf8")).toBe(publicKey);
});

it("removes read-only build directories without following links or widening permissions", () => {
  const f = fixture();
  const readonly = path.join(f.home, "work", "old", "node_modules", "readonly-cache");
  f.put(path.join(readonly, "nested", "marker"));
  fs.chmodSync(path.join(readonly, "nested"), 0o500);
  fs.chmodSync(readonly, 0o500);
  const outside = path.join(f.root, "outside");
  f.put(path.join(outside, "sentinel"));
  fs.mkdirSync(path.join(f.home, "work", "old", "linked"), { recursive: true });
  fs.symlinkSync(outside, path.join(f.home, "work", "old", "linked", "outside"));

  const result = f.wipe("start");

  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  expect(fs.existsSync(path.join(f.home, "work"))).toBe(false);
  expect(fs.readFileSync(path.join(outside, "sentinel"), "utf8")).toBe("DUMMY_ONLY_NO_SECRET");
});

it("moves dependency/build/toolchain caches out of sources and restores them for the next build", () => {
  const f = fixture();
  fs.mkdirSync(path.join(f.home, "work", "project"), { recursive: true });
  expect(f.wipe("restore").status).toBe(0);
  for (const name of [
    "node_modules/fixture/index.js",
    "target/debug/fixture",
    ".cache/task-laws/toolchain/bin/bend",
  ])
    f.put(path.join(f.home, "work", "project", name));
  f.put(path.join(f.home, "work", "project", ".env"));
  f.put(path.join(f.home, "work", ".log-rj-now"));
  f.put(
    path.join(f.home, ".ssh", "authorized_keys"),
    publicKey + "ssh-ed25519 AAAA_UNWANTED_TEST_KEY appended\n",
  );
  const end = f.wipe("end");
  expect(end.status).toBe(0);
  expect(end.stdout).toContain('"controlKeysRestored":true');
  expect(fs.existsSync(path.join(f.home, "work"))).toBe(false);
  expect(fs.readFileSync(path.join(f.home, ".ssh", "authorized_keys"), "utf8")).toBe(publicKey);
  expect(f.wipe("start", { jobId: "rj-next" }).status).toBe(0);
  fs.mkdirSync(path.join(f.home, "work", "project"), { recursive: true });
  const restored = f.wipe("restore", { jobId: "rj-next" });
  expect(restored.status).toBe(0);
  expect(restored.stdout).toContain('"cacheRestored":3');
  for (const name of [
    "node_modules/fixture/index.js",
    "target/debug/fixture",
    ".cache/task-laws/toolchain/bin/bend",
  ])
    expect(fs.existsSync(path.join(f.home, "work", "project", name))).toBe(true);
  expect(fs.existsSync(path.join(f.home, "work", "project", ".env"))).toBe(false);
});

it("cleans skipped end-of-job state at the next start, including stopped/cancelled job leftovers", () => {
  const f = fixture();
  fs.mkdirSync(path.join(f.home, "work", "project"), { recursive: true });
  expect(f.wipe("restore").status).toBe(0);
  f.put(path.join(f.home, "work", "project", "node_modules", "cached"));
  f.put(path.join(f.home, "work", "project", "cancelled-output"));
  f.put(path.join(f.home, ".claude.json"));
  f.put(path.join(f.tmp, "cancelled"));
  f.put(path.join(f.uploads, "cancelled"));
  const start = f.wipe("start", { jobId: "rj-next" });
  expect(start.status).toBe(0);
  expect(fs.existsSync(path.join(f.home, "work"))).toBe(false);
  expect(fs.existsSync(path.join(f.home, ".claude.json"))).toBe(false);
  expect(fs.readdirSync(f.tmp)).toEqual([]);
  expect(fs.readdirSync(f.uploads)).toEqual([]);
  fs.mkdirSync(path.join(f.home, "work", "project"), { recursive: true });
  expect(f.wipe("restore", { jobId: "rj-next" }).status).toBe(0);
  expect(fs.existsSync(path.join(f.home, "work", "project", "node_modules", "cached"))).toBe(true);
});

it("does not follow redirected cache or SSH paths into other data", () => {
  const f = fixture();
  const outside = path.join(f.root, "outside");
  f.put(path.join(outside, "sentinel"));
  fs.mkdirSync(path.join(f.home, ".cache"));
  fs.symlinkSync(outside, path.join(f.home, ".cache", "pnpm"));
  fs.rmSync(path.join(f.home, ".ssh"), { recursive: true });
  fs.symlinkSync(outside, path.join(f.home, ".ssh"));
  expect(f.wipe("start").status).toBe(0);
  expect(fs.existsSync(path.join(outside, "sentinel"))).toBe(true);
  expect(fs.existsSync(path.join(f.home, ".cache", "pnpm"))).toBe(false);
  expect(fs.readFileSync(path.join(f.home, ".ssh", "authorized_keys"), "utf8")).toBe(publicKey);
});

it("refuses late cleanup if a newer job owns the source, leaving its data intact", () => {
  const f = fixture();
  fs.mkdirSync(path.join(f.home, "work", "project"), { recursive: true });
  expect(f.wipe("restore", { jobId: "rj-new" }).status).toBe(0);
  const file = path.join(f.home, "work", "project", "keep");
  f.put(file);
  const result = f.wipe("end");
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("successor job owns");
  expect(fs.readFileSync(file, "utf8")).toBe("DUMMY_ONLY_NO_SECRET");
});

it("ignores a reused unrelated PID at start but never kills it during end cleanup", () => {
  const f = fixture();
  f.put(
    path.join(f.home, ".turnless-remote-process.json"),
    JSON.stringify({ version: 1, jobId: "rj-now", pid: process.pid, group: process.pid }),
  );
  const file = path.join(f.home, "keep");
  f.put(file);
  const result = f.wipe("end");
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("ownership is uncertain");
  expect(fs.existsSync(file)).toBe(true);
  const start = f.wipe("start");
  expect(start.status).toBe(0);
  expect(start.stdout).toContain('"staleProcessRecord":true');
  expect(fs.existsSync(file)).toBe(false);
  expect(() => process.kill(process.pid, 0)).not.toThrow();
});

it("kills background command writers when the main command exits", async () => {
  const f = fixture();
  const source = path.join(f.home, "work", "project");
  fs.mkdirSync(source, { recursive: true });
  const script = path.join(f.uploads, "turnless-run-rj-now.sh");
  f.put(
    script,
    remoteRunScript(
      "rj-now",
      "project",
      '(sleep 0.5; echo late > "$HOME/late-marker") &\nprintf done',
    ),
  );
  const result = cp.spawnSync("bash", [script], {
    env: { ...process.env, HOME: f.home },
    encoding: "utf8",
    timeout: 3000,
  });
  expect(result.status).toBe(0);
  await new Promise((resolve) => setTimeout(resolve, 700));
  expect(fs.existsSync(path.join(f.home, "late-marker"))).toBe(false);
  expect(fs.readFileSync(path.join(f.home, "work", ".done-rj-now"), "utf8")).toMatch(/^0 /);
});

it("prepares a new source only after start wipe, then restores its declared dependency cache", () => {
  const f = fixture();
  const source = path.join(f.root, "uploaded");
  fs.mkdirSync(source);
  f.put(path.join(source, "source.txt"), "fresh source");
  f.put(path.join(f.home, ".claude.json"));
  const archive = path.join(f.uploads, "turnless-src-rj-now.tgz");
  expect(cp.spawnSync("tar", ["-czf", archive, "-C", source, "source.txt"]).status).toBe(0);
  const script = remotePrepScript("rj-now", "project", f.uploads, {
    cacheKey: key,
    controlKeys: pin,
    roots: f.input.roots,
  });
  const result = cp.spawnSync("bash", ["-c", script], {
    env: { ...process.env, HOME: f.home },
    encoding: "utf8",
    timeout: 5000,
  });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('"phase":"start"');
  expect(result.stdout).toContain("prepared: job files wiped");
  expect(fs.readFileSync(path.join(f.home, "work", "project", "source.txt"), "utf8")).toBe(
    "fresh source",
  );
  expect(fs.existsSync(path.join(f.home, ".claude.json"))).toBe(false);
  expect(fs.existsSync(archive)).toBe(false);
});

it("runs cleanup with isolated system Python even if job files shadow standard-library modules", () => {
  const f = fixture();
  f.put(
    path.join(f.home, "json.py"),
    "raise RuntimeError('untrusted job module must not execute')",
  );
  const result = cp.spawnSync(
    "bash",
    ["-c", remoteJobCleanupScript({ ...f.input, phase: "start" })],
    { env: { ...process.env, HOME: f.home, PYTHONPATH: f.home }, encoding: "utf8", timeout: 5000 },
  );
  expect(result.status).toBe(0);
  expect(fs.existsSync(path.join(f.home, "json.py"))).toBe(false);
});

it("keeps the pinned authorized_keys inode when the key is unchanged", () => {
  const f = fixture();
  const before = fs.statSync(path.join(f.home, ".ssh", "authorized_keys")).ino;
  expect(f.wipe("start").status).toBe(0);
  expect(fs.statSync(path.join(f.home, ".ssh", "authorized_keys")).ino).toBe(before);
});

it("skips the exact .ascii control-plane path without opening or traversing it", () => {
  const f = fixture();
  const control = path.join(f.home, ".ascii");
  const nested = path.join(control, "unknown-control-file");
  f.put(nested);
  f.put(path.join(f.home, ".ascii-other", "remove"));
  const before = fs.statSync(control).ino;
  fs.chmodSync(control, 0);
  try {
    const result = f.wipe("start");
    expect(result.status).toBe(0);
    expect(fs.statSync(control).ino).toBe(before);
    expect(fs.statSync(control).mode & 0o777).toBe(0);
    expect(fs.existsSync(path.join(f.home, ".ascii-other"))).toBe(false);
  } finally {
    fs.chmodSync(control, 0o700);
  }
  expect(fs.existsSync(nested)).toBe(true);
  fs.rmSync(control, { recursive: true });
  const outside = path.join(f.root, "outside-control");
  f.put(path.join(outside, "sentinel"));
  fs.symlinkSync(outside, control);
  expect(f.wipe("end").status).toBe(0);
  expect(fs.lstatSync(control).isSymbolicLink()).toBe(true);
  expect(fs.existsSync(path.join(outside, "sentinel"))).toBe(true);
});

it("restores pinned public keys if authorized_keys was replaced by a directory", () => {
  const f = fixture();
  const target = path.join(f.home, ".ssh", "authorized_keys");
  fs.rmSync(target);
  f.put(path.join(target, "junk"));
  const result = f.wipe("start");
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('"controlKeysRestored":true');
  expect(fs.statSync(target).isFile()).toBe(true);
  expect(fs.readFileSync(target, "utf8")).toBe(publicKey);
});

it("refuses a genuinely live previous job script before the start wipe", async () => {
  const f = fixture();
  const script = path.join(f.uploads, "turnless-run-rj-old.sh");
  f.put(script, "read -r keep_open\n");
  const child = cp.spawn("bash", [script], { stdio: ["pipe", "ignore", "ignore"] });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    f.put(
      path.join(f.home, ".turnless-remote-process.json"),
      JSON.stringify({ version: 1, jobId: "rj-old", pid: child.pid }),
    );
    const sentinel = path.join(f.home, "keep");
    f.put(sentinel);
    const result = f.wipe("start");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("previous job process is still alive");
    expect(fs.existsSync(sentinel)).toBe(true);
    expect(() => process.kill(child.pid!, 0)).not.toThrow();
  } finally {
    child.stdin.end();
    child.kill("SIGTERM");
  }
});

it("evicts build caches down to the newest three keys at start", () => {
  const f = fixture();
  const pool = path.join(f.home, ".cache", "turnless-remote", "build");
  const keys = ["a", "b", "c", "d"].map((letter) => letter.repeat(64));
  for (const [index, cacheKey] of keys.entries()) {
    const folder = path.join(pool, cacheKey);
    f.put(path.join(folder, "target", "dummy-build"));
    fs.utimesSync(folder, index + 1, index + 1);
  }
  const result = f.wipe("start", { cacheKey: "e".repeat(64) });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('"cacheEvicted":1');
  expect(fs.readdirSync(pool).sort()).toEqual(keys.slice(1));
  // Reusing the oldest retained key makes it recent and preserves it.
  expect(f.wipe("start", { cacheKey: keys[1]! }).status).toBe(0);
  expect(fs.readdirSync(pool).sort()).toEqual(keys.slice(1));
});

it("keeps the declared configuration needed to resolve default toolchains", () => {
  const f = fixture();
  const config = [".rustup/settings.toml", ".cargo/env", ".nvm/alias/default"];
  for (const name of config) f.put(path.join(f.home, name));
  f.put(path.join(f.home, ".cargo", "credentials.toml"));
  expect(f.wipe("start").status).toBe(0);
  for (const name of config) expect(fs.existsSync(path.join(f.home, name)), name).toBe(true);
  expect(fs.existsSync(path.join(f.home, ".cargo", "credentials.toml"))).toBe(false);
});
