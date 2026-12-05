import { type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";
import { ActivityIndicator, RefreshControl, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/AppText";
import { EmptyState } from "../../components/EmptyState";
import { StatusPill } from "../../components/StatusPill";
import { Detail } from "./NeedsYouCards";
import { useTurnlessHuman, useTurnlessSupported } from "./useTurnlessHuman";

const STATE_LABEL = {
  "to-do": "To-do",
  "in-progress": "In progress",
  waiting: "Waiting",
  done: "Done",
} as const;

/** Read-only: the queued and running tasks, in the server's order. Answers live in the Inbox. */
export function TodoRouteScreen({ route }: StaticScreenProps<{ environmentId: string }>) {
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const supported = useTurnlessSupported(environmentId);
  const insets = useSafeAreaInsets();
  const { snapshot, error, loading, refresh } = useTurnlessHuman(environmentId, "full");
  const [pulling, setPulling] = useState(false);
  const ready = snapshot?.status === "ready" ? snapshot : null;
  const tasks = ready ? ready.work.tasks.filter((task) => task.ref.state !== "done") : [];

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
      {!supported ? (
        <View className="p-4">
          <EmptyState
            title="Not a Turnless computer"
            detail="This connection doesn't run Turnless, so there are no To-dos."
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
          <EmptyState title="To-dos aren't available" detail={snapshot.reason} />
        </View>
      ) : null}
      {!snapshot && loading ? <ActivityIndicator className="p-6" /> : null}
      {ready && tasks.length === 0 ? (
        <View className="p-4">
          <EmptyState
            variant="plain"
            title="No open to-dos"
            detail="Tasks agents have queued or are working on show up here."
          />
        </View>
      ) : null}
      {tasks.map((task) => (
        <View
          key={`${task.ref.projectId}:${task.ref.taskId}:${task.ref.revision}`}
          className="mx-4 mt-3 gap-2.5 rounded-[20px] border border-border bg-card p-4"
        >
          <View className="flex-row flex-wrap items-center gap-1.5">
            <StatusPill
              label={STATE_LABEL[task.ref.state]}
              size="compact"
              pillClassName="bg-primary/10"
              textClassName="text-foreground"
            />
            {task.ref.waitingOn ? (
              <Text className="text-xs text-foreground-muted">Waiting on {task.ref.waitingOn}</Text>
            ) : null}
          </View>
          <Text className="font-t3-bold text-base leading-snug text-foreground">
            {task.ref.title}
          </Text>
          <Text className="text-xs text-foreground-muted">Owner: {task.ownerName}</Text>
          <Detail label="Blocked by:" text={task.waitReason} />
          {task.waitsFor.length > 0 ? (
            <Detail
              label="Waits for:"
              text={task.waitsFor
                .map((child) => `${child.title} (${child.state === "done" ? "done" : "open"})`)
                .join(", ")}
            />
          ) : null}
        </View>
      ))}
    </ScrollView>
  );
}
