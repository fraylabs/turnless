import { describe, expect, it } from "vite-plus/test";
import { startsRun, transcriptLines } from "@t3tools/client-runtime/meeting-lines";
const line = (id: string, author = "a", minutes = 0, metadata: object | null = null) => ({
  sequence: minutes,
  message_id: id,
  author,
  author_name: author,
  reply_to: null,
  created_at: new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString(),
  body: id,
  metadata: metadata ? JSON.stringify(metadata) : null,
});
describe("meeting transcript", () => {
  it("groups the same sender for less than ten minutes", () => {
    const a = line("a");
    expect(startsRun(line("b", "a", 9), a)).toBe(false);
    expect(startsRun(line("b", "a", 10), a)).toBe(true);
    expect(startsRun(line("b", "b", 1), a)).toBe(true);
  });
  it("places a decision receipt immediately after its recorded line without hiding orphan receipts", () => {
    const a = line("a"),
      b = line("b", "b", 1),
      receipt = line("receipt", "human:desktop", 2, { system: "decision", lineId: "a" }),
      orphan = line("orphan", "human:desktop", 3, { system: "decision", lineId: "missing" });
    expect(transcriptLines([a, b, receipt, orphan]).map((l) => l.message_id)).toEqual([
      "a",
      "receipt",
      "b",
      "orphan",
    ]);
  });
});
