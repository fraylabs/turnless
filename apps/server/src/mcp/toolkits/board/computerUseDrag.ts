const SCREEN = { width: 1920, height: 1080 };

export type ComputerDragInput = {
  readonly startX: number;
  readonly startY: number;
  readonly endX: number;
  readonly endY: number;
  readonly steps: number;
};

/** Build a bounded real pointer drag. EXIT and signal traps release the held button on failure/cancel. */
export function buildComputerDragCommand(input: ComputerDragInput): string {
  const points = [input.startX, input.startY, input.endX, input.endY];
  if (!points.every(Number.isInteger) || input.startX < 0 || input.startX >= SCREEN.width ||
      input.endX < 0 || input.endX >= SCREEN.width || input.startY < 0 || input.startY >= SCREEN.height ||
      input.endY < 0 || input.endY >= SCREEN.height || !Number.isInteger(input.steps) || input.steps < 2 || input.steps > 40)
    throw new Error("invalid computer drag request");

  const moves = Array.from({ length: input.steps }, (_, index) => {
    const t = (index + 1) / input.steps;
    const x = Math.round(input.startX + (input.endX - input.startX) * t);
    const y = Math.round(input.startY + (input.endY - input.startY) * t);
    return `xdotool mousemove --sync ${x} ${y}`;
  });
  return [
    "set -eu",
    "released=0",
    "release_pointer() { if [ \"$released\" -eq 0 ]; then released=1; xdotool mouseup 1 >/dev/null 2>&1 || true; fi; }",
    "trap release_pointer EXIT",
    "trap 'exit 130' HUP INT TERM",
    `xdotool mousemove --sync ${input.startX} ${input.startY}`,
    // Arm cleanup before pressing so any later shell error or cancellation releases left button.
    "xdotool mousedown 1",
    "sleep 0.05",
    ...moves.map((move) => `${move}; sleep 0.025`),
    "release_pointer",
    "trap - EXIT HUP INT TERM",
    "echo computer_drag_completed",
  ].join("\n");
}
