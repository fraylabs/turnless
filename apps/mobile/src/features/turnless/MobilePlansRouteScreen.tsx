import { getStorefront, useIAP, type Purchase } from "expo-iap";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/AppText";
import { SymbolView } from "../../components/AppSymbol";
import { appAccountTokenFor } from "../account/accountClient";
import { ensureAccountSessionLoaded, useAccountSession } from "../account/useAccountSession";
import { cn } from "../../lib/cn";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import {
  hasMobile,
  MOBILE_INCLUDES,
  MOBILE_LIFETIME,
  MOBILE_SUBSCRIPTIONS,
  MONTHLY_TRIAL_DAYS,
  orderPlans,
  planKind,
  showsWebPriceLink,
} from "./mobilePlans";
import {
  MARKETING_SITE_URL,
  PRIVACY_POLICY_URL,
  TERMS_OF_SERVICE_URL,
} from "../settings/lib/legal-document-url";

const WEB_PRICING_URL = new URL("mobile", MARKETING_SITE_URL).toString();

const PERIOD: Record<string, string> = {
  monthly: "per month",
  yearly: "per year",
  lifetime: "once, yours for good",
};
const NAME: Record<string, string> = { monthly: "Monthly", yearly: "Yearly", lifetime: "Lifetime" };

/**
 * Turnless Mobile, bought in the App Store (StoreKit 2). Shows what's included before
 * purchase, the store's own prices, Restore Purchases, and the terms; the web price is
 * mentioned on the US storefront only.
 */
export function MobilePlansRouteScreen() {
  const insets = useSafeAreaInsets();
  const [storefront, setStorefront] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [nowMs] = useState(Date.now);
  const account = useAccountSession();

  useEffect(() => {
    void ensureAccountSessionLoaded();
  }, []);

  const iap = useIAP({
    onPurchaseSuccess: (purchase: Purchase) => {
      void iap
        .finishTransaction({ purchase, isConsumable: false })
        .then(() => iap.getAvailablePurchases())
        .then(() => {
          setBusy(null);
          setMessage("Thank you. Turnless Mobile is on.");
        });
    },
    onPurchaseError: (error) => {
      setBusy(null);
      // Cancelling in Apple's sheet isn't an error worth showing.
      if (error.code !== "user-cancelled") setMessage(error.message);
    },
  });
  const { connected, fetchProducts, getAvailablePurchases } = iap;

  useEffect(() => {
    if (!connected) return;
    void fetchProducts({ skus: [...MOBILE_SUBSCRIPTIONS], type: "subs" });
    void fetchProducts({ skus: [MOBILE_LIFETIME], type: "in-app" });
    void getAvailablePurchases();
    void getStorefront()
      .then((code) => setStorefront(typeof code === "string" ? code : null))
      .catch(() => setStorefront(null));
  }, [connected, fetchProducts, getAvailablePurchases]);

  const plans = useMemo(
    () =>
      orderPlans([...iap.subscriptions, ...iap.products]).filter(
        (plan) =>
          plan.id === MOBILE_LIFETIME ||
          (MOBILE_SUBSCRIPTIONS as readonly string[]).includes(plan.id),
      ),
    [iap.products, iap.subscriptions],
  );
  const active = hasMobile(iap.availablePurchases as never, nowMs);

  const buy = useCallback(
    (id: string) => {
      setBusy(id);
      setMessage(null);
      // Signed in: the purchase is bound to the account; signed out: Restore via Apple still works.
      const appAccountToken = appAccountTokenFor(account.session);
      void iap
        .requestPurchase({
          request: { apple: { sku: id, ...(appAccountToken ? { appAccountToken } : {}) } },
          type: id === MOBILE_LIFETIME ? "in-app" : "subs",
        })
        .catch(() => setBusy(null));
    },
    [account.session, iap],
  );
  const restore = useCallback(() => {
    setBusy("restore");
    setMessage(null);
    void iap
      .restorePurchases()
      .then(() => iap.getAvailablePurchases())
      .then(() => setMessage("Purchases restored."))
      .catch(() => setMessage("Couldn't restore purchases. Try again in a moment."))
      .finally(() => setBusy(null));
  }, [iap]);

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="gap-5 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
    >
      <View className="gap-2">
        <Text className="font-t3-bold text-2xl text-foreground">Turnless Mobile</Text>
        <Text className="text-base leading-snug text-foreground-secondary">
          {active
            ? "You have Turnless Mobile on this Apple ID. Thank you."
            : "Your agent team in your pocket, wherever you are."}
        </Text>
      </View>

      <View className="gap-3 rounded-[20px] border border-border bg-card p-4">
        {MOBILE_INCLUDES.map((line) => (
          <View key={line} className="flex-row items-start gap-3">
            <SymbolView name="checkmark.circle.fill" size={18} tintColorClassName="accent-icon" />
            <Text className="flex-1 text-sm leading-snug text-foreground">{line}</Text>
          </View>
        ))}
      </View>

      {!active ? (
        <View className="gap-3">
          {!connected || plans.length === 0 ? (
            <ActivityIndicator className="p-4" accessibilityLabel="Loading plans" />
          ) : (
            plans.map((plan) => {
              const kind = planKind(plan.id)!;
              return (
                <Pressable
                  key={plan.id}
                  accessibilityRole="button"
                  disabled={busy !== null}
                  onPress={() => buy(plan.id)}
                  className={cn(
                    "flex-row items-center gap-3 rounded-[20px] border p-4 active:opacity-70",
                    kind === "lifetime" ? "border-primary bg-primary/5" : "border-border bg-card",
                    busy !== null && "opacity-60",
                  )}
                >
                  <View className="flex-1 gap-0.5">
                    <Text className="font-t3-bold text-base text-foreground">{NAME[kind]}</Text>
                    <Text className="text-sm text-foreground-muted">
                      {kind === "monthly"
                        ? `${MONTHLY_TRIAL_DAYS} days free, then ${plan.displayPrice} ${PERIOD[kind]}`
                        : `${plan.displayPrice} ${PERIOD[kind]}`}
                    </Text>
                  </View>
                  {busy === plan.id ? (
                    <ActivityIndicator />
                  ) : (
                    <SymbolView name="chevron.right" size={13} tintColorClassName="accent-icon" />
                  )}
                </Pressable>
              );
            })
          )}
          <Text className="text-xs leading-snug text-foreground-muted">
            Subscriptions renew automatically until you cancel them in Settings › your name ›
            Subscriptions, at least a day before the period ends. Lifetime is a single purchase.
          </Text>
        </View>
      ) : null}

      {message ? <Text className="text-sm text-foreground">{message}</Text> : null}

      <View className="flex-row flex-wrap gap-x-5 gap-y-3">
        <Pressable accessibilityRole="button" disabled={busy !== null} onPress={restore}>
          <Text className="text-sm text-md-link">
            {busy === "restore" ? "Restoring…" : "Restore Purchases"}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="link"
          onPress={() => void tryOpenExternalUrl(TERMS_OF_SERVICE_URL, "mobile-plans")}
        >
          <Text className="text-sm text-md-link">Terms</Text>
        </Pressable>
        <Pressable
          accessibilityRole="link"
          onPress={() => void tryOpenExternalUrl(PRIVACY_POLICY_URL, "mobile-plans")}
        >
          <Text className="text-sm text-md-link">Privacy</Text>
        </Pressable>
        {showsWebPriceLink(storefront) && !active ? (
          <Pressable
            accessibilityRole="link"
            onPress={() => void tryOpenExternalUrl(WEB_PRICING_URL, "mobile-plans")}
          >
            <Text className="text-sm text-md-link">Also available on turnless.sh</Text>
          </Pressable>
        ) : null}
      </View>
    </ScrollView>
  );
}
