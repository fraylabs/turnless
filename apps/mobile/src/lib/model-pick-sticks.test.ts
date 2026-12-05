import { describe, expect, it } from "vite-plus/test";

import { ProviderInstanceId, type ModelSelection, type ServerConfig } from "@t3tools/contracts";

import { resolveComposerModelChange } from "./composerModelChange";
import { buildThreadModelOptions } from "./modelOptions";

const ACCOUNT = "claudeAgent_alex_example_com";
const CLAUDE_MODELS = [
  { slug: "claude-fable-5-1", name: "Claude Fable 5.1" },
  { slug: "claude-opus-5", name: "Claude Opus 5" },
  { slug: "claude-opus-5-5", name: "Claude Opus 5.5" },
  { slug: "claude-sonnet-5", name: "Claude Sonnet 5" },
];

describe("model pick sticks", () => {
  // Live shape: one Claude account per Alex's login, models from the server manifest.
  const config = {
    providers: [ACCOUNT, "claudeAgent_other"].map((instanceId) => ({
      instanceId,
      driver: "claudeAgent",
      displayName: "Claude",
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      continuation: { groupKey: instanceId },
      models: CLAUDE_MODELS.map((model) => ({ ...model, isCustom: false, capabilities: null })),
    })),
    settings: { providerInstances: {} },
  } as unknown as ServerConfig;
  const opus55Pick = (saved: ModelSelection) => {
    const options = buildThreadModelOptions(config, saved, null);
    return options.find((option) => option.selection.model === "claude-opus-5-5")!.selection;
  };

  it("ticks only the saved Opus 5.5 row and writes nothing when Opus 5.5 is picked again", () => {
    const saved = { instanceId: ProviderInstanceId.make(ACCOUNT), model: "claude-opus-5-5" };
    const applied = buildThreadModelOptions(config, saved, null).filter(
      (option) =>
        option.selection.instanceId === saved.instanceId && option.selection.model === saved.model,
    );
    expect(applied.map((option) => option.label)).toEqual(["Claude Opus 5.5"]);
    expect(resolveComposerModelChange({ saved, picked: opus55Pick(saved) })).toEqual({
      kind: "unchanged",
    });
  });

  it("saves an Opus 5.5 pick over a saved Opus 5 with the saved selection as the guard", () => {
    const saved = { instanceId: ProviderInstanceId.make(ACCOUNT), model: "claude-opus-5" };
    expect(resolveComposerModelChange({ saved, picked: opus55Pick(saved) })).toEqual({
      kind: "save",
      expectedModelSelection: saved,
    });
  });
});
