import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { seatCodeMode } from "./seatCodeMode.ts";

describe("seat Code Mode pilot", () => {
  it("turns Code Mode on only for a seat whose own entry says so", () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "seat-code-mode-"));
    try {
      const file = NodePath.join(root, "seat-code-mode.json");
      expect(seatCodeMode(root, "one")).toBe(false);
      NodeFS.writeFileSync(
        file,
        JSON.stringify({ seats: { one: { claude: true }, two: { claude: "1" }, three: {} } }),
        { mode: 0o600 },
      );
      expect(seatCodeMode(root, "one")).toBe(true);
      expect(seatCodeMode(root, "two")).toBe(false);
      expect(seatCodeMode(root, "three")).toBe(false);
      expect(seatCodeMode(root, "missing")).toBe(false);
      expect(seatCodeMode(undefined, "one")).toBe(false);
      NodeFS.chmodSync(file, 0o644);
      expect(seatCodeMode(root, "one")).toBe(false);
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });
});
