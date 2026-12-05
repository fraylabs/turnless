import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import {
  guardClientTurnStartModelSelection,
  guardSavedTurnStartModelSelection,
  savedModelForSend,
} from "./clientModelSelectionGuard.ts";

type Command = Parameters<typeof guardClientTurnStartModelSelection>[0];
const selection = (model: string) => ({
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model,
});
const turnStart = (overrides: Record<string, unknown> = {}) =>
  ({
    type: "thread.turn.start",
    commandId: "command-1",
    threadId: "thread-1",
    message: { messageId: "message-1", role: "user", text: "hi", attachments: [] },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdAt: "2026-10-23T00:00:00.000Z",
    ...overrides,
  }) as unknown as Command;

describe("saved model authority", () => {
  it.each([undefined, true])("ignores a send hint even when picked=%s", (picked) => {
    const input = turnStart({
      modelSelection: selection("claude-opus-5"),
      modelSelectionPicked: picked,
    });
    const guarded = guardClientTurnStartModelSelection(input, [
      { instanceId: ProviderInstanceId.make("claudeAgent"), models: [{ slug: "claude-opus-5" }] },
    ]);
    assert.isFalse("modelSelection" in guarded);
    assert.isFalse("modelSelectionPicked" in guarded);
    assert.strictEqual(guarded.message, input.message);
    assert.strictEqual(
      savedModelForSend(selection("claude-opus-5-5"), input.modelSelection).model,
      "claude-opus-5-5",
    );
  });
  it("preserves the full saved account, model and options", () => {
    const saved = { ...selection("claude-opus-5-5"), options: [{ id: "effort", value: "max" }] };
    assert.strictEqual(
      savedModelForSend(saved, {
        ...selection("claude-opus-5"),
        instanceId: ProviderInstanceId.make("other"),
      }),
      saved,
    );
  });
  it("strips internal and bootstrap start hints after the thread is saved", () => {
    const command = turnStart({ modelSelection: selection("claude-opus-5"), bootstrap: {} });
    assert.isFalse(
      "modelSelection" in
        guardSavedTurnStartModelSelection({
          ...command,
          message: { ...command.message, attachments: [] },
        }),
    );
  });
  it("retains bootstrap ingress and separately validated quota recovery payloads", () => {
    for (const extra of [
      { bootstrap: {} },
      { quotaRecovery: { expectedFailedTurnId: "failed" } },
    ]) {
      const command = turnStart({ ...extra, modelSelection: selection("claude-opus-5-5") });
      assert.strictEqual(guardClientTurnStartModelSelection(command), command);
      if ("quotaRecovery" in extra) {
        const core = { ...command, message: { ...command.message, attachments: [] } };
        assert.strictEqual(guardSavedTurnStartModelSelection(core), core);
      }
    }
  });
});
