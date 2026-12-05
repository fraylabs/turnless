import { useNavigation } from "@react-navigation/native";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/AppText";
import { EmptyState } from "../../components/EmptyState";
import { openTodos } from "./model";
import { NeedsYouCard } from "./NeedsYouCards";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { inboxAddSecretRoute } from "./saveSecret";
import { inboxTitle } from "./turnlessShell";
import {
  useTurnlessAnswer,
  useTurnlessEnvironmentIds,
  useTurnlessFix,
  useTurnlessHuman,
  useTurnlessSupported,
} from "./useTurnlessHuman";

/**
 * The Inbox (the bottom bar's first tab): everything waiting on the person, answerable in place.
 * Shows the first Turnless environment; several environments are a follow-up.
 */
export function TurnlessHomeRouteScreen() {
  const environmentIds = useTurnlessEnvironmentIds();
  const environmentId = environmentIds[0] ?? null;
  return environmentId ? (
    <NeedsYouList environmentId={environmentId} />
  ) : (
    <ScrollView contentInsetAdjustmentBehavior="automatic">
      <NativeStackScreenOptions
        optionsVersion="inbox"
        options={{ headerShown: true, title: inboxTitle(null) }}
      />
      <TurnlessNoEnvironment />
    </ScrollView>
  );
}

function TurnlessNoEnvironment() {
  const navigation = useNavigation();
  return (
    <View className="p-4">
      <EmptyState
        title="No Turnless computer"
        detail="Pair a computer that runs Turnless to see what is waiting on you."
        actionLabel="Pair a computer"
        onAction={() =>
          navigation.navigate("SettingsSheet", {
            screen: "SettingsContent",
            params: { screen: "SettingsEnvironmentNew" },
          })
        }
      />
    </View>
  );
}

function NeedsYouList({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const supported = useTurnlessSupported(environmentId);
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const { snapshot, error, loading, refresh } = useTurnlessHuman(environmentId);
  const refreshAfterAnswer = useCallback(() => void refresh(), [refresh]);
  const send = useTurnlessAnswer(environmentId, refreshAfterAnswer);
  const fix = useTurnlessFix(environmentId, refreshAfterAnswer);
  const [pulling, setPulling] = useState(false);
  const [nowMs, setNowMs] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const ready = snapshot?.status === "ready" ? snapshot : null;
  const items = ready ? openTodos(ready) : [];
  // The bottom bar's Inbox button carries the same count as the title.
  const waiting = ready ? items.length : null;
  useLayoutEffect(() => {
    navigation.getParent()?.setOptions({ tabBarBadge: waiting ? waiting : undefined });
  }, [navigation, waiting]);

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
      contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      refreshControl={
        <RefreshControl
          refreshing={pulling}
          onRefresh={() => {
            setPulling(true);
            void refresh().finally(() => setPulling(false));
          }}
        />
      }
    >
      <NativeStackScreenOptions
        optionsVersion={items.length}
        options={{ headerShown: true, title: inboxTitle(ready ? items.length : null) }}
      />
      <View className="flex-row items-center gap-2 px-4 pb-1 pt-2">
        <Text className="flex-1 text-sm text-foreground-muted">
          {ready ? `${items.length} waiting on you` : ""}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Add secret"
          onPress={() => {
            const route = inboxAddSecretRoute(environmentId);
            navigation.navigate(route.name, route.params);
          }}
          className="rounded-full bg-primary px-3 py-1.5 active:opacity-70"
        >
          <Text className="font-t3-bold text-xs text-primary-foreground">Add secret</Text>
        </Pressable>
      </View>
      {!supported ? (
        <View className="p-4">
          <EmptyState
            title="Not a Turnless computer"
            detail="This connection doesn't run Turnless, so there's nothing to show here."
          />
        </View>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" className="px-4 py-2 text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      {snapshot?.status === "unavailable" ? (
        <View className="p-4">
          <EmptyState title="Inbox isn't available" detail={snapshot.reason} />
        </View>
      ) : null}
      {!snapshot && loading ? <ActivityIndicator className="p-6" /> : null}
      {ready && items.length === 0 ? (
        <View className="p-4">
          <EmptyState
            variant="plain"
            title="Nothing waiting on you"
            detail="When a character needs a decision or an action from you, it shows up here."
          />
        </View>
      ) : null}
      {items.map((item) => (
        <NeedsYouCard
          key={`${item.projectId}:${item.id}:${item.revision}`}
          item={item}
          nowMs={nowMs}
          send={send}
          fix={fix}
          onOpenThread={(threadId) =>
            navigation.navigate("Thread", {
              environmentId,
              threadId: ThreadId.make(threadId),
            })
          }
        />
      ))}
    </ScrollView>
  );
}
