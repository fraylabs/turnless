import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, ThreadId, type TurnlessIssueListResult } from "@t3tools/contracts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/AppText";
import { EmptyState } from "../../components/EmptyState";
import { relativeAge } from "./model";
import { Detail } from "./NeedsYouCards";
import { ItemDetail } from "./ItemDetail";
import {
  turnlessHumanEnvironment,
  useTurnlessHuman,
  useTurnlessSupported,
} from "./useTurnlessHuman";
import { useAtomCommand } from "../../state/use-atom-command";
import { itemLine, outcomeLine, sectionTitle, workSections } from "./workItems";

import { CompanyDirectoryContent } from "./CompanyDirectoryNotice";
import { companyProjectIds } from "./turnlessShell";
import { useTurnlessCompany } from "./useTurnlessCompany";

type ReadyList = Extract<TurnlessIssueListResult, { status: "ready" }>;

/**
 * Read-only. Work: open items grouped by the outcome they serve, each opening to
 * its fields, linked work and timeline. Finished: tasks that finished, newest
 * first, with what the owner reported.
 */
export function OutcomesRouteScreen({ route }: StaticScreenProps<{ environmentId: string }>) {
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const company = useTurnlessCompany(environmentId);
  const { current } = company;
  const projectIds = companyProjectIds(current);
  return (
    <CompanyDirectoryContent company={company}>
      <CompanyOutcomes
        key={JSON.stringify([environmentId, current?.id])}
        environmentId={environmentId}
        projectIds={projectIds}
      />
    </CompanyDirectoryContent>
  );
}

function CompanyOutcomes({
  environmentId,
  projectIds,
}: {
  environmentId: EnvironmentId;
  projectIds: ReadonlyArray<string>;
}) {
  const supported = useTurnlessSupported(environmentId);
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const { snapshot, error, refresh } = useTurnlessHuman(environmentId, "full");
  const [view, setView] = useState<"work" | "finished">("work");
  const snapshotReady = snapshot?.status === "ready";
  const boardProjectIds = snapshotReady
    ? snapshot.projects
        .filter(({ projectId }) => projectIds.includes(projectId))
        .map(({ projectId }) => projectId)
    : [];
  const work = useWorkItems(environmentId, boardProjectIds, snapshotReady);
  const [pulling, setPulling] = useState(false);
  const [nowMs, setNowMs] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const ready = snapshot?.status === "ready" ? snapshot : null;
  const outcomes = ready
    ? ready.outcomes
        .filter((outcome) => projectIds.includes(outcome.projectId))
        .sort((a, b) => b.completedAt.localeCompare(a.completedAt))
    : [];

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
      refreshControl={
        <RefreshControl
          refreshing={pulling}
          onRefresh={() => {
            setPulling(true);
            void Promise.all([refresh(), work.load()]).finally(() => setPulling(false));
          }}
        />
      }
    >
      {!supported ? (
        <View className="p-4">
          <EmptyState
            title="Not a Turnless computer"
            detail="This connection doesn't run Turnless, so there are no Outcomes."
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
          <EmptyState title="Outcomes aren't available" detail={snapshot.reason} />
        </View>
      ) : null}
      {!snapshot && !error ? (
        <ActivityIndicator accessibilityLabel="Loading work" className="p-6" />
      ) : null}
      {ready ? (
        <View accessibilityRole="tablist" className="mx-4 mt-2 flex-row gap-2">
          {(["work", "finished"] as const).map((tab) => (
            <Pressable
              key={tab}
              accessibilityRole="tab"
              accessibilityState={{ selected: view === tab }}
              onPress={() => setView(tab)}
              className={`rounded-full px-3 py-1.5 ${view === tab ? "bg-secondary" : ""}`}
            >
              <Text
                className={view === tab ? "font-t3-bold text-sm" : "text-sm text-foreground-muted"}
              >
                {tab === "work" ? "Work" : "Finished"}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {ready && view === "work" ? (
        <WorkView environmentId={environmentId} work={work} nowMs={nowMs} />
      ) : null}
      {ready && view === "finished" && outcomes.length === 0 ? (
        <View className="p-4">
          <EmptyState
            variant="plain"
            title="No outcomes yet"
            detail="Finished tasks and what they produced show up here."
          />
        </View>
      ) : null}
      {(view === "finished" ? outcomes : []).map((outcome) => (
        <View
          key={`${outcome.projectId}:${outcome.taskId}:${outcome.completedAt}`}
          className="mx-4 mt-3 gap-2.5 rounded-[20px] border border-border bg-card p-4"
        >
          <Text className="font-t3-bold text-base leading-snug text-foreground">
            {outcome.title}
          </Text>
          <Text className="text-xs text-foreground-muted">
            {outcome.owner} · {relativeAge(outcome.completedAt, nowMs)}
          </Text>
          <Detail label="Result:" text={outcome.result} />
          <Detail label="Answer:" text={outcome.answerSummary} />
          {outcome.ownerThreadId ? (
            <Pressable
              accessibilityRole="link"
              onPress={() =>
                navigation.navigate("Thread", {
                  environmentId,
                  threadId: ThreadId.make(outcome.ownerThreadId!),
                })
              }
              className="self-start active:opacity-70"
            >
              <Text className="text-sm text-md-link">Open {outcome.owner}'s chat</Text>
            </Pressable>
          ) : null}
        </View>
      ))}
    </ScrollView>
  );
}

type WorkItems = ReturnType<typeof useWorkItems>;

/** Open items from the company's Boards, re-read every 10 s like Meetings. */
function useWorkItems(
  environmentId: EnvironmentId,
  projectIds: ReadonlyArray<string>,
  snapshotReady: boolean,
) {
  const list = useAtomCommand(turnlessHumanEnvironment.issueList, { reportFailure: false });
  const [work, setWork] = useState<{
    projectKey: string;
    data: ReturnType<typeof workSections>;
    stale: boolean;
  } | null>(null);
  const refreshWork = useRef<(() => Promise<void>) | null>(null);
  const projectKey = JSON.stringify(projectIds);
  if (work && work.projectKey !== projectKey) setWork(null);
  useLayoutEffect(() => {
    if (!snapshotReady) return;
    const ids = JSON.parse(projectKey) as string[];
    let live = true;
    let started = 0;
    let applied = 0;
    const load = async () => {
      const request = ++started;
      const results = await Promise.all(
        ids.map((projectId) => list({ environmentId, input: { projectId, state: "open" } })),
      );
      if (!live || request < applied) return;
      applied = request;
      const ready = results.flatMap((result, index) =>
        result._tag === "Success" && result.value.status === "ready"
          ? [{ projectId: ids[index]!, result: result.value as ReadyList }]
          : [],
      );
      setWork({ projectKey, data: workSections(ready), stale: ready.length < results.length });
    };
    refreshWork.current = load;
    void load();
    const timer = setInterval(() => void load(), 10_000);
    return () => {
      live = false;
      refreshWork.current = null;
      clearInterval(timer);
    };
  }, [environmentId, list, projectKey, snapshotReady]);
  return {
    data: work?.data ?? null,
    stale: work?.stale ?? false,
    load: () => refreshWork.current?.(),
  };
}

function WorkView({
  environmentId,
  work,
  nowMs,
}: {
  environmentId: EnvironmentId;
  work: WorkItems;
  nowMs: number;
}) {
  const [open, setOpen] = useState<string | null>(null);
  if (work.data === null) return <ActivityIndicator className="p-6" />;
  const { sections, projectByIssue } = work.data;
  return (
    <>
      {work.stale ? (
        <Text className="px-4 pt-2 text-xs text-foreground-muted">Work may be out of date.</Text>
      ) : null}
      {!work.stale &&
      sections.every((section) => section.issues.length === 0) &&
      sections.every((section) => section.outcome === null) ? (
        <View className="p-4">
          <EmptyState
            variant="plain"
            title="No open work"
            detail="Items agents are working on show up here, grouped by outcome."
          />
        </View>
      ) : null}
      {sections.map((section) => (
        <View
          key={section.key}
          accessibilityLabel={section.outcome ? `Outcome: ${section.outcome.title}` : "No outcome"}
          className="mx-4 mt-3 gap-2 rounded-[20px] border border-border bg-card p-4"
        >
          <Text className="font-t3-bold text-base leading-snug text-foreground">
            {sectionTitle(section)}
          </Text>
          {section.outcome ? (
            <Text className="text-xs text-foreground-muted">{outcomeLine(section.outcome)}</Text>
          ) : null}
          {section.issues.length === 0 ? (
            <Text className="text-sm text-foreground-muted">No open items move this yet.</Text>
          ) : null}
          {section.issues.map((issue) => (
            <View key={issue.id} className="gap-1 border-t border-border pt-2">
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: open === issue.id }}
                onPress={() => setOpen(open === issue.id ? null : issue.id)}
                className="active:opacity-70"
              >
                <Text className="text-sm text-foreground">
                  #{issue.number} {issue.title}
                </Text>
                <Text className="text-xs text-foreground-muted">{itemLine(issue)}</Text>
              </Pressable>
              {open === issue.id ? (
                <ItemDetail
                  environmentId={environmentId}
                  projectId={projectByIssue.get(issue.id)!}
                  issueId={issue.id}
                  nowMs={nowMs}
                />
              ) : null}
            </View>
          ))}
        </View>
      ))}
    </>
  );
}
