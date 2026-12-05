import { StackActions, useNavigation } from "@react-navigation/native";
import { useCallback, useEffect, useState } from "react";
import { Alert, Pressable, ScrollView, TextInput, View } from "react-native";
import * as Device from "expo-device";

import { AppText as Text } from "../../components/AppText";
import { reportFault } from "../../lib/faults";
import {
  AccountApiError,
  deleteAccount,
  failureReason,
  signInWithProvider,
  signOutLocally,
  startEmailSignIn,
  verifyEmailCode,
  type AccountSession,
} from "../account/accountClient";
import { appleCredential, googleCredential } from "../account/providerSignIn";
import { ensureAccountSessionLoaded, useAccountSession } from "../account/useAccountSession";

type Step = "email" | "code";

// The account stays until the service confirms, so every failure below leaves the session in place
// for a retry (docs/account-deletion.md).
function deleteFailureMessage(error: unknown): string {
  if (error instanceof AccountApiError && error.status === 429)
    return "Turnless is finishing a purchase on this account. Try again in a minute.";
  if (error instanceof AccountApiError && error.code === "billing_cancel_failed")
    return "Couldn't cancel your billing, so the account isn't deleted yet. Try again.";
  return "Couldn't delete the account. Check your connection and try again.";
}

/**
 * Turnless account: email-code sign-in, sign-out and Delete account. Every sign-in reply shows
 * the same code step, so the screen never reveals whether an address has an account.
 */
export function SettingsAuthRouteScreen() {
  const navigation = useNavigation();
  const { session, setSession, loaded } = useAccountSession();
  const [step, setStep] = useState<Step>("email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const goBack = useCallback(
    () => navigation.dispatch(StackActions.popTo("SettingsContent")),
    [navigation],
  );

  useEffect(() => {
    void ensureAccountSessionLoaded();
  }, []);

  const sendCode = useCallback(() => {
    const address = email.trim();
    if (!address) return;
    setBusy(true);
    setMessage(null);
    void startEmailSignIn(address)
      .then(() => {
        setStep("code");
        setMessage("If that address can sign in, a six-digit code is on its way.");
      })
      .catch((error: unknown) => {
        reportFault(error, "email sign-in: send code");
        setMessage("Couldn't send a code. Try again in a moment.");
      })
      .finally(() => setBusy(false));
  }, [email]);

  const verify = useCallback(() => {
    setBusy(true);
    setMessage(null);
    void verifyEmailCode({
      email: email.trim(),
      code: code.trim(),
      deviceName: Device.deviceName ?? "iPhone",
      platform: "ios",
    })
      .then((next: AccountSession) => {
        setSession(next);
        setCode("");
        setStep("email");
      })
      .catch((error: unknown) => {
        setMessage(
          error instanceof AccountApiError && error.status === 429
            ? "Too many attempts. Wait a while, then try again."
            : "That code didn't work. Check it, or ask for a new one.",
        );
      })
      .finally(() => setBusy(false));
  }, [code, email, setSession]);

  const continueWithApple = useCallback(() => {
    setBusy(true);
    setMessage(null);
    void appleCredential()
      .then((credential) => {
        if (!credential) return;
        return signInWithProvider({
          provider: "apple",
          idToken: credential.idToken,
          rawNonce: credential.rawNonce,
          authorizationCode: credential.authorizationCode,
          deviceName: Device.deviceName ?? "iPhone",
        }).then((next: AccountSession) => {
          setSession(next);
          setStep("email");
        });
      })
      .catch((error: unknown) => {
        reportFault(error, "Apple sign-in");
        setMessage(
          `Couldn't sign in with Apple. Try again, or use your email. (${failureReason(error)})`,
        );
      })
      .finally(() => setBusy(false));
  }, [setSession]);

  const continueWithGoogle = useCallback(() => {
    setBusy(true);
    setMessage(null);
    void googleCredential(process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID)
      .then((credential) => {
        if (!credential) return;
        return signInWithProvider({
          provider: "google",
          idToken: credential.idToken,
          rawNonce: credential.rawNonce,
          deviceName: Device.deviceName ?? "iPhone",
        }).then((next: AccountSession) => {
          setSession(next);
          setStep("email");
        });
      })
      .catch((error: unknown) => {
        reportFault(error, "Google sign-in");
        setMessage(
          `Couldn't sign in with Google. Try again, or use your email. (${failureReason(error)})`,
        );
      })
      .finally(() => setBusy(false));
  }, [setSession]);

  const signOut = useCallback(() => {
    void signOutLocally().then(() => {
      setSession(null);
      goBack();
    });
  }, [goBack, setSession]);

  const confirmDelete = useCallback(() => {
    if (!session) return;
    Alert.alert(
      "Delete your Turnless account?",
      "This deletes your account and signs this phone out. Subscriptions bought through Apple stay with your Apple ID until you cancel them in Settings.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete account",
          style: "destructive",
          onPress: () => {
            setBusy(true);
            setMessage(null);
            void deleteAccount(session)
              .then(({ appStoreSubscriptionActive }) => {
                setSession(null);
                Alert.alert(
                  "Account deleted",
                  appStoreSubscriptionActive
                    ? "Your Apple subscription is still active. Cancel it in Settings if you don't want to renew."
                    : "Your Turnless account is gone.",
                );
                goBack();
              })
              .catch((error: unknown) => setMessage(deleteFailureMessage(error)))
              .finally(() => setBusy(false));
          },
        },
      ],
    );
  }, [goBack, session, setSession]);

  if (!loaded) return null;

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="gap-5 px-5 pt-4"
    >
      {session ? (
        <View className="gap-3">
          <Text className="font-t3-bold text-xl text-foreground">Signed in</Text>
          <Text className="text-base text-foreground-secondary">
            Your Turnless account is on this phone. Purchases made while signed in are linked to it.
          </Text>
          <Pressable onPress={signOut} disabled={busy} className="rounded-xl bg-card px-4 py-3">
            <Text className="text-base text-foreground">Sign out</Text>
          </Pressable>
          <Pressable onPress={confirmDelete} disabled={busy} className="rounded-xl bg-card px-4 py-3">
            <Text className="text-base text-destructive">Delete account</Text>
          </Pressable>
        </View>
      ) : (
        <View className="gap-3">
          <Text className="font-t3-bold text-xl text-foreground">
            {step === "email" ? "Sign in to Turnless" : "Enter your code"}
          </Text>
          {step === "email" ? (
            <Pressable onPress={continueWithApple} disabled={busy} className="rounded-xl bg-card px-4 py-3">
              <Text className="text-center text-base text-foreground">Continue with Apple</Text>
            </Pressable>
          ) : null}
          {step === "email" && process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID ? (
            <Pressable onPress={continueWithGoogle} disabled={busy} className="rounded-xl bg-card px-4 py-3">
              <Text className="text-center text-base text-foreground">Continue with Google</Text>
            </Pressable>
          ) : null}
          <TextInput
            value={step === "email" ? email : code}
            onChangeText={step === "email" ? setEmail : setCode}
            placeholder={step === "email" ? "you@example.com" : "123456"}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType={step === "email" ? "email-address" : "number-pad"}
            textContentType={step === "email" ? "emailAddress" : "oneTimeCode"}
            editable={!busy}
            className="rounded-xl bg-card px-4 py-3 text-base text-foreground"
          />
          <Pressable
            onPress={step === "email" ? sendCode : verify}
            disabled={busy}
            className="rounded-xl bg-card px-4 py-3"
          >
            <Text className="text-base text-foreground">
              {step === "email" ? "Send code" : "Sign in"}
            </Text>
          </Pressable>
          {step === "code" ? (
            <Pressable onPress={() => setStep("email")} disabled={busy}>
              <Text className="text-base text-foreground-secondary">Use a different email</Text>
            </Pressable>
          ) : null}
        </View>
      )}
      {message ? <Text className="text-base text-foreground-secondary">{message}</Text> : null}
    </ScrollView>
  );
}
