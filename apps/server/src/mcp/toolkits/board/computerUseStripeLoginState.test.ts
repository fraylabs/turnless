import { describe, expect, it } from "vite-plus/test";
import { nextStripeLoginField, stripeLoginReady } from "./computerUseStripeLoginState.ts";

describe("Stripe login-item sequence", () => {
  it("requires identifier, password, then TOTP before CLI pairing", () => {
    const submitted = new Set<string>();
    expect(nextStripeLoginField(submitted)).toBe("identifier");
    expect(stripeLoginReady(submitted)).toBe(false);
    submitted.add("identifier");
    expect(nextStripeLoginField(submitted)).toBe("password");
    submitted.add("password");
    expect(nextStripeLoginField(submitted)).toBe("totp");
    expect(stripeLoginReady(submitted)).toBe(false);
    submitted.add("totp");
    expect(nextStripeLoginField(submitted)).toBeUndefined();
    expect(stripeLoginReady(submitted)).toBe(true);
  });

  it("does not allow unrelated secret kinds to satisfy the login sequence", () => {
    expect(nextStripeLoginField(new Set(["verification-link", "code"]))).toBe("identifier");
    expect(stripeLoginReady(new Set(["identifier", "password", "code"]))).toBe(false);
  });
});
