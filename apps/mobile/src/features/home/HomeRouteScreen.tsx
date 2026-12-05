import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import { useNavigation } from "@react-navigation/native";
import { useEffect, useMemo, useState, type ReactElement } from "react";
import { Platform, Pressable, ScrollView, useWindowDimensions, View } from "react-native";

import { NativeHeaderToolbar, NativeStackScreenOptions } from "../../native/StackHeader";
import { useProjects, useThreadShells } from "../../state/entities";
import { usePendingNewTasks } from "../../state/use-pending-new-tasks";
import { useWorkspaceState } from "../../state/workspace";
import { useSavedRemoteConnections } from "../../state/use-remote-environment-registry";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { WorkspaceEmptyDetail } from "../layout/WorkspaceEmptyDetail";
import { WorkspaceSidebarToolbar } from "../layout/workspace-sidebar-toolbar";
import { checkForAppUpdateOnLaunch, startAppUpdateForegroundRecheck } from "../updates/app-updates";
import { AndroidHomeFabLayout } from "./AndroidHomeFab";
import { HomeScreen } from "./HomeScreen";
import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { useBookmarks } from "../turnless/useBookmarks";
import { pinnedChatRows } from "../turnless/turnlessShell";
import { HomeHeader } from "./HomeHeader";
import { useHomeListOptions } from "./home-list-options";
import { useHomeThreadSelection } from "./home-thread-navigation";
import {
  buildHomeProjectScopes,
  companyChatIncludes,
  type CompanyChatScope,
} from "./homeThreadList";
import { usePendingTaskListActions } from "./usePendingTaskListActions";
import { useThreadListActions } from "./useThreadListActions";
import { getConnectionAwareBrandHeaderOptions } from "./WorkspaceConnectionTitle";

/* ─── Route screen ───────────────────────────────────────────────────── */

/** The Company tab's Chats tab: this list under the company header, with pinned chats on top. */
export interface TurnlessChatsTab extends CompanyChatScope {
  /** The company name and the three tabs, scrolling with the list. */
  readonly header: ReactElement;
}

/** Pinned chats, each with its pin, above the rest of the Chats tab. */
function PinnedChats(props: {
  readonly rows: ReturnType<typeof pinnedChatRows>;
  readonly onOpen: (row: ReturnType<typeof pinnedChatRows>[number]) => void;
}) {
  if (props.rows.length === 0) return null;
  return (
    <View className="mx-4 mb-2 overflow-hidden rounded-[20px] border border-border bg-card">
      {props.rows.map((row, index) => (
        <Pressable
          key={row.key}
          accessibilityRole="button"
          accessibilityLabel={`${row.title}, pinned chat, ${row.projectLabel}`}
          onPress={() => props.onOpen(row)}
          className={`flex-row items-center gap-3 px-4 py-3 active:opacity-70 ${index > 0 ? "border-t border-border-subtle" : ""}`}
        >
          <SymbolView name="pin" size={14} tintColorClassName="accent-icon" type="monochrome" />
          <View className="min-w-0 flex-1">
            <Text numberOfLines={1} className="font-t3-bold text-base text-foreground">
              {row.title}
            </Text>
            <Text numberOfLines={1} className="text-xs text-foreground-muted">
              {row.projectLabel}
            </Text>
          </View>
        </Pressable>
      ))}
    </View>
  );
}

export function HomeRouteScreen(props: { readonly turnlessChats?: TurnlessChatsTab } = {}) {
  const { width: windowWidth } = useWindowDimensions();
  const { layout } = useAdaptiveWorkspaceLayout();
  const allProjects = useProjects();
  const allThreads = useThreadShells();
  const { environments: workspaceEnvironments, state: catalogState } = useWorkspaceState();
  const { savedConnectionsById } = useSavedRemoteConnections();
  const navigation = useNavigation();
  const [searchQuery, setSearchQuery] = useState("");
  const handleSelectThread = useHomeThreadSelection();
  // In the Turnless build this list is the Company tab's Chats tab.
  const chatsTab = props.turnlessChats;
  const chats = chatsTab !== undefined;
  const projects = useMemo(
    () =>
      chatsTab
        ? allProjects.filter((project) =>
            companyChatIncludes(chatsTab, project.environmentId, project.id),
          )
        : allProjects,
    [allProjects, chatsTab?.environmentId, chatsTab?.projectIds],
  );
  const threads = useMemo(
    () =>
      chatsTab
        ? allThreads.filter((thread) =>
            companyChatIncludes(chatsTab, thread.environmentId, thread.projectId),
          )
        : allThreads,
    [allThreads, chatsTab?.environmentId, chatsTab?.projectIds],
  );
  const { bookmarks, pinned, toggle } = useBookmarks();

  useEffect(() => {
    void checkForAppUpdateOnLaunch();
    startAppUpdateForegroundRecheck();
  }, []);

  const {
    archiveThread,
    confirmDeleteThread,
    settleThread,
    snoozeThread,
    unsnoozeThread,
    pinThread,
    unpinThread,
    moveThread,
    regenerateThreadTitle,
    unsettleThread,
  } = useThreadListActions();
  const allPendingTasks = usePendingNewTasks();
  const pendingTasks = useMemo(
    () =>
      chatsTab
        ? allPendingTasks.filter((task) =>
            companyChatIncludes(chatsTab, task.environmentId, task.projectId),
          )
        : allPendingTasks,
    [allPendingTasks, chatsTab?.environmentId, chatsTab?.projectIds],
  );
  const { openPendingTask, confirmDeletePendingTask } = usePendingTaskListActions();
  const environments = useMemo(() => {
    const connectionStateByEnvironmentId = new Map(
      workspaceEnvironments.map(
        (environment) => [environment.environmentId, environment.connectionState] as const,
      ),
    );
    return Arr.sort(
      Object.values(savedConnectionsById).map((connection) => ({
        environmentId: connection.environmentId,
        label: connection.environmentLabel,
        connectionState:
          connectionStateByEnvironmentId.get(connection.environmentId) ?? "available",
      })),
      Order.mapInput(Order.String, (environment: { readonly label: string }) => environment.label),
    );
  }, [savedConnectionsById, workspaceEnvironments]);
  const availableEnvironmentIds = useMemo(
    () => new Set(environments.map((environment) => environment.environmentId)),
    [environments],
  );
  const {
    options: listOptions,
    setSelectedEnvironmentId,
    setProjectSortOrder,
    setThreadSortOrder,
  } = useHomeListOptions(availableEnvironmentIds);
  const selectedEnvironmentId = chatsTab?.environmentId ?? listOptions.selectedEnvironmentId;
  const visibleEnvironments = chatsTab
    ? environments.filter(({ environmentId }) => environmentId === chatsTab.environmentId)
    : environments;
  const [homeProjectKey, setHomeProjectKey] = useState<string | null>(null);
  const selectedProjectKey = chatsTab ? chatsTab.projectKey : homeProjectKey;
  const setSelectedProjectKey = chatsTab?.onProjectChange ?? setHomeProjectKey;
  const projectFilterOptions = useMemo(
    () =>
      buildHomeProjectScopes({
        projects,
        environmentId: selectedEnvironmentId,
        projectGroupingMode: listOptions.projectGroupingMode,
      }).map((scope) => ({
        key: scope.key,
        label: scope.title,
      })),
    [listOptions.projectGroupingMode, projects, selectedEnvironmentId],
  );
  useEffect(() => {
    if (
      selectedProjectKey !== null &&
      projectFilterOptions.length > 0 &&
      !projectFilterOptions.some((project) => project.key === selectedProjectKey)
    ) {
      setSelectedProjectKey(null);
    }
  }, [projectFilterOptions, selectedProjectKey, setSelectedProjectKey]);
  const selectedProject = projectFilterOptions.find(
    (project) => project.key === selectedProjectKey,
  );
  const projectBookmark =
    chats && chatsTab?.environmentId && selectedProject
      ? {
          kind: "project" as const,
          environmentId: chatsTab.environmentId,
          projectKey: selectedProject.key,
          label: selectedProject.label,
        }
      : null;

  const chatsHeader = chatsTab ? (
    <>
      {chatsTab.header}
      <PinnedChats
        rows={pinnedChatRows(bookmarks, threads, projects)}
        onOpen={(row) =>
          navigation.navigate("Thread", {
            environmentId: row.environmentId,
            threadId: row.threadId,
          })
        }
      />
    </>
  ) : undefined;

  // In split layouts the persistent sidebar IS the thread list — Home becomes
  // an empty detail pane so selecting a thread never transitions layouts.
  if (layout.usesSplitView) {
    const emptyDetail = (
      <WorkspaceEmptyDetail
        onStartNewTask={() => navigation.navigate("NewTaskSheet", { screen: "NewTask" })}
      />
    );
    return (
      <>
        {!chatsTab && (
          <NativeStackScreenOptions
            options={
              Platform.OS === "android"
                ? { headerShown: false }
                : { title: "", headerTitle: "", unstable_headerLeftItems: () => [] }
            }
          />
        )}
        <WorkspaceSidebarToolbar
          afterSidebarButton={
            <NativeHeaderToolbar.Button
              accessibilityLabel="New task"
              icon="square.and.pencil"
              onPress={() => navigation.navigate("NewTaskSheet", { screen: "NewTask" })}
            />
          }
        />
        {chatsHeader ? (
          <ScrollView
            className="flex-1"
            contentInsetAdjustmentBehavior="automatic"
            contentContainerStyle={{ flexGrow: 1 }}
          >
            {chatsHeader}
            {emptyDetail}
          </ScrollView>
        ) : (
          emptyDetail
        )}
      </>
    );
  }

  return (
    <AndroidHomeFabLayout
      onStartNewTask={() => navigation.navigate("NewTaskSheet", { screen: "NewTask" })}
    >
      <>
        {/* Restore the header after leaving split view; screen options are
            shallow-merged. The brand slot also doubles as the connection
            status surface while an environment reconnects. */}
        <NativeStackScreenOptions
          optionsVersion={windowWidth}
          options={{
            ...(chats
              ? {}
              : getConnectionAwareBrandHeaderOptions({
                  headerWidth: windowWidth,
                  onOpenEnvironments: () =>
                    navigation.navigate("SettingsSheet", {
                      screen: "SettingsContent",
                      params: { screen: "SettingsEnvironments" },
                    }),
                })),
            headerShown: true,
          }}
        />
        <HomeHeader
          {...(chatsTab ? { hideEnvironmentFilter: true } : {})}
          environments={visibleEnvironments}
          projects={projectFilterOptions}
          searchQuery={searchQuery}
          selectedEnvironmentId={selectedEnvironmentId}
          selectedProjectKey={selectedProjectKey}
          projectSortOrder={listOptions.projectSortOrder}
          threadSortOrder={listOptions.threadSortOrder}
          onEnvironmentChange={setSelectedEnvironmentId}
          onProjectChange={setSelectedProjectKey}
          onOpenEnvironments={() =>
            navigation.navigate("SettingsSheet", {
              screen: "SettingsContent",
              params: { screen: "SettingsEnvironments" },
            })
          }
          onOpenSettings={() =>
            navigation.navigate("SettingsSheet", {
              screen: "SettingsContent",
              params: { screen: "Settings" },
            })
          }
          onProjectSortOrderChange={setProjectSortOrder}
          onSearchQueryChange={setSearchQuery}
          onStartNewTask={() => navigation.navigate("NewTaskSheet", { screen: "NewTask" })}
          onThreadSortOrderChange={setThreadSortOrder}
          {...(chats
            ? {
                pin: projectBookmark
                  ? { pinned: pinned(projectBookmark), onPress: () => toggle(projectBookmark) }
                  : null,
              }
            : {})}
        />

        <HomeScreen
          listHeader={chatsHeader}
          catalogState={catalogState}
          environments={visibleEnvironments}
          onAddConnection={() =>
            navigation.navigate("SettingsSheet", {
              screen: "SettingsContent",
              params: { screen: "SettingsEnvironmentNew" },
            })
          }
          onArchiveThread={archiveThread}
          onDeleteThread={confirmDeleteThread}
          onSettleThread={settleThread}
          onSnoozeThread={snoozeThread}
          onUnsnoozeThread={unsnoozeThread}
          onUnsettleThread={unsettleThread}
          onPinThread={pinThread}
          onUnpinThread={unpinThread}
          onMoveThread={moveThread}
          onRegenerateThreadTitle={regenerateThreadTitle}
          onEnvironmentChange={setSelectedEnvironmentId}
          onProjectChange={setSelectedProjectKey}
          onOpenSettings={() =>
            navigation.navigate("SettingsSheet", {
              screen: "SettingsContent",
              params: { screen: "Settings" },
            })
          }
          onProjectSortOrderChange={setProjectSortOrder}
          onSearchQueryChange={setSearchQuery}
          onSelectThread={handleSelectThread}
          onSelectPendingTask={openPendingTask}
          onDeletePendingTask={confirmDeletePendingTask}
          onNewThreadOnBranch={(thread) => {
            navigation.navigate("NewTaskSheet", {
              screen: "NewTaskDraft",
              params: {
                environmentId: String(thread.environmentId),
                projectId: String(thread.projectId),
                branch: thread.branch,
                worktreePath: thread.worktreePath,
              },
            });
          }}
          onNewThreadInProject={(project) => {
            navigation.navigate("NewTaskSheet", {
              screen: "NewTaskDraft",
              params: {
                environmentId: String(project.environmentId),
                projectId: String(project.id),
                title: project.title,
              },
            });
          }}
          onStartNewTask={() => navigation.navigate("NewTaskSheet", { screen: "NewTask" })}
          onThreadSortOrderChange={setThreadSortOrder}
          pendingTasks={pendingTasks}
          projectGroupingMode={listOptions.projectGroupingMode}
          projects={projects}
          projectSortOrder={listOptions.projectSortOrder}
          savedConnectionsById={savedConnectionsById}
          searchQuery={searchQuery}
          selectedEnvironmentId={selectedEnvironmentId}
          selectedProjectKey={selectedProjectKey}
          threads={threads}
          threadSortOrder={listOptions.threadSortOrder}
        />
      </>
    </AndroidHomeFabLayout>
  );
}
