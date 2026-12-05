import type { TurnlessBrowserTab } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  closedTodayLine,
  eventLabel,
  groupBySeat,
  pictureNote,
  seatFirstSite,
  tabWhere,
} from "./Browser.logic";

const tab = (seat: string, site: string, extra: Partial<TurnlessBrowserTab> = {}) =>
  ({
    seat,
    site,
    origin: "https://site.example.test",
    path: "/",
    tabs: 1,
    state: "idle",
    openedAt: null,
    lastStepAt: null,
    allowedOrigins: [],
    events: [],
    thumbnail: null,
    view: "off",
    ...extra,
  }) as TurnlessBrowserTab;

const feed = (tabs: TurnlessBrowserTab[]) => ({
  available: true,
  tabs,
  closedToday: { tabs: 0, keysSaved: 0, passwordsShown: 0 },
});

describe("Open pages", () => {
  it("opens a seat's globe on its first site by name", () => {
    const tabs = feed([tab("a", "stripe"), tab("b", "mail"), tab("b", "docs")]);
    expect(seatFirstSite(tabs, "a")).toBe("stripe");
    expect(seatFirstSite(tabs, "b")).toBe("docs");
    expect(seatFirstSite(tabs, "c")).toBeNull();
    expect(seatFirstSite(undefined, "a")).toBeNull();
  });

  it("#90-M1 lists every seat's every site, a seat with no row as Former seat", () => {
    const groups = groupBySeat(
      [tab("b", "mail"), tab("gone", "bank"), tab("b", "docs"), tab("a", "stripe")],
      [
        { id: "a", name: "Ada", current: null },
        { id: "b", name: "Bo", current: { title: "Reply" } },
      ],
    );
    expect(groups.map((group) => [group.name, group.tabs.map((entry) => entry.site)])).toEqual([
      ["Ada", ["stripe"]],
      ["Bo", ["docs", "mail"]],
      ["Former seat", ["bank"]],
    ]);
  });

  it("says where a tab is without a query", () => {
    expect(tabWhere({ origin: "https://site.example.test", path: "/a/b" })).toBe(
      "site.example.test/a/b",
    );
    expect(tabWhere({ origin: "https://site.example.test", path: "/" })).toBe("site.example.test");
    expect(tabWhere({ origin: null, path: null })).toBe("Not on a web page");
  });

  it("labels history from kinds, origins and vault paths only", () => {
    const at = "2026-01-01T00:00:00Z";
    expect(eventLabel({ at, kind: "fill_done", detail: "password" })).toBe(
      "Filled password from the vault",
    );
    expect(eventLabel({ at, kind: "fill_done", detail: "card-cvc" })).toBe(
      "Filled card CVC from the vault",
    );
    expect(eventLabel({ at, kind: "fill_done", detail: "anything else" })).toBe(
      "Filled a field from the vault",
    );
    expect(eventLabel({ at, kind: "origin_blocked", detail: "https://other.example.test" })).toBe(
      "Blocked https://other.example.test",
    );
    expect(eventLabel({ at, kind: "key_saved", detail: "/co/key" })).toBe("Key saved to /co/key");
    expect(eventLabel({ at, kind: "session_saved", detail: "/co/site/session" })).toBe(
      "Signed-in session saved to /co/site/session",
    );
    expect(closedTodayLine({ tabs: 1, keysSaved: 2, passwordsShown: 0 })).toBe(
      "Closed today: 1 tab · 2 keys saved · 0 passwords shown",
    );
  });

  it("shows no picture when the page couldn't be masked", () => {
    const thumbnail = { data: "data:image/jpeg;base64,/9j/", width: 1, height: 1, at: "" };
    expect(pictureNote({ thumbnail, view: "unavailable" })).toMatch(/couldn't be checked/);
    expect(pictureNote({ thumbnail, view: "shown" })).toBeNull();
    expect(pictureNote({ thumbnail: null, view: "not_on_screen" })).toBe(
      "Another tab is on screen",
    );
    expect(pictureNote({ thumbnail: null, view: "off" })).toBe("No picture yet");
  });
});
