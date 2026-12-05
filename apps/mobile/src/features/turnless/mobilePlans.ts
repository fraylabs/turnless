/**
 * Turnless Mobile plans sold in the App Store (StoreKit 2 via expo-iap). Prices come
 * from the store at runtime; the IDs below are what App Store Connect is set up with.
 */
// The app offers monthly and lifetime plans. The yearly plan ID is recognized for
// existing entitlements but is not offered for purchase.
export const MOBILE_SUBSCRIPTIONS = ["sh.turnless.mobile.monthly"] as const;
/** The monthly plan's introductory offer, matching the web trial. */
export const MONTHLY_TRIAL_DAYS = 7;
export const MOBILE_LIFETIME = "sh.turnless.mobile.lifetime";
const ALL = new Set<string>([
  ...MOBILE_SUBSCRIPTIONS,
  "sh.turnless.mobile.yearly",
  MOBILE_LIFETIME,
]);

/** What a plan includes, shown before purchase (App Review 3.1.2(c)). */
export const MOBILE_INCLUDES = [
  "Reach your Mac from anywhere, not just on your home Wi-Fi",
  "Push notifications when an agent needs you or finishes what you asked",
  "Inbox, Issues, Company and agent chats on your phone",
] as const;

export interface StorePurchase {
  readonly productId: string;
  readonly purchaseState?: "pending" | "purchased" | "unknown";
  /** iOS subscriptions: when the current period ends (ms). */
  readonly expirationDateIOS?: number | null;
}

/** Whether the store reports an active Turnless Mobile plan on this device. */
export function hasMobile(purchases: ReadonlyArray<StorePurchase>, nowMs: number): boolean {
  return purchases.some(
    (purchase) =>
      ALL.has(purchase.productId) &&
      purchase.purchaseState !== "pending" &&
      (purchase.productId === MOBILE_LIFETIME ||
        purchase.expirationDateIOS == null ||
        purchase.expirationDateIOS > nowMs),
  );
}

export type PlanKind = "monthly" | "yearly" | "lifetime";

export function planKind(productId: string): PlanKind | null {
  if (productId === MOBILE_LIFETIME) return "lifetime";
  if (productId.endsWith(".monthly")) return "monthly";
  if (productId.endsWith(".yearly")) return "yearly";
  return null;
}

const ORDER: Record<PlanKind, number> = { monthly: 0, yearly: 1, lifetime: 2 };

/** Store products in the order the paywall shows them, ours only. */
export function orderPlans<T extends { readonly id: string }>(products: ReadonlyArray<T>): T[] {
  return products
    .filter((product) => planKind(product.id) !== null)
    .sort((a, b) => ORDER[planKind(a.id)!] - ORDER[planKind(b.id)!]);
}

/**
 * Only the US storefront may point to the cheaper web price inside the app (Legal's
 * app-store-payments notes); everywhere else the app says nothing about it.
 */
export function showsWebPriceLink(storefrontCountry: string | null): boolean {
  return storefrontCountry === "USA" || storefrontCountry === "US";
}
