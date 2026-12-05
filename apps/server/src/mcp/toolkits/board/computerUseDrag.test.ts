import { describe, expect, it } from "vite-plus/test";
import { buildComputerDragCommand } from "./computerUseDrag.ts";

describe("computer_drag command", () => {
  it("presses, interpolates bounded movement steps, and releases the left button", () => {
    const command = buildComputerDragCommand({ startX: 0, startY: 0, endX: 1919, endY: 1079, steps: 4 });
    const lines = command.split("\n");
    const down = lines.indexOf("xdotool mousedown 1");
    const up = lines.indexOf("release_pointer");
    const moves = lines.filter((line) => line.startsWith("xdotool mousemove --sync "));
    expect(down).toBeGreaterThan(lines.indexOf("trap 'exit 130' HUP INT TERM"));
    expect(moves).toEqual([
      "xdotool mousemove --sync 0 0",
      "xdotool mousemove --sync 480 270; sleep 0.025",
      "xdotool mousemove --sync 960 540; sleep 0.025",
      "xdotool mousemove --sync 1439 809; sleep 0.025",
      "xdotool mousemove --sync 1919 1079; sleep 0.025",
    ]);
    expect(lines).toContain("trap release_pointer EXIT");
    expect(lines).toContain("trap 'exit 130' HUP INT TERM");
    expect(lines.indexOf("trap release_pointer EXIT")).toBeLessThan(down);
    expect(up).toBeGreaterThan(down);
    expect(lines.indexOf("trap - EXIT HUP INT TERM")).toBeGreaterThan(up);
  });

  it("rejects out-of-screen coordinates and unbounded step counts", () => {
    const valid = { startX: 100, startY: 100, endX: 200, endY: 200, steps: 2 };
    expect(() => buildComputerDragCommand({ ...valid, startX: -1 })).toThrow("invalid computer drag request");
    expect(() => buildComputerDragCommand({ ...valid, endY: 1080 })).toThrow("invalid computer drag request");
    expect(() => buildComputerDragCommand({ ...valid, steps: 1 })).toThrow("invalid computer drag request");
    expect(() => buildComputerDragCommand({ ...valid, steps: 41 })).toThrow("invalid computer drag request");
  });
});
