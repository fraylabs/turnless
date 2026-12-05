// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts";
import { useMemo, useState, type ReactElement } from "react";
import { RefreshControl, ScrollView, View, Pressable } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/AppText";
import { EmptyState } from "../../components/EmptyState";
import { cn } from "../../lib/cn";
import { CharacterAvatar } from "./CharacterAvatar";
import { agentTabRows } from "./turnlessShell";
import { useTurnlessHuman, useTurnlessSupported } from "./useTurnlessHuman";

/**
 * Company, Agents tab: the agents running now, each with the character it works for (that
 * character's small picture). An agent does one piece of work and finishes; a finished agent
 * leaves this tab and stays on its issue.
 */
export function AgentsTab(props: {
  readonly environmentId: EnvironmentId;
  readonly projectIds: ReadonlyArray<string>;
  readonly header: ReactElement;
}) {
  const supported = useTurnlessSupported(props.environmentId);
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const { snapshot, error, refresh } = useTurnlessHuman(props.environmentId);
  const [pulling, setPulling] = useState(false);
  const ready = snapshot?.status === "ready" ? snapshot : null;
  const rows = useMemo(
    () =>
      agentTabRows(
        (ready?.agents ?? []).filter((agent) => props.projectIds.includes(agent.projectId)),
      ),
    [props.projectIds, ready],
  );
  const byThread = useMemo(
    () => new Map((ready?.agents ?? []).map((agent) => [agent.threadId, agent])),
    [ready],
  );
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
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
      {props.header}
      {!supported ? (
        <View className="p-4">
          <EmptyState
            title="Not a Turnless computer"
            detail="This connection doesn't run Turnless, so there are no agents to show."
          />
        </View>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" className="px-4 py-2 text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
      {ready && rows.length === 0 ? (
        <View className="p-4">
          <EmptyState
            variant="plain"
            title="No agents running"
            detail="An agent shows here while it does one piece of work for a character."
          />
        </View>
      ) : null}
      {rows.length > 0 ? (
        <Text className="px-5 pb-1.5 pt-4 font-t3-bold text-xs text-foreground-muted">RUNNING</Text>
      ) : null}
      {rows.length > 0 ? (
        <View className="mx-4 overflow-hidden rounded-[20px] border border-border bg-card">
          {rows.map((row, index) => {
            const character = byThread.get(row.characterThreadId);
            return (
              <Pressable
                key={row.id}
                accessibilityRole="button"
                accessibilityLabel={`${row.name}, for ${row.characterName}, running`}
                onPress={() =>
                  navigation.navigate("Thread", {
                    environmentId: props.environmentId,
                    threadId: row.characterThreadId,
                  })
                }
                className={cn(
                  "flex-row items-center gap-3 px-4 py-3 active:opacity-70",
                  index > 0 && "border-t border-border-subtle",
                )}
              >
                <View
                  style={{
                    width: 30,
                    height: 30,
                    borderWidth: 2,
                    borderColor: "#7c3aed",
                    transform: [{ rotate: "45deg" }],
                    borderRadius: 6,
                  }}
                />
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text numberOfLines={1} className="font-t3-bold text-base text-foreground">
                    {row.name}
                  </Text>
                  <View className="flex-row items-center gap-1.5">
                    {character ? <CharacterAvatar character={character} size={16} /> : null}
                    <Text numberOfLines={1} className="text-xs text-foreground-muted">
                      for {row.characterName} · running
                    </Text>
                  </View>
                </View>
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </ScrollView>
  );
}
