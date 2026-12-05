import { expect, it } from "vite-plus/test";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { pooledModelPicker } from "./pooledModelPicker";
const id = ProviderInstanceId.make;
function entry(name: string, group = "shared", api = false) {
  const snapshot: ServerProvider = {
    instanceId: id(name),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    status: "ready",
    version: null,
    auth: { status: "authenticated" },
    checkedAt: "2026-09-20T00:00:00Z",
    continuation: { groupKey: group },
    models: [],
    skills: [],
    slashCommands: [],
    ...(api
      ? {
          usageLimits: {
            checkedAt: "2026-09-20T00:00:00Z",
            windows: [],
            unavailable: { reason: "unsupported" as const },
          },
        }
      : {}),
  };
  return deriveProviderInstanceEntries([snapshot])[0]!;
}
it("shows one subscription model catalog instead of account choices, preserving model routes", () => {
  const pool = pooledModelPicker({
    entries: [entry("personal"), entry("work")],
    activeInstanceId: id("personal"),
    options: new Map([
      [id("personal"), [{ slug: "astra", name: "Astra" }]],
      [
        id("work"),
        [
          { slug: "astra", name: "Astra" },
          { slug: "sol", name: "Sol" },
        ],
      ],
    ]),
  });
  expect(pool.entries.map((e) => e.displayName)).toEqual(["Codex"]);
  expect(pool.options.get(id("personal"))?.map((m) => m.slug)).toEqual(["astra", "sol"]);
  expect(pool.resolve(id("personal"), "sol")).toBe("work");
});
it("does not combine API billing or incompatible continuation identities", () => {
  const pool = pooledModelPicker({
    entries: [entry("personal"), entry("customer", "other"), entry("api", "shared", true)],
    activeInstanceId: id("personal"),
    lockedContinuationGroupKey: "shared",
    options: new Map(),
  });
  expect(pool.entries.map((e) => e.instanceId)).toEqual(["personal", "api"]);
});
it("can only offer the project-filtered accounts it receives", () => {
  const pool = pooledModelPicker({
    entries: [entry("work")],
    activeInstanceId: id("personal"),
    options: new Map([
      [id("personal"), [{ slug: "private", name: "Private" }]],
      [id("work"), [{ slug: "astra", name: "Astra" }]],
    ]),
  });
  expect(pool.entries.map((e) => e.instanceId)).toEqual(["work"]);
  expect([...pool.options.values()].flat().map((m) => m.slug)).toEqual(["astra"]);
});
