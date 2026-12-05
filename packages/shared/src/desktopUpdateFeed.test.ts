import { expect, it } from "vite-plus/test";
import { turnlessUpdateFeed } from "./desktopUpdateFeed.ts";

it("uses latest-mac.yml in the selected Turnless track with single-range requests", () => {
  expect(turnlessUpdateFeed("latest", "https://updates.example.invalid")).toEqual({
    provider: "generic",
    url: "https://updates.example.invalid/stable",
    channel: "latest",
    useMultipleRangeRequest: false,
  });
  expect(turnlessUpdateFeed("nightly", "https://updates.example.invalid").url).toBe(
    "https://updates.example.invalid/beta",
  );
  expect(turnlessUpdateFeed("nightly", "http://127.0.0.1:4141/").url).toBe(
    "http://127.0.0.1:4141/beta",
  );
});
