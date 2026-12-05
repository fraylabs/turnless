import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts";
import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/AppText";
import { EmptyState } from "../../components/EmptyState";
import { useAtomCommand } from "../../state/use-atom-command";
import { extensionScreenLabel, parseManifest, type ExtensionManifest } from "./extensionBlocks";
import { turnlessMobileEnvironment } from "./turnlessMobileAtoms";
import { useTurnlessEnvironmentIds } from "./useTurnlessHuman";

type Loaded = { readonly manifest: ExtensionManifest | null; readonly reason: string | null };

function Row(props: {
  readonly title: string;
  readonly detail?: string;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      className="rounded-2xl bg-card px-4 py-3 active:opacity-70"
    >
      <Text className="text-base font-t3-bold text-foreground">{props.title}</Text>
      {props.detail ? <Text className="text-xs text-foreground-muted">{props.detail}</Text> : null}
    </Pressable>
  );
}

function Installed({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const readManifest = useAtomCommand(turnlessMobileEnvironment.extensionManifest, {
    reportFailure: false,
  });
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [pulling, setPulling] = useState(false);
  const load = useCallback(async () => {
    const result = await readManifest({ environmentId, input: {} });
    if (result._tag !== "Success") {
      setLoaded({ manifest: null, reason: "Turnless on the Mac didn't answer." });
      return;
    }
    if (result.value.manifest === null) {
      setLoaded({ manifest: null, reason: result.value.reason ?? "ActAs isn't available." });
      return;
    }
    const parsed = parseManifest(result.value.manifest);
    setLoaded(parsed.ok ? { manifest: parsed.value, reason: null } : { manifest: null, reason: parsed.reason });
  }, [environmentId, readManifest]);
  useEffect(() => void load(), [load]);

  const manifest = loaded?.manifest ?? null;
  const open = (screen: string) =>
    manifest &&
    navigation.navigate("ExtensionScreen", {
      environmentId,
      extension: manifest.id,
      name: manifest.name,
      screen,
    });

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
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
      <View className="gap-2 p-4">
        <Text className="text-sm font-t3-bold text-foreground-muted">Screens</Text>
        {loaded === null ? <ActivityIndicator /> : null}
        {manifest ? (
          <>
            <Row title={manifest.name} detail="Open" onPress={() => open(manifest.home)} />
            {manifest.screens
              .filter((screen) => screen.id !== manifest.home)
              .map((screen) => (
                <Row
                  key={screen.id}
                  title={extensionScreenLabel(manifest.name, screen.title)}
                  onPress={() => open(screen.id)}
                />
              ))}
          </>
        ) : loaded ? (
          <Row title="ActAs" detail={loaded.reason ?? undefined} onPress={() => void load()} />
        ) : null}
        <Text className="pt-4 text-sm font-t3-bold text-foreground-muted">Store</Text>
        <Row
          title={manifest?.name ?? "ActAs"}
          detail="Installed"
          onPress={() => (manifest ? open(manifest.home) : void load())}
        />
      </View>
    </ScrollView>
  );
}

/**
 * The vault app (ActAs) under Settings: its home screen and its other screens. Add secret lives
 * in the Inbox now.
 */
export function ActAsRouteScreen() {
  const environmentId = useTurnlessEnvironmentIds()[0] ?? null;
  return environmentId ? (
    <Installed environmentId={environmentId} />
  ) : (
    <ScrollView contentInsetAdjustmentBehavior="automatic">
      <View className="p-4">
        <EmptyState
          title="No Turnless computer"
          detail="The vault app runs through Turnless on your Mac. Pair it to see it."
        />
      </View>
    </ScrollView>
  );
}
