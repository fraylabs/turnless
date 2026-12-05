import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId } from "@t3tools/contracts";
import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, RefreshControl, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/AppText";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { useAtomCommand } from "../../state/use-atom-command";
import { ExtensionBlocks } from "./ExtensionBlocks";
import {
  EXTENSION_LIMITS,
  extensionScreenLabel,
  formAfterAction,
  formInput,
  parseActionReply,
  parseScreen,
  type ExtensionBlock,
  type ExtensionOpen,
  type ExtensionParams,
  type ExtensionScreen,
  type FormValues,
} from "./extensionBlocks";
import { PinHeaderButton } from "./PinHeaderButton";
import { turnlessMobileEnvironment } from "./turnlessMobileAtoms";

export type ExtensionScreenParams = {
  readonly environmentId: string;
  readonly extension: string;
  readonly screen: string;
  /** The extension's name, so the title reads "ActAs › Add secret". */
  readonly name?: string;
  readonly params?: ExtensionParams;
};

/** One extension screen, asked for through the Mac each time it opens; nothing is cached. */
export function ExtensionScreenRouteScreen({ route }: StaticScreenProps<ExtensionScreenParams>) {
  const { extension, screen: screenId, name = extension } = route.params;
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const params = route.params.params ?? {};
  const paramsKey = JSON.stringify(params);
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const readScreen = useAtomCommand(turnlessMobileEnvironment.extensionScreen, { reportFailure: false });
  const runAction = useAtomCommand(turnlessMobileEnvironment.extensionAction, { reportFailure: false });
  const [screen, setScreen] = useState<ExtensionScreen | null>(null);
  const [reason, setReason] = useState<string | null>(null);
  const [pulling, setPulling] = useState(false);

  const load = useCallback(async () => {
    const searched = JSON.parse(paramsKey) as ExtensionParams;
    const result = await readScreen({
      environmentId,
      input: {
        extension,
        screen: screenId,
        ...(Object.keys(searched).length ? { params: searched } : {}),
      },
    });
    if (result._tag !== "Success") {
      setReason("Turnless on the Mac didn't answer.");
      return;
    }
    if (result.value.screen === null) {
      setReason(result.value.reason ?? "ActAs isn't available.");
      return;
    }
    const parsed = parseScreen(result.value.screen);
    setScreen(parsed.ok ? parsed.value : null);
    setReason(parsed.ok ? null : parsed.reason);
  }, [environmentId, extension, paramsKey, readScreen, screenId]);
  useEffect(() => void load(), [load]);

  const open = (target: ExtensionOpen) =>
    navigation.dispatch(
      StackActions.push("ExtensionScreen", {
        environmentId: route.params.environmentId,
        extension,
        name,
        screen: target.screen,
        ...(target.params ? { params: target.params } : {}),
      }),
    );
  const search = (param: string, text: string) => {
    const next: Record<string, string> = { ...params };
    const query = text.trim().slice(0, EXTENSION_LIMITS.param);
    if (query) next[param] = query;
    else delete next[param];
    navigation.setParams({ params: next } as never);
  };
  const submit = async (block: Extract<ExtensionBlock, { type: "form" }>, values: FormValues) => {
    const result = await runAction({
      environmentId,
      input: { extension, action: block.submit.action, input: formInput(block.fields, values) },
    });
    const reply = result._tag === "Success" ? parseActionReply(result.value.reply) : null;
    const failure =
      result._tag !== "Success"
        ? "Turnless on the Mac didn't answer."
        : (result.value.reason ?? (reply ? null : "ActAs sent a reply Turnless can't read."));
    const after = formAfterAction(values, reply, failure);
    if (after.open) open(after.open);
    return after;
  };

  const title = screen?.title ? extensionScreenLabel(name, screen.title) : name;
  // The bookmark keeps the screen and its search params only, never form values.
  const bookmark = screen
    ? {
        kind: "extension" as const,
        environmentId: route.params.environmentId,
        extension,
        screen: screenId,
        ...(Object.keys(params).length ? { params } : {}),
        label: title,
      }
    : null;

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      refreshControl={
        <RefreshControl
          refreshing={pulling}
          onRefresh={() => {
            setPulling(true);
            void load().finally(() => setPulling(false));
          }}
        />
      }
    >
      <NativeStackScreenOptions options={{ title, headerTitle: title }} />
      <PinHeaderButton bookmark={bookmark} />
      <View className="gap-4 p-4">
        {reason ? (
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {reason}
          </Text>
        ) : null}
        {!screen && !reason ? <ActivityIndicator /> : null}
        {screen ? (
          <ExtensionBlocks
            key={paramsKey}
            blocks={screen.blocks}
            params={params}
            onOpen={open}
            onSearch={search}
            onSubmit={submit}
          />
        ) : null}
      </View>
    </ScrollView>
  );
}
