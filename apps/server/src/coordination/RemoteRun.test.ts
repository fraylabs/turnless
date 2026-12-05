// @effect-diagnostics nodeBuiltinImport:off - the heredoc test runs the real script with bash.
// @effect-diagnostics globalDate:off globalTimers:off - polls a real child process, outside any Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

// One test makes the upload folder fail to create; every other call is the real one.
vi.mock("node:fs", async (load) => {
  const actual = await load<typeof import("node:fs")>();
  return { ...actual, mkdirSync: vi.fn(actual.mkdirSync) };
});

import {
  completeInventoryHasMachine,
  completeInventoryObservation,
  boatNewFailure,
  createRemoteRunner,
  remoteJobCanWake,
  jobErrorText,
  createRemoteJobStartupReconciler,
  checkpointRemoteLog,
  missingRemoteResultMessage,
  REMOTE_RESULT_GRACE_MS,
  remoteResultDeadline,
  readSavedJob,
  reconcileAbandonedRemoteJobs,
  settleReviewingJob,
  observeEphemeralComputerMachineById,
  desktopCommandFailureDetails,
  normalizeBoatDesktopCommandFailure,
  oversizedCachedSnapshotBase,
  privateInputSshCommand,
  remotePrepScript,
  remoteRunScript,
  quoteBoatBashScript,
  stopEphemeralComputerMachineById,
  safeUploadDirectory,
  uploadList,
  type RemoteJob,
  type RemoteRunner,
  type EphemeralComputerMachineEvent,
} from "./RemoteRun.ts";
import { REVIEW_MODEL, writeReview } from "./ReviewRun.ts";
import { workspacePath } from "./workspaceDir.ts";

const previousWorkspaceDir = process.env.TURNLESS_WORKSPACE_DIR;

const cleanupFixture = (home: string, uploads: string) => ({
  cacheKey: "f".repeat(64),
  controlKeys: {
    exists: false,
    contentBase64: "",
    sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  },
  roots: { home, uploads, temporary: [uploads] },
});

/** Job scripts run on Linux machines; macOS has no `setsid`, so local runs get one on PATH. */
const jobScriptPath = (root: string) => {
  if (process.platform !== "darwin") return process.env.PATH;
  const bin = NodePath.join(root, "linux-bin");
  NodeFS.mkdirSync(bin, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(bin, "setsid"),
    '#!/usr/bin/perl\nuse POSIX;\nPOSIX::setsid();\nexec @ARGV or die "setsid: $!\\n";\n',
    { mode: 0o755 },
  );
  return `${bin}:${process.env.PATH}`;
};

describe("remote jobs", () => {
  it("waits for the requested runtime plus a bounded result-publication grace", () => {
    const startedAt = 1_000;
    expect(remoteResultDeadline(startedAt, 50)).toBe(
      startedAt + 50 * 60_000 + REMOTE_RESULT_GRACE_MS,
    );
    expect(REMOTE_RESULT_GRACE_MS).toBe(5 * 60_000);
  });

  it("checkpoints partial logs and distinguishes missing results from a confirmed lost machine", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "remote-log-checkpoint-"));
    const job: RemoteJob = {
      id: "rj-log-checkpoint",
      product: "demo",
      dir: root,
      command: "make",
      size: "default",
      requestedBy: "seat",
      createdAt: new Date().toISOString(),
      state: "running",
      outputDir: root,
    };
    try {
      checkpointRemoteLog(job, "partial progress\n");
      expect(job.liveTail).toBe("partial progress\n");
      expect(NodeFS.readFileSync(NodePath.join(root, "log.txt"), "utf8")).toBe(
        "partial progress\n",
      );
      expect(missingRemoteResultMessage(50, "absent", true)).toContain("machine was lost");
      expect(missingRemoteResultMessage(50, "stopped", true)).toContain("machine was lost");
      expect(missingRemoteResultMessage(50, "present", true)).toContain("machine state: present");
      expect(missingRemoteResultMessage(50, undefined, false)).toContain(
        "state could not be verified",
      );
      expect(missingRemoteResultMessage(50, "absent", true)).toContain(
        "last available log tail was saved",
      );
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("extracts remote exit and bounded diagnostics from boat exec's nonzero JSON stdout", () => {
    const details = desktopCommandFailureDetails(
      Object.assign(new Error("Command failed"), {
        code: 1,
        stderr: "",
        stdout: JSON.stringify({
          exitCode: 23,
          stderr: "xdotool: target window vanished",
          stdout: "desktop action marker failed",
        }),
      }),
    );
    expect(details).toEqual({
      message: "desktop command exited 23",
      exitCode: 23,
      stderrTail: "xdotool: target window vanished",
      stdoutTail: "desktop action marker failed",
    });
  });

  it("unwraps a desktop reply carried by a rejected Boat CLI invocation", () => {
    const error = normalizeBoatDesktopCommandFailure(
      Object.assign(new Error("Command failed"), {
        code: 1,
        stdout:
          JSON.stringify({ stdout: "upload_chooser_not_open\n", stderr: "", exitCode: 31 }) + "\n",
        stderr: "",
      }),
    );
    expect(error.exitCode).toBe(31);
    expect(error.stdoutTail).toBe("upload_chooser_not_open");
    expect(error.message).toBe("desktop command exited 31");

    const unrelated = normalizeBoatDesktopCommandFailure(
      Object.assign(new Error("Command failed"), {
        code: 1,
        stdout:
          JSON.stringify({ stdout: "upload_chooser_not_open\n", stderr: "", exitCode: 30 }) + "\n",
        stderr: "",
      }),
    );
    expect(unrelated.exitCode).toBe(1);
    expect(unrelated.stdoutTail).toBe("upload_chooser_not_open");
    expect(unrelated.message).toBe("Boat desktop command request failed");
  });

  it("keeps Boat's own error code and text when the desktop never replied", () => {
    const jsonError = normalizeBoatDesktopCommandFailure(
      Object.assign(new Error("Command failed"), {
        code: 1,
        stdout: JSON.stringify({ code: "machine_unreachable", error: "exec relay closed" }) + "\n",
        stderr: "",
      }),
    );
    expect(jsonError.exitCode).toBe(1);
    expect(jsonError.stderrTail).toBe("boat: machine_unreachable: exec relay closed");

    const plain = normalizeBoatDesktopCommandFailure(
      Object.assign(new Error("Command failed"), { code: 1, stdout: "rate limited\n", stderr: "", signal: null }),
    );
    expect(plain.stderrTail).toBe("boat: rate limited");

    const killed = normalizeBoatDesktopCommandFailure(
      Object.assign(new Error("Command failed"), { code: null, stdout: "", stderr: "", signal: "SIGTERM" }),
    );
    expect(killed.stderrTail).toBe("boat SIGTERM");

    const reply = normalizeBoatDesktopCommandFailure(
      Object.assign(new Error("Command failed"), {
        code: 1, stdout: JSON.stringify({ stdout: "", stderr: "", exitCode: 30 }) + "\n", stderr: "",
      }),
    );
    expect(reply.stderrTail).toBeUndefined();
  });

  it("passes the validated desktop display to xdotool over one SSH command argument", () => {
    const command = privateInputSshCommand(":0.0");
    expect(command).toBe("env DISPLAY=:0.0 xdotool type --clearmodifiers --delay 25 --file -");
    expect(() => privateInputSshCommand(":0; touch /tmp/untrusted")).toThrow("invalid X display");

    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "private-stdin-display-"));
    try {
      const bin = NodePath.join(root, "bin");
      NodeFS.mkdirSync(bin);
      const recorder = NodePath.join(root, "recorded");
      NodeFS.writeFileSync(
        NodePath.join(bin, "xdotool"),
        `#!/bin/sh\n[ "$DISPLAY" = ":0.0" ] || exit 31\n[ "$*" = "type --clearmodifiers --delay 25 --file -" ] || exit 32\ncat > '${recorder}'\n`,
        { mode: 0o700 },
      );
      const child = NodeChildProcess.spawnSync("sh", ["-c", command], {
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root }, input: "synthetic-private-bytes",
      });
      expect(child.status).toBe(0);
      expect(NodeFS.readFileSync(recorder, "utf8")).toBe("synthetic-private-bytes");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("passes a fixed bash script as one raw Boat command argument", () => {
    const script =
      "set -o pipefail\nexport TURNLESS_REMOTE_TEST=present\nprintf '%s\\n' 'safe; $HOME'";
    const output = NodeChildProcess.execFileSync("bash", ["-lc", quoteBoatBashScript(script)], {
      encoding: "utf8",
    });
    expect(output).toBe("safe; $HOME\n");
    expect(output).not.toMatch(/^(?:PATH|HOME|SHELL|TURNLESS_REMOTE_TEST)=/m);
  });

  it("requires complete inventory metadata before treating a machine as absent", () => {
    expect(completeInventoryHasMachine({ sandboxes: [], hasMore: false }, "bx_test123")).toBe(
      false,
    );
    expect(
      completeInventoryHasMachine({ sandboxes: [], hasMore: true }, "bx_test123"),
    ).toBeUndefined();
    expect(completeInventoryHasMachine({ sandboxes: [] }, "bx_test123")).toBeUndefined();
    expect(
      completeInventoryHasMachine(
        { sandboxes: [{ id: "bx_test123" }], hasMore: false },
        "bx_test123",
      ),
    ).toBe(true);
  });

  it("returns only a digest for complete provider inventory observations", () => {
    const payload = JSON.stringify({ sandboxes: [], hasMore: false });
    expect(completeInventoryObservation(payload, "bx_test123")).toMatchObject({
      machinePresent: false,
      inventoryEvidenceSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(
      completeInventoryObservation(JSON.stringify({ sandboxes: [], hasMore: true }), "bx_test123"),
    ).toBeUndefined();
    expect(completeInventoryObservation("not-json", "bx_test123")).toBeUndefined();
  });

  it("observes absent or stopped machines read-only through the configured Boat account", async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "boat-machine-observation-"));
    const boat = NodePath.join(root, "boat");
    NodeFS.writeFileSync(
      boat,
      `#!/bin/sh\necho "$*" >> '${NodePath.join(root, "calls")}'\ncase "$*" in\n  *'list --all'*) if [ -f '${NodePath.join(root, "present")}' ]; then printf '{"sandboxes":[{"id":"bx_test123"}],"hasMore":false}\\n'; else printf '{"sandboxes":[],"hasMore":false}\\n'; fi ;;\n  *'info bx_test123'*) printf '{"sandbox":{"state":"stopped"}}\\n' ;;\n  *) exit 2 ;;\nesac\n`,
      { mode: 0o700 },
    );
    try {
      const options = { boat, environment: { ...process.env, HOME: root } };
      const absent = await observeEphemeralComputerMachineById("bx_test123", options);
      expect(absent).toMatchObject({
        machineId: "bx_test123",
        state: "absent",
        evidenceSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      NodeFS.writeFileSync(NodePath.join(root, "present"), "yes");
      const stopped = await observeEphemeralComputerMachineById("bx_test123", options);
      expect(stopped).toMatchObject({
        machineId: "bx_test123",
        state: "stopped",
        evidenceSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      const calls = NodeFS.readFileSync(NodePath.join(root, "calls"), "utf8");
      expect(calls).toContain("--no-update --json list --all");
      expect(calls).toContain("--no-update --json info bx_test123");
      expect(calls).not.toContain("stop ");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("settles only no-secret receipts when complete inventory confirms absence after stop status 404", async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "boat-stop-test-"));
    const boat = NodePath.join(root, "boat");
    NodeFS.writeFileSync(
      boat,
      `#!/bin/sh\ncase "$*" in\n  *"--status stop-1"*) printf 'stop not found\\n' >&2; exit 1 ;;\n  *"stop bx_test123"*) printf '{"stopId":"stop-1"}\\n' ;;\n  *"list --all"*) printf '{"sandboxes":[],"hasMore":false}\\n' ;;\n  *) exit 2 ;;\nesac\n`,
      { mode: 0o700 },
    );
    NodeFS.chmodSync(boat, 0o700);
    const events: string[] = [];
    try {
      await stopEphemeralComputerMachineById("bx_test123", {
        boat,
        environment: { PATH: process.env.PATH },
        allowAbsentInventory: "complete_inventory_absent_no_secret",
        onLifecycle: (event) => events.push(event.type),
      });
      expect(events).toEqual([
        "stop-requested",
        "stop-operation",
        "removal-confirmed",
        "settled-absent",
      ]);
      await expect(
        stopEphemeralComputerMachineById("bx_test123", {
          boat,
          environment: { PATH: process.env.PATH },
          onLifecycle: (event) => events.push(event.type),
        }),
      ).rejects.toThrow("terminal stop completion is unverified");
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it("emits a hashed provider absence observation for an explicitly authorized secret receipt", async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "boat-stop-secret-test-"));
    const boat = NodePath.join(root, "boat");
    NodeFS.writeFileSync(
      boat,
      `#!/bin/sh\ncase "$*" in\n  *"--status stop-1"*) printf 'stop not found\\n' >&2; exit 1 ;;\n  *"stop bx_secret123"*) printf '{"stopId":"stop-1"}\\n' ;;\n  *"list --all"*) printf '{"sandboxes":[],"hasMore":false}\\n' ;;\n  *) exit 2 ;;\nesac\n`,
      { mode: 0o700 },
    );
    const events: EphemeralComputerMachineEvent[] = [];
    try {
      await stopEphemeralComputerMachineById("bx_secret123", {
        boat,
        environment: { PATH: process.env.PATH },
        allowAbsentInventory: "complete_inventory_absent_secret_handles_revoked",
        onLifecycle: (event) => events.push(event),
      });
      expect(events.map((event) => event.type)).toEqual([
        "stop-requested",
        "stop-operation",
        "removal-confirmed",
        "settled-absent",
      ]);
      const settled = events.at(-1);
      expect(settled).toMatchObject({
        type: "settled-absent",
        machineId: "bx_secret123",
        settlement: "complete_inventory_absent_secret_handles_revoked",
        inventoryEvidenceSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  describe.each([".turnless", ".turnless"])("remote jobs in a %s folder", (name) => {
    beforeEach(() => {
      process.env.TURNLESS_WORKSPACE_DIR = name;
    });
    afterEach(() => {
      if (previousWorkspaceDir === undefined) delete process.env.TURNLESS_WORKSPACE_DIR;
      else process.env.TURNLESS_WORKSPACE_DIR = previousWorkspaceDir;
    });

    it("uploads source (even secret-store.ts), never build output or secret files", () => {
      expect(
        uploadList([
          "src/main.rs",
          "Cargo.toml",
          "target/debug/northwind",
          "node_modules/x/index.js",
          `${name}/work/a.md`,
          ".env",
          ".env.local",
          ".envproduction",
          "config.local.json",
          "customer-credential.md",
          "backup-recovery-codes.txt",
          "config/prod.pem",
          "keys/deploy.key",
          "creds/credentials.json",
          ".codex/auth.json",
          ".claude/.credentials.json",
          ".claude.json",
          "docs/client_secret_123.json",
          "config/secrets.yaml",
          "secrets/token.bin",
          "gh/hosts.yml",
          ".git-credentials",
          "server/secret-store.ts",
          "src/errorRecoveryEncoder.ts",
          "src/recoveryCodec.ts",
          "src/storage.local.ts",
          "src/Secrets.tsx",
          ".npmrc",
          "",
        ]),
      ).toEqual(["src/main.rs", "Cargo.toml", "server/secret-store.ts", "src/errorRecoveryEncoder.ts", "src/recoveryCodec.ts", "src/storage.local.ts", "src/Secrets.tsx"]);
    });

    it("refuses home, hidden configs and app data, including aliases", () => {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "upload-guard-"));
      try {
        const home = NodePath.join(root, "home");
        const data = NodePath.join(home, "Turnless");
        for (const path of [
          data,
          NodePath.join(home, ".config/gh"),
          NodePath.join(home, ".ssh"),
          NodePath.join(home, "repo"),
        ])
          NodeFS.mkdirSync(path, { recursive: true });
        NodeFS.symlinkSync(NodePath.join(home, ".ssh"), NodePath.join(home, "alias"));
        for (const [dir, reason] of [
          [home, "The home folder cannot be uploaded."],
          [data, "The upload directory is inside Turnless data."],
          [
            NodePath.join(home, ".config/gh"),
            "Hidden configuration directories cannot be uploaded.",
          ],
          [NodePath.join(home, ".ssh"), "Hidden configuration directories cannot be uploaded."],
          [NodePath.join(home, "alias"), "Hidden configuration directories cannot be uploaded."],
        ] as const) {
          expect(safeUploadDirectory(dir, data, home)).toBe(false);
          const runner = createRemoteRunner({ dataRoot: data, environment: { HOME: home } });
          expect(() => runner.start({ product: "guard", dir, command: "true" }, "t", home)).toThrow(
            reason,
          );
        }
        expect(safeUploadDirectory(NodePath.join(home, "repo"), data, home)).toBe(true);
        // Agents run jobs from git worktrees under the workspace folder; that folder itself stays refused.
        NodeFS.mkdirSync(NodePath.join(home, "repo", name, "worktrees", "x"), { recursive: true });
        expect(
          safeUploadDirectory(NodePath.join(home, "repo", name, "worktrees", "x"), data, home),
        ).toBe(true);
        expect(safeUploadDirectory(NodePath.join(home, "repo", name), data, home)).toBe(false);
      } finally {
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    });
  });

  it("runs the command in the job folder and records exit code and seconds", () => {
    const script = remoteRunScript("rj-1", "northwind", "npm run check");
    expect(script).toContain(`cd "$HOME/work/"'northwind'`);
    expect(script).toContain("setsid bash -c 'npm run check'");
    expect(script).toContain("finish_children");
    expect(script).toContain('> "$HOME/work/.done-rj-1"');
  });

  it("runs heredoc and commented commands", () => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "remote-run-"));
    try {
      NodeFS.mkdirSync(NodePath.join(home, "work", "app"), { recursive: true });
      const command = "cat > out.txt <<'EOF'\nhello\nEOF\ncat out.txt # read it back";
      const script = NodePath.join(home, "run.sh");
      NodeFS.writeFileSync(script, remoteRunScript("rj-2", "app", command));
      const result = NodeChildProcess.spawnSync("bash", [script], {
        env: { HOME: home, PATH: jobScriptPath(home) },
      });
      expect(result.status).toBe(0);
      expect(NodeFS.readFileSync(NodePath.join(home, "work", ".log-rj-2"), "utf8")).toBe(
        "hello\n",
      );
      expect(NodeFS.readFileSync(NodePath.join(home, "work", ".done-rj-2"), "utf8")).toMatch(
        /^0 \d+\n$/,
      );
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });

  it("reports a missing working folder in the log and writes a readable failure result without running the command", () => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "remote-missing-folder-"));
    try {
      NodeFS.mkdirSync(NodePath.join(home, "work"));
      const script = NodePath.join(home, "run.sh");
      NodeFS.writeFileSync(
        script,
        remoteRunScript("rj-missing", "vanished", 'touch "$HOME/should-not-run"'),
      );
      const result = NodeChildProcess.spawnSync("bash", [script], {
        env: { HOME: home, PATH: process.env.PATH },
      });
      expect(result.status).toBe(2);
      expect(NodeFS.readFileSync(NodePath.join(home, "work", ".done-rj-missing"), "utf8")).toBe(
        "2 0\n",
      );
      expect(NodeFS.readFileSync(NodePath.join(home, "work", ".log-rj-missing"), "utf8")).toContain(
        "vanished",
      );
      expect(NodeFS.existsSync(NodePath.join(home, "should-not-run"))).toBe(false);
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });

  it("runs in a folder whose name has spaces, quotes and $", () => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "remote-run-"));
    try {
      NodeFS.mkdirSync(NodePath.join(home, "work", ODD_NAME), { recursive: true });
      const script = NodePath.join(home, "run.sh");
      NodeFS.writeFileSync(script, remoteRunScript("rj-3", ODD_NAME, 'basename "$PWD"'));
      const result = NodeChildProcess.spawnSync("bash", [script], {
        env: { HOME: home, PATH: jobScriptPath(home) },
      });
      expect(result.status).toBe(0);
      expect(NodeFS.readFileSync(NodePath.join(home, "work", ".log-rj-3"), "utf8")).toBe(
        `${ODD_NAME}\n`,
      );
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });

  it("requires the host cleanup contract before preparing a source", () => {
    expect(() => remotePrepScript("rj-no-contract", "source")).toThrow("cleanup contract");
  });

  it("refuses a folder name that would clear the whole work folder", () => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "remote-prep-"));
    try {
      NodeFS.mkdirSync(NodePath.join(home, "work", "keep"), { recursive: true });
      for (const name of ["", ".", ".."]) {
        const script = NodePath.join(home, "prep.sh");
        NodeFS.writeFileSync(
          script,
          remotePrepScript("rj-x", name, home, cleanupFixture(home, home)),
        );
        const result = NodeChildProcess.spawnSync("bash", [script], {
          env: { HOME: home, PATH: process.env.PATH },
        });
        expect(result.status).toBe(2);
      }
      expect(NodeFS.existsSync(NodePath.join(home, "work", "keep"))).toBe(true);
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  });

  it("waits for the home to leave the lazy mount before touching it, at most 2 minutes", () => {
    // Cleanup refuses a home that isn't its real path; macOS tmpdir is behind /var -> /private/var.
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "remote-prep-")),
    );
    try {
      const home = NodePath.join(root, "home");
      const uploads = NodePath.join(root, "uploads");
      const bin = NodePath.join(root, "bin");
      NodeFS.mkdirSync(NodePath.join(home, "work", "keep"), { recursive: true });
      NodeFS.mkdirSync(uploads);
      NodeFS.mkdirSync(bin);
      // GNU `stat -f -c %T` names the home's filesystem: FUSE while `lazy` counts down.
      NodeFS.writeFileSync(
        NodePath.join(bin, "stat"),
        `#!/bin/bash\nn=$(cat "${root}/lazy")\nif [ "$n" -gt 0 ]; then echo $((n - 1)) > "${root}/lazy"; echo fuse; else echo ext2/ext3; fi\n`,
        { mode: 0o755 },
      );
      NodeFS.writeFileSync(NodePath.join(bin, "sleep"), `#!/bin/bash\necho >> "${root}/slept"\n`, {
        mode: 0o755,
      });
      const source = NodePath.join(root, "source");
      NodeFS.mkdirSync(source);
      NodeFS.writeFileSync(NodePath.join(source, "a.txt"), "a");
      const prep = (job: string, lazy: number) => {
        NodeFS.writeFileSync(NodePath.join(root, "lazy"), String(lazy));
        NodeFS.rmSync(NodePath.join(root, "slept"), { force: true });
        NodeChildProcess.spawnSync("tar", [
          "-czf",
          NodePath.join(uploads, `turnless-src-${job}.tgz`),
          "-C",
          source,
          "a.txt",
        ]);
        const script = NodePath.join(root, "prep.sh");
        NodeFS.writeFileSync(
          script,
          remotePrepScript(job, "app", uploads, cleanupFixture(home, uploads)),
        );
        return NodeChildProcess.spawnSync("bash", [script], {
          env: { HOME: home, PATH: `${bin}:${process.env.PATH}` },
          encoding: "utf8",
        });
      };
      const slept = () =>
        NodeFS.readFileSync(NodePath.join(root, "slept"), "utf8").split("\n").length - 1;

      // Still lazy for two looks: it waits, then readies the folder.
      const switched = prep("rj-a", 2);
      expect(switched.status).toBe(0);
      expect(switched.stdout).toContain("prepared: job files wiped; allowed caches restored\n");
      expect(slept()).toBe(2);
      expect(NodeFS.readdirSync(NodePath.join(home, "work", "app"))).toEqual(["a.txt"]);

      // Never switches: this attempt's existing data stays untouched, and the archive is gone.
      NodeFS.mkdirSync(NodePath.join(home, "work", "keep"));
      NodeFS.rmSync(NodePath.join(home, "work", "app"), { recursive: true });
      const stuck = prep("rj-b", 1000);
      expect(stuck.status).toBe(3);
      expect(stuck.stderr).toBe(
        "the machine's home was still being restored after 2 minutes; run the job again\n",
      );
      expect(slept()).toBe(59);
      expect(NodeFS.readdirSync(NodePath.join(home, "work"))).toEqual(["keep"]);
      expect(NodeFS.readdirSync(uploads)).toEqual([]);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});

// A folder name that breaks unquoted shell lines.
const ODD_NAME = `it's a "$HOME" dir`;

/**
 * A stand-in boat CLI that records calls and keeps each machine's state in files.
 * `restore-replies` (optional): the hydration fields `info` shows after each start, one
 * line per call, the last one staying; a line `error` makes that reply an error object.
 * Until a final `true` shows, the machine's home is still being restored and the prep
 * script fails, like a write across the remount.
 * `<call>-failures` (optional; scp uploads, info, resume): how many of those calls fail
 * first. A failing resume still resumes, like a cut-off command stream.
 * `slow-<call>` (optional): seconds the call takes.
 * `states-<id>` (optional): the machine's state for each info call, one line per call, the last
 * one staying.
 */
const FAKE_BOAT = `#!/bin/bash
dir="$(dirname "$0")"
echo "$*" >> "$dir/calls.log"
sub="$1"; shift; shift # subcommand, then --no-update
for last; do :; done
if [ "$sub" = scp ] && [ -f "$dir/observed-upload" ]; then
  touch "$dir/upload-ready"
  sleep 6 < /dev/null > /dev/null 2>&1
fi
[ -f "$dir/slow-$sub" ] && sleep "$(cat "$dir/slow-$sub")" < /dev/null > /dev/null 2>&1
fails() {
  n="$(cat "$dir/$1-failures" 2>/dev/null || echo 0)"
  [ "$n" -gt 0 ] || return 1
  echo $((n - 1)) > "$dir/$1-failures"
}
started() {
  if [ -f "$dir/restore-replies" ]; then cp "$dir/restore-replies" "$dir/queue-$1"; : > "$dir/lazy-$1"; fi
}
case "$sub" in
  new) if [ -f "$dir/new-refused" ]; then cat "$dir/new-refused"; exit 1; fi; id=bx_test; [ -f "$dir/deleted-bx_test" ] && id=bx_replacement; echo "$id" > "$dir/created"; echo ready > "$dir/state-$id"; started "$id"; printf '{"id":"%s"}\\n' "$id" ;;
  info)
    if [ -f "$dir/delay-stop-observation" ] && grep -q "^stop-completed $1$" "$dir/calls.log" 2>/dev/null; then sleep 3; fi
    if [ -f "$dir/deleted-$1" ]; then echo '{"status":404,"code":"not_found","event":"error"}'; exit 1; fi
    if [ -f "$dir/info-no-state" ]; then echo '{}'; exit 0; fi
    if fails info; then echo "boat: request failed" >&2; exit 1; fi
    states="$dir/states-$1"
    if [ -s "$states" ]; then
      head -n 1 "$states" > "$dir/state-$1"
      if [ "$(wc -l < "$states")" -gt 1 ]; then tail -n +2 "$states" > "$states.next"; mv "$states.next" "$states"; fi
    fi
    queue="$dir/queue-$1"
    if [ -s "$queue" ]; then
      head -n 1 "$queue" > "$dir/hydration-$1"
      if [ "$(wc -l < "$queue")" -gt 1 ]; then tail -n +2 "$queue" > "$queue.next"; mv "$queue.next" "$queue"
      else rm -f "$queue"; grep -q true "$dir/hydration-$1" && rm -f "$dir/lazy-$1"; fi
    fi
    if grep -qx error "$dir/hydration-$1" 2>/dev/null; then echo '{"error":"try again"}'; exit 0; fi
    if [ -f "$dir/external-resume-after-stop" ] && grep -q "^stop-completed $1$" "$dir/calls.log" 2>/dev/null; then
      echo idle > "$dir/state-$1"
      printf ',"hydrated":true,"hydratedAt":"%s"' "$(cat "$dir/external-resume-after-stop")" > "$dir/hydration-$1"
    fi
    stopmeta=""
    if grep -q "^stop-completed $1$" "$dir/calls.log" 2>/dev/null; then stopmeta=',"lastStop":"stop_test","lastStopCompletedAt":"2026-10-11T14:40:10Z"'; fi
    echo "{\\"sandbox\\":{\\"state\\":\\"$(cat "$dir/state-$1" 2>/dev/null || echo gone)\\"$(cat "$dir/hydration-$1" 2>/dev/null)$stopmeta}}" ;;
  resume)
    if [ -f "$dir/resume-rejection" ]; then cat "$dir/resume-rejection"; exit 1; fi
    if [ -f "$dir/resume-accepted-only" ]; then echo '{"event":"accepted"}'; exit 0; fi
    if [ -f "$dir/resume-uncertain" ]; then echo '{"event":"accepted","status":"resuming"}'; exit 0; fi
    if [ -f "$dir/resume-unknown" ]; then echo 'unstructured reply'; exit 0; fi
    if [ -f "$dir/resume-running" ]; then echo ready > "$dir/state-$1"; echo '{"event":"accepted","status":"running"}'; exit 0; fi
    if [ -f "$dir/resume-states" ]; then cp "$dir/resume-states" "$dir/states-$1"; else rm -f "$dir/states-$1"; fi
    echo ready > "$dir/state-$1"; started "$1"
    if fails resume; then echo "the command stream was cut off; the command may still be running" >&2; exit 1; fi
    echo '{"event":"accepted","status":"resuming"}' ;;
  list|--no-update) # the read-only inventory check puts its flags first
    [ -f "$dir/list-json" ] && cat "$dir/list-json" || echo '{"sandboxes":[],"hasMore":false}' ;;
  snapshots)
    [ -f "$dir/snapshots-json" ] && cat "$dir/snapshots-json" || echo '{"snapshots":[]}' ;;
  stop)
    machine=""
    for argument in "$@"; do case "$argument" in bx_*) machine="$argument" ;; esac; done
    if [ -f "$dir/stop-no-id" ]; then [ -f "$dir/stop-no-id-break-info" ] && : > "$dir/info-no-state"; echo '{"event":"accepted"}'; exit 0; fi
    case " $* " in
      *" --status "*)
        if [ -f "$dir/stop-pending-$machine" ]; then
          printf '{"stop":{"id":"stop_test","status":"in_progress","requestedAt":"2026-10-11T14:40:09Z","error":null}}\\n'
        else
          echo stopped > "$dir/state-$machine"
          printf '{"stop":{"id":"stop_test","status":"completed","requestedAt":"2026-10-11T14:40:09Z","endedAt":"2026-10-11T14:40:10Z","error":null}}\\n'
        fi ;;
      *)
        if [ -f "$dir/stop-cli-failure" ]; then echo 'test CLI rejected stop request' >&2; exit 2; fi
        if fails stop; then echo "stop request stream was cut off" >&2; exit 1; fi
        if [ ! -f "$dir/stop-pending-$machine" ]; then echo stopped > "$dir/state-$machine"; echo "stop-completed $machine" >> "$dir/calls.log"; fi
        printf '{"operation":{"id":"stop_test","status":"pending"}}\\n' ;;
    esac ;;
  exec)
    # Like boat: an exec timeout over 600 seconds is refused before anything runs.
    if [[ " $* " =~ \\ --timeout\\ ([0-9]+)\\  ]] && [ "\${BASH_REMATCH[1]}" -gt 600 ]; then
      echo '{"code":"invalid_timeout","error":"timeoutSeconds must be an integer between 1 and 600.","event":"error","status":400}'; exit 1
    fi
    case " $* " in
      *turnless-control-keys*|*TURNLESS_JOB_WIPE_PY*)
        # Like boat: each argument reaches bash unchanged, so a pre-quoted script is one word.
        script=""; previous=""
        for argument in "$@"; do [ "$previous" = "-c" ] && script="$argument"; previous="$argument"; done
        if [ "\${script:0:1}" = "'" ]; then
          echo '{"stdout":"","stderr":"bash: script: command not found","exitCode":127}'; exit 1
        fi
        case "$script" in
          *turnless-control-keys*)
            if [ -f "$dir/probe-fails" ]; then
              echo '{"stdout":"","stderr":"bash: line 1: python3: command not found","exitCode":127}'; exit 0
            fi
            echo '${JSON.stringify({ stdout: JSON.stringify({ exists: false, contentBase64: "", sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" }) })}' ;;
          *)
            echo '${JSON.stringify({ stdout: "wiped: " + JSON.stringify({ complete: true, removed: 1, cacheSaved: 0, cacheRestored: 0, controlKeysRestored: false, controlKeysSha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" }) })}' ;;
        esac ;;
      *turnless-prep*)
        [ -f "$dir/slow-prep" ] && sleep "$(cat "$dir/slow-prep")" < /dev/null > /dev/null 2>&1
        if [ -e "$dir/lazy-$1" ]; then echo '{"stdout":"","stderr":"mkdir: Input/output error"}'; exit 1; fi
        printf '{"stdout":"prepared: removed 0 older source folders\\\\n"}\\n' ;;
      *" --detach "*)
        [ -f "$dir/launch-stdout" ] && cat "$dir/launch-stdout" || echo '{"id":"p_stub123","pid":41213}'
        [ -f "$dir/launch-stderr" ] && cat "$dir/launch-stderr" >&2
        exit "$(cat "$dir/launch-exit" 2>/dev/null || echo 0)" ;;
      *" --json "*)
        if [ -f "$dir/exec-output-$1" ]; then
          printf '{"stdout":"%s"}\\n' "$(cat "$dir/exec-output-$1")"
        else printf '{"stdout":"0 1\\\\n@@TAIL@@\\\\nok\\\\n"}\\n'; fi ;;
    esac ;;
  scp)
    case "$last" in
      *:*)
        if fails scp; then echo "scp: write remote \\"$last\\": Failure" >&2; exit 1; fi
        if [ -f "$dir/keep-uploads" ] && [[ "$last" == *.tgz ]]; then cp "\${@: -2:1}" "$dir/uploaded.tgz"; fi ;;
      *)
        if [ -f "$dir/slow-artifact-once" ] && [[ " $* " == *" -r "* ]]; then rm -f "$dir/slow-artifact-once"; exec sleep 20; fi
        if [ -f "$dir/fail-artifacts" ] && [[ " $* " == *" -r "* ]]; then exit 2; fi
        mkdir -p "$(dirname "$last")"; : > "$last" ;;
    esac ;;
esac
`;

const waitFor = async (check: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

describe("boat new failures", () => {
  it("names boat's own reason when it refuses a new machine", async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "remote-new-refused-"));
    const boat = NodePath.join(root, "boat");
    NodeFS.writeFileSync(boat, FAKE_BOAT, { mode: 0o755 });
    NodeFS.writeFileSync(
      NodePath.join(root, "new-refused"),
      '{"code":"start_limit","error":"daily start limit reached","event":"error","status":429}\n',
    );
    const source = NodePath.join(root, "src");
    NodeFS.mkdirSync(source);
    NodeFS.writeFileSync(NodePath.join(source, "a.txt"), "a");
    const dataRoot = NodePath.join(root, "data");
    NodeFS.mkdirSync(dataRoot);
    const runner = createRemoteRunner({ dataRoot, boat, pollMs: 5, idleStopMs: 300 });
    const job = runner.start({ product: "demo", dir: source, command: "true" }, "t", root);
    await waitFor(() => runner.get(job.id)?.state === "failed");
    expect(runner.get(job.id)?.error).toBe(
      "boat couldn't create a default machine: start_limit: daily start limit reached",
    );
  });

  it("explains a timed-out or silent boat new", () => {
    expect(boatNewFailure({ killed: true, signal: "SIGTERM" }, undefined)).toBe(
      "it didn't answer within 10 minutes",
    );
    expect(boatNewFailure({ code: 1, stderr: "" }, undefined)).toBe("it exited 1 with no reason");
    expect(boatNewFailure({ code: 1, stderr: "boat: request failed\n" }, undefined)).toBe(
      "boat: request failed",
    );
  });
});

describe("remote machine reuse", () => {
  it("keeps a finished job's machine warm, so the next job needs no new start", async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "remote-warm-"));
    const boat = NodePath.join(root, "boat");
    NodeFS.writeFileSync(boat, FAKE_BOAT, { mode: 0o755 });
    const source = NodePath.join(root, "src");
    NodeFS.mkdirSync(source);
    NodeFS.writeFileSync(NodePath.join(source, "a.txt"), "a");
    const dataRoot = NodePath.join(root, "data");
    NodeFS.mkdirSync(dataRoot);
    const runner = createRemoteRunner({ dataRoot, boat, pollMs: 5, idleStopMs: 300 });
    const calls = () =>
      NodeFS.readFileSync(NodePath.join(root, "calls.log"), "utf8").trim().split("\n");
    const count = (sub: string) => calls().filter((line) => line.startsWith(`${sub} `)).length;

    for (const n of [1, 2]) {
      const job = runner.start({ product: "demo", dir: source, command: `echo ${n}` }, "t", root);
      await waitFor(() => runner.get(job.id)?.state === "done");
    }
    expect(count("new")).toBe(1);
    expect(count("resume")).toBe(0);
    expect(count("stop")).toBe(0);
    await waitFor(
      () =>
        calls().filter(
          (line) => line.startsWith("stop --no-update") && !line.includes(" --status "),
        ).length === 1,
    );
    await waitFor(() => calls().some((line) => line.includes(" --status stop_test --json")));
    expect(
      calls().find((line) => !line.includes(" --status ") && line.startsWith("stop --no-update")),
    ).toBe("stop --no-update bx_test --json");
  });
});

describe("remote setup script failures", () => {
  it("records the probe's exit status and stderr, not the script", async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "remote-probe-"));
    const boat = NodePath.join(root, "boat");
    NodeFS.writeFileSync(boat, FAKE_BOAT, { mode: 0o755 });
    NodeFS.writeFileSync(NodePath.join(root, "probe-fails"), "");
    const source = NodePath.join(root, "src");
    NodeFS.mkdirSync(source);
    NodeFS.writeFileSync(NodePath.join(source, "a.txt"), "a");
    const dataRoot = NodePath.join(root, "data");
    NodeFS.mkdirSync(dataRoot);
    const runner = createRemoteRunner({ dataRoot, boat, pollMs: 5, idleStopMs: 60_000 });
    const job = runner.start({ product: "demo", dir: source, command: "echo 1" }, "t", root);
    await waitFor(() => runner.get(job.id)?.state === "failed");
    const error = runner.get(job.id)?.error ?? "";
    expect(error).toContain("Control-key probe failed on bx_test (exit 127): bash: line 1: python3: command not found");
    expect(error).not.toContain("turnless-control-keys");
  });

  it("keeps the start and end of a long error", () => {
    const text = `${"a".repeat(1000)}${"b".repeat(2000)}tail reason`;
    const kept = jobErrorText(text);
    expect(kept.length).toBeLessThanOrEqual(2003);
    expect(kept.startsWith("a".repeat(500))).toBe(true);
    expect(kept.endsWith("tail reason")).toBe(true);
    expect(jobErrorText("short")).toBe("short");
  });
});

const STALE = ',"hydrated":true,"hydratedAt":"2026-10-08T12:00:00Z"';
const RESTORING = ',"hydrated":false,"hydratedAt":null';
const RESTORED = ',"hydrated":true,"hydratedAt":"2026-10-08T13:36:30Z"';

/** A fake boat, a source folder, and optionally a stopped machine the product already has. */
const remoteFixture = (stopped?: { hydration: string }) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "remote-restore-"));
  const boat = NodePath.join(root, "boat");
  NodeFS.writeFileSync(boat, FAKE_BOAT, { mode: 0o755 });
  const source = NodePath.join(root, "src");
  NodeFS.mkdirSync(source);
  NodeFS.writeFileSync(NodePath.join(source, "a.txt"), "a");
  const dataRoot = NodePath.join(root, "data");
  NodeFS.mkdirSync(NodePath.join(dataRoot, "remote"), { recursive: true });
  if (stopped) {
    NodeFS.writeFileSync(
      NodePath.join(dataRoot, "remote", "sandboxes.json"),
      JSON.stringify({ "demo:default": { id: "bx_old", size: "default" } }),
    );
    NodeFS.writeFileSync(NodePath.join(root, "state-bx_old"), "stopped\n");
    NodeFS.writeFileSync(NodePath.join(root, "hydration-bx_old"), stopped.hydration);
  }
  const ended = new Set<string>();
  const log = NodePath.join(root, "calls.log");
  const calls = () =>
    NodeFS.existsSync(log) ? NodeFS.readFileSync(log, "utf8").trim().split("\n") : [];
  return {
    root,
    calls,
    write: (name: string, lines: ReadonlyArray<string>) =>
      NodeFS.writeFileSync(NodePath.join(root, name), lines.map((line) => `${line}\n`).join("")),
    runner: (
      options: {
        hydrationLimitMs?: number;
        leftoversWaitMs?: number;
        retryPauseMs?: number;
        settleLimitMs?: number;
        idleStopMs?: number;
        workspaces?: ReadonlyArray<string>;
      } = {},
    ) =>
      createRemoteRunner({
        dataRoot,
        boat,
        pollMs: 5,
        idleStopMs: 60_000,
        hydrationPollMs: 5,
        retryPauseMs: 1,
        log: (message, detail) => {
          if (message === "turnless.remote.job") ended.add((detail as { id: string }).id);
        },
        ...options,
      }),
    start: (runner: ReturnType<typeof createRemoteRunner>) =>
      runner.start({ product: "demo", dir: source, command: "make" }, "t", root),
    startAs: (runner: ReturnType<typeof createRemoteRunner>, requestedBy: string) =>
      runner.start({ product: "demo", dir: source, command: "make" }, requestedBy, root),
    waitEnd: (id: string, ms?: number) => waitFor(() => ended.has(id), ms),
    /** Waits until the job has fully ended, checks the calls, then removes the fixture. */
    finish: async (id: string, check?: () => void) => {
      try {
        await waitFor(() => ended.has(id));
        check?.();
      } finally {
        // The runner's idle stop may still be writing calls.log; retry ENOTEMPTY instead of failing.
        NodeFS.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    },
  };
};

describe("remote slot diagnostics", () => {
  it("starts more than six products immediately while preserving each product's slot", async () => {
    const f = remoteFixture();
    const runner = f.runner();
    const jobs: RemoteJob[] = [];
    try {
      for (let i = 0; i < 8; i++)
        jobs.push(
          runner.start(
            { product: `product-${i}`, dir: NodePath.join(f.root, "src"), command: "make" },
            "t",
            f.root,
          ),
        );
      expect(jobs.map((job) => job.state)).toEqual(Array(8).fill("starting"));
      expect(() =>
        runner.start(
          { product: "product-0", dir: NodePath.join(f.root, "src"), command: "make" },
          "t",
          f.root,
        ),
      ).toThrow(/remote slot is held/);
    } finally {
      const executing = jobs.filter((job) => job.state !== "queued");
      for (const job of jobs) runner.cancel(job.id, "t");
      await Promise.all(executing.map((job) => f.waitEnd(job.id, 30_000)));
      NodeFS.rmSync(f.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
  it("attempts partial collection then wipes and stops an expired reattached job", async () => {
    const f = remoteFixture();
    const runner = f.runner();
    const id = "rj-expired-output";
    f.write("exec-output-bx_existing", ["@@TAIL@@\\npartial output\\n"]);
    const job: RemoteJob = {
      id,
      product: "demo",
      dir: NodePath.join(f.root, "src"),
      command: "make",
      size: "default",
      requestedBy: "t",
      createdAt: "2020-01-01T00:00:00Z",
      startedAt: "2020-01-01T00:00:00Z",
      state: "running",
      sandboxId: "bx_existing",
      timeoutMinutes: 1,
      requestedOutputs: ["artifact.txt"],
      outputDir: workspacePath(f.root, "work", "remote", id),
    };
    expect(runner.reattach(job)).toBe(true);
    try {
      await waitFor(() => runner.get(id)?.state === "failed");
      expect(runner.get(id)).toMatchObject({
        state: "failed",
        cleanup: { end: { outcome: "complete", collectionComplete: true } },
      });
      const calls = f.calls();
      const artifact = calls.findIndex(
        (line) => line.startsWith("scp ") && line.includes("artifact.txt"),
      );
      const wipe = calls.findIndex(
        (line) => line.startsWith("exec ") && line.includes("TURNLESS_JOB_WIPE_PY"),
      );
      const stop = calls.findIndex((line) => line.startsWith("stop "));
      expect(artifact).toBeGreaterThanOrEqual(0);
      expect(wipe).toBeGreaterThan(artifact);
      expect(stop).toBeGreaterThan(wipe);
    } finally {
      NodeFS.rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("wipes after best-effort collection even when an artifact could not be fetched", async () => {
    const f = remoteFixture();
    f.write("fail-artifacts", ["yes"]);
    const runner = f.runner();
    const job = runner.start(
      {
        product: "demo",
        dir: NodePath.join(f.root, "src"),
        command: "make",
        get: ["artifact.txt"],
      },
      "t",
      f.root,
    );
    await f.finish(job.id, () => {
      expect(runner.get(job.id)).toMatchObject({
        state: "failed",
        cleanup: { end: { outcome: "complete", collectionComplete: false } },
        stopEvidence: { settlement: "confirmed_stopped" },
      });
      expect(runner.get(job.id)?.error).toContain("Output collection was incomplete");
      const calls = f.calls();
      const artifact = calls.findIndex(
        (line) => line.startsWith("scp ") && line.includes("artifact.txt"),
      );
      const wipe = calls.findIndex(
        (line) => line.startsWith("exec ") && line.includes("TURNLESS_JOB_WIPE_PY"),
      );
      const stop = calls.findIndex((line) => line.startsWith("stop "));
      expect(artifact).toBeGreaterThanOrEqual(0);
      expect(wipe).toBeGreaterThan(artifact);
      expect(stop).toBeGreaterThan(wipe);
    });
  });

  it("collects partial outputs and end-wipes a launched cancellation before stopping", async () => {
    const f = remoteFixture();
    f.write("exec-output-bx_test", ["@@TAIL@@\\npartial output\\n"]);
    const runner = f.runner();
    const job = runner.start(
      {
        product: "demo",
        dir: NodePath.join(f.root, "src"),
        command: "make",
        get: ["artifact.txt"],
      },
      "t",
      f.root,
    );
    await waitFor(() => runner.get(job.id)?.state === "running");
    runner.cancel(job.id, "t");
    await f.finish(job.id, () => {
      expect(runner.get(job.id)).toMatchObject({
        state: "failed",
        cleanup: { end: { outcome: "complete" } },
        stopEvidence: { settlement: "confirmed_stopped" },
      });
      const calls = f.calls();
      const log = calls.findIndex((line) => line.startsWith("scp ") && line.includes(".log-"));
      const artifact = calls.findIndex(
        (line) => line.startsWith("scp ") && line.includes("artifact.txt"),
      );
      const wipe = calls.findIndex(
        (line) => line.startsWith("exec ") && line.includes("TURNLESS_JOB_WIPE_PY"),
      );
      const stop = calls.findIndex((line) => line.startsWith("stop "));
      expect(log).toBeGreaterThanOrEqual(0);
      expect(artifact).toBeGreaterThanOrEqual(0);
      expect(wipe).toBeGreaterThan(Math.max(log, artifact));
      expect(stop).toBeGreaterThan(wipe);
    });
  });

  it("aborts an in-progress artifact download before bounded cancel collection and wipe", async () => {
    const f = remoteFixture();
    f.write("slow-artifact-once", ["yes"]);
    const runner = f.runner();
    const job = runner.start(
      {
        product: "demo",
        dir: NodePath.join(f.root, "src"),
        command: "make",
        get: ["artifact.txt"],
      },
      "t",
      f.root,
    );
    await waitFor(() =>
      f.calls().some((line) => line.startsWith("scp ") && line.includes("artifact.txt")),
    );
    runner.cancel(job.id, "t");
    await f.finish(job.id, () => {
      expect(runner.get(job.id)).toMatchObject({
        state: "failed",
        cleanup: { end: { outcome: "complete" } },
        stopEvidence: { settlement: "confirmed_stopped" },
      });
      const calls = f.calls();
      expect(
        calls.filter((line) => line.startsWith("scp ") && line.includes("artifact.txt")),
      ).toHaveLength(2);
      const wipe = calls.findIndex(
        (line) => line.startsWith("exec ") && line.includes("TURNLESS_JOB_WIPE_PY"),
      );
      const stop = calls.findIndex((line) => line.startsWith("stop "));
      expect(stop).toBeGreaterThan(wipe);
    });
  });

  it("end-wipes a command that returns a failing exit status", async () => {
    const f = remoteFixture();
    f.write("exec-output-bx_test", ["7 1\\n@@TAIL@@\\nfailed output\\n"]);
    const runner = f.runner();
    const job = f.start(runner);
    await f.finish(job.id, () => {
      expect(runner.get(job.id)).toMatchObject({
        state: "done",
        exitCode: 7,
        cleanup: { end: { outcome: "complete" } },
      });
      expect(
        f.calls().some((line) => line.startsWith("exec ") && line.includes("TURNLESS_JOB_WIPE_PY")),
      ).toBe(true);
    });
  });

  it("fails the job, not the server, when its upload folder can't be made", async () => {
    const f = remoteFixture();
    const runner = f.runner();
    const real = vi.mocked(NodeFS.mkdirSync).getMockImplementation()!;
    vi.mocked(NodeFS.mkdirSync).mockImplementation((path, options) => {
      if (String(path).endsWith(`${NodePath.sep}upload`)) throw new Error("EACCES: upload folder");
      return real(path, options);
    });
    try {
      const job = f.start(runner);
      await f.finish(job.id, () => {
        expect(runner.get(job.id)).toMatchObject({ state: "failed" });
        expect(runner.get(job.id)!.error).toContain("EACCES: upload folder");
      });
    } finally {
      vi.mocked(NodeFS.mkdirSync).mockImplementation(real);
    }
  });

  it("names the slot holder and requester when a product already has a job", async () => {
    const f = remoteFixture();
    const runner = f.runner();
    const holder = f.startAs(runner, "release-seat");
    const when = holder.startedAt ?? holder.createdAt;
    let message = "";
    try {
      f.startAs(runner, "infra-seat");
    } catch (cause) {
      message = cause instanceof Error ? cause.message : String(cause);
    }
    expect(message).toContain(holder.id);
    expect(message).toContain("requesting seat release-seat");
    expect(message).toContain(`state ${holder.state}`);
    expect(message).toContain(when);
    expect(message).toContain("request from seat infra-seat");
    runner.cancel(holder.id, "release-seat");
    await waitFor(() => ["done", "failed"].includes(runner.get(holder.id)!.state));
    await f.finish(holder.id);
  });

  it("persists the job's own confirmed idle-stop outcome", async () => {
    const f = remoteFixture();
    const runner = f.runner({ idleStopMs: 1 });
    const job = f.startAs(runner, "release-seat");
    await waitFor(() => runner.get(job.id)?.state === "done");
    await waitFor(() => runner.get(job.id)?.stopEvidence?.settlement === "confirmed_stopped");

    expect(runner.get(job.id)?.stopEvidence).toMatchObject({
      requestOutcome: "accepted",
      settlement: "confirmed_stopped",
      terminalStatus: "completed",
      operationId: "stop_test",
    });
    const saved = JSON.parse(NodeFS.readFileSync(NodePath.join(job.outputDir, "job.json"), "utf8"));
    expect(saved.stopEvidence).toMatchObject({ settlement: "confirmed_stopped" });
    await f.finish(job.id);
  });

  it("keeps job.json reviewing, not done, until the job's review ends", async () => {
    const f = remoteFixture();
    const runner = f.runner();
    const job = f.start(runner);
    const startedAt = new Date().toISOString();
    const running = {
      state: "running",
      startedAt,
      repo: "r",
      base: "a",
      head: "b",
      model: REVIEW_MODEL,
    } as const;
    writeReview(job.outputDir, running);
    await waitFor(() => runner.get(job.id)?.state === "done");
    const file = NodePath.join(job.outputDir, "job.json");
    const raw = () => JSON.parse(NodeFS.readFileSync(file, "utf8"));
    // A caller polling the file waits, as remote.get's "running" makes it.
    expect(raw().state).toBe("reviewing");
    expect(raw().exitCode).toBeUndefined();
    expect(raw().checks).toEqual({ state: "done", exitCode: 0 });
    // Turnless itself still reads the checks' own state.
    expect(readSavedJob(file)).toMatchObject({ state: "done", exitCode: 0 });
    expect(readSavedJob(file)).not.toHaveProperty("checks");
    settleReviewingJob(job.outputDir);
    expect(raw().state).toBe("reviewing");
    writeReview(job.outputDir, { ...running, state: "done", finishedAt: startedAt });
    settleReviewingJob(job.outputDir);
    expect(raw()).toMatchObject({ state: "done", exitCode: 0 });
    expect(raw()).not.toHaveProperty("checks");
    await f.finish(job.id);
  });

  it("persists an uncertain idle-stop outcome on the same job", async () => {
    const f = remoteFixture();
    f.write("stop-cli-failure", ["1"]);
    const runner = f.runner({ idleStopMs: 1 });
    const job = f.startAs(runner, "release-seat");
    await waitFor(() => runner.get(job.id)?.state === "done");
    await waitFor(() => runner.get(job.id)?.stopEvidence?.settlement === "uncertain");

    expect(runner.get(job.id)?.stopEvidence).toMatchObject({
      requestOutcome: "uncertain",
      settlement: "uncertain",
      diagnostic: "cli-error",
    });
    const saved = JSON.parse(NodeFS.readFileSync(NodePath.join(job.outputDir, "job.json"), "utf8"));
    expect(saved.stopEvidence).toMatchObject({ settlement: "uncertain" });
    await f.finish(job.id);
  });
});

describe("remote machine restore", () => {
  it("identifies an oversized base only from the latest completed snapshot chain", () => {
    const largeBase = {
      chainId: "large-chain",
      generation: 0,
      kind: "base",
      status: "completed",
      createdAt: "2026-10-19T23:26:27.275Z",
      sizeBytes: 2_347_332_590,
      contentSizeBytes: 10_020_752_170,
      fileCount: 688_676,
    };
    const observed = oversizedCachedSnapshotBase({
      pageInfo: { hasMore: false },
      snapshots: [largeBase],
    });
    expect(observed).toEqual({
      chainId: "large-chain",
      generation: 0,
      sizeBytes: 2_347_332_590,
      contentSizeBytes: 10_020_752_170,
      fileCount: 688_676,
    });
    expect(
      oversizedCachedSnapshotBase({
        pageInfo: { hasMore: false },
        snapshots: [
          largeBase,
          {
            ...largeBase,
            chainId: "small-chain",
            createdAt: "2026-10-20T16:00:00Z",
            sizeBytes: 1000,
            contentSizeBytes: 2000,
            fileCount: 10,
          },
          {
            ...largeBase,
            chainId: "small-chain",
            generation: 1,
            kind: "incremental",
            createdAt: "2026-10-20T16:01:00Z",
            sizeBytes: 100,
            contentSizeBytes: 200,
            fileCount: 2,
          },
        ],
      }),
    ).toBeUndefined();
    expect(
      oversizedCachedSnapshotBase({ pageInfo: { hasMore: true }, snapshots: [largeBase] }),
    ).toBeUndefined();
  });

  it("starts fresh instead of restoring a stopped cache whose snapshot base is too large", async () => {
    const f = remoteFixture({ hydration: STALE });
    f.write("restore-replies", [RESTORING, RESTORED]);
    f.write("snapshots-json", [
      JSON.stringify({
        pageInfo: { hasMore: false },
        snapshots: [
          {
            chainId: "large-chain",
            generation: 0,
            kind: "base",
            status: "completed",
            createdAt: "2026-10-19T23:26:27.275Z",
            sizeBytes: 2_347_332_590,
            contentSizeBytes: 10_020_752_170,
            fileCount: 688_676,
          },
          {
            chainId: "large-chain",
            generation: 178,
            kind: "incremental",
            status: "completed",
            createdAt: "2026-10-20T16:38:31.847Z",
            sizeBytes: 4_876,
            contentSizeBytes: 20_025,
            fileCount: 11,
          },
        ],
      }),
    ]);
    const runner = f.runner();
    const job = f.start(runner);
    await waitFor(() => ["done", "failed"].includes(runner.get(job.id)!.state));

    expect(runner.get(job.id)).toMatchObject({
      state: "done",
      exitCode: 0,
      sandboxId: "bx_test",
      restoreCacheBypass: {
        reason: "oversized-snapshot-base",
        chainId: "large-chain",
        generation: 0,
        sizeBytes: 2_347_332_590,
        contentSizeBytes: 10_020_752_170,
        fileCount: 688_676,
      },
    });
    const calls = f.calls();
    expect(calls).toContain("snapshots --no-update bx_old --json --all");
    expect(calls.some((line) => line.startsWith("resume --no-update bx_old "))).toBe(false);
    expect(calls.filter((line) => line.startsWith("new --no-update"))).toHaveLength(1);
    await f.finish(job.id);
  });

  it("uses Boat's supported stop receipt and persists the exact completed operation", async () => {
    const f = remoteFixture({ hydration: RESTORED });
    f.write("state-bx_old", ["ready"]);
    f.write("restore-replies", [RESTORING, ',"hydrated":true,"hydratedAt":"2026-10-11T15:00:00Z"']);
    const runner = f.runner({ settleLimitMs: 100 });
    const job = f.start(runner);
    await waitFor(() => ["done", "failed"].includes(runner.get(job.id)!.state));

    const saved = runner.get(job.id)!;
    expect(saved.state).toBe("done");
    expect(saved.priorStopEvidence).toMatchObject({
      requestOutcome: "accepted",
      operationId: "stop_test",
      requestStatus: "pending",
      terminalStatus: "completed",
      completedAt: "2026-10-11T14:40:10Z",
    });
    expect(f.calls()).toContain("stop --no-update bx_old --json");
    expect(f.calls()).toContain("stop --no-update bx_old --status stop_test --json");
    expect(f.calls().some((line) => line.startsWith("stop ") && line.includes("--no-wait"))).toBe(
      false,
    );
    await f.finish(job.id);
  });

  it("persists bounded CLI failure evidence and fails without waiting ten minutes", async () => {
    const f = remoteFixture({ hydration: RESTORED });
    f.write("state-bx_old", ["ready"]);
    f.write("stop-cli-failure", ["1"]);
    const runner = f.runner({ settleLimitMs: 60_000 });
    const job = f.start(runner);
    await waitFor(() => ["done", "failed"].includes(runner.get(job.id)!.state));

    expect(runner.get(job.id)).toMatchObject({
      state: "failed",
      sandboxId: "bx_old",
      priorStopEvidence: {
        requestOutcome: "uncertain",
        diagnostic: "cli-error",
        stderrBytes: expect.any(Number),
      },
    });
    expect(runner.get(job.id)?.error).toContain("previous machine stop is unconfirmed");
    expect(f.calls()).toContain("stop --no-update bx_old --json");
    expect(f.calls().some((line) => line.startsWith("resume "))).toBe(false);
    expect(f.calls().some((line) => line.startsWith("new "))).toBe(false);
    expect(f.calls().some((line) => line.startsWith("scp "))).toBe(false);
    await f.finish(job.id);
  });

  it("uploads to the root disk and unpacks only once a resumed machine has restored", async () => {
    // Before the resume, info still shows the previous restore as done (stale).
    const f = remoteFixture({ hydration: STALE });
    f.write("restore-replies", [STALE, RESTORING, RESTORED]);
    const runner = f.runner();
    const job = f.start(runner);
    await waitFor(() => ["done", "failed"].includes(runner.get(job.id)!.state));
    const calls = f.calls();
    expect(runner.get(job.id)).toMatchObject({
      state: "done",
      exitCode: 0,
      prepared: "removed 0 older source folders",
    });
    const resumed = calls.findIndex((line) => line.startsWith("resume --no-update bx_old "));
    expect(calls[resumed]).toContain("--json --no-wait");
    const prep = calls.indexOf(
      `exec --no-update bx_old --json --timeout 600 -- bash /var/tmp/turnless-prep-${job.id}.sh`,
    );
    expect(resumed).toBeGreaterThan(0);
    // The stale reply, the restoring one, then the new restore time.
    expect(
      calls.slice(resumed, prep).filter((line) => line.startsWith("info ")).length,
    ).toBeGreaterThanOrEqual(3);
    // Every upload goes to the root disk, never into the home.
    expect(calls.filter((line) => line.startsWith("scp ") && / bx_old:\S+$/.test(line))).toEqual([
      expect.stringMatching(new RegExp(`bx_old:/var/tmp/turnless-src-${job.id}\\.tgz$`)),
      expect.stringMatching(new RegExp(`bx_old:/var/tmp/turnless-run-${job.id}\\.sh$`)),
      expect.stringMatching(new RegExp(`bx_old:/var/tmp/turnless-prep-${job.id}\\.sh$`)),
    ]);
    expect(
      calls.indexOf(
        `exec --no-update bx_old --json --detach -- bash /var/tmp/turnless-run-${job.id}.sh`,
      ),
    ).toBeGreaterThan(prep);
    await f.finish(job.id);
  });

  it("deletes the upload-only paths from the Mac copy once they are packed", async () => {
    const f = remoteFixture();
    const runner = f.runner();
    const source = NodePath.join(f.root, "src");
    NodeFS.mkdirSync(NodePath.join(source, ".review-vendor"));
    NodeFS.writeFileSync(NodePath.join(source, ".review-vendor", "x.tgz"), "x");
    NodeFS.writeFileSync(NodePath.join(f.root, "outside.txt"), "x");
    NodeFS.writeFileSync(NodePath.join(source, "kept.txt"), "x");
    f.write("keep-uploads", []);
    const job = runner.start(
      {
        product: "demo",
        dir: source,
        command: "make",
        include: [".review-vendor"],
        removeAfterPacking: [".review-vendor", "../outside.txt", "..", "."],
      },
      "t",
      f.root,
    );
    // Until it is packed, another review.run of this folder must not touch the vendor folder.
    expect(runner.unpackedIn(source)).toBe(job.id);
    await waitFor(() => ["done", "failed"].includes(runner.get(job.id)!.state));
    expect(runner.get(job.id)).toMatchObject({ state: "done" });
    expect(runner.unpackedIn(source)).toBeUndefined();
    expect(NodeFS.existsSync(NodePath.join(source, ".review-vendor"))).toBe(false);
    // Removed after the archive was packed, not before: the upload still has it.
    const listed = NodeChildProcess.spawnSync(
      "tar",
      ["-tzf", NodePath.join(f.root, "uploaded.tgz")],
      { encoding: "utf8" },
    );
    expect(listed.stdout.split("\n").map((line) => line.replace(/^\.\//, ""))).toContain(
      ".review-vendor/x.tgz",
    );
    // A path outside the folder, or the folder itself, is never removed.
    expect(NodeFS.existsSync(NodePath.join(f.root, "outside.txt"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(source, "kept.txt"))).toBe(true);
    await f.finish(job.id);
  });

  it("waits for a new machine to restore, and doesn't wait without the hydrated field", async () => {
    // An error reply first is no answer, even before boat has shown the restore fields.
    const f = remoteFixture();
    f.write("restore-replies", ["error", RESTORING, RESTORED]);
    const runner = f.runner();
    const job = f.start(runner);
    await waitFor(() => ["done", "failed"].includes(runner.get(job.id)!.state));
    expect(runner.get(job.id)?.state).toBe("done");
    await f.finish(job.id);

    // The warm-machine test's boat reports no hydrated field: readiness and the restore check
    // each need one info call, with no restore wait.
    const g = remoteFixture({ hydration: "" });
    const other = g.runner();
    const second = g.start(other);
    await waitFor(() => ["done", "failed"].includes(other.get(second.id)!.state));
    expect(other.get(second.id)?.state).toBe("done");
    const calls = g.calls();
    expect(
      calls
        .slice(calls.findIndex((line) => line.startsWith("resume --no-update bx_old ")))
        .filter((line) => line.startsWith("info ")),
    ).toHaveLength(2);
    await g.finish(second.id);
  });

  it("gives up when the machine never finishes restoring, and nothing runs", async () => {
    const f = remoteFixture({ hydration: STALE });
    f.write("restore-replies", [STALE, RESTORING]);
    const runner = f.runner({ hydrationLimitMs: 100 });
    const job = f.start(runner);
    await waitFor(() => ["done", "failed"].includes(runner.get(job.id)!.state));
    const failed = runner.get(job.id)!;
    expect(failed.state).toBe("failed");
    expect(failed.error).toMatch(
      /still restoring its saved files after \d+ minutes, so nothing ran/,
    );
    expect(failed.step).toBe("Restoring the machine's saved files");
    expect(
      f.calls().some((line) => line.includes("turnless-prep") && line.startsWith("exec ")),
    ).toBe(false);
    expect(f.calls().some((line) => line.includes("--detach"))).toBe(false);
    await f.finish(job.id);
  });

  it("settles and retires a machine after restore timeout so the next job gets a fresh cache", async () => {
    const f = remoteFixture({ hydration: STALE });
    f.write("restore-replies", [STALE, RESTORING]);
    const runner = f.runner({ hydrationLimitMs: 500, settleLimitMs: 100 });
    const first = f.start(runner);
    await f.waitEnd(first.id);
    // The job ends at once; its machine's stop settles in the background.
    await waitFor(() => runner.get(first.id)?.stopEvidence?.settlement === "confirmed_stopped");

    expect(runner.get(first.id)).toMatchObject({
      state: "failed",
      error: expect.stringMatching(/still restoring its saved files/),
      stopEvidence: {
        requestOutcome: "accepted",
        terminalStatus: "completed",
        settlement: "confirmed_stopped",
      },
    });
    expect(f.calls()).toContain("stop --no-update bx_old --json");
    expect(
      JSON.parse(
        NodeFS.readFileSync(NodePath.join(f.root, "data", "remote", "sandboxes.json"), "utf8"),
      ),
    ).toEqual({});

    // A fresh machine can restore normally; it must not resume the machine that timed out.
    f.write("restore-replies", [RESTORING, RESTORED]);
    const second = f.start(runner);
    await waitFor(() => ["done", "failed"].includes(runner.get(second.id)!.state));
    expect(runner.get(second.id)).toMatchObject({ state: "done", exitCode: 0 });
    const calls = f.calls();
    expect(calls.filter((line) => line.startsWith("resume --no-update bx_old "))).toHaveLength(1);
    expect(calls.filter((line) => line.startsWith("new --no-update"))).toHaveLength(1);
    expect(calls.some((line) => line.startsWith("exec ") && line.includes("--detach"))).toBe(true);
    await f.finish(first.id);
    await f.finish(second.id);
  });

  it("#44: a restore give-up ends failed at once and the next job takes a fresh machine while the stop is pending", async () => {
    const f = remoteFixture({ hydration: STALE });
    f.write("restore-replies", [STALE, RESTORING]);
    f.write("stop-pending-bx_old", ["pending"]);
    const runner = f.runner({ hydrationLimitMs: 40, settleLimitMs: 60_000 });
    const first = f.start(runner);
    await f.waitEnd(first.id);
    expect(runner.get(first.id)).toMatchObject({
      state: "failed",
      error: expect.stringMatching(/still restoring its saved files/),
    });
    // The slot is free while Boat still says the stop is pending.
    expect(runner.get(first.id)?.cleanupPending).toBeUndefined();
    expect(
      JSON.parse(
        NodeFS.readFileSync(NodePath.join(f.root, "data", "remote", "sandboxes.json"), "utf8"),
      ),
    ).toEqual({});

    f.write("restore-replies", [RESTORING, RESTORED]);
    const second = f.start(runner);
    await f.waitEnd(second.id);
    expect(runner.get(second.id)).toMatchObject({ state: "done", exitCode: 0 });
    const calls = f.calls();
    expect(calls.filter((line) => line.startsWith("resume --no-update bx_old "))).toHaveLength(1);
    expect(calls.filter((line) => line.startsWith("new --no-update"))).toHaveLength(1);
    NodeFS.rmSync(NodePath.join(f.root, "stop-pending-bx_old"), { force: true });
    await waitFor(() => runner.get(first.id)?.stopEvidence?.settlement === "confirmed_stopped");
    await f.finish(second.id);
  });

  it("cancelling while the machine restores stops it at once", async () => {
    const f = remoteFixture({ hydration: STALE });
    f.write("restore-replies", [RESTORING]);
    const runner = f.runner({ hydrationLimitMs: 60_000 });
    const job = f.start(runner);
    await waitFor(() => runner.get(job.id)?.step === "Restoring the machine's saved files");
    runner.cancel(job.id, "t");
    await f.waitEnd(job.id);
    expect(runner.get(job.id)).toMatchObject({
      state: "failed",
      error: "cancelled by t; the machine was stopped",
    });
    expect(
      JSON.parse(
        NodeFS.readFileSync(NodePath.join(f.root, "data", "remote", "sandboxes.json"), "utf8"),
      ),
    ).toEqual({});

    f.write("restore-replies", [RESTORING, RESTORED]);
    const next = f.start(runner);
    await waitFor(() => ["done", "failed"].includes(runner.get(next.id)!.state));
    expect(runner.get(next.id)).toMatchObject({ state: "done", exitCode: 0 });
    expect(f.calls().filter((line) => line.startsWith("new --no-update"))).toHaveLength(1);
    await f.finish(next.id);
  });

  it("marks persisted jobs failed only when their stamped owner process is gone", async () => {
    const f = remoteFixture({ hydration: STALE });
    f.write("restore-replies", [RESTORING]);
    const runner = f.runner({ hydrationLimitMs: 60_000 });
    const live = f.start(runner);
    await waitFor(() => runner.get(live.id)?.step === "Restoring the machine's saved files");

    const orphanIds = [
      ["rj-20261022081804-148e3d", "starting", 42123],
      ["rj-20261020161923-e91425", "running", 42124],
      ["rj-20261012155758-7995f4", "queued", undefined],
    ] as const;
    const orphanFiles = orphanIds.map(([id, state, ownerPid]) => {
      const outputDir = workspacePath(f.root, "work", "remote", id);
      NodeFS.mkdirSync(outputDir, { recursive: true });
      const file = NodePath.join(outputDir, "job.json");
      NodeFS.writeFileSync(
        file,
        JSON.stringify({
          id,
          product: "demo",
          dir: NodePath.join(f.root, "src"),
          command: "make",
          size: "default",
          requestedBy: "old-seat",
          ...(ownerPid === undefined ? {} : { ownerPid }),
          createdAt: "2026-10-22T08:18:04.000Z",
          state,
          step: "Restoring the machine's saved files",
          outputDir,
        }),
      );
      return file;
    });

    const kill = vi.spyOn(process, "kill").mockImplementation((pid) => {
      if (pid === 42123) throw Object.assign(new Error("process missing"), { code: "ESRCH" });
      return true;
    });
    try {
      expect(await reconcileAbandonedRemoteJobs([f.root])).toBe(2);
      expect(JSON.parse(NodeFS.readFileSync(orphanFiles[0]!, "utf8"))).toMatchObject({
        state: "failed",
        error: "lost on restart; no live collector could resume this job; machine state unverified",
        endedAt: expect.any(String),
      });
      expect(JSON.parse(NodeFS.readFileSync(orphanFiles[1]!, "utf8")).state).toBe("running");
      expect(JSON.parse(NodeFS.readFileSync(orphanFiles[2]!, "utf8"))).toMatchObject({
        state: "failed",
        error: expect.stringContaining("lost on restart"),
      });
      expect(runner.get(live.id)?.state).toBe("starting");
      expect(await reconcileAbandonedRemoteJobs([f.root])).toBe(0);
    } finally {
      kill.mockRestore();
    }

    runner.cancel(live.id, "test");
    await f.finish(live.id);
  });

  it("marks interrupted reviews on completed jobs failed while preserving live and completed reviews", () => {
    const f = remoteFixture();
    const ids = ["rj-review-dead", "rj-review-live", "rj-review-done"];
    const dirs = ids.map((id, i) => {
      const outputDir = workspacePath(f.root, "work", "remote", id);
      NodeFS.mkdirSync(outputDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(outputDir, "job.json"), JSON.stringify({
        id, product: "demo", dir: f.root, command: "make", size: "default", requestedBy: "seat",
        createdAt: "2026-10-22T08:18:04.000Z", state: "done", outputDir,
        ownerPid: i === 1 ? 42124 : 42123,
      }));
      NodeFS.writeFileSync(NodePath.join(outputDir, "review.json"), JSON.stringify({
        state: i === 2 ? "done" : "running", startedAt: "2026-10-22T08:18:04.000Z",
        repo: "repo", base: "base", head: "head", model: "model",
      }));
      NodeFS.writeFileSync(NodePath.join(outputDir, "review-bot.json"), JSON.stringify({
        state: i === 2 ? "done" : "running", startedAt: "2026-10-22T08:18:04.000Z",
      }));
      return outputDir;
    });
    const kill = vi.spyOn(process, "kill").mockImplementation((pid) => {
      if (pid === 42123) throw Object.assign(new Error("process missing"), { code: "ESRCH" });
      return true;
    });
    try {
      reconcileAbandonedRemoteJobs([f.root]);
      const read = (i: number, name: string) => JSON.parse(NodeFS.readFileSync(NodePath.join(dirs[i]!, name), "utf8"));
      for (const name of ["review.json", "review-bot.json"]) {
        expect(read(0, name)).toMatchObject({ state: "failed", error: expect.stringContaining("restarted") });
        expect(read(1, name).state).toBe("running");
        expect(read(2, name).state).toBe("done");
      }
    } finally { kill.mockRestore(); }
  });

  it.each([0, 11 * 60_000])(
    "reattaches a dead owner's detached Boat job after %i ms and records its actual result",
    async (elapsed) => {
      const f = remoteFixture();
      const id = "rj-20261023005246-0bc448";
      const outputDir = workspacePath(f.root, "work", "remote", id);
      NodeFS.mkdirSync(outputDir, { recursive: true });
      NodeFS.mkdirSync(NodePath.join(f.root, "data", "remote"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(f.root, "data", "remote", "sandboxes.json"),
        JSON.stringify({ "demo:default": { id: "bx_existing", size: "default" } }),
      );
      f.write("state-bx_existing", ["ready"]);
      f.write("exec-output-bx_existing", ["0 17\\n@@TAIL@@\\nfinished\\n"]);
      const file = NodePath.join(outputDir, "job.json");
      NodeFS.writeFileSync(
        file,
        JSON.stringify({
          id,
          product: "demo",
          dir: NodePath.join(f.root, "src"),
          command: "make",
          size: "default",
          requestedBy: "old-seat",
          ownerPid: 42123,
          createdAt: "2026-10-23T00:52:46.000Z",
          startedAt: new Date(Date.now() - elapsed).toISOString(),
          state: "running",
          sandboxId: "bx_existing",
          timeoutMinutes: 10,
          outputDir,
        }),
      );
      const runner = f.runner({ workspaces: [f.root] });
      const kill = vi.spyOn(process, "kill").mockImplementation((pid) => {
        if (pid === 42123) throw Object.assign(new Error("process missing"), { code: "ESRCH" });
        return true;
      });
      try {
        expect(await reconcileAbandonedRemoteJobs([f.root], runner)).toBe(1);
        await waitFor(() => runner.get(id)?.state === "done");
        expect(runner.get(id)).toMatchObject({
          state: "done",
          exitCode: 0,
          seconds: 17,
          sandboxId: "bx_existing",
        });
        expect(f.calls().some((line) => line.startsWith("stop "))).toBe(false);
        expect(f.calls().some((line) => line.includes(" --detach "))).toBe(false);
        expect(
          f.calls().some((line) => line.startsWith("new ") || line.startsWith("resume ")),
        ).toBe(false);
      } finally {
        kill.mockRestore();
        NodeFS.rmSync(f.root, { recursive: true, force: true });
      }
    },
  );

  it("persists the live partial log while reattaching, before the final result arrives", async () => {
    const f = remoteFixture();
    const id = "rj-20261023005247-0bc448";
    const outputDir = workspacePath(f.root, "work", "remote", id);
    NodeFS.mkdirSync(outputDir, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(f.root, "data", "remote"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(f.root, "data", "remote", "sandboxes.json"),
      JSON.stringify({ "demo:default": { id: "bx_existing", size: "default" } }),
    );
    f.write("state-bx_existing", ["ready"]);
    f.write("exec-output-bx_existing", ["@@TAIL@@\\npartial validation output\\n"]);
    const file = NodePath.join(outputDir, "job.json");
    NodeFS.writeFileSync(
      file,
      JSON.stringify({
        id,
        product: "demo",
        dir: NodePath.join(f.root, "src"),
        command: "make",
        size: "default",
        requestedBy: "old-seat",
        ownerPid: 42123,
        createdAt: "2026-10-23T00:52:46.000Z",
        startedAt: new Date().toISOString(),
        state: "running",
        sandboxId: "bx_existing",
        timeoutMinutes: 10,
        outputDir,
      }),
    );
    const runner = f.runner({ workspaces: [f.root] });
    const kill = vi.spyOn(process, "kill").mockImplementation((pid) => {
      if (pid === 42123) throw Object.assign(new Error("process missing"), { code: "ESRCH" });
      return true;
    });
    try {
      expect(await reconcileAbandonedRemoteJobs([f.root], runner)).toBe(1);
      await waitFor(() => NodeFS.existsSync(NodePath.join(outputDir, "log.txt")));
      expect(NodeFS.readFileSync(NodePath.join(outputDir, "log.txt"), "utf8")).toContain(
        "partial validation output",
      );
      f.write("exec-output-bx_existing", ["0 17\\n@@TAIL@@\\nfinished\\n"]);
      await waitFor(() => runner.get(id)?.state === "done");
      expect(runner.get(id)).toMatchObject({ state: "done", exitCode: 0, seconds: 17 });
    } finally {
      kill.mockRestore();
      NodeFS.rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("does not attach the previous job's stop time to the next job", async () => {
    const f = remoteFixture();
    const runner = f.runner();
    const first = f.start(runner);
    await waitFor(() => runner.get(first.id)?.state === "running");
    runner.cancel(first.id, "test");
    await waitFor(() => runner.get(first.id)?.state === "failed");
    expect(runner.get(first.id)?.stopEvidence?.completedAt).toBeDefined();

    const next = f.start(runner);
    await waitFor(() => runner.get(next.id)?.state === "done");
    expect(runner.get(next.id)?.stopEvidence).toBeUndefined();
    expect(runner.get(next.id)?.priorStopEvidence?.settlement).toBe("confirmed_stopped");
    expect(Date.parse(runner.get(first.id)!.stopEvidence!.completedAt!)).toBeLessThan(
      Date.parse(runner.get(next.id)!.startedAt!),
    );
    await f.finish(next.id);
  });

  it("reports a persisted stop before startedAt as prior-machine evidence", () => {
    const f = remoteFixture();
    const id = "rj-20261023005559-cce973";
    const outputDir = workspacePath(f.root, "work", "remote", id);
    NodeFS.mkdirSync(outputDir, { recursive: true });
    const file = NodePath.join(outputDir, "job.json");
    NodeFS.writeFileSync(
      file,
      JSON.stringify({
        id,
        product: "demo",
        dir: NodePath.join(f.root, "src"),
        command: "make",
        size: "default",
        requestedBy: "seat",
        createdAt: "2026-10-23T00:55:59.000Z",
        startedAt: "2026-10-23T00:56:02.000Z",
        state: "failed",
        outputDir,
        stopEvidence: {
          requestOutcome: "accepted",
          settlement: "confirmed_stopped",
          completedAt: "2026-10-23T00:55:59.000Z",
          stdoutBytes: 0,
          stderrBytes: 0,
        },
      }),
    );
    expect(readSavedJob(file)).toMatchObject({
      priorStopEvidence: {
        settlement: "confirmed_stopped",
        completedAt: "2026-10-23T00:55:59.000Z",
      },
    });
    expect(readSavedJob(file)?.stopEvidence).toBeUndefined();
    NodeFS.rmSync(f.root, { recursive: true, force: true });
  });

  it("runs abandoned-job recovery and settlement once per process startup", async () => {
    const f = remoteFixture();
    const reconcileAtStartup = createRemoteJobStartupReconciler();

    const id = "rj-20261022091804-148e3d";
    const outputDir = workspacePath(f.root, "work", "remote", id);
    NodeFS.mkdirSync(outputDir, { recursive: true });
    const file = NodePath.join(outputDir, "job.json");
    NodeFS.writeFileSync(
      file,
      JSON.stringify({
        id,
        product: "demo",
        dir: NodePath.join(f.root, "src"),
        command: "make",
        size: "default",
        requestedBy: "old-seat",
        ownerPid: 42123,
        createdAt: "2026-10-22T09:18:04.000Z",
        state: "starting",
        outputDir,
      }),
    );

    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("process missing"), { code: "ESRCH" });
    });
    try {
      expect(await reconcileAtStartup([f.root])).toBe(1);
      expect(JSON.parse(NodeFS.readFileSync(file, "utf8"))).toMatchObject({
        state: "failed",
        error: expect.stringContaining("lost on restart"),
      });
      expect(await reconcileAtStartup([f.root])).toBe(0);
    } finally {
      kill.mockRestore();
      NodeFS.rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("settles jobs from both the current and legacy workspace directories", async () => {
    const f = remoteFixture();
    const ids = ["rj-current-root-148e3d", "rj-fray-root-148e3d"];
    const currentFile = workspacePath(f.root, "work", "remote", ids[0]!, "job.json");
    const legacyFile = NodePath.join(f.root, ".fray", "work", "remote", ids[1]!, "job.json");
    for (const file of [currentFile, legacyFile]) {
      NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
      NodeFS.writeFileSync(
        file,
        JSON.stringify({
          id: NodePath.basename(NodePath.dirname(file)),
          product: "demo",
          dir: NodePath.join(f.root, "src"),
          command: "make",
          size: "default",
          requestedBy: "old-seat",
          createdAt: "2026-10-23T09:18:04.000Z",
          state: "running",
          outputDir: NodePath.dirname(file),
        }),
      );
    }

    const stopped: string[] = [];
    const runner = {
      reattach: () => false,
      stopLost: async (job: RemoteJob) => {
        stopped.push(job.id);
        return job;
      },
    } as unknown as RemoteRunner;
    try {
      expect(reconcileAbandonedRemoteJobs([f.root], runner)).toBe(2);
      await waitFor(() => stopped.length === 2);
      expect(stopped).toEqual(expect.arrayContaining(ids));
    } finally {
      NodeFS.rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("does not settle duplicate job IDs found in multiple workspace directories", async () => {
    const f = remoteFixture();
    const id = "rj-duplicate-root-148e3d";
    const files = [
      workspacePath(f.root, "work", "remote", id, "job.json"),
      NodePath.join(f.root, ".fray", "work", "remote", id, "job.json"),
    ];
    for (const file of files) {
      NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
      NodeFS.writeFileSync(
        file,
        JSON.stringify({
          id,
          product: "demo",
          dir: NodePath.join(f.root, "src"),
          command: "make",
          size: "default",
          requestedBy: "old-seat",
          createdAt: "2026-10-23T09:18:04.000Z",
          state: "running",
          outputDir: NodePath.dirname(file),
        }),
      );
    }
    const errors: string[] = [];
    const stopped: string[] = [];
    const runner = {
      reattach: () => false,
      stopLost: async (job: RemoteJob) => {
        stopped.push(job.id);
        return job;
      },
    } as unknown as RemoteRunner;
    try {
      expect(reconcileAbandonedRemoteJobs([f.root], runner, (jobId) => errors.push(jobId))).toBe(0);
      expect(errors).toEqual([id]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(stopped).toEqual([]);
      expect(JSON.parse(NodeFS.readFileSync(files[0]!, "utf8")).state).toBe("running");
      expect(JSON.parse(NodeFS.readFileSync(files[1]!, "utf8")).state).toBe("running");
    } finally {
      NodeFS.rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("does not hold startup delivery for slow sequential orphan settlement", async () => {
    const f = remoteFixture();
    const errors: Array<{ jobId: string; cause: unknown }> = [];
    const reconcileAtStartup = createRemoteJobStartupReconciler((jobId, cause) =>
      errors.push({ jobId, cause }),
    );
    const ids = ["rj-20261023091804-148e3d", "rj-20261023091805-148e3d"];
    for (const id of ids) {
      const outputDir = workspacePath(f.root, "work", "remote", id);
      NodeFS.mkdirSync(outputDir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(outputDir, "job.json"),
        JSON.stringify({
          id,
          product: "demo",
          dir: NodePath.join(f.root, "src"),
          command: "make",
          size: "default",
          requestedBy: "old-seat",
          createdAt: "2026-10-23T09:18:04.000Z",
          state: "running",
          outputDir,
        }),
      );
    }

    let releaseFirst!: () => void;
    const firstStop = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const stopCalls: string[] = [];
    const runner = {
      reattach: () => false,
      stopLost: async (job: RemoteJob) => {
        stopCalls.push(job.id);
        if (job.id === ids[0]) await firstStop;
        else throw new Error("provider stop failed");
        return job;
      },
    } as unknown as RemoteRunner;

    try {
      const result = reconcileAtStartup([f.root], runner);
      expect(result).toBe(2);
      expect(stopCalls).toEqual([ids[0]]);
      // Startup has returned even though the first Boat stop is still pending.
      expect(reconcileAtStartup([f.root], runner)).toBe(0);

      releaseFirst();
      await waitFor(() => stopCalls.length === 2);
      await waitFor(() => errors.length === 1);
      expect(stopCalls).toEqual(ids);
      expect(errors[0]?.jobId).toBe(ids[1]);
      expect(errors[0]?.cause).toBeInstanceOf(Error);
    } finally {
      releaseFirst();
      NodeFS.rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("#44: remote.cancel ends a starting job at once while its stop settles", async () => {
    const f = remoteFixture({ hydration: STALE });
    f.write("restore-replies", [RESTORING, RESTORING, RESTORING]);
    const runner = f.runner({ hydrationLimitMs: 60_000, settleLimitMs: 60_000 });
    await waitFor(() => f.calls().some((line) => line.startsWith("info --no-update bx_old")));
    f.write("stop-pending-bx_old", ["pending"]);

    const job = f.start(runner);
    await waitFor(() => runner.get(job.id)?.step === "Restoring the machine's saved files");
    const answer = runner.cancel(job.id, "t");
    expect(answer?.state).toBe("failed");
    expect(answer?.endedAt).toBeTruthy();
    await waitFor(() => f.calls().some((line) => line === "stop --no-update bx_old --json"));
    expect(runner.get(job.id)?.state).toBe("failed");
    await f.waitEnd(job.id);
    NodeFS.rmSync(NodePath.join(f.root, "stop-pending-bx_old"), { force: true });
    await waitFor(() => runner.get(job.id)?.stopEvidence?.settlement === "confirmed_stopped");
    await f.finish(job.id);
    expect(runner.get(job.id)).toMatchObject({
      state: "failed",
      error: "cancelled by t; the machine was stopped",
      stopEvidence: { terminalStatus: "completed", settlement: "confirmed_stopped" },
    });
  });

  it("fails fast when a stop lands while the resumed machine is restoring", async () => {
    const f = remoteFixture({ hydration: STALE });
    f.write("restore-replies", [RESTORING]);
    const runner = f.runner({ hydrationLimitMs: 60_000 });
    // Let the runner's startup leftover check finish before scripting the resume lifecycle.
    await waitFor(() => f.calls().some((line) => line.startsWith("info --no-update bx_old")));
    f.write("resume-states", ["ready", "stopped"]);

    const startedAt = Date.now();
    const job = f.start(runner);
    await f.waitEnd(job.id);

    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(runner.get(job.id)).toMatchObject({
      state: "failed",
      error: "machine bx_old stopped while its saved files were restoring",
    });
    expect(f.calls().some((line) => line.startsWith("exec "))).toBe(false);
    await f.finish(job.id);
  });

  it("retries a failed upload once", async () => {
    const f = remoteFixture();
    f.write("scp-failures", ["1"]);
    const runner = f.runner();
    const job = f.start(runner);
    await waitFor(() => ["done", "failed"].includes(runner.get(job.id)!.state));
    expect(runner.get(job.id)?.state).toBe("done");
    expect(
      f.calls().filter((line) => line.endsWith(`:/var/tmp/turnless-src-${job.id}.tgz`)),
    ).toHaveLength(2);
    await f.finish(job.id);
  });

  it("fails with an upload error when the upload fails twice, and nothing runs", async () => {
    const f = remoteFixture();
    f.write("scp-failures", ["2"]);
    const runner = f.runner();
    const job = f.start(runner);
    await waitFor(() => ["done", "failed"].includes(runner.get(job.id)!.state));
    const failed = runner.get(job.id)!;
    expect(failed.state).toBe("failed");
    expect(failed.error).toMatch(
      /^uploading source\.tgz to the machine failed twice, so nothing ran: scp: write remote ".*turnless-src-.*\.tgz": Failure$/,
    );
    expect(f.calls().some((line) => line.startsWith("exec "))).toBe(false);
    await f.finish(job.id);
  });

  it("keeps waiting through replies without the restore fields once boat has shown them", async () => {
    // An error object, then a reply without `hydrated`, right after the resume.
    const f = remoteFixture({ hydration: STALE });
    f.write("restore-replies", ["error", "", RESTORING, RESTORED]);
    const runner = f.runner();
    const job = f.start(runner);
    await waitFor(() => ["done", "failed"].includes(runner.get(job.id)!.state));
    expect(runner.get(job.id)?.state).toBe("done");
    const calls = f.calls();
    const prep = calls.findIndex((line) => line.includes(`bash /var/tmp/turnless-prep-${job.id}`));
    expect(
      calls
        .slice(
          calls.findIndex((line) => line.startsWith("resume --no-update bx_old ")),
          prep,
        )
        .filter((line) => line.startsWith("info ")),
    ).toHaveLength(4);
    await f.finish(job.id);
  });

  it("takes not-restored then restored as the new restore when boat gives no restore time", async () => {
    const f = remoteFixture({ hydration: ',"hydrated":true' });
    f.write("restore-replies", [',"hydrated":true', ',"hydrated":false', ',"hydrated":true']);
    const runner = f.runner();
    const job = f.start(runner);
    await waitFor(() => ["done", "failed"].includes(runner.get(job.id)!.state));
    expect(runner.get(job.id)?.state).toBe("done");
    await f.finish(job.id);
  });

  it("retires a warm machine when upload fails before restore completes", async () => {
    const f = remoteFixture({ hydration: STALE });
    f.write("restore-replies", [STALE, STALE, RESTORED]);
    f.write("scp-failures", ["2"]);
    const runner = f.runner();
    const first = f.start(runner);
    await waitFor(() => runner.get(first.id)?.state === "failed");
    expect(runner.get(first.id)?.error).toMatch(/^uploading source\.tgz/);
    // The interrupted machine was retired, so the next job gets a fresh, restored cache.
    f.write("restore-replies", [RESTORED]);
    const second = f.start(runner);
    await waitFor(() => ["done", "failed"].includes(runner.get(second.id)!.state));
    expect(runner.get(second.id)?.state).toBe("done");
    const calls = f.calls();
    expect(calls.filter((line) => line.startsWith("resume "))).toHaveLength(1);
    expect(calls.filter((line) => line.startsWith("new --no-update"))).toHaveLength(1);
    expect(calls.filter((line) => line.startsWith("info ")).length).toBeGreaterThanOrEqual(5);
    await f.finish(second.id);
  });

  it("cancelling during the upload ends it at once; nothing is readied or run", async () => {
    const f = remoteFixture();
    f.write("restore-replies", [RESTORED]);
    f.write("slow-scp", ["30"]);
    const runner = f.runner();
    const job = f.start(runner);
    await waitFor(() => f.calls().some((line) => line.startsWith("scp ")));
    runner.cancel(job.id, "t");
    await f.finish(job.id, () => {
      const calls = f.calls();
      expect(calls.filter((line) => line.startsWith("scp "))).toHaveLength(1);
      expect(calls.some((line) => line.startsWith("exec "))).toBe(false);
      expect(
        calls
          .filter((line) => line.startsWith("stop --no-update") && !line.includes(" --status "))
          .at(-1),
      ).toBe("stop --no-update bx_test --json");
    });
    expect(runner.get(job.id)).toMatchObject({
      state: "failed",
      error: "cancelled by t; the machine was stopped",
    });
  });

  it("persists a stopped upload cancellation while its machine's stop settles in the background", async () => {
    const f = remoteFixture();
    f.write("restore-replies", [RESTORED]);
    f.write("observed-upload", ["yes"]);
    f.write("delay-stop-observation", ["yes"]);
    const runner = f.runner();
    const job = f.start(runner);
    try {
      await waitFor(() => NodeFS.existsSync(NodePath.join(f.root, "upload-ready")));
      runner.cancel(job.id, "t");
      await waitFor(() => {
        const saved = JSON.parse(NodeFS.readFileSync(NodePath.join(job.outputDir, "job.json"), "utf8"));
        return saved.state === "failed" && saved.stopEvidence?.settlement === "confirmed_stopped";
      }, 1_500);
      const saved = JSON.parse(NodeFS.readFileSync(NodePath.join(job.outputDir, "job.json"), "utf8"));
      expect(saved.endedAt).toBeTruthy();
      expect(f.calls().some((line) => line.startsWith("exec "))).toBe(false);
      await f.waitEnd(job.id, 15_000);
      await waitFor(() => !runner.get(job.id)?.cleanupPending);
      expect(remoteJobCanWake(saved, runner.get(job.id))).toBe(true);
      NodeFS.rmSync(NodePath.join(f.root, "observed-upload"), { force: true });
      NodeFS.rmSync(NodePath.join(f.root, "delay-stop-observation"), { force: true });
      const next = f.start(runner);
      await f.waitEnd(next.id, 15_000);
    } finally {
      NodeFS.rmSync(f.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("keeps an uncertain cancellation stop unconfirmed in the final record", async () => {
    const f = remoteFixture();
    f.write("restore-replies", [RESTORED]);
    f.write("observed-upload", ["yes"]);
    f.write("stop-no-id", ["yes"]);
    f.write("delay-stop-observation", ["yes"]);
    const runner = f.runner({ settleLimitMs: 3_500 });
    const job = f.start(runner);
    try {
      await waitFor(() => NodeFS.existsSync(NodePath.join(f.root, "upload-ready")));
      f.write("slow-info", ["1"]);
      runner.cancel(job.id, "t");
      await waitFor(() => JSON.parse(NodeFS.readFileSync(NodePath.join(job.outputDir, "job.json"), "utf8")).stopEvidence?.settlement === "uncertain");
      const pending = JSON.parse(NodeFS.readFileSync(NodePath.join(job.outputDir, "job.json"), "utf8"));
      expect(pending.state).toBe("failed");
      expect(pending.endedAt).toBeTruthy();
      await f.waitEnd(job.id, 15_000);
      const read = () => JSON.parse(NodeFS.readFileSync(NodePath.join(job.outputDir, "job.json"), "utf8"));
      await waitFor(() => String(read().error).includes("incomplete-restore machine's stop is not confirmed"), 15_000);
      const saved = read();
      expect(saved.state).toBe("failed");
      expect(saved.stopEvidence?.settlement).toBe("uncertain");
      expect(saved.error).toContain("stop is unconfirmed");
      expect(saved.error).toContain("incomplete-restore machine's stop is not confirmed");
      expect(saved.error).not.toContain("machine was stopped");
    } finally { NodeFS.rmSync(f.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });

  it("retains the original restore failure if cancellation arrives during its background cleanup", async () => {
    const f = remoteFixture({ hydration: STALE });
    f.write("restore-replies", [STALE, RESTORING]);
    f.write("slow-stop", ["0.5"]);
    const runner = f.runner({ hydrationLimitMs: 40, settleLimitMs: 200 });
    const job = f.start(runner);
    try {
      await waitFor(() => f.calls().some((line) => line.startsWith("stop --no-update bx_old --json")));
      expect(runner.get(job.id)?.error).toContain("still restoring its saved files");
      // The job already ended when it gave up; a late cancel changes nothing.
      expect(runner.get(job.id)?.state).toBe("failed");
      runner.cancel(job.id, "t");
      await f.waitEnd(job.id, 15_000);
      await waitFor(() => runner.get(job.id)?.stopEvidence !== undefined, 15_000);
      const saved = JSON.parse(NodeFS.readFileSync(NodePath.join(job.outputDir, "job.json"), "utf8"));
      expect(saved.error).toContain("still restoring its saved files");
      expect(saved.error).not.toContain("cancelled by t");
    } finally { NodeFS.rmSync(f.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });

  it("stops the machine of a job lost in a restart and saves the stop", async () => {
    const f = remoteFixture();
    const runner = f.runner();
    const outputDir = NodePath.join(f.root, "lost");
    const job = await runner.stopLost(
      {
        id: "rj-lost",
        product: "p",
        dir: f.root,
        command: "true",
        size: "default",
        requestedBy: "seat",
        createdAt: new Date().toISOString(),
        state: "running",
        sandboxId: "bx_lost",
        outputDir,
      },
      "t",
    );
    expect(
      f
        .calls()
        .filter((line) => line.startsWith("stop --no-update") && !line.includes(" --status "))
        .at(-1),
    ).toBe("stop --no-update bx_lost --json");
    expect(job).toMatchObject({
      state: "failed",
      error: "lost on restart; no live collector resumed the job; machine state absent.",
      stopEvidence: { observedState: "absent" },
    });
    expect(job.stopEvidence).toBeDefined();
    expect(
      JSON.parse(NodeFS.readFileSync(NodePath.join(outputDir, "job.json"), "utf8")).state,
    ).toBe("failed");
  });

  it("confirms a lost job's machine is gone from Boat's list when its stop is refused", async () => {
    const f = remoteFixture();
    f.write("stop-cli-failure", ["1"]);
    const runner = f.runner();
    const job = await runner.stopLost(
      {
        id: "rj-gone",
        product: "p",
        dir: f.root,
        command: "true",
        size: "default",
        requestedBy: "seat",
        createdAt: new Date().toISOString(),
        state: "running",
        sandboxId: "bx_gone",
        outputDir: NodePath.join(f.root, "gone"),
      },
      "t",
    );
    expect(f.calls().some((line) => line === "--no-update --json list --all")).toBe(true);
    expect(job.stopEvidence).toMatchObject({
      requestOutcome: "uncertain",
      observedState: "absent",
      settlement: "confirmed_stopped",
    });
  });

  it("cancelling while the machine starts stops it before any upload", async () => {
    const f = remoteFixture({ hydration: "" });
    f.write("slow-resume", ["0.3"]);
    const runner = f.runner();
    const job = f.start(runner);
    await waitFor(() => runner.get(job.id)?.sandboxId === "bx_old");
    runner.cancel(job.id, "t");
    await f.finish(job.id, () => {
      const calls = f.calls();
      expect(calls.some((line) => line.startsWith("scp "))).toBe(false);
      expect(
        calls
          .filter((line) => line.startsWith("stop --no-update") && !line.includes(" --status "))
          .at(-1),
      ).toBe("stop --no-update bx_old --json");
    });
    expect(runner.get(job.id)?.error).toBe("cancelled by t; the machine was stopped");
  });

  it("cancelling while the folder is readied ends it at once and runs nothing", async () => {
    const f = remoteFixture();
    f.write("slow-prep", ["30"]);
    const runner = f.runner();
    const job = f.start(runner);
    await waitFor(() =>
      f.calls().some((line) => line.includes("turnless-prep") && line.startsWith("exec ")),
    );
    runner.cancel(job.id, "t");
    await f.finish(job.id, () => {
      const calls = f.calls();
      expect(calls.some((line) => line.includes("--detach"))).toBe(false);
      expect(
        calls
          .filter((line) => line.startsWith("stop --no-update") && !line.includes(" --status "))
          .at(-1),
      ).toBe("stop --no-update bx_test --json");
    });
    expect(runner.get(job.id)?.error).toBe("cancelled by t; the machine was stopped");
  });

  it("keeps the product's machine when info fails once or the resume call is cut off", async () => {
    const f = remoteFixture({ hydration: "" });
    // The first failure goes to the leftover check when the runner starts.
    f.write("info-failures", ["2"]);
    f.write("resume-failures", ["1"]);
    const runner = f.runner();
    const job = f.start(runner);
    await waitFor(() => ["done", "failed"].includes(runner.get(job.id)!.state));
    expect(runner.get(job.id)).toMatchObject({ state: "done", sandboxId: "bx_old" });
    expect(f.calls().some((line) => line.startsWith("new "))).toBe(false);
    await f.finish(job.id);

    // An error reply instead of the machine is asked again too.
    const g = remoteFixture({ hydration: "error" });
    const other = g.runner({ retryPauseMs: 300 });
    // Leftover check and first look see the error; the machine answers after that.
    await waitFor(() => g.calls().filter((line) => line.startsWith("info ")).length === 1);
    const second = g.start(other);
    await waitFor(() => g.calls().filter((line) => line.startsWith("info ")).length === 2);
    g.write("hydration-bx_old", [""]);
    await waitFor(() => ["done", "failed"].includes(other.get(second.id)!.state));
    expect(other.get(second.id)).toMatchObject({ state: "done", sandboxId: "bx_old" });
    expect(g.calls().some((line) => line.startsWith("new "))).toBe(false);
    await g.finish(second.id);
  });

  it("doesn't wait for a new restore when boat says a resumed machine is already running", async () => {
    // No new restore time ever comes; the previous one stays.
    const f = remoteFixture({ hydration: STALE });
    f.write("resume-running", ["1"]);
    const runner = f.runner();
    const job = f.start(runner);
    await waitFor(() => ["done", "failed"].includes(runner.get(job.id)!.state));
    expect(runner.get(job.id)).toMatchObject({
      state: "done",
      sandboxId: "bx_old",
      resumeEvidence: { event: "accepted", status: "running" },
    });
    expect(f.calls().some((line) => line.startsWith("new "))).toBe(false);
    await f.finish(job.id);
  });

  it("records an uncertain resume and never creates a replacement machine", async () => {
    const f = remoteFixture({ hydration: "" });
    f.write("resume-uncertain", ["1"]);
    const runner = f.runner({ settleLimitMs: 20 });
    const job = f.start(runner);
    await f.finish(job.id, () => {
      const failed = runner.get(job.id)!;
      expect(failed).toMatchObject({
        state: "failed",
        sandboxId: "bx_old",
        resumeEvidence: { event: "accepted", status: "resuming" },
        uncertainOperation: {
          outcome: "uncertain", operation: "resume", machineId: "bx_old",
          evidence: { event: "accepted", status: "resuming" },
        },
      });
      expect(failed.error).toContain("resume of machine bx_old is unconfirmed");
      expect(failed.error).toContain("remote.reconcile");
      expect(f.calls().filter((line) => line.startsWith("resume "))).toHaveLength(1);
      expect(f.calls().filter((line) => line.startsWith("new "))).toHaveLength(0);
      const saved = JSON.parse(
        NodeFS.readFileSync(NodePath.join(failed.outputDir, "job.json"), "utf8"),
      );
      expect(saved.uncertainOperation).toEqual({
        outcome: "uncertain", operation: "resume", machineId: "bx_old",
        evidence: { event: "accepted", status: "resuming" },
      });
    });
  });

  it("keeps an unstructured resume reply uncertain without creating a replacement", async () => {
    const f = remoteFixture({ hydration: "" });
    f.write("resume-unknown", ["1"]);
    const runner = f.runner();
    const job = f.start(runner);
    await f.finish(job.id, () => {
      expect(runner.get(job.id)).toMatchObject({
        state: "failed",
        sandboxId: "bx_old",
        uncertainOperation: { outcome: "uncertain", operation: "resume", machineId: "bx_old" },
      });
      expect(f.calls().filter((line) => line.startsWith("resume "))).toHaveLength(1);
      expect(f.calls().filter((line) => line.startsWith("new "))).toHaveLength(0);
    });
  });

  it("reconciles a confirmed stopped uncertain resume before creating a fresh machine", async () => {
    const f = remoteFixture({ hydration: "" });
    f.write("resume-accepted-only", ["1"]);
    const runner = f.runner({ settleLimitMs: 40 });
    const first = f.start(runner);
    await f.waitEnd(first.id);
    const failed = runner.get(first.id)!;
    expect(failed.uncertainOperation?.operation).toBe("resume");
    expect(f.calls().filter((line) => line.startsWith("new "))).toHaveLength(0);
    await expect(runner.reconcileResume(failed)).resolves.toEqual({ machineId: "bx_old", retired: true });
    const second = f.start(runner);
    await f.finish(second.id, () => {
      expect(runner.get(second.id)).toMatchObject({ state: "done", sandboxId: "bx_test" });
      expect(f.calls().filter((line) => line.startsWith("new "))).toHaveLength(1);
      expect(f.calls().filter((line) => line.startsWith("delete "))).toHaveLength(0);
    });
  });

  it("does not retire an uncertain resume when the fresh stop is unconfirmed", async () => {
    const f = remoteFixture({ hydration: "" });
    f.write("resume-unknown", ["1"]);
    const runner = f.runner({ settleLimitMs: 40 });
    const first = f.start(runner);
    await f.waitEnd(first.id);
    f.write("stop-pending-bx_old", ["1"]);
    await expect(runner.reconcileResume(runner.get(first.id)!)).rejects.toThrow(/stop is unconfirmed/);
    const registry = JSON.parse(NodeFS.readFileSync(NodePath.join(f.root, "data/remote/sandboxes.json"), "utf8"));
    expect(registry["demo:default"].id).toBe("bx_old");
    await f.finish(first.id);
  });

  it("reconciles a stopped machine when a fresh stop returns no operation id", async () => {
    const f = remoteFixture({ hydration: "" });
    f.write("resume-accepted-only", ["1"]);
    const runner = f.runner({ settleLimitMs: 40 });
    const first = f.start(runner);
    await f.waitEnd(first.id);
    f.write("stop-no-id", ["1"]);
    const before = f.calls().filter((line) => line.startsWith("info --no-update bx_old ")).length;
    await expect(runner.reconcileResume(runner.get(first.id)!)).resolves.toEqual({ machineId: "bx_old", retired: true });
    expect(f.calls().filter((line) => line.startsWith("info --no-update bx_old ")).length - before).toBeGreaterThanOrEqual(2);
    expect(runner.get(first.id)?.reconcileStopEvidence).toMatchObject({ requestOutcome: "failed", diagnostic: "missing-operation-id", observedState: "stopped" });
    const saved = JSON.parse(NodeFS.readFileSync(NodePath.join(runner.get(first.id)!.outputDir, "job.json"), "utf8"));
    expect(saved.reconcileStopEvidence).toEqual(runner.get(first.id)?.reconcileStopEvidence);
    const second = f.start(runner);
    await f.finish(second.id, () => expect(runner.get(second.id)).toMatchObject({ state: "done", sandboxId: "bx_test" }));
  });

  it("refuses a no-id stop when the machine changes state and retries a new stop later", async () => {
    const f = remoteFixture({ hydration: "" });
    f.write("resume-accepted-only", ["1"]);
    const runner = f.runner({ settleLimitMs: 40 });
    const first = f.start(runner);
    await f.waitEnd(first.id);
    f.write("stop-no-id", ["1"]);
    // The first read settles the previous stop; the next two are the new no-id check.
    f.write("states-bx_old", ["stopped", "stopped", "ready"]);
    await expect(runner.reconcileResume(runner.get(first.id)!)).rejects.toThrow(/observedState=ready/);
    expect(runner.get(first.id)?.reconcileStopEvidence).toMatchObject({ diagnostic: "missing-operation-id", observedState: "ready" });
    const count = f.calls().filter((line) => line.startsWith("stop --no-update bx_old") && !line.includes(" --status ")).length;
    f.write("states-bx_old", ["stopped", "stopped"]);
    await expect(runner.reconcileResume(runner.get(first.id)!)).resolves.toEqual({ machineId: "bx_old", retired: true });
    expect(f.calls().filter((line) => line.startsWith("stop --no-update bx_old") && !line.includes(" --status ")).length).toBe(count + 1);
    await f.finish(first.id);
  });

  it("refuses a no-id stop when machine state cannot be read", async () => {
    const f = remoteFixture({ hydration: "" });
    f.write("resume-accepted-only", ["1"]);
    const runner = f.runner({ settleLimitMs: 40 });
    const first = f.start(runner);
    await f.waitEnd(first.id);
    f.write("stop-no-id", ["1"]);
    f.write("stop-no-id-break-info", ["1"]);
    await expect(runner.reconcileResume(runner.get(first.id)!)).rejects.toThrow(/observedState=unknown/);
    expect(runner.get(first.id)?.reconcileStopEvidence).toMatchObject({ diagnostic: "missing-operation-id", observedState: "unknown" });
    const registry = JSON.parse(NodeFS.readFileSync(NodePath.join(f.root, "data/remote/sandboxes.json"), "utf8"));
    expect(registry["demo:default"].id).toBe("bx_old");
    await f.finish(first.id);
  });

  it("does not retire a slot reassigned after the failed job", async () => {
    const f = remoteFixture({ hydration: "" });
    f.write("resume-accepted-only", ["1"]);
    const runner = f.runner({ settleLimitMs: 40 });
    const first = f.start(runner);
    await f.waitEnd(first.id);
    const file = NodePath.join(f.root, "data/remote/sandboxes.json");
    NodeFS.writeFileSync(file, JSON.stringify({ "demo:default": { id: "bx_other", size: "default" } }));
    await expect(runner.reconcileResume(runner.get(first.id)!)).rejects.toThrow(/cached machine changed/);
    expect(JSON.parse(NodeFS.readFileSync(file, "utf8"))["demo:default"].id).toBe("bx_other");
    await f.finish(first.id);
  });

  it("does not start a job while its slot is being reconciled", async () => {
    const f = remoteFixture({ hydration: "" });
    f.write("resume-accepted-only", ["1"]);
    const runner = f.runner({ settleLimitMs: 1000 });
    const first = f.start(runner);
    await f.waitEnd(first.id);
    f.write("slow-stop", ["0.1"]);
    const reconciliation = runner.reconcileResume(runner.get(first.id)!);
    expect(() => f.start(runner)).toThrow(/being reconciled/);
    await reconciliation;
    await f.finish(first.id);
  });

  it("refuses reconciliation while another job owns the slot", async () => {
    const f = remoteFixture({ hydration: "" });
    f.write("resume-accepted-only", ["1"]);
    const runner = f.runner({ settleLimitMs: 1000 });
    const first = f.start(runner);
    await f.waitEnd(first.id);
    const second = f.start(runner);
    await expect(runner.reconcileResume(runner.get(first.id)!)).rejects.toThrow(/slot is busy/);
    await f.finish(second.id);
  });

  it("polls the accepted resume on the same machine through resuming to ready", async () => {
    const f = remoteFixture({ hydration: STALE });
    f.write("resume-states", ["resuming", "ready"]);
    f.write("restore-replies", [STALE, RESTORING, RESTORED]);
    const runner = f.runner();
    const job = f.start(runner);
    await waitFor(() => ["done", "failed"].includes(runner.get(job.id)!.state));
    expect(runner.get(job.id)).toMatchObject({
      state: "done",
      sandboxId: "bx_old",
      resumeEvidence: { event: "accepted", status: "resuming" },
    });
    const calls = f.calls();
    const resumed = calls.findIndex((line) => line.startsWith("resume --no-update bx_old "));
    expect(calls[resumed]).toContain("--json --no-wait");
    expect(
      calls.slice(resumed + 1).filter((line) => line.startsWith("info --no-update bx_old ")),
    ).toHaveLength(3);
    expect(calls.some((line) => line.startsWith("new "))).toBe(false);
    await f.finish(job.id);
  });

  it("falls back to a new machine only after an explicit provider resume rejection", async () => {
    const f = remoteFixture({ hydration: "" });
    f.write("resume-rejection", [JSON.stringify({ status: 404, code: "sandbox_not_found" })]);
    const runner = f.runner();
    const job = f.start(runner);
    await waitFor(() => ["done", "failed"].includes(runner.get(job.id)!.state));
    expect(runner.get(job.id)).toMatchObject({ state: "done", sandboxId: "bx_test" });
    expect(runner.get(job.id)).not.toHaveProperty("uncertainOperation");
    expect(f.calls().filter((line) => line.startsWith("resume "))).toHaveLength(1);
    expect(f.calls().filter((line) => line.startsWith("new "))).toHaveLength(1);
    await f.finish(job.id);
  });
});

describe("remote machine still stopping", () => {
  it("bounds a pending cached stop and starts the job on a fresh isolated machine", async () => {
    const f = remoteFixture({ hydration: STALE });
    f.write("state-bx_old", ["ready"]);
    f.write("stop-pending-bx_old", ["1"]);
    const runner = f.runner({ leftoversWaitMs: 30, settleLimitMs: 5_000 });
    const job = f.start(runner);

    await waitFor(() => f.calls().some((line) => line.includes("--status stop_test --json")));
    await waitFor(() => f.calls().some((line) => line.startsWith("new ")));
    // Let the fake pending stop settle so the fixture leaves no background poller.
    NodeFS.rmSync(NodePath.join(f.root, "stop-pending-bx_old"), { force: true });
    await f.finish(job.id, () => {
      expect(runner.get(job.id)).toMatchObject({ state: "done", sandboxId: "bx_test" });
      expect(runner.get(job.id)?.step).toBeUndefined();
      expect(f.calls().filter((line) => line.startsWith("new "))).toHaveLength(1);
      expect(f.calls().filter((line) => line.startsWith("resume "))).toEqual([]);
      expect(
        f
          .calls()
          .some((line) => line.startsWith("scp ") && line.includes(":/var/tmp/turnless-src-")),
      ).toBe(true);
    });
  });

  it("cancels immediately while waiting for a pending cached stop", async () => {
    const f = remoteFixture({ hydration: STALE });
    f.write("state-bx_old", ["ready"]);
    f.write("stop-pending-bx_old", ["1"]);
    const runner = f.runner({ leftoversWaitMs: 60_000, settleLimitMs: 5_000 });
    const job = f.start(runner);
    await waitFor(() => f.calls().some((line) => line.includes("--status stop_test --json")));

    runner.cancel(job.id, "t");
    NodeFS.rmSync(NodePath.join(f.root, "stop-pending-bx_old"), { force: true });
    await f.finish(job.id, () => {
      expect(runner.get(job.id)).toMatchObject({
        state: "failed",
        error: "cancelled by t; the machine was stopped",
      });
      expect(f.calls().filter((line) => line.startsWith("new "))).toEqual([]);
      expect(f.calls().filter((line) => line.startsWith("resume "))).toEqual([]);
      expect(f.calls().some((line) => line.endsWith(`:/var/tmp/turnless-src-${job.id}.tgz`))).toBe(
        false,
      );
    });
  });

  it("waits for an already-fired idle stop even while info still says ready", async () => {
    const f = remoteFixture();
    f.write("slow-stop", ["0.3"]);
    const runner = f.runner({ idleStopMs: 30 });
    const first = f.start(runner);
    await waitFor(() => runner.get(first.id)?.state === "done");
    await waitFor(() => f.calls().some((line) => line.startsWith("stop ")));
    const second = f.start(runner);
    await waitFor(() => runner.get(second.id)?.state === "done");
    const calls = f.calls();
    const stopped = calls.indexOf("stop-completed bx_test");
    const secondUpload = calls.findIndex((line) =>
      line.endsWith(`:/var/tmp/turnless-src-${second.id}.tgz`),
    );
    expect(stopped).toBeGreaterThan(0);
    expect(secondUpload).toBeGreaterThan(stopped);
    expect(calls.filter((line) => line.startsWith("new "))).toHaveLength(1);
    expect(calls.filter((line) => line.startsWith("resume "))).toHaveLength(1);
    await waitFor(
      () => f.calls().filter((line) => line.startsWith("stop-completed ")).length === 2,
    );
    await f.finish(second.id);
  });

  it("settles a failed idle stop when Boat confirms the machine was deleted", async () => {
    const f = remoteFixture();
    f.write("stop-failures", ["1"]);
    const runner = f.runner({ idleStopMs: 30, settleLimitMs: 50 });
    const first = f.start(runner);
    await f.waitEnd(first.id);
    await waitFor(() => f.calls().some((line) => line.startsWith("stop ")));
    f.write("deleted-bx_test", ["1"]);
    const second = f.start(runner);
    await f.finish(second.id, () => {
      expect(runner.get(second.id)).toMatchObject({
        state: "done", sandboxId: "bx_replacement",
        priorStopEvidence: { settlement: "confirmed_stopped", observedState: "absent", settlementReason: "machine-info-not-found" },
      });
      expect(f.calls().filter((line) => line.startsWith("new "))).toHaveLength(2);
    });
  });

  it("keeps a failed idle stop unresolved when info has a transient failure", async () => {
    const f = remoteFixture();
    f.write("stop-failures", ["1"]);
    const runner = f.runner({ idleStopMs: 30, settleLimitMs: 50 });
    const first = f.start(runner);
    await f.waitEnd(first.id);
    await waitFor(() => f.calls().some((line) => line.startsWith("stop ")));
    f.write("info-failures", ["2"]);
    const second = f.start(runner);
    await f.finish(second.id, () => {
      expect(runner.get(second.id)).toMatchObject({ state: "failed", priorStopEvidence: { settlement: "uncertain" } });
      expect(runner.get(second.id)?.error).toContain("previous machine stop is unconfirmed");
      expect(f.calls().filter((line) => line.startsWith("new "))).toHaveLength(1);
    });
  });

  it("retries an unidentified failed idle stop once and reuses the machine only after confirmation", async () => {
    const f = remoteFixture();
    f.write("stop-failures", ["1"]);
    const runner = f.runner({ idleStopMs: 30, settleLimitMs: 50 });
    const first = f.start(runner);
    await waitFor(() => runner.get(first.id)?.state === "done");
    await waitFor(() => f.calls().some((line) => line.startsWith("stop ")));
    const second = f.start(runner);
    await f.finish(second.id, () => {
      const completed = runner.get(second.id);
      expect(completed, JSON.stringify({ job: completed, calls: f.calls() })).toMatchObject({
        state: "done",
        priorStopEvidence: { operationId: "stop_test", settlement: "confirmed_stopped" },
      });
      const calls = f.calls();
      expect(calls.filter((line) => line === "stop --no-update bx_test --json")).toHaveLength(2);
      expect(f.calls().filter((line) => line.startsWith("new "))).toHaveLength(1);
      expect(calls.filter((line) => line.includes("--detach"))).toHaveLength(2);
      const confirmed = calls.indexOf("stop-completed bx_test");
      const nextUpload = calls.findIndex((line) =>
        line.endsWith(`:/var/tmp/turnless-src-${second.id}.tgz`),
      );
      expect(confirmed).toBeGreaterThan(0);
      expect(nextUpload).toBeGreaterThan(confirmed);
    });
  });

  it("waits for the product's machine to finish stopping and resumes it, not a second machine", async () => {
    const f = remoteFixture({ hydration: STALE });
    // The leftover check, then two polls while the idle stop finishes.
    f.write("states-bx_old", ["stopping", "stopping", "stopping", "stopped"]);
    f.write("restore-replies", [RESTORING, RESTORED]);
    const runner = f.runner();
    const job = f.start(runner);
    await f.finish(job.id, () => {
      expect(runner.get(job.id)).toMatchObject({ state: "done", sandboxId: "bx_old" });
      expect(f.calls().filter((line) => line.startsWith("new "))).toEqual([]);
      expect(f.calls().filter((line) => line.startsWith("resume "))).toHaveLength(1);
    });
  });

  it("uses the same machine after its completed stop is followed by a verified external resume", async () => {
    const f = remoteFixture();
    const runner = f.runner({ idleStopMs: 20, settleLimitMs: 100 });
    const first = f.start(runner);
    await waitFor(() => runner.get(first.id)?.state === "done");
    await waitFor(() => f.calls().some((line) => line.startsWith("stop-completed bx_test")));
    f.write("external-resume-after-stop", ["2026-10-11T14:42:58Z"]);
    const second = f.start(runner);
    await f.finish(second.id, () => {
      expect(runner.get(second.id)).toMatchObject({ state: "done", sandboxId: "bx_test" });
      expect(f.calls().filter((line) => line.startsWith("new "))).toHaveLength(1);
      expect(f.calls().filter((line) => line.startsWith("resume "))).toEqual([]);
    });
  });

  it("does not mistake a stale UP read for a resume after the completed stop", async () => {
    const f = remoteFixture();
    const runner = f.runner({ idleStopMs: 20, settleLimitMs: 30 });
    const first = f.start(runner);
    await waitFor(() => runner.get(first.id)?.state === "done");
    await waitFor(() => f.calls().some((line) => line.startsWith("stop-completed bx_test")));
    f.write("external-resume-after-stop", ["2026-10-08T12:00:00Z"]);
    const second = f.start(runner);
    await f.finish(second.id, () => {
      expect(runner.get(second.id)?.state).toBe("failed");
      expect(runner.get(second.id)?.error).toContain("previous machine stop is unconfirmed");
      expect(f.calls().filter((line) => line.startsWith("new "))).toHaveLength(1);
      expect(f.calls().filter((line) => line.startsWith("resume "))).toEqual([]);
    });
  });

  it("fails clearly, without a second machine, when it never settles", async () => {
    const f = remoteFixture({ hydration: STALE });
    f.write("states-bx_old", ["stopping"]);
    const runner = f.runner({ settleLimitMs: 50 });
    const job = f.start(runner);
    await f.finish(job.id, () => {
      expect(runner.get(job.id)).toMatchObject({ state: "failed" });
      expect(runner.get(job.id)!.error).toMatch(/demo machine has been stopping .* nothing ran/);
      expect(f.calls().filter((line) => line.startsWith("new "))).toEqual([]);
    });
  });
});

describe("remote launch receipts", () => {
  it("bounds successful launch diagnostics without copying arbitrary output or credentials", async () => {
    const f = remoteFixture();
    f.write("launch-stdout", [
      JSON.stringify({
        id: "p_stub123",
        pid: 41213,
        command: "secret-command-sentinel",
        env: { TOKEN: "secret-env-sentinel" },
        stdout: "x".repeat(20000),
      }),
    ]);
    f.write("launch-stderr", ["secret-stderr-sentinel"]);
    const runner = f.runner();
    const job = f.start(runner);
    await f.finish(job.id, () => {
      expect(runner.get(job.id)).toMatchObject({
        state: "done",
        launch: { outcome: "accepted", cliExitCode: 0 },
      });
      const file = NodePath.join(job.outputDir, "launch.json");
      const receipt = NodeFS.readFileSync(file, "utf8");
      expect(receipt.length).toBeLessThan(1500);
      expect(receipt).not.toContain("sentinel");
      expect(NodeFS.statSync(file).mode & 0o777).toBe(0o600);
      expect(JSON.parse(receipt).stdout.bytes).toBeGreaterThan(20000);
    });
  });

  it("retains a normal detached process ID", async () => {
    const f = remoteFixture();
    const runner = f.runner();
    const job = f.start(runner);
    await f.finish(job.id, () => {
      expect(runner.get(job.id)?.launch).toMatchObject({
        outcome: "accepted",
        pid: 41213,
        processId: "p_stub123",
      });
    });
  });

  it("records a structured request rejection and its safe stderr reason without retrying", async () => {
    const f = remoteFixture();
    f.write("launch-stdout", [
      JSON.stringify({ status: 409, code: "sandbox_not_ready", error: "secret-error-sentinel" }),
    ]);
    f.write("launch-stderr", ["Sandbox is not ready (state: updating). secret-stderr-sentinel"]);
    f.write("launch-exit", ["1"]);
    const runner = f.runner();
    const job = f.start(runner);
    await f.finish(job.id, () => {
      const failed = runner.get(job.id)!;
      expect(failed).toMatchObject({
        state: "failed",
        step: "Starting the command on the machine",
        launch: {
          outcome: "rejected",
          status: 409,
          code: "sandbox_not_ready",
          stderr: { reason: "sandbox-not-ready", machineState: "updating" },
        },
      });
      expect(failed.error).toContain("provider rejected the launch");
      expect(JSON.stringify(failed.launch)).not.toContain("sentinel");
      expect(f.calls().filter((line) => line.includes("--detach"))).toHaveLength(1);
    });
  });

  it("keeps a cut-off launch uncertain even with a process receipt and downloads its log", async () => {
    const f = remoteFixture();
    f.write("launch-stderr", ["the command stream was cut off; secret-stderr-sentinel"]);
    f.write("launch-exit", ["1"]);
    const runner = f.runner();
    const job = f.start(runner);
    await f.finish(job.id, () => {
      const failed = runner.get(job.id)!;
      expect(failed).toMatchObject({
        state: "failed",
        launch: { outcome: "uncertain", pid: 41213, stderr: { reason: "command-stream-cut-off" } },
      });
      expect(failed.error).toContain("reconcile the remote job before retrying");
      expect(failed.error).not.toContain("nothing ran");
      expect(failed.error).not.toContain("boat exec");
      expect(f.calls().filter((line) => line.includes("--detach"))).toHaveLength(1);
      expect(f.calls().some((line) => line.includes(`:/home/user/work/.log-${job.id}`))).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(job.outputDir, "log.txt"))).toBe(true);
    });
  });

  it.each([409, 502])(
    "keeps transport failures uncertain even with HTTP status %i",
    async (status) => {
      const f = remoteFixture();
      f.write("launch-stdout", [
        JSON.stringify({
          status,
          code: "sandbox_direct_failed",
          error: "The socket connection was closed unexpectedly. secret-sentinel",
        }),
      ]);
      f.write("launch-exit", ["1"]);
      const runner = f.runner();
      const job = f.start(runner);
      await f.finish(job.id, () => {
        const failed = runner.get(job.id)!;
        expect(failed.launch).toMatchObject({
          outcome: "uncertain",
          status,
          code: "sandbox_direct_failed",
          stdout: { reason: "socket-connection-closed" },
        });
        expect(JSON.stringify(failed.launch)).not.toContain("sentinel");
        expect(failed.error).toContain("unconfirmed");
      });
    },
  );

  it("does not infer non-execution from an unrecognized provider response", async () => {
    const f = remoteFixture();
    f.write("launch-stdout", [
      JSON.stringify({ status: 409, code: "unknown_provider_error", command: "secret-sentinel" }),
    ]);
    f.write("launch-exit", ["1"]);
    const runner = f.runner();
    const job = f.start(runner);
    await f.finish(job.id, () => {
      expect(runner.get(job.id)?.launch).toMatchObject({ outcome: "uncertain", status: 409 });
      expect(runner.get(job.id)?.launch).not.toHaveProperty("code");
      expect(runner.get(job.id)?.error).toContain("unconfirmed");
    });
  });
});
