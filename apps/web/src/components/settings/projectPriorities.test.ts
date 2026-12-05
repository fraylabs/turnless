import { describe, expect, it } from "vite-plus/test";

import {
  formatProjectPriorities,
  parseProjectPriorities,
  readProjectPriorities,
} from "./projectPriorities";

describe("project priorities text", () => {
  it("parses one path = number entry per line", () => {
    expect(parseProjectPriorities("/Users/alex/coding/northwind = 1\n~/work = -2.5")).toEqual({
      entries: [
        { path: "/Users/alex/coding/northwind", priority: 1 },
        { path: "~/work", priority: -2.5 },
      ],
      invalidLines: [],
    });
  });

  it("keeps good lines and reports bad ones", () => {
    const parsed = parseProjectPriorities(
      ["/good = 3", "no equals here", "= 4", "/nan = abc", "", "/also = 0"].join("\n"),
    );
    expect(parsed.entries).toEqual([
      { path: "/good", priority: 3 },
      { path: "/also", priority: 0 },
    ]);
    expect(parsed.invalidLines).toEqual(["no equals here", "= 4", "/nan = abc"]);
  });

  it("does not treat a blank number as zero", () => {
    expect(parseProjectPriorities("/a =")).toEqual({
      entries: [],
      invalidLines: ["/a ="],
    });
  });

  it("splits on the last equals sign so folder names may contain one", () => {
    expect(parseProjectPriorities("/x=y = 2").entries).toEqual([{ path: "/x=y", priority: 2 }]);
  });

  it("formats stored entries back to lines and round-trips", () => {
    const entries = [
      { path: "/Users/alex/coding/northwind", priority: 1 },
      { path: "/Users/alex/coding/acme", priority: -1 },
    ];
    const text = formatProjectPriorities(entries);
    expect(text).toBe("/Users/alex/coding/northwind = 1\n/Users/alex/coding/acme = -1");
    expect(parseProjectPriorities(text).entries).toEqual(entries);
    expect(formatProjectPriorities(undefined)).toBe("");
  });

  it("reads only well-formed stored entries", () => {
    expect(
      readProjectPriorities(
        {
          projectPriorities: [
            { path: "/ok", priority: 2 },
            { path: "", priority: 1 },
            { path: "/bad", priority: "3" },
            null,
          ],
        },
        "projectPriorities",
      ),
    ).toEqual([{ path: "/ok", priority: 2 }]);
    expect(readProjectPriorities(undefined, "projectPriorities")).toEqual([]);
  });
});
