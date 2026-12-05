// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId } from "@t3tools/contracts";
import { useLayoutEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { useWorkspaceState } from "../../state/workspace";
import { EmptyState } from "../../components/EmptyState";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { HomeRouteScreen } from "../home/HomeRouteScreen";
import { AgentsTab } from "./AgentsTab";
import { CharactersTab } from "./CharactersTab";
import { CompanyDirectoryNotice } from "./CompanyDirectoryNotice";
import { useCompanyWorkspace } from "./CompanyWorkspace";
import { CompanyHeader } from "./CompanyHeader";
import { agentStatus, listedCharacters } from "./model";
import {
  agentTabRows,
  attentionCount,
  chooseCompanyMenuItem,
  companyMenu,
  companyProjectIds,
  DEFAULT_COMPANY_TAB,
  isCompanyTab,
  type CompanyTab,
} from "./turnlessShell";
import { useMeetingsSummary } from "./useMeetingsSummary";
import { useTurnlessHuman } from "./useTurnlessHuman";

export type CompanyHomeParams = {
  readonly tab?: string;
  readonly environmentId?: string;
  readonly projectKey?: string;
};

/**
 * Company: the company's name on top, then Characters, Agents and Chats. Old links to the
 * Agents page (which listed characters) arrive here with no tab and land on Characters.
 */
export function CompanyRouteScreen({ route }: StaticScreenProps<CompanyHomeParams | undefined>) {
  const workspace = useCompanyWorkspace();
  const environmentId = workspace?.environmentId;
  const selectEnvironment = workspace?.selectEnvironment;
  useLayoutEffect(() => {
    const params = route.params;
    if (params?.environmentId) {
      selectEnvironment?.(EnvironmentId.make(params.environmentId), params.projectKey ?? null);
    }
  }, [route.params, selectEnvironment]);
  return environmentId && workspace ? (
    <CompanyScreen environmentId={environmentId} workspace={workspace} params={route.params} />
  ) : (
    <ScrollView contentInsetAdjustmentBehavior="automatic">
      <View className="p-4">
        <EmptyState
          title="No Turnless computer"
          detail="Pair a computer that runs Turnless to see your company."
        />
      </View>
    </ScrollView>
  );
}

function CompanyScreen(props: {
  readonly environmentId: EnvironmentId;
  readonly params: CompanyHomeParams | undefined;
  readonly workspace: NonNullable<ReturnType<typeof useCompanyWorkspace>>;
}) {
  const { environmentId } = props;
  const navigation = useNavigation();
  const [tab, setTab] = useState<CompanyTab>(
    isCompanyTab(props.params?.tab) ? props.params.tab : DEFAULT_COMPANY_TAB,
  );
  const { company, scope, environmentIds, selectEnvironment, setProjectKey } = props.workspace;
  const { environments } = useWorkspaceState();
  useLayoutEffect(() => {
    if (props.params?.tab === "chats" && !props.params.environmentId) {
      setProjectKey(props.params.projectKey ?? null);
    }
  }, [props.params, setProjectKey]);
  // Navigation can deliver the same tab again while this screen stays mounted.
  const [seenParams, setSeenParams] = useState(props.params);
  if (props.params !== seenParams) {
    setSeenParams(props.params);
    if (isCompanyTab(props.params?.tab)) {
      setTab(props.params.tab);
    }
  }
  const { snapshot } = useTurnlessHuman(environmentId);
  const { companies, current, select } = company;
  const projectIds = companyProjectIds(current);
  const meetings = useMeetingsSummary(environmentId, projectIds);
  const ready = snapshot?.status === "ready" ? snapshot : null;
  const counts = useMemo(() => {
    if (!ready || company.blocked) return null;
    const agents = ready.agents.filter((agent) => projectIds.includes(agent.projectId));
    const characters = listedCharacters(agents);
    return {
      characters: characters.length,
      agents: agentTabRows(agents).length,
      attention: attentionCount(characters.map((agent) => ({ status: agentStatus(agent) }))),
    };
  }, [company.blocked, projectIds, ready]);
  const computers =
    environmentIds.length > 1
      ? environments.filter((environment) => environmentIds.includes(environment.environmentId))
      : [];
  const menu = [
    ...companyMenu(companies, current),
    ...computers.map((computer) => ({
      id: `computer:${computer.environmentId}`,
      title: computer.environmentLabel,
      checked: computer.environmentId === environmentId,
    })),
  ];

  const openSettings = (screen: "Settings" | "SettingsEnvironments") =>
    navigation.navigate("SettingsSheet", {
      screen: "SettingsContent",
      params: { screen },
    });
  const onMenuItem = (id: string) => {
    const computer = computers.find((candidate) => id === `computer:${candidate.environmentId}`);
    if (computer) {
      selectEnvironment(computer.environmentId);
      return;
    }
    const choice = chooseCompanyMenuItem(id);
    if (choice.kind === "company") select(choice.id);
    else if (choice.kind === "connections") openSettings("SettingsEnvironments");
    else if (choice.kind === "settings") openSettings("Settings");
  };

  const header = (
    <>
      <CompanyHeader
        name={current?.name ?? "Company"}
        counts={counts}
        unread={meetings.unread > 0}
        menu={menu}
        tab={tab}
        onTab={setTab}
        onOpenPage={() => navigation.navigate("CompanyPage", { environmentId })}
        onMenuItem={onMenuItem}
      />
      <CompanyDirectoryNotice {...company} />
      {tab === "chats" && meetings.running.length > 0 ? (
        <View className="mx-4 mb-2 mt-2 overflow-hidden rounded-[20px] border border-border bg-card">
          {meetings.running.map((meeting, index) => (
            <Pressable
              key={`${meeting.projectId}:${meeting.id}`}
              accessibilityRole="button"
              accessibilityLabel={`${meeting.title}, meeting running`}
              onPress={() =>
                navigation.navigate("MeetingChat", {
                  environmentId,
                  projectId: meeting.projectId,
                  meetingId: meeting.id,
                  title: meeting.title,
                })
              }
              className={`flex-row items-center gap-3 px-4 py-3 active:opacity-70 ${index > 0 ? "border-t border-border-subtle" : ""}`}
            >
              <SymbolView
                name="text.bubble"
                size={16}
                tintColorClassName="accent-icon"
                type="monochrome"
              />
              <View className="min-w-0 flex-1">
                <Text numberOfLines={1} className="font-t3-bold text-base text-foreground">
                  {meeting.title}
                </Text>
                <Text className="text-xs text-foreground-muted">Meeting · running now</Text>
              </View>
            </Pressable>
          ))}
        </View>
      ) : null}
    </>
  );

  return (
    <>
      <NativeStackScreenOptions
        optionsVersion={tab}
        options={{
          headerShown: true,
          title: "Company",
          headerRight:
            tab === "chats"
              ? undefined
              : () => (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="New chat"
                    hitSlop={10}
                    onPress={() => navigation.navigate("NewTaskSheet", { screen: "NewTask" })}
                  >
                    <SymbolView
                      name="plus"
                      size={20}
                      tintColorClassName="accent-icon"
                      type="monochrome"
                    />
                  </Pressable>
                ),
        }}
      />
      {!scope || company.blocked ? (
        <ScrollView contentInsetAdjustmentBehavior="automatic">{header}</ScrollView>
      ) : tab === "characters" ? (
        <CharactersTab environmentId={environmentId} projectIds={projectIds} header={header} />
      ) : tab === "agents" ? (
        <AgentsTab environmentId={environmentId} projectIds={projectIds} header={header} />
      ) : (
        <HomeRouteScreen
          turnlessChats={{
            ...scope,
            header,
          }}
        />
      )}
    </>
  );
}
