import { describe, expect, it } from "vite-plus/test";

import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";

import { resolveComposerModelPick } from "../lib/modelOptions";
import { hasComposerModelPicked, markComposerModelPicked } from "./composer-model-pick";
import {
  decodeQueuedThreadMessage,
  encodeQueuedThreadMessage,
  type QueuedThreadMessage,
} from "./thread-outbox-model";

const selection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-5-5",
};

const queued = (overrides: Partial<QueuedThreadMessage> = {}): QueuedThreadMessage => ({
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
  messageId: MessageId.make("message-1"),
  commandId: CommandId.make("command-1"),
  text: "hello",
  attachments: [],
  createdAt: "2026-10-23T00:00:00.000Z",
  ...overrides,
});

describe("composer model pick", () => {
  it("remembers a pick per thread for the session", () => {
    expect(hasComposerModelPicked("env-1:thread-restart")).toBe(false);
    markComposerModelPicked("env-1:thread-restart");
    expect(hasComposerModelPicked("env-1:thread-restart")).toBe(true);
    expect(hasComposerModelPicked("env-1:thread-other")).toBe(false);
  });

  it("keeps a picked model across the persisted outbox round trip", () => {
    const picked = decodeQueuedThreadMessage(
      encodeQueuedThreadMessage(queued({ modelSelection: selection, modelPicked: true })),
    );
    expect(picked.modelPicked).toBe(true);
    expect(picked.modelSelection).toEqual(selection);
  });

  it("keeps an unpicked queued draft model unmarked after the round trip", () => {
    const draft = decodeQueuedThreadMessage(
      encodeQueuedThreadMessage(queued({ modelSelection: selection })),
    );
    expect(draft.modelPicked).toBeUndefined();
    expect(draft.modelSelection).toEqual(selection);
  });

  it("shows and sends a restored picked model only once it is marked as picked", () => {
    const key = "env-1:thread-restored";
    expect(resolveComposerModelPick({ pickedThisSession: false, draftSelection: selection })).toBe(
      null,
    );
    markComposerModelPicked(key);
    expect(
      resolveComposerModelPick({
        pickedThisSession: hasComposerModelPicked(key),
        draftSelection: selection,
      }),
    ).toEqual(selection);
  });
});
