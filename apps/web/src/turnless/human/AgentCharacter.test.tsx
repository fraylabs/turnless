import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import {
  AgentCharacter,
  DONE_FOR_MS,
  FAMILIES,
  SHAPES,
  STATUS_HUES,
  characterState,
  teamLooks,
  type CharacterState,
} from "./AgentCharacter";

const hueDistance = (a: number, b: number) => {
  const d = Math.abs(a - b) % 360;
  return Math.min(d, 360 - d);
};

it("keeps every colour family at least 20° from the status hues", () => {
  for (const family of FAMILIES)
    for (const status of STATUS_HUES) expect(hueDistance(family.hue, status)).toBeGreaterThanOrEqual(20);
});

it("maps team states, smiling only for a short while after finishing", () => {
  const now = Date.parse("2026-10-08T12:00:00Z");
  const ago = (ms: number) => new Date(now - ms).toISOString();
  expect(characterState("Working")).toBe("working");
  expect(characterState("Waiting on you")).toBe("needs-you");
  expect(characterState("Stuck")).toBe("stuck");
  expect(characterState("Off")).toBe("off");
  expect(characterState("Ready", ago(60_000), now)).toBe("done");
  expect(characterState("Ready", ago(DONE_FOR_MS + 1), now)).toBe("ready");
  expect(characterState("Ready", null, now)).toBe("ready");
  expect(characterState(null)).toBe("unknown");
});

it("gives a team distinct looks, keeping stored ones", () => {
  const ids = Array.from({ length: FAMILIES.length * SHAPES }, (_, i) => `thread-${i}`);
  const looks = teamLooks(ids.map((id) => ({ id })));
  const keys = [...looks.values()].map((look) => `${look.family}/${look.shape}`);
  expect(new Set(keys).size).toBe(keys.length);
  const firstSix = ids.slice(0, FAMILIES.length).map((id) => ({ id }));
  expect(new Set([...teamLooks(firstSix).values()].map((look) => look.family)).size).toBe(
    FAMILIES.length,
  );
  const stored = { family: 2, shape: 1 };
  expect(teamLooks([{ id: "a", look: stored }, { id: "b" }]).get("a")).toEqual(stored);
});

it("draws each state's own cue, scaled to size, and keeps portraits still", () => {
  const look = { family: 0, shape: 0 };
  const html = (state: CharacterState, size = 20, mode: "live" | "portrait" = "live") =>
    renderToStaticMarkup(<AgentCharacter look={look} state={state} size={size} mode={mode} />);
  expect(html("needs-you")).toContain("tl-char-hand");
  expect(html("needs-you")).toContain("tl-char-badge");
  expect(html("stuck")).toContain("rotate(-8");
  expect(html("working")).not.toContain("tl-char-orbit");
  expect(html("working", 72)).toContain("tl-char-orbit");
  expect(html("needs-you", 16)).not.toContain("tl-char-badge");
  expect(html("needs-you", 20, "portrait")).not.toContain("tl-char-badge");
  expect(html("needs-you", 20, "portrait")).toContain('data-state="ready"');
  expect(html("ready")).toContain('aria-hidden="true"');
  expect(
    renderToStaticMarkup(<AgentCharacter look={look} state="unknown" size={20} name="Builder" />),
  ).toContain('aria-label="Builder, status unknown"');
});
