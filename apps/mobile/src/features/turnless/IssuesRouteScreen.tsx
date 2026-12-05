// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { workflowStepLabel, workflowWarningsWithKeys } from "@t3tools/contracts";
import { useNavigation } from "@react-navigation/native";
import { useEffect, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { EmptyState } from "../../components/EmptyState";
import { cn } from "../../lib/cn";
import { EMPTY_ISSUES_TITLE, issueGroupTitle, issueRowModel, type IssueState } from "./issuesModel";
import { useTurnlessEnvironmentIds } from "./useTurnlessHuman";
import { CompanyDirectoryNotice } from "./CompanyDirectoryNotice";
import { useCompanyWorkspace } from "./CompanyWorkspace";
import { companyProjectIds } from "./turnlessShell";
import { ItemDetail } from "./ItemDetail";
import { useTurnlessIssues } from "./useTurnlessIssues";

/**
 * Issues: the company's issues, listed the way the desktop's Issues page lists them today (Open
 * and Closed, grouped by outcome). To-dos and Outcomes open from the top, unchanged.
 */
export function IssuesRouteScreen() {
  const workspace = useCompanyWorkspace();
  const environmentId = workspace?.environmentId ?? null;
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const [state, setState] = useState<IssueState>("open");
  const [search, setSearch] = useState("");
  const [pulling, setPulling] = useState(false);
  const [nowMs, setNowMs] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  if (!environmentId || !workspace || workspace.company.blocked) {
    return (
      <ScrollView contentInsetAdjustmentBehavior="automatic">
        {environmentId && workspace ? (
          <CompanyDirectoryNotice {...workspace.company} />
        ) : (
          <View className="p-4">
            <EmptyState
              title="No Turnless computer"
              detail="Pair a computer that runs Turnless to see your company's issues."
            />
          </View>
        )}
      </ScrollView>
    );
  }
  return (
    <IssuesList
      key={JSON.stringify([environmentId, workspace.company.current?.id])}
      directoryNotice={<CompanyDirectoryNotice {...workspace.company} />}
      environmentId={environmentId}
      projectIds={companyProjectIds(workspace.company.current)}
      state={state}
      search={search}
      setState={setState}
      setSearch={setSearch}
      pulling={pulling}
      setPulling={setPulling}
      nowMs={nowMs}
      insetBottom={insets.bottom}
      onOpen={(screen) => navigation.navigate(screen, { environmentId })}
    />
  );
}

function IssuesList(props: {
  readonly directoryNotice: ReactNode;
  readonly environmentId: NonNullable<ReturnType<typeof useTurnlessEnvironmentIds>[number]>;
  readonly projectIds: ReadonlyArray<string>;
  readonly state: IssueState;
  readonly search: string;
  readonly setState: (state: IssueState) => void;
  readonly setSearch: (search: string) => void;
  readonly pulling: boolean;
  readonly setPulling: (pulling: boolean) => void;
  readonly nowMs: number;
  readonly insetBottom: number;
  readonly onOpen: (screen: "Todo" | "Outcomes") => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const { projectIds } = props;
  const { view, refresh } = useTurnlessIssues(
    props.environmentId,
    projectIds,
    props.state,
    props.search,
  );
  const ready = view.status === "ready" ? view : null;
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ paddingBottom: props.insetBottom + 24 }}
      refreshControl={
        <RefreshControl
          refreshing={props.pulling}
          onRefresh={() => {
            props.setPulling(true);
            refresh();
            setTimeout(() => props.setPulling(false), 800);
          }}
        />
      }
    >
      {props.directoryNotice}
      <View className="gap-3 px-4 pt-2">
        <View className="flex-row gap-2">
          {(["Todo", "Outcomes"] as const).map((screen) => (
            <Pressable
              key={screen}
              accessibilityRole="button"
              onPress={() => props.onOpen(screen)}
              className="rounded-full bg-subtle px-3.5 py-2 active:opacity-70"
            >
              <Text className="font-t3-bold text-sm text-foreground">
                {screen === "Todo" ? "To-dos" : "Outcomes"}
              </Text>
            </Pressable>
          ))}
        </View>
        <View className="flex-row rounded-xl bg-subtle p-1" accessibilityRole="tablist">
          {(["open", "closed"] as const).map((tab) => {
            const selected = props.state === tab;
            const count = ready ? ready[tab] : null;
            return (
              <Pressable
                key={tab}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                onPress={() => props.setState(tab)}
                className={cn("flex-1 items-center rounded-lg py-2", selected && "bg-card")}
              >
                <Text
                  className={cn(
                    "text-sm",
                    selected ? "font-t3-bold text-foreground" : "text-foreground-muted",
                  )}
                >
                  {tab === "open" ? "Open" : "Closed"}
                  {count !== null ? ` ${count}` : ""}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <TextInput
          accessibilityLabel="Search issues"
          placeholder="Search issues"
          value={props.search}
          onChangeText={props.setSearch}
          returnKeyType="search"
          className="rounded-xl bg-subtle px-3 py-2.5 text-base text-foreground"
        />
      </View>
      {view.status === "unavailable" ? (
        <Text accessibilityRole="alert" className="px-4 pt-3 text-sm text-warning-foreground">
          Issues may be out of date. Pull to refresh.
        </Text>
      ) : null}
      {view.status === "loading" && projectIds.length > 0 ? (
        <ActivityIndicator className="p-6" />
      ) : null}
      {ready && ready.issueCount === 0 ? (
        <View className="p-4">
          <EmptyState
            variant="plain"
            title={props.search.trim() ? "No matching issues" : EMPTY_ISSUES_TITLE[props.state]}
            detail={
              props.search.trim()
                ? "Try other words."
                : props.state === "open"
                  ? "Characters open issues here; the lead gives each one an owner."
                  : "Closed issues show up here."
            }
          />
        </View>
      ) : null}
      {ready?.groups.map((group) => (
        <View key={group.key} className="mt-4">
          {ready.groups.some((candidate) => candidate.outcome !== null) ? (
            <View className="px-5 pb-1.5">
              <Text accessibilityRole="header" className="font-t3-bold text-sm text-foreground">
                {issueGroupTitle(group)}
              </Text>
              {group.outcome ? (
                <Text className="text-xs text-foreground-muted">
                  {group.outcome.measure} · {group.outcome.ownerName ?? "No owner"} ·{" "}
                  {group.outcome.open} open · {group.outcome.closed} closed
                </Text>
              ) : null}
            </View>
          ) : null}
          {group.issues.length > 0 ? (
            <View className="mx-4 overflow-hidden rounded-[20px] border border-border bg-card">
              {group.issues.map((issue, index) => {
                const row = issueRowModel(issue, props.state, props.nowMs);
                const projectId = ready.projectByIssue.get(issue.id);
                return (
                  <View
                    key={row.key}
                    accessibilityLabel={`Issue ${row.number}, ${row.title}`}
                    className={cn(
                      "gap-0.5 px-4 py-3",
                      index > 0 && "border-t border-border-subtle",
                    )}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ expanded: open === issue.id }}
                      onPress={() => setOpen(open === issue.id ? null : issue.id)}
                      className="gap-0.5"
                    >
                      <View className="flex-row items-baseline gap-2">
                        <Text className="text-xs text-foreground-muted">#{row.number}</Text>
                        <Text
                          numberOfLines={2}
                          className="min-w-0 flex-1 font-t3-bold text-base text-foreground"
                        >
                          {row.title}
                        </Text>
                        {row.stage && !issue.step ? (
                          <Text className="text-xs text-foreground-muted">{row.stage}</Text>
                        ) : null}
                      </View>
                      <Text numberOfLines={1} className="text-xs text-foreground-muted">
                        {row.line}
                      </Text>
                      {issue.step && (
                        <Text className="text-xs text-foreground-muted">
                          {workflowStepLabel(issue.step)}
                        </Text>
                      )}
                      {workflowWarningsWithKeys(issue.workflowWarnings)?.map(({ key, warning }) => (
                        <Text key={key} className="text-xs text-danger-foreground">
                          {warning}
                        </Text>
                      ))}
                    </Pressable>
                    {open === issue.id && projectId ? (
                      <ItemDetail
                        environmentId={props.environmentId}
                        projectId={projectId}
                        issueId={issue.id}
                        nowMs={props.nowMs}
                      />
                    ) : null}
                  </View>
                );
              })}
            </View>
          ) : (
            <Text className="px-5 text-xs text-foreground-muted">No open items move this yet.</Text>
          )}
        </View>
      ))}
    </ScrollView>
  );
}
