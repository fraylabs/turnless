// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off globalTimers:off - the fixture checks files on disk.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: vi.fn(),
}));

import {
  DeliveredSecretStore,
  describeSecret,
  runSecretCommand,
  secretCommandEnvironment,
} from "./secretDelivery.ts";

const VALUE = "fake-Zq9x7Kp2-secret!";
const roots: string[] = [];
const scratch = () => {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "secret-delivery-")),
  );
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true });
});

describe("57-A running the local command", () => {
  it("returns stdout without its trailing newline", async () => {
    const run = await runSecretCommand(`printf '%s\\n' '${VALUE}'`);
    expect(run.ok && run.value.toString()).toBe(VALUE);
  });

  it("57-A gives a plain code and no output on a non-zero exit", async () => {
    const run = await runSecretCommand(
      `printf '%s' '${VALUE}'; printf '%s' '${VALUE}' >&2; exit 3`,
    );
    expect(run).toEqual({ ok: false, code: "command_failed" });
    expect(JSON.stringify(run)).not.toContain(VALUE);
  });

  it("S32: refuses invalid UTF-8 and preserves valid multibyte text", async () => {
    await expect(runSecretCommand("printf '\\377'")).resolves.toEqual({
      ok: false,
      code: "not_text",
    });
    const result = await runSecretCommand("printf '%s' 'été'");
    expect(result).toEqual({ ok: true, value: Buffer.from("été") });
  });

  it("57-A refuses empty and blank output", async () => {
    expect(await runSecretCommand("true")).toEqual({ ok: false, code: "empty_output" });
    expect(await runSecretCommand("printf '  \\n'")).toEqual({ ok: false, code: "empty_output" });
  });

  it("57-A stops a command that outlives the timeout, children included", async () => {
    const run = await runSecretCommand(`printf '%s' '${VALUE}'; sleep 30`, { timeoutMs: 300 });
    expect(run).toEqual({ ok: false, code: "timeout" });
  });

  it("enforces the default 30-second limit", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let settled = false;
      const run = runSecretCommand("sleep 60").then((result) => {
        settled = true;
        return result;
      });
      await vi.advanceTimersByTimeAsync(29_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const settledOnTime = settled;
      await vi.runOnlyPendingTimersAsync();
      expect(settledOnTime, "the default command deadline elapsed").toBe(true);
      await expect(run).resolves.toEqual({ ok: false, code: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("57-A refuses output over the limit", async () => {
    const run = await runSecretCommand("head -c 5000 /dev/zero | tr '\\0' a", { maxBytes: 1000 });
    expect(run).toEqual({ ok: false, code: "output_too_large" });
  });

  it("accepts output at exactly the limit", async () => {
    const run = await runSecretCommand("head -c 1000 /dev/zero | tr '\\0' a", { maxBytes: 1000 });
    expect(run.ok && run.value.length).toBe(1000);
  });
});

describe("57-A command environment", () => {
  it("passes an allowed variable to the spawned shell and omits server-only variables", async () => {
    vi.stubEnv("SECRET_DELIVERY_SERVER_ONLY", "present");
    try {
      const run = await runSecretCommand(
        'test -n "$PATH" && test -z "${SECRET_DELIVERY_SERVER_ONLY+x}" && printf allowed',
      );
      expect(run.ok && run.value.toString()).toBe("allowed");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("drops the server's own credentials and keeps only allowed variables", () => {
    expect(
      secretCommandEnvironment({
        PATH: "/usr/bin",
        HOME: "/Users/x",
        AWS_PROFILE: "p",
        TURNLESS_MCP_TOKEN: "t",
        T3CODE_HOME: "h",
        ELECTRON_RUN_AS_NODE: "1",
        SOMETHING_BEARER: "b",
        ACTAS_CUSTODY_URL: "c",
      }),
    ).toEqual({ PATH: "/usr/bin", HOME: "/Users/x" });
  });
});

describe("57-A shape", () => {
  it("lists only classes and a character count", () => {
    expect(describeSecret(Buffer.from(VALUE))).toEqual({
      length: 21,
      shape: ["digits", "lower", "upper", "symbols"],
    });
    expect(describeSecret(Buffer.from("1234"))).toEqual({ length: 4, shape: ["digits"] });
    expect(describeSecret(Buffer.from("two words"))).toEqual({
      length: 9,
      shape: ["lower", "whitespace"],
    });
    // Two bytes per character: counted once.
    expect(describeSecret(Buffer.from("é"))).toEqual({ length: 1, shape: ["symbols"] });
  });
});

describe("57-A delivered secrets at rest", () => {
  it("keeps the value only as ciphertext, readable by reveal, gone after delete", () => {
    const root = scratch();
    const store = new DeliveredSecretStore(root, "linux");
    const meta = store.add({
      label: "Fixture test key",
      from: "Fixture Owner",
      value: Buffer.from(VALUE),
    });
    expect(meta).toMatchObject({ label: "Fixture test key", length: 21 });

    for (const file of NodeFS.readdirSync(root, { recursive: true, encoding: "utf8" })) {
      const full = NodePath.join(root, file);
      if (NodeFS.statSync(full).isFile())
        expect(NodeFS.readFileSync(full).includes(VALUE)).toBe(false);
    }
    expect(JSON.stringify(store.list())).not.toContain(VALUE);
    expect(store.list().map((item) => item.id)).toEqual([meta.id]);
    expect(store.reveal(meta.id)).toBe(VALUE);

    expect(NodeFS.statSync(NodePath.join(root, "delivered")).mode & 0o777).toBe(0o700);
    expect(
      NodeFS.statSync(NodePath.join(root, "delivered", "delivered-secrets.key")).mode & 0o777,
    ).toBe(0o600);
    expect(NodeFS.statSync(NodePath.join(root, "delivered", `${meta.id}.json`)).mode & 0o777).toBe(
      0o600,
    );

    expect(store.remove(meta.id)).toBe(true);
    expect(store.list()).toEqual([]);
    expect(store.reveal(meta.id)).toBeUndefined();
    expect(store.remove(meta.id)).toBe(false);
  });

  it("184 zeros and unlinks stale write files at initialization and deletion", () => {
    const root = scratch();
    const store = new DeliveredSecretStore(root, "linux");
    const input = { label: "Fixture", from: "Fixture", value: Buffer.from(VALUE) };
    const { id } = store.add(input);
    const directory = NodePath.join(root, "delivered");
    const staged = NodePath.join(directory, `${id}.json.0123456789ab.tmp`);
    const fixture = Buffer.from("synthetic staged bytes");

    for (const clean of [
      () => new DeliveredSecretStore(root, "linux").initialize(),
      () => expect(store.remove(id)).toBe(true),
    ]) {
      NodeFS.writeFileSync(staged, fixture, { mode: 0o600 });
      const descriptor = NodeFS.openSync(staged, "r");
      try {
        clean();
        expect(NodeFS.existsSync(staged)).toBe(false);
        expect(NodeFS.readFileSync(descriptor)).toEqual(Buffer.alloc(fixture.length));
      } finally {
        NodeFS.closeSync(descriptor);
      }
    }
    expect(NodeFS.existsSync(NodePath.join(directory, `${id}.json`))).toBe(false);
  });

  it.skipIf(HostProcessPlatform.defaultValue() === "win32")(
    "184 leaves linked temporary files untouched and withholds deletion success",
    () => {
      const root = scratch();
      const store = new DeliveredSecretStore(root, "linux");
      const input = { label: "Fixture", from: "Fixture", value: Buffer.from(VALUE) };
      const target = NodePath.join(root, "unrelated");
      const directory = NodePath.join(root, "delivered");
      const fixture = Buffer.from("unrelated fixture bytes");
      NodeFS.writeFileSync(target, fixture);

      for (const link of [NodeFS.symlinkSync, NodeFS.linkSync]) {
        const { id } = store.add(input);
        const staged = NodePath.join(directory, `${id}.json.0123456789ab.tmp`);
        link(target, staged);
        try {
          store.sweep();
          expect(NodeFS.existsSync(staged)).toBe(true);
          expect(store.remove(id)).toBe(false);
          expect(NodeFS.existsSync(staged)).toBe(true);
          expect(NodeFS.readFileSync(target)).toEqual(fixture);
          expect(NodeFS.existsSync(NodePath.join(directory, `${id}.json`))).toBe(false);
        } finally {
          NodeFS.unlinkSync(staged);
        }
      }
    },
  );

  it("refuses a tampered file and an id that is a path", () => {
    const root = scratch();
    const store = new DeliveredSecretStore(root, "linux");
    const meta = store.add({ label: "x", from: "y", value: Buffer.from(VALUE) });
    const file = NodePath.join(root, "delivered", `${meta.id}.json`);
    const stored = JSON.parse(NodeFS.readFileSync(file, "utf8")) as { label: string };
    // Moving the record to another id breaks its authentication.
    const other = "sec_" + "0".repeat(24);
    NodeFS.writeFileSync(
      NodePath.join(root, "delivered", `${other}.json`),
      JSON.stringify({ ...stored, id: other }),
    );
    expect(store.reveal(other)).toBeUndefined();
    expect(store.reveal("../../etc/passwd")).toBeUndefined();
    expect(store.remove("../x")).toBe(false);
  });
});

it("refuses known interactive commands by name", async () => {
  for (const command of [
    "security",
    "osascript",
    "osacompile",
    "swiftDialog",
    "dialog",
    "cocoadialog",
  ]) {
    expect(await runSecretCommand(`${command} help`)).toEqual({
      ok: false,
      code: "refused_command",
    });
  }
});

it("excludes only secrets/delivered from Time Machine and refuses writes on failure", () => {
  const root = NodePath.join(scratch(), "secrets");
  const delivered = NodePath.join(root, "delivered");
  const spawn = vi.mocked(NodeChildProcess.spawnSync);
  const result = {
    pid: 1,
    output: [],
    stdout: Buffer.alloc(0),
    stderr: Buffer.alloc(0),
    signal: null,
  };
  const store = new DeliveredSecretStore(root, "darwin");
  const input = { label: "Fixture", from: "Fixture", value: Buffer.from(VALUE) };
  spawn.mockReturnValue({ ...result, status: 1 });
  try {
    expect(() => store.add(input)).toThrow("Could not exclude delivered secrets from Time Machine");
    expect(NodeFS.readdirSync(delivered)).toEqual([]);
    expect(spawn).toHaveBeenCalledExactlyOnceWith("/usr/bin/tmutil", ["addexclusion", delivered], {
      stdio: "ignore",
      timeout: 5_000,
    });

    spawn.mockReset().mockReturnValue({ ...result, status: 0 });
    const item = store.add(input);
    expect(spawn).toHaveBeenCalledExactlyOnceWith("/usr/bin/tmutil", ["addexclusion", delivered], {
      stdio: "ignore",
      timeout: 5_000,
    });
    expect(NodeFS.existsSync(NodePath.join(delivered, "delivered-secrets.key"))).toBe(true);
    expect(store.reveal(item.id) === VALUE).toBe(true);
  } finally {
    spawn.mockReset();
  }
});

it("retains a secret for 24 hours after Show and at most 14 days", () => {
  let now = 0;
  const root = scratch();
  const store = new DeliveredSecretStore(root, "linux", () => now);
  const first = store.add({ label: "One", from: "Fixture", value: Buffer.from(VALUE) });
  const second = store.add({ label: "Two", from: "Fixture", value: Buffer.from(VALUE) });
  const day = 24 * 60 * 60 * 1000;
  now = 3 * day;
  expect(store.reveal(first.id)).toBe(VALUE);
  now = 4 * day;
  new DeliveredSecretStore(root, "linux", () => now).initialize();
  expect(store.list().map(({ id }) => id)).toEqual([second.id]);
  now = 14 * day;
  expect(store.reveal(second.id)).toBeUndefined();
  expect(store.list()).toEqual([]);
});

it("keeps all 50 items when another delivery is refused", () => {
  const store = new DeliveredSecretStore(scratch(), "linux");
  const input = { label: "Fixture", from: "Fixture", value: Buffer.from(VALUE) };
  for (let i = 0; i < 50; i++) store.add(input);
  const before = store.list();
  expect(() => store.add(input)).toThrow();
  expect(store.list()).toEqual(before);
});

it("lists unreadable records if the key is lost and detects changed authenticated metadata", () => {
  const root = scratch();
  const store = new DeliveredSecretStore(root, "linux");
  const meta = store.add({ label: "Fixture", from: "Fixture", value: Buffer.from(VALUE) });
  const file = NodePath.join(root, "delivered", `${meta.id}.json`);
  const original = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  for (const change of [{ label: "Changed" }, { length: 1 }, { from: "Another fixture" }]) {
    NodeFS.writeFileSync(file, JSON.stringify({ ...original, ...change }));
    expect(store.reveal(meta.id), Object.keys(change)[0]).toBeUndefined();
  }
  NodeFS.writeFileSync(file, JSON.stringify(original));
  NodeFS.unlinkSync(NodePath.join(root, "delivered", "delivered-secrets.key"));
  expect(store.list()[0]).toMatchObject({ unreadable: true });
  expect(store.reveal(meta.id)).toBeUndefined();
});

it("times out even when a detached child keeps the stdout pipe open", async () => {
  const started = performance.now();
  const result = await runSecretCommand("setsid /bin/sh -c 'printf fixture; sleep 1' & wait", {
    timeoutMs: 80,
  });
  expect(result).toEqual({ ok: false, code: "timeout" });
  expect(performance.now() - started).toBeLessThan(700);
});

it("returns the fixed not_started code if the child cannot start", async () => {
  expect(
    await runSecretCommand("printf fixture", { cwd: NodePath.join(scratch(), "missing") }),
  ).toEqual({ ok: false, code: "not_started" });
});

it("hides a closed or expired value even if the encrypted file cannot be erased", () => {
  let now = 0;
  const root = scratch();
  const store = new DeliveredSecretStore(root, "linux", () => now);
  const input = { label: "Fixture", from: "Fixture seat", value: Buffer.from(VALUE) };
  const closed = store.add(input);
  const expired = store.add(input);
  const record = (id: string) => NodePath.join(root, "delivered", `${id}.json`);
  const ciphertext = NodeFS.readFileSync(record(closed.id));
  expect(store.remove(closed.id)).toBe(true);
  // Simulate an interrupted erase after the closure record reached disk.
  NodeFS.writeFileSync(record(closed.id), ciphertext);
  const denyErase = vi.spyOn(store, "remove").mockReturnValue(false);
  try {
    expect(store.reveal(closed.id)).toBeUndefined();
    now = 15 * 24 * 60 * 60 * 1000;
    expect(store.reveal(expired.id)).toBeUndefined();
    expect(store.list()).toEqual([]);
    expect(NodeFS.existsSync(record(closed.id))).toBe(true);
  } finally {
    denyErase.mockRestore();
  }
  store.sweep();
  expect(NodeFS.existsSync(NodePath.join(root, "delivered", `${closed.id}.json`))).toBe(false);
  expect(NodeFS.existsSync(NodePath.join(root, "delivered", `${expired.id}.json`))).toBe(false);
});
