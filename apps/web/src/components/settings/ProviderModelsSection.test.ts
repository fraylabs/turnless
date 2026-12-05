import { describe, expect, it } from "vite-plus/test";
import type { ServerProviderModel } from "@t3tools/contracts";

import { filterProviderModels, groupModelsForDisplay } from "./ProviderModelsSection";

function model(slug: string, isCustom = false): ServerProviderModel {
  return { slug, name: slug, isCustom, capabilities: null };
}

describe("groupModelsForDisplay", () => {
  it("lists favorites first, then visible models in user order, then hidden ones", () => {
    const models = [model("a"), model("b"), model("c"), model("d"), model("custom", true)];

    const display = groupModelsForDisplay(models, {
      favoriteModels: new Set(["c"]),
      hiddenModels: new Set(["a", "custom"]),
      modelOrder: ["d", "b"],
    });

    // A custom model is never hidden, even if its slug is in the hidden set.
    expect(display.map((entry) => entry.slug)).toEqual(["c", "d", "b", "custom", "a"]);
  });
});

it("searches the full catalog and filters to ticked models without scanning rendered rows", () => {
  const models = Array.from({ length: 1_000 }, (_, index) => model(`vendor/model-${index}`));
  const visible = filterProviderModels(models, {
    query: "model-99",
    tickedOnly: true,
    hiddenModels: new Set(["vendor/model-990", "vendor/model-991"]),
  });

  expect(visible.some((entry) => entry.slug === "vendor/model-99")).toBe(true);
  expect(visible.some((entry) => entry.slug === "vendor/model-990")).toBe(false);
  expect(visible.some((entry) => entry.slug === "vendor/model-991")).toBe(false);
  expect(visible.every((entry) => entry.slug.includes("model-99"))).toBe(true);
});
