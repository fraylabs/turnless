// @effect-diagnostics nodeBuiltinImport:off - A fake boat script in a private temporary directory; no machine starts.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { startEphemeralComputerMachine } from "./RemoteRun.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

/** A boat binary that answers `limits` with the given JSON and fails `new` with a marker. */
function fakeBoat(limits: string) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fake-boat-"));
  dirs.push(dir);
  const bin = NodePath.join(dir, "boat");
  NodeFS.writeFileSync(
    bin,
    `#!/bin/sh\ncase "$3" in\n  limits) echo '${limits}' ;;\n  new) echo "fake boat new reached" >&2; exit 3 ;;\nesac\n`,
    { mode: 0o755 },
  );
  return bin;
}

describe("computer-use start limits", () => {
  it("asks Boat for a machine when included daily starts are used up but Boat can still start", async () => {
    const boat = fakeBoat(
      '{"canStart":true,"starts":{"day":{"limit":200,"remaining":0,"used":229}}}',
    );
    await expect(startEphemeralComputerMachine({ boat })).rejects.toThrow("fake boat new reached");
  });

  it("refuses without asking for a machine when Boat says it cannot start", async () => {
    const boat = fakeBoat('{"canStart":false,"startBlockedReason":"billing_paused"}');
    await expect(startEphemeralComputerMachine({ boat })).rejects.toMatchObject({
      name: "ComputerMachineNotCreatedError",
      message: expect.stringContaining("billing_paused"),
    });
  });
});
