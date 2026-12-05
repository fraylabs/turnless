import { describe, expect, it } from "vite-plus/test";
import { safeProviderErrorCode } from "./privateInputAttempt.ts";

describe("safeProviderErrorCode", () => {
  it("reads the network code fetch keeps on its cause", () => {
    expect(safeProviderErrorCode(new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) })))
      .toBe("UND_ERR_SOCKET");
    expect(safeProviderErrorCode(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe("ECONNRESET");
    expect(safeProviderErrorCode(new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "SECRET_VALUE" }) }))).toBeUndefined();
    expect(safeProviderErrorCode(Object.assign(new Error("x"), { code: "not_found" }))).toBe("not_found");
    expect(safeProviderErrorCode(Object.assign(new Error("x"), { code: "field_missing" }))).toBe("field_missing");
    expect(safeProviderErrorCode(Object.assign(new Error("x"), { code: "private_path_or_secret" }))).toBeUndefined();
    expect(safeProviderErrorCode(new TypeError("fetch failed"))).toBeUndefined();
  });
});
