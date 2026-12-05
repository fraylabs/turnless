import { describe, expect, it } from "vite-plus/test";
import { actasRefusalCode, decodeHostVaultReadRequest, hostVaultFailureReason, hostVaultReadFailureReason, hostVaultRefusalMessage, safeActasReasonCode } from "./ActAsVaultRequest.ts";

describe("private ActAs host-vault reads", () => {
  it("preserves legacy secret reads and accepts only exact login fields or TOTP codes", () => {
    expect(decodeHostVaultReadRequest({ operation: "read", path: "/example/secret" }))
      .toEqual({ path: "/example/secret", action: "read" });
    expect(decodeHostVaultReadRequest({ operation: "read", path: "/example/login", action: "reveal", field: "email" }))
      .toEqual({ path: "/example/login", action: "reveal", field: "email" });
    expect(decodeHostVaultReadRequest({ operation: "read", path: "/example/login", action: "totp:code" }))
      .toEqual({ path: "/example/login", action: "totp:code" });
  });

  it("rejects unscoped fields, actions and extra request properties", () => {
    expect(() => decodeHostVaultReadRequest({ operation: "read", path: "/example/login", field: "email" })).toThrow();
    expect(() => decodeHostVaultReadRequest({ operation: "read", path: "/example/login", action: "reveal" })).toThrow();
    expect(() => decodeHostVaultReadRequest({ operation: "read", path: "/example/login", action: "totp:code", field: "password" })).toThrow();
    expect(() => decodeHostVaultReadRequest({ operation: "read", path: "/example/login", action: "write", value: "x" })).toThrow();
  });

  it("passes only code-shaped ActAs refusal codes", () => {
    expect(actasRefusalCode({ error: { code: "insufficient_scope", message: "x" } })).toBe("insufficient_scope");
    expect(actasRefusalCode({ error: { code: "Bearer abc.def" } })).toBeUndefined();
    expect(actasRefusalCode({ error: "insufficient_scope" })).toBeUndefined();
    expect(actasRefusalCode(undefined)).toBeUndefined();
  });

  it("classifies missing host-vault items and fields without trusting other upstream codes", () => {
    expect(hostVaultReadFailureReason(404)).toBe("not_found");
    expect(hostVaultReadFailureReason(422, "field_missing")).toBe("field_missing");
    expect(hostVaultReadFailureReason(404, "field_missing")).toBe("field_missing");
    expect(hostVaultReadFailureReason(422, "private_path_or_secret")).toBe("upstream_rejected");
    expect(hostVaultReadFailureReason(503, "field_missing")).toBe("upstream_unavailable");
  });

  it("keeps surfaced ActAs refusals retry-safe and malformed responses unavailable", () => {
    expect(hostVaultFailureReason("ActAs refused the request (HTTP 403).")).toBe("upstream_rejected");
    expect(hostVaultFailureReason("ActAs returned HTTP 422.")).toBe("upstream_rejected");
    expect(hostVaultFailureReason("ActAs could not complete the request.")).toBe("upstream_rejected");
    expect(hostVaultFailureReason("ActAs returned an invalid response.")).toBe("upstream_unavailable");
    expect(hostVaultFailureReason("ActAs vault request could not be completed.")).toBe("upstream_unavailable");
  });

  it("passes through only short fixed ActAs refusal tokens", () => {
    expect(safeActasReasonCode("insufficient_scope")).toBe("insufficient_scope");
    expect(safeActasReasonCode("/private/secret")).toBeUndefined();
    expect(safeActasReasonCode("a".repeat(33))).toBeUndefined();
  });

  it("names ActAs's plain refusal code, and nothing else, in the refusal a caller sees", () => {
    expect(hostVaultRefusalMessage("upstream_rejected", "use_login_item")).toBe("ActAs vault request refused (use_login_item).");
    expect(hostVaultRefusalMessage("upstream_rejected", undefined)).toBe("ActAs vault request refused.");
    expect(hostVaultRefusalMessage("upstream_rejected", "code_2")).toBe("ActAs vault request refused (code_2).");
    expect(hostVaultRefusalMessage("upstream_rejected", "/example/secret")).toBe("ActAs vault request refused.");
    expect(hostVaultRefusalMessage("upstream_rejected", "a".repeat(32))).toBe(`ActAs vault request refused (${"a".repeat(32)}).`);
    expect(hostVaultRefusalMessage("upstream_rejected", "a".repeat(33))).toBe("ActAs vault request refused.");
    expect(hostVaultRefusalMessage("upstream_unavailable", "actas_server_error")).toBe("ActAs vault request refused.");
    expect(hostVaultRefusalMessage("host_grant", "seat_vault_denied")).toBe("ActAs vault request refused.");
  });
});
