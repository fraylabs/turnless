import { describe, expect, it } from "vite-plus/test";
import type { BoardStore } from "@turnless/board-engine";

import { seatInstructionsNote, stageDeliveryNotes, finishDeliveryNotes } from "./TaskDelivery.ts";

const fakeStore = () => {
  const meta = new Map<string, string>();
  return {
    db: {
      prepare: (sql: string) => ({
        get: (key: string) => (meta.has(key) ? { value: meta.get(key) } : undefined),
        run: (key: string, value: string) => {
          if (sql.startsWith("INSERT")) meta.set(key, value);
          if (sql.startsWith("DELETE")) meta.delete(key);
        },
      }),
    },
  } as unknown as BoardStore;
};

describe("seat instructions note", () => {
  it("reaches a Codex seat once, and never a Claude seat", () => {
    const store = fakeStore();
    const codex = { id: "t1", modelSelection: { instanceId: "codex_huiyen100" } };
    const first = seatInstructionsNote(store, codex);
    expect(first?.text).toContain("## Turnless Board");
    expect(first?.text).toContain("Turnless instructions for this seat");
    expect(seatInstructionsNote(store, codex)).toEqual(first);
    stageDeliveryNotes(store, "failed", [first]);
    finishDeliveryNotes(store, "failed", false);
    expect(seatInstructionsNote(store, codex)).toEqual(first);
    stageDeliveryNotes(store, "adopted", [first]);
    finishDeliveryNotes(store, "adopted", true);
    expect(seatInstructionsNote(store, codex)).toBeNull();
    expect(
      seatInstructionsNote(store, { id: "t2", modelSelection: { instanceId: "claudeAgent_x" } }),
    ).toBeNull();
  });
});
