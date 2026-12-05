import { describe, expect, it } from "vite-plus/test";
import palette from "../../../../turnless/modules/branding/turnless.json" with { type: "json" };
import { getThemeColorsForMode, parseThemeFile, themeColorToHex } from "../themePalette";

function luminance(hex: string) {
  const channels = hex
    .slice(1)
    .match(/../g)!
    .map((v) => {
      const n = parseInt(v, 16) / 255;
      return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
    });
  return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
}

describe("Turnless published theme", () => {
  it.each(["light", "dark"] as const)(
    "resolves %s with readable text and accent controls",
    (mode) => {
      const theme = parseThemeFile(palette);
      expect(theme.id).toBe("turnless");
      const colors = getThemeColorsForMode(theme, mode)!;
      for (const [foreground, background] of [
        [colors.text, colors.canvas],
        [colors.textMuted, colors.canvas],
        [colors.accentForeground, colors.accent],
      ] as const) {
        const a = luminance(themeColorToHex(foreground)!);
        const b = luminance(themeColorToHex(background)!);
        expect((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)).toBeGreaterThanOrEqual(4.5);
      }
    },
  );
});
