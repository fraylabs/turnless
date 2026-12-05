import { ADD_SECRET_KEEP, ADD_SECRET_NOT_SAVED } from "@t3tools/client-runtime/state/turnless-mobile";
import { View } from "react-native";

import { AppText as Text } from "../../components/AppText";

/** The "Not saved" block Add secret and extension forms show on any refusal; the values stay. */
export function NotSavedBlock(props: { readonly reason: string }) {
  return (
    <View
      accessibilityRole="alert"
      className="gap-1 rounded-2xl border border-danger-border bg-danger px-3.5 py-3"
    >
      <Text className="font-t3-medium text-base text-danger-foreground">{ADD_SECRET_NOT_SAVED}</Text>
      <Text className="text-sm text-danger-foreground">{props.reason}</Text>
      <Text className="text-sm text-danger-foreground">{ADD_SECRET_KEEP}</Text>
    </View>
  );
}
