import { describe, expect, it } from "@effect/vitest";

import { callerTypeFromBoardHttpHeader, callerTypeFromClientSurface } from "./CallerType.ts";

describe("coarse trace caller types", () => {
  it("maps known UI surfaces and keeps unknown surfaces bounded", () => {
    expect(callerTypeFromClientSurface("mobile")).toBe("phone");
    expect(callerTypeFromClientSurface("desktop")).toBe("desktop_ui");
    expect(callerTypeFromClientSurface("web")).toBe("desktop_ui");
    expect(callerTypeFromClientSurface("cli")).toBe("unknown");
    expect(callerTypeFromClientSurface("email@example.com")).toBe("unknown");
  });

  it("accepts only public UI labels from Board HTTP metadata", () => {
    expect(callerTypeFromBoardHttpHeader("phone")).toBe("phone");
    expect(callerTypeFromBoardHttpHeader("desktop_ui")).toBe("desktop_ui");
    expect(callerTypeFromBoardHttpHeader("seat_mcp")).toBe("unknown");
    expect(callerTypeFromBoardHttpHeader("authorization: secret")).toBe("unknown");
    expect(callerTypeFromBoardHttpHeader(undefined)).toBe("unknown");
  });
});
