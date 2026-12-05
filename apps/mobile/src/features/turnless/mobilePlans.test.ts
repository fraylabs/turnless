import { describe, expect, it } from "vite-plus/test";

import {
  hasMobile,
  MOBILE_INCLUDES,
  MOBILE_LIFETIME,
  orderPlans,
  showsWebPriceLink,
} from "./mobilePlans";

const NOW = Date.parse("2026-10-07T00:00:00Z");

it("#240 R1-3 lists the current phone screens before purchase", () => {
  expect(MOBILE_INCLUDES).toContain("Inbox, Issues, Company and agent chats on your phone");
});

describe("hasMobile", () => {
  it("counts lifetime and live subscriptions", () => {
    expect(hasMobile([{ productId: MOBILE_LIFETIME, purchaseState: "purchased" }], NOW)).toBe(true);
    expect(
      hasMobile(
        [{ productId: "sh.turnless.mobile.monthly", expirationDateIOS: NOW + 1_000 }],
        NOW,
      ),
    ).toBe(true);
  });

  it("ignores expired, pending and unrelated purchases", () => {
    expect(
      hasMobile(
        [{ productId: "sh.turnless.mobile.yearly", expirationDateIOS: NOW - 1 }],
        NOW,
      ),
    ).toBe(false);
    expect(hasMobile([{ productId: MOBILE_LIFETIME, purchaseState: "pending" }], NOW)).toBe(false);
    expect(hasMobile([{ productId: "com.other.app.pro" }], NOW)).toBe(false);
  });
});

it("orders plans monthly, yearly, lifetime and drops strangers", () => {
  const ids = orderPlans([
    { id: MOBILE_LIFETIME },
    { id: "com.other" },
    { id: "sh.turnless.mobile.yearly" },
    { id: "sh.turnless.mobile.monthly" },
  ]).map((plan) => plan.id);
  expect(ids).toEqual([
    "sh.turnless.mobile.monthly",
    "sh.turnless.mobile.yearly",
    MOBILE_LIFETIME,
  ]);
});

it("mentions the web price only on the US storefront", () => {
  expect(showsWebPriceLink("USA")).toBe(true);
  expect(showsWebPriceLink("SGP")).toBe(false);
  expect(showsWebPriceLink(null)).toBe(false);
});
