import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts";
import { useCallback, useMemo, useState, type ReactElement } from "react";
import { Pressable, RefreshControl, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/AppText";
import { SymbolView } from "../../components/AppSymbol";
import { EmptyState } from "../../components/EmptyState";
import { cn } from "../../lib/cn";
import { CharacterAvatar } from "./CharacterAvatar";
import { characterRowText } from "./turnlessShell";
import {
  agentLine,
  agentStatus,
  characterSections,
  runningAgentLines,
  type HumanAgent,
  type HumanInboxItem,
} from "./model";
import { useTurnlessFix, useTurnlessHuman, useTurnlessSupported } from "./useTurnlessHuman";

const toneText = {
  default: "text-foreground-secondary",
  waiting: "text-warning-foreground",
  stuck: "text-danger-foreground",
  muted: "text-foreground-muted",
} as const;

/** The problem item an agent's stuck state points at; its fix runs through the same call as the cards. */
function problemItem(
  agent: HumanAgent,
  inbox: ReadonlyArray<HumanInboxItem>,
): HumanInboxItem | null {
  const problem = agent.problem;
  if (!problem) return null;
  return (
    inbox.find(
      (item) =>
        item.kind === "problem" &&
        item.id === problem.incidentId &&
        item.projectId === problem.projectId,
    ) ?? null
  );
}

function CharacterRow(props: {
  readonly agent: HumanAgent;
  readonly nowMs: number;
  readonly fixItem: HumanInboxItem | null;
  readonly onOpen: () => void;
  readonly onOpenInbox: () => void;
  readonly onFix: (item: HumanInboxItem, actionId: string) => Promise<string>;
}) {
  const { agent } = props;
  const status = agentStatus(agent);
  const line = agentLine(agent);
  const running = runningAgentLines(agent);
  const [fixing, setFixing] = useState(false);
  const [fixNote, setFixNote] = useState<string | null>(null);
  const [showHow, setShowHow] = useState(false);
  const fix = agent.problem?.fix ?? null;
  const runFix = async () => {
    if (!props.fixItem || fix?.kind !== "action" || fixing) return;
    setFixing(true);
    setFixNote(await props.onFix(props.fixItem, fix.id));
    setFixing(false);
  };
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${agent.name}, ${status}. ${line.now}`}
        onPress={props.onOpen}
        className="flex-row items-start gap-3 py-3 pl-4 pr-4 active:opacity-70"
      >
        <CharacterAvatar character={agent} status={status} />
        <View className="min-w-0 flex-1 gap-0.5">
          <View className="flex-row items-baseline gap-2">
            <Text numberOfLines={1} className="shrink font-t3-bold text-base text-foreground">
              {agent.name}
            </Text>
            <Text numberOfLines={1} className="shrink-[2] text-sm text-foreground-muted">
              {agent.role}
            </Text>
          </View>
          <View className="flex-row flex-wrap items-center gap-x-2">
            <Text
              numberOfLines={2}
              className={cn("shrink text-sm leading-snug", toneText[line.tone])}
            >
              {characterRowText(agent, props.nowMs)}
            </Text>
            {status === "Waiting on you" ? (
              <Pressable accessibilityRole="button" onPress={props.onOpenInbox} hitSlop={8}>
                <Text className="font-t3-bold text-sm text-warning-foreground">Open</Text>
              </Pressable>
            ) : null}
            {status === "Stuck" && fix?.kind === "action" && props.fixItem ? (
              <Pressable
                accessibilityRole="button"
                disabled={fixing}
                onPress={() => void runFix()}
                hitSlop={8}
              >
                <Text className="font-t3-bold text-sm text-danger-foreground">
                  {fixing ? "Fixing…" : "Fix"}
                </Text>
              </Pressable>
            ) : null}
            {status === "Stuck" && fix?.kind === "instruction" ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => setShowHow((open) => !open)}
                hitSlop={8}
              >
                <Text className="font-t3-bold text-sm text-danger-foreground">How to fix</Text>
              </Pressable>
            ) : null}
          </View>
          {showHow && fix?.kind === "instruction" ? (
            <Text className="text-xs text-foreground-secondary">{fix.text}</Text>
          ) : null}
          {fixNote ? <Text className="text-xs text-foreground-muted">{fixNote}</Text> : null}
          {line.next ? (
            <Text numberOfLines={1} className="text-xs text-foreground-muted">
              {line.next}
            </Text>
          ) : null}
          {running.map((run) => (
            <Text key={run.id} numberOfLines={1} className="text-xs text-foreground-muted">
              {run.text}
            </Text>
          ))}
        </View>
        {agent.openTasks ? (
          <View className="min-w-[26px] items-center rounded-full bg-subtle px-2 py-0.5">
            <Text className="text-xs text-foreground-muted">{agent.openTasks}</Text>
          </View>
        ) : null}
      </Pressable>
    </View>
  );
}

/**
 * Company, Characters tab: characters in today's groups (each character's list group, "Other"
 * last), a group's asleep and stopped characters behind one row, and today's row states. The
 * header (company name and the three tabs) scrolls with the list.
 */
export function CharactersTab(props: {
  readonly environmentId: EnvironmentId;
  readonly projectIds: ReadonlyArray<string>;
  readonly header: ReactElement;
}) {
  const { environmentId } = props;
  const supported = useTurnlessSupported(environmentId);
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const { snapshot, error, loading, refresh } = useTurnlessHuman(environmentId);
  const [pulling, setPulling] = useState(false);
  const ready = snapshot?.status === "ready" ? snapshot : null;
  const groups = useMemo(
    () =>
      ready
        ? characterSections(
            ready.agents.filter((agent) => props.projectIds.includes(agent.projectId)),
            Date.parse(ready.capturedAt) || 0,
          )
        : [],
    [props.projectIds, ready],
  );
  const [openFolds, setOpenFolds] = useState<ReadonlySet<string>>(() => new Set());
  const toggleFold = (key: string) =>
    setOpenFolds((open) => {
      const next = new Set(open);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const afterFix = useCallback(() => void refresh(), [refresh]);
  const sendFix = useTurnlessFix(environmentId, afterFix);
  const runFix = useCallback(
    async (item: HumanInboxItem, actionId: string) => (await sendFix(item, actionId)).message,
    [sendFix],
  );
  const nowMs = ready ? Date.parse(ready.capturedAt) || 0 : 0;
  const openThread = (agent: HumanAgent) =>
    navigation.navigate("Thread", { environmentId, threadId: agent.threadId });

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
            detail="This connection doesn't run Turnless, so there are no characters to show."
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
          <EmptyState title="Characters aren't available" detail={snapshot.reason} />
        </View>
      ) : null}
      {ready && groups.length === 0 ? (
        <View className="p-4">
          <EmptyState title="No characters yet" detail="Hire characters in Turnless on your Mac." />
        </View>
      ) : null}
      {!snapshot && loading ? (
        <Text className="p-4 text-sm text-foreground-muted">Loading the characters…</Text>
      ) : null}
      {groups.map((group) => {
        const open = openFolds.has(group.key);
        const rows = open ? [...group.awake, ...group.folded] : group.awake;
        return (
          <View key={group.key} className="mt-4">
            <Text
              accessibilityRole="header"
              className="px-5 pb-1.5 font-t3-bold text-xs text-foreground-muted"
            >
              {group.label}
            </Text>
            <View className="mx-4 overflow-hidden rounded-[20px] border border-border bg-card">
              {rows.map((agent, index) => (
                <View
                  key={agent.threadId}
                  className={cn(index > 0 && "border-t border-border-subtle")}
                >
                  <CharacterRow
                    agent={agent}
                    nowMs={nowMs}
                    fixItem={ready ? problemItem(agent, ready.inbox) : null}
                    onOpen={() => openThread(agent)}
                    onOpenInbox={() => navigation.navigate("Home", { screen: "Inbox" })}
                    onFix={runFix}
                  />
                </View>
              ))}
              {group.foldedLabel ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: open }}
                  accessibilityLabel={open ? `Fold ${group.foldedLabel}` : group.foldedLabel}
                  onPress={() => toggleFold(group.key)}
                  className={cn(
                    "flex-row items-center gap-2 px-4 py-3 active:opacity-70",
                    rows.length > 0 && "border-t border-border-subtle",
                  )}
                >
                  <Text className="flex-1 text-sm text-foreground-muted">
                    {open ? `Fold ${group.foldedLabel}` : group.foldedLabel}
                  </Text>
                  <SymbolView
                    name={open ? "chevron.up" : "chevron.down"}
                    size={13}
                    tintColorClassName="accent-icon"
                    type="monochrome"
                  />
                </Pressable>
              ) : null}
            </View>
          </View>
        );
      })}
      {ready?.projects.some((project) => project.unavailable) ? (
        <Text className="px-4 pt-4 text-xs text-foreground-muted">
          Some projects couldn't be read:{" "}
          {ready.projects
            .filter((project) => project.unavailable)
            .map((project) => project.name)
            .join(", ")}
        </Text>
      ) : null}
    </ScrollView>
  );
}
