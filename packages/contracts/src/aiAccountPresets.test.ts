import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { ProviderInstanceId } from "./providerInstance.ts";
import {
  DEFAULT_SERVER_SETTINGS,
  ServerSettingsPatch,
  resolveAiAccountScope,
  withAiAccountScope,
} from "./settings.ts";

const personal = ProviderInstanceId.make("codex_personal");
const work = ProviderInstanceId.make("claude_work");
const presets = {
  defaultPreset: "personal" as const,
  personal: [personal],
  work: [work],
  projects: {},
};

describe("AI account presets", () => {
  it("inherits the default without allowing the other group", () => {
    expect(resolveAiAccountScope({ id: "new" }, presets)).toEqual([personal]);
    expect(resolveAiAccountScope({ id: "job" }, { ...presets, projects: { job: "work" } })).toEqual(
      [work],
    );
  });
  it("distinguishes Any, an empty selection, and explicit Default", () => {
    expect(
      resolveAiAccountScope({ id: "job" }, { ...presets, projects: { job: "any" } }),
    ).toBeNull();
    expect(
      resolveAiAccountScope({ id: "job" }, { ...presets, work: [], projects: { job: "work" } }),
    ).toEqual([]);
    expect(
      resolveAiAccountScope(
        { id: "job", allowedProviderInstanceIds: [work] },
        { ...presets, projects: { job: "default" } },
      ),
    ).toEqual([personal]);
  });
  it("preserves existing restrictions including deny-all during migration", () => {
    expect(
      resolveAiAccountScope({ id: "job", allowedProviderInstanceIds: [work] }, presets),
    ).toEqual([work]);
    expect(resolveAiAccountScope({ id: "job", allowedProviderInstanceIds: [] }, presets)).toEqual(
      [],
    );
    expect(DEFAULT_SERVER_SETTINGS.aiAccountPresets.defaultPreset).toBe("any");
  });
  it("re-resolves snapshots after edits without mistaking effective scope for a legacy restriction", () => {
    const first = withAiAccountScope({ id: "new", allowedProviderInstanceIds: null }, presets);
    expect(first.allowedProviderInstanceIds).toEqual([personal]);
    expect(
      withAiAccountScope(first, { ...presets, defaultPreset: "work" }).allowedProviderInstanceIds,
    ).toEqual([work]);
    expect(
      withAiAccountScope(first, { ...presets, personal: [] }).allowedProviderInstanceIds,
    ).toEqual([]);
  });
  it("round-trips presets and rejects unknown selections", () => {
    const decode = Schema.decodeUnknownSync(ServerSettingsPatch);
    expect(decode({ aiAccountPresets: presets }).aiAccountPresets).toEqual(presets);
    expect(() =>
      decode({ aiAccountPresets: { ...presets, projects: { job: "unknown" } } }),
    ).toThrow();
  });
});
