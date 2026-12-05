import { type StaticScreenProps } from "@react-navigation/native";
import type { AddSecretOutcome } from "@t3tools/client-runtime/state/turnless-mobile";
import { EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { ControlPill } from "../../components/ControlPill";
import { useAtomCommand } from "../../state/use-atom-command";
import { NotSavedBlock } from "./NotSavedBlock";
import { saveSecret } from "./saveSecret";
import { turnlessMobileEnvironment } from "./turnlessMobileAtoms";

/**
 * Add a secret: paste a value and an optional note; the Mac saves it to ActAs /new/ for
 * the custody seat to file. The value goes one way: it is cleared after a save and never shown again.
 * Only a /new/ path counts as saved; anything else is "Not saved" and keeps the value to retry.
 */
export function AddSecretRouteScreen({ route }: StaticScreenProps<{ environmentId: string }>) {
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const insets = useSafeAreaInsets();
  const add = useAtomCommand(turnlessMobileEnvironment.addSecret, { reportFailure: false });
  const [value, setValue] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [outcome, setOutcome] = useState<AddSecretOutcome | null>(null);

  const save = async () => {
    if (!value || saving) return;
    setSaving(true);
    setOutcome(null);
    const after = await saveSecret(add, environmentId, { value, note });
    setSaving(false);
    setValue(after.value);
    setNote(after.note);
    setOutcome(after.outcome);
  };

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
    >
      <View className="gap-3 p-4">
        <TextInput
          value={value}
          onChangeText={setValue}
          placeholder="Paste the secret"
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="off"
          textContentType="none"
          accessibilityLabel="Secret value"
        />
        <TextInput
          value={note}
          onChangeText={setNote}
          placeholder="Note (optional), e.g. Stripe live key"
          maxLength={500}
          returnKeyType="done"
          onSubmitEditing={() => void save()}
          accessibilityLabel="Note"
        />
        <ControlPill
          variant="primary"
          label={saving ? "Saving…" : "Save"}
          disabled={!value || saving}
          onPress={() => void save()}
        />
        {outcome?.saved ? <Text className="text-sm text-foreground">{outcome.text}</Text> : null}
        {outcome && !outcome.saved ? (
          <NotSavedBlock reason={outcome.reason} />
        ) : (
          <Text className="text-sm text-foreground-muted">
            It goes to ActAs on your Mac and lands in /new/. The vault seat files it.
          </Text>
        )}
      </View>
    </ScrollView>
  );
}
