import { ProviderInstanceId, type ModelSelection } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  composerModelChangeFailureMessage,
  resolveComposerModelChange,
} from "./composerModelChange";

const opus5: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-5",
};
const opus55: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-5-5",
};

describe("resolveComposerModelChange", () => {
  it("does nothing when the pick matches the saved model", () => {
    expect(resolveComposerModelChange({ saved: opus55, picked: { ...opus55 } })).toEqual({
      kind: "unchanged",
    });
  });

  it("saves a different pick, guarded by the model the phone last read", () => {
    expect(resolveComposerModelChange({ saved: opus5, picked: opus55 })).toEqual({
      kind: "save",
      expectedModelSelection: opus5,
    });
  });

  it("does nothing before the thread's model has loaded", () => {
    expect(resolveComposerModelChange({ saved: undefined, picked: opus55 })).toEqual({
      kind: "unchanged",
    });
  });

  it("says a refused pick changed elsewhere, otherwise that the model kept its value", () => {
    expect(
      composerModelChangeFailureMessage(new Error("Thread model selection changed on the server")),
    ).toBe(
      "The model changed on another device. This chat now shows its current model.",
    );
    expect(composerModelChangeFailureMessage(new Error("network down"))).toBe(
      "The model could not be saved. The thread keeps its current model.",
    );
  });
});
