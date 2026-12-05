import { describe, expect, it } from "vite-plus/test";
import { canSeedFirstUseTheme } from "./firstUseTheme";

function persisted(values: Record<string, string> = {}) {
  return { getItem: (key: string) => values[key] ?? null };
}

describe("Turnless first-use theme policy", () => {
  it("allows an empty first-use profile, then leaves the saved default alone", () => {
    expect(canSeedFirstUseTheme(persisted())).toBe(true);
    expect(canSeedFirstUseTheme(persisted({ "t3code:theme": "turnless" }))).toBe(false);
  });

  it("preserves a later choice through a newly constructed storage reader", () => {
    for (const choice of ["system", "light", "dark", "nightfall", "custom-unpublished"]) {
      const disk = { "t3code:theme": choice };
      expect(canSeedFirstUseTheme(persisted(disk))).toBe(false);
      expect(canSeedFirstUseTheme(persisted(JSON.parse(JSON.stringify(disk))))).toBe(false);
    }
  });

  it("preserves independently selected halves without a base preference", () => {
    expect(
      canSeedFirstUseTheme(persisted({ "t3code:theme-halves:v1": '{"dark":"nightfall"}' })),
    ).toBe(false);
  });

  it("does not treat unreadable storage as a fresh profile", () => {
    expect(
      canSeedFirstUseTheme({
        getItem: () => {
          throw Error("unavailable");
        },
      }),
    ).toBe(false);
  });
});
