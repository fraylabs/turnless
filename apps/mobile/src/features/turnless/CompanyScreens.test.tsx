// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import {
  act,
  createElement,
  useEffect,
  type ComponentType,
  type ReactElement,
  type ReactNode,
} from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import type { EnvironmentId } from "@t3tools/contracts";
import type { NavigationState } from "@react-navigation/native";
import { RootStack } from "../../Stack";
import { BoardRouteScreen } from "../board/BoardRouteScreen";
import { CompanyRouteScreen, type CompanyHomeParams } from "./CompanyRouteScreen";
import { OutcomesRouteScreen } from "./OutcomesRouteScreen";

import { AdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { CompanyWorkspaceProvider } from "./CompanyWorkspace";
import { CompanyPageRouteScreen } from "./CompanyPageRouteScreen";
import { IssuesRouteScreen } from "./IssuesRouteScreen";
import { MeetingsRouteScreen } from "./MeetingsRouteScreen";
import { RulesRouteScreen } from "./RulesRouteScreen";
import { SearchRouteScreen } from "./SearchRouteScreen";

const fixture = vi.hoisted(() => {
  const environmentId = "environment-a";
  const companies = [
    { id: "company-a", name: "Company A", projectIds: ["a"], teams: [] },
    { id: "company-b", name: "Company B", projectIds: ["b", "c"], teams: [] },
    { id: "company-c", name: "Company C", projectIds: [], teams: [] },
  ];
  const projects = ["a", "b", "c"].map((id) => ({ id, environmentId, title: "Project " + id }));
  const threads = projects.map(({ id }) => ({
    id: "chat-" + id,
    projectId: id,
    environmentId,
    title: "Chat " + id,
    archivedAt: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  }));
  const agents = projects.map(({ id }) => ({
    projectId: id,
    threadId: "character-" + id,
    name: "Character " + id,
    role: "",
    lifecycle: "active",
    execution: "idle",
    humanWait: { reason: "Waiting" },
    runningAgents: [{ id: "run-" + id, name: "Agent " + id }],
  }));
  const row = (projectId: string) => ({
    id: "item-" + projectId,
    number: 5,
    title: "Item " + projectId,
    state: "open",
    rank: null,
    updatedAt: "",
  });
  const issueRead = vi.fn(async ({ input }: { input: { projectId: string } }) => ({
    _tag: "Success",
    value: {
      status: "ready",
      issue: { ...row(input.projectId), wanted: "Wanted for " + input.projectId, events: [] },
    },
  }));
  const issueList = vi.fn(async ({ input }: { input: { projectId: string } }) => ({
    _tag: "Success",
    value: { status: "ready", issues: [row(input.projectId)], open: 1, closed: 0 },
  }));
  const meetingList = vi.fn(async ({ input }: { input: { projectId: string } }) => ({
    _tag: "Success",
    value: {
      status: "ready",
      options: [{ id: "member-" + input.projectId, title: "Invite " + input.projectId }],
      meetings: [
        {
          id: "meeting-" + input.projectId,
          project_id: input.projectId,
          state: "open",
          title: "Meeting " + input.projectId,
          started_at: "2026-01-01T00:00:00Z",
          unread: input.projectId !== "a",
        },
      ],
    },
  }));
  const message = {
    id: "fixture-message",
    title: "A message",
    body: "Synthetic message",
    author: "writer",
    recipients: [],
    delivery: [],
    requestStatus: "none",
    kind: "message",
    revision: 1,
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
  };
  return {
    environmentId,
    companies,
    projects,
    threads,
    agents,
    issueRead,
    issueList,
    meetingList,
    meetingMutate: vi.fn(),
    sendReply: vi.fn(),
    boardSnapshot: vi.fn(),
    fetchBoardMessage: vi.fn<
      (input: { projectId?: string; messageId: string }) => Promise<{
        message: typeof message;
        replies: [];
      }>
    >(),
    companyProjects: null as string[] | null,
    message,
    snapshotProjects: null as string[] | null,
    snapshotStatus: "ready" as "ready" | "unavailable" | "loading",
    memoryDecisions: vi.fn(async () => ({ _tag: "Success", value: { decisions: [] } })),
    memorySearch: vi.fn(async () => ({ _tag: "Success", value: { results: [] } })),
    navigate: vi.fn(),
    multipleComputers: false,
    noComputer: false,
    realDirectory: false,
    readDirectory: vi.fn(),
    connected: true,
    appStateListeners: new Set<(state: string) => void>(),
    selectCompany: vi.fn(),
    boardRead: vi.fn<(projectId: string) => void>(),
    prepared: { _tag: "Some", value: {} },
    selected: 1,
    directoryLoading: false,
    directoryError: null as string | null,
    retryDirectory: vi.fn(),
    split: false,
    dispatch: vi.fn(),
    sidebarHeader: vi.fn(),
    copyCompany: false,
    realHome: false,
    emptyChats: false,
  };
});

vi.mock("react-native", () => ({
  ActivityIndicator: "Spinner",
  AppState: {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      fixture.appStateListeners.add(listener);
      return {
        remove: () => {
          fixture.appStateListeners.delete(listener);
        },
      };
    },
  },
  FlatList: ({
    ListHeaderComponent,
    ...props
  }: {
    ListHeaderComponent?: ReactNode;
    [key: string]: unknown;
  }) => createElement("FlatList", props, ListHeaderComponent),
  Modal: "Modal",
  Switch: "Switch",
  Platform: { OS: "ios" },
  Pressable: "Pressable",
  RefreshControl: "RefreshControl",
  ScrollView: "ScrollView",
  View: "View",
  useWindowDimensions: () => ({ width: fixture.split ? 1000 : 400, height: 800 }),
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  TextInput: "NativeTextInput",
}));
vi.mock("@react-navigation/native", () => ({
  getPathFromState: ({ routes, index }: NavigationState) =>
    routes[index]?.name === "Thread" ? "threads/environment-a/chat-b" : "company",
  createPathConfigForStaticNavigation: () => ({}),
  useNavigation: () => ({ navigate: fixture.navigate, dispatch: fixture.dispatch }),
  StackActions: { replace: vi.fn() },
  useFocusEffect: useEffect,
}));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardAvoidingView: "KeyboardAvoidingView",
  useKeyboardState: () => false,
}));
vi.mock("../../lib/copyTextWithHaptic", () => ({ copyTextWithHaptic: vi.fn() }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "fixture-id" }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../components/AppSymbol", () => ({ SymbolView: "SymbolView" }));
vi.mock("../../components/AppText", () => ({ AppText: "Text", AppTextInput: "TextInput" }));
vi.mock("../../components/ControlPill", () => ({
  ControlPill: "ControlPill",
  ControlPillMenu: "ControlPillMenu",
}));
vi.mock("../../components/EmptyState", () => ({ EmptyState: "EmptyState" }));
vi.mock("../../native/StackHeader", () => ({
  nativeHeaderScrollEdgeEffects: () => undefined,
  NativeStackScreenOptions: "ScreenOptions",
  NativeHeaderToolbar: { Button: "ToolbarButton" },
}));
vi.mock("./CharacterAvatar", () => ({ CharacterAvatar: "CharacterAvatar" }));
vi.mock("./CompanyHeader", () => ({ CompanyHeader: "CompanyHeader" }));
vi.mock("./NeedsYouCards", () => ({ Detail: "Detail" }));
vi.mock("./useTurnlessCompany", async (importOriginal) => {
  const real = await importOriginal<typeof import("./useTurnlessCompany")>();
  function useFixtureDirectory() {
    const current = fixture.companies[fixture.selected] ?? null;
    return {
      companies: fixture.companies,
      current:
        current && (fixture.copyCompany || fixture.companyProjects)
          ? { ...current, projectIds: fixture.companyProjects ?? [...current.projectIds] }
          : current,
      loading: fixture.directoryLoading,
      error: fixture.directoryError,
      blocked: fixture.directoryLoading || fixture.directoryError !== null,
      refresh: fixture.retryDirectory,
      select: (id: string) => {
        fixture.selected = fixture.companies.findIndex((company) => company.id === id);
      },
    };
  }
  return {
    useTurnlessCompany(environmentId: EnvironmentId | null) {
      const useDirectory = fixture.realDirectory ? real.useTurnlessCompany : useFixtureDirectory;
      return useDirectory(environmentId);
    },
  };
});
vi.mock("./useTurnlessHuman", () => ({
  turnlessHumanEnvironment: {
    companies: fixture.readDirectory,
    issueRead: fixture.issueRead,
    issueList: fixture.issueList,
    meetingList: fixture.meetingList,
    meetingMutate: fixture.meetingMutate,
    memoryDecisions: fixture.memoryDecisions,
    memorySearch: fixture.memorySearch,
  },
  useTurnlessHuman: () => ({
    snapshot:
      fixture.snapshotStatus === "loading"
        ? null
        : fixture.snapshotStatus === "unavailable"
          ? { status: "unavailable", reason: "Snapshot unavailable" }
          : {
              status: "ready",
              agents: fixture.agents,
              inbox: [],
              projects: fixture.projects
                .filter(({ id }) => fixture.snapshotProjects?.includes(id) ?? true)
                .map(({ id, title }) => ({ projectId: id, name: title })),
              outcomes: fixture.projects.map(({ id }) => ({
                projectId: id,
                taskId: id,
                title: "Outcome " + id,
                completedAt: "2026-01-01",
              })),
            },
    refresh: fixture.retryDirectory,
    loading: fixture.snapshotStatus === "loading",
  }),
  useChooseTurnlessEnvironment: () => (fixture.noComputer ? null : fixture.environmentId),
  useTurnlessEnvironmentIds: () =>
    fixture.noComputer
      ? []
      : fixture.multipleComputers
        ? [fixture.environmentId, "environment-b"]
        : [fixture.environmentId],
  useTurnlessFix: () => fixture.retryDirectory,
  useTurnlessSupported: () => true,
  useTurnlessReply: () => fixture.sendReply,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("./useBookmarks", () => ({
  useBookmarks: () => ({
    bookmarks: fixture.threads.map(({ id, environmentId, title }) => ({
      kind: "chat",
      threadId: id,
      environmentId,
      label: title,
    })),
    pinned: () => false,
  }),
}));
vi.mock("../../state/entities", () => ({
  useProjects: () => fixture.projects,
  useThreadShells: () => (fixture.emptyChats ? [] : fixture.threads),
  useEnvironmentServerConfig: () => ({ environment: { capabilities: { turnlessBoard: 1 } } }),
}));
vi.mock("../../state/workspace", () => ({
  useWorkspaceState: () => ({
    environments: fixture.multipleComputers
      ? [
          {
            environmentId: fixture.environmentId,
            environmentLabel: "First computer",
            connectionState: fixture.connected ? "connected" : "connecting",
          },
          {
            environmentId: "environment-b",
            environmentLabel: "Second computer",
            connectionState: "connected",
          },
        ]
      : [
          {
            environmentId: fixture.environmentId,
            environmentLabel: "First computer",
            connectionState: fixture.connected ? "connected" : "connecting",
          },
        ],
    state: { hasConnections: true, hasReadyEnvironment: true, hasLoadedShellSnapshot: true },
  }),
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useSavedRemoteConnections: () => ({ savedConnectionsById: {} }),
}));
vi.mock("../../state/use-pending-new-tasks", () => ({
  usePendingNewTasks: () =>
    (fixture.emptyChats ? [] : fixture.projects).map(({ environmentId, id }) => ({
      environmentId,
      projectId: id,
      id: "pending-" + id,
      title: "Pending " + id,
      createdAt: "2026-01-01T00:00:00Z",
    })),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: string) =>
    atom === "configs"
      ? new Map()
      : {
          _tag: "Success",
          value: { turnlessCompanyId: "company-b" },
        },
  useAtomSet: () => fixture.selectCompany,
}));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: "preferences",
  updateMobilePreferencesAtom: "save-preferences",
}));
vi.mock("../../state/server", () => ({ environmentServerConfigsAtom: "configs" }));
vi.mock("../../state/queries", () => ({ useThreadSearch: () => ({ matches: [] }) }));
vi.mock("../../state/thread-order", () => ({ usePendingThreadOrder: () => null }));
vi.mock("../../state/use-thread-outbox", () => ({ useQueuedThreadKeys: () => new Set() }));
vi.mock("../../components/CompactBrandTitle", () => ({
  CompactBrandTitle: "BrandTitle",
  getCompactBrandHeaderOptions: () => ({}),
}));
vi.mock("../../native/native-glass", () => ({ NATIVE_LIQUID_GLASS_SUPPORTED: true }));
vi.mock("react-native-reanimated", () => ({
  default: { View: "AnimatedView" },
  useSharedValue: (value: unknown) => ({ value }),
  useAnimatedStyle: () => ({}),
  withTiming: (value: unknown) => value,
}));
vi.mock("react-native-gesture-handler", () => ({
  Gesture: { Native: () => ({}) },
  GestureDetector: "GestureDetector",
}));
vi.mock("@legendapp/list/react-native", () => ({
  LegendList: ({
    ListHeaderComponent,
    ListEmptyComponent,
    ...props
  }: {
    ListHeaderComponent?: ReactNode;
    ListEmptyComponent?: ReactNode;
    data: ReadonlyArray<unknown>;
  }) =>
    createElement(
      "LegendList",
      props,
      ListHeaderComponent,
      props.data.length === 0 ? ListEmptyComponent : null,
    ),
}));
vi.mock("../keyboard/hardwareKeyboardCommands", () => ({
  parseActiveThreadPath: () => null,
  useHardwareKeyboardCommand: () => undefined,
}));
vi.mock("../layout/workspace-pane-animation", () => ({ WORKSPACE_PANE_TIMING: {} }));
vi.mock("../layout/workspace-inspector-pane", () => ({ WorkspaceInspectorPane: () => null }));
vi.mock("../home/thread-swipe-actions", () => ({
  SwipeableScrollGateProvider: ({ children }: { children: React.ReactNode }) => children,
  useSwipeableScrollGate: () => ({}),
}));
vi.mock("../threads/use-thread-list-v2-enabled", () => ({ useThreadListV2Enabled: () => true }));
vi.mock("../threads/use-thread-list-v2-shelf-preferences", () => ({
  useThreadListV2ShelfPreferences: () => ({ loaded: true }),
}));
vi.mock("../threads/sidebar-header-actions", () => ({
  SidebarHeaderActions: "SidebarHeaderActions",
}));
vi.mock("../threads/sidebar-filter-button", () => ({ SidebarFilterButton: "SidebarFilterButton" }));
vi.mock("../threads/sidebar-native-header-items", () => ({
  createSidebarHeaderItems: (
    options: Parameters<
      typeof import("../threads/sidebar-native-header-items").createSidebarHeaderItems
    >[0],
  ) => {
    fixture.sidebarHeader(options);
    return [];
  },
}));
vi.mock("../threads/sidebar-navigation-shell", () => ({
  SidebarNavigationShell: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("../threads/thread-list-items", () => ({
  PendingTaskListRow: "PendingTaskListRow",
  ThreadListGroupHeader: "ThreadListGroupHeader",
  ThreadListRow: "ThreadListRow",
  ThreadListShowMoreRow: "ThreadListShowMoreRow",
}));
vi.mock("../threads/thread-list-v2-items", () => ({
  ThreadListV2PendingRow: "ThreadListV2PendingRow",
  ThreadListV2Row: "ThreadListV2Row",
  ThreadListV2SettledShelfHeader: "ThreadListV2SettledShelfHeader",
  ThreadListV2SnoozedShelfHeader: "ThreadListV2SnoozedShelfHeader",
}));
vi.mock("../layout/WorkspaceEmptyDetail", () => ({ WorkspaceEmptyDetail: "WorkspaceEmptyDetail" }));
vi.mock("../layout/workspace-sidebar-toolbar", () => ({
  WorkspaceSidebarToolbar: "SidebarToolbar",
}));
vi.mock("../updates/app-updates", () => ({
  checkForAppUpdateOnLaunch: () => Promise.resolve(),
  startAppUpdateForegroundRecheck: () => undefined,
}));
vi.mock("../home/AndroidHomeFab", () => ({
  AndroidHomeFabLayout: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("../home/HomeHeader", () => ({ HomeHeader: "HomeHeader" }));
vi.mock("../home/HomeScreen", async (importOriginal) => {
  const { HomeScreen } = await importOriginal<typeof import("../home/HomeScreen")>();
  return {
    HomeScreen: ({ listHeader, ...props }: React.ComponentProps<typeof HomeScreen>) =>
      fixture.realHome ? (
        <HomeScreen {...props} listHeader={listHeader} />
      ) : (
        <div data-home={props}>{listHeader}</div>
      ),
  };
});
vi.mock("../home/home-thread-navigation", () => ({ useHomeThreadSelection: () => undefined }));
vi.mock("../home/homeThreadList", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../home/homeThreadList")>()),
  buildHomeProjectScopes: ({ projects }: { projects: typeof fixture.projects }) =>
    projects.map((project) => ({
      key: project.id,
      title: project.title,
      representative: project,
      projects: [project],
      projectRefs: [{ environmentId: project.environmentId, projectId: project.id }],
    })),
}));
vi.mock("../home/usePendingTaskListActions", () => ({ usePendingTaskListActions: () => ({}) }));
vi.mock("../home/useThreadListActions", () => ({ useThreadListActions: () => ({}) }));
vi.mock("../home/WorkspaceConnectionTitle", () => ({
  getConnectionAwareBrandHeaderOptions: (options: unknown) => ({ connectionOptions: options }),
  WorkspaceConnectionTitle: "ConnectionTitle",
}));
vi.mock("../../lib/runtime", async () => {
  const Effect = await import("effect/Effect");
  return { runtime: { runPromise: Effect.runPromise } };
});
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: vi.fn() }));
vi.mock("../../state/session", () => ({ usePreparedConnection: () => fixture.prepared }));
vi.mock("../../native/SelectableMarkdownText", () => ({
  hasNativeSelectableMarkdownText: () => false,
  SelectableMarkdownText: "SelectableMarkdownText",
}));
vi.mock("../files/FileMarkdownPreview", () => ({ useMarkdownPreviewStyles: () => ({}) }));
vi.mock("react-native-nitro-markdown", () => ({ Markdown: "Markdown" }));
vi.mock("@t3tools/client-runtime/state/board-http", async () => {
  const Effect = await import("effect/Effect");
  return {
    fetchBoardCatalog: () =>
      Effect.succeed({
        projects: fixture.projects.map(({ id, title }) => ({ projectId: id, title })),
      }),
    fetchBoardSnapshot: (input: { filters: { projectId: string } }) =>
      Effect.tryPromise(() => {
        fixture.boardRead(input.filters.projectId);
        return fixture.boardSnapshot(input.filters.projectId);
      }),
    fetchBoardMessage: (input: { projectId?: string; messageId: string }) =>
      Effect.tryPromise(() => fixture.fetchBoardMessage(input)),
  };
});
vi.mock("@t3tools/client-runtime/relay", () => ({
  ManagedRelay: { ManagedRelayDpopSigner: "not-configured-signer" },
}));
vi.mock("@t3tools/client-runtime/authorization", () => ({
  RemoteEnvironmentAuthorization: "not-configured-authorization",
}));

vi.mock("@react-navigation/native-stack", () => ({
  createNativeStackNavigator: (config: object) => ({ config }),
  createNativeStackScreen: (screen: object) => screen,
}));
vi.mock("@react-navigation/bottom-tabs", () => ({
  createBottomTabNavigator: (config: object) => ({ config }),
  createBottomTabScreen: (screen: object) => screen,
}));
vi.mock("expo-constants", () => ({ default: { expoConfig: { extra: { turnlessBuild: true } } } }));
vi.mock("uniwind", () => ({ useResolveClassNames: () => undefined }));
vi.mock("../archive/ArchivedThreadsRouteScreen", () => ({
  ArchivedThreadsRouteScreen: () => null,
}));
vi.mock("../agent-awareness/notificationNavigation", () => ({
  useAgentNotificationNavigation: () => undefined,
}));
vi.mock("../keyboard/HardwareKeyboardCommandProvider", () => ({
  HardwareKeyboardCommandProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../threads/ThreadRouteScreen", () => ({ ThreadRouteScreen: () => null }));
vi.mock("../connection/ConnectionsNewRouteScreen", () => ({
  ConnectionsNewRouteScreen: () => null,
}));
vi.mock("./TodoRouteScreen", () => ({ TodoRouteScreen: () => null }));
vi.mock("./AddSecretRouteScreen", () => ({ AddSecretRouteScreen: () => null }));
vi.mock("./NeedsYouRouteScreen", () => ({ TurnlessHomeRouteScreen: () => null }));
vi.mock("./TurnlessInboxWatcher", () => ({ TurnlessInboxWatcher: () => null }));
vi.mock("./ExtensionScreenRouteScreen", () => ({ ExtensionScreenRouteScreen: () => null }));
vi.mock("./ActAsRouteScreen", () => ({ ActAsRouteScreen: () => null }));
vi.mock("./ChatTabScreen", () => ({ ChatTabScreen: () => null, openChatTab: () => null }));
vi.mock("./lastChat", () => ({ TurnlessChatTracker: () => null }));
vi.mock("./SkillsRouteScreen", () => ({ SkillsRouteScreen: () => null }));
vi.mock("./MobilePlansRouteScreen", () => ({ MobilePlansRouteScreen: () => null }));
vi.mock("../projects/AddProjectDestinationRoute", () => ({
  AddProjectDestinationRoute: () => null,
}));
vi.mock("../projects/AddProjectLocalRoute", () => ({ AddProjectLocalRoute: () => null }));
vi.mock("../projects/AddProjectRepositoryRoute", () => ({ AddProjectRepositoryRoute: () => null }));
vi.mock("../projects/AddProjectSourceRoute", () => ({ AddProjectSourceRoute: () => null }));
vi.mock("../threads/NewTaskDraftRouteScreen", () => ({ NewTaskDraftRouteScreen: () => null }));
vi.mock("../threads/NewTaskContextPickerScreens", () => ({
  NewTaskBranchPickerRouteScreen: () => null,
  NewTaskEnvironmentPickerRouteScreen: () => null,
}));
vi.mock("../threads/ThreadSettingsSheet", () => ({
  ExistingThreadSettingsRouteProvider: ({ children }: { children: ReactNode }) => children,
  ExistingThreadSettingsRouteScreen: () => null,
  NewTaskThreadSettingsRouteScreen: () => null,
}));
vi.mock("../threads/new-task-flow-provider", () => ({ NewTaskFlowProvider: () => null }));
vi.mock("../threads/NewTaskRouteScreen", () => ({ NewTaskRouteScreen: () => null }));
vi.mock("../settings/SettingsAppearanceRouteScreen", () => ({
  SettingsAppearanceRouteScreen: () => null,
}));
vi.mock("../settings/SettingsClientStorageRouteScreen", () => ({
  SettingsClientStorageRouteScreen: () => null,
}));
vi.mock("../settings/SettingsAuthRouteScreen", () => ({ SettingsAuthRouteScreen: () => null }));
vi.mock("../settings/SettingsEnvironmentsRouteScreen", () => ({
  SettingsEnvironmentsRouteScreen: () => null,
}));
vi.mock("../settings/SettingsLegalRouteScreen", () => ({ SettingsLegalRouteScreen: () => null }));
vi.mock("../settings/SettingsProjectGroupingRouteScreen", () => ({
  SettingsProjectGroupingRouteScreen: () => null,
}));
vi.mock("../usage/UsageLimitsPooled", () => ({ UsageLimitAccountScreen: () => null }));
vi.mock("../usage/UsageRouteScreen", () => ({ UsageRouteScreen: () => null }));
vi.mock("../settings/SettingsRouteScreen", () => ({ SettingsRouteScreen: () => null }));
vi.mock("../showcase/ShowcaseCaptureCoordinator", () => ({
  ShowcaseCaptureCoordinator: () => null,
}));
vi.mock("../settings/components/SettingsLegalDocumentRouteScreen", () => ({
  SettingsLegalDocumentCloseHeaderButton: () => null,
  SettingsLegalDocumentExternalHeaderButton: () => null,
}));
vi.mock("../shortcuts/useAppShortcuts", () => ({ useAppShortcuts: () => null }));
vi.mock("../sharing/IncomingShareProvider", () => ({
  useIncomingShare: () => ({ pendingShare: null }),
}));
vi.mock("../../native/sheet-surface", () => ({ FORM_SHEET_PRESENTATION_OPTIONS: {} }));
vi.mock("../../state/use-thread-outbox-drain", () => ({ useThreadOutboxDrain: () => null }));
vi.mock("../../state/composer-attachment-uploads", () => ({
  useComposerAttachmentUploadWorker: () => null,
}));

let renderer: ReactTestRenderer | undefined;
function host(name: string) {
  return renderer!.root.findByType(name as unknown as ComponentType);
}
const directorySuccess = () => ({ _tag: "Success", value: { companies: fixture.companies } });
function company(params?: CompanyHomeParams) {
  const screen = <CompanyRouteScreen route={{ params }} />;
  return (
    <CompanyWorkspaceProvider>
      {fixture.split ? (
        <AdaptiveWorkspaceLayout pathname="/company" preserveHome>
          {screen}
        </AdaptiveWorkspaceLayout>
      ) : (
        screen
      )}
    </CompanyWorkspaceProvider>
  );
}
const readFixtureMeetings = fixture.meetingList.getMockImplementation()!;
const readFixtureIssues = fixture.issueList.getMockImplementation()!;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  fixture.selected = 1;
  fixture.companyProjects = null;
  fixture.prepared = { _tag: "Some", value: {} };
  fixture.sendReply.mockReset();
  fixture.meetingMutate.mockReset();
  fixture.meetingList.mockReset().mockImplementation(readFixtureMeetings);
  fixture.issueList.mockReset().mockImplementation(readFixtureIssues);
  fixture.boardSnapshot.mockReset().mockResolvedValue({
    people: [],
    posts: [fixture.message],
    total: 1,
    nextOffset: null,
  });
  fixture.fetchBoardMessage
    .mockReset()
    .mockResolvedValue({ message: fixture.message, replies: [] });
  fixture.directoryLoading = false;
  fixture.directoryError = null;
  fixture.snapshotProjects = null;
  fixture.snapshotStatus = "ready";
  fixture.multipleComputers = false;
  fixture.noComputer = false;
  fixture.realDirectory = false;
  fixture.connected = true;
  fixture.readDirectory.mockReset().mockResolvedValue(directorySuccess());
  fixture.copyCompany = false;
  fixture.realHome = false;
  fixture.emptyChats = false;
  fixture.split = false;
});
afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("#240 R1-1 counts the selected company's characters and agents and reads its meetings", async () => {
  await act(async () => {
    renderer = create(company({ tab: "chats" }));
  });
  expect(host("CompanyHeader").props.counts).toEqual({ characters: 2, agents: 2, attention: 2 });
  expect(fixture.meetingList.mock.calls.map(([arg]) => arg.input.projectId)).toEqual(["b", "c"]);
  expect(host("div").props["data-home"].threads.map((thread: { id: string }) => thread.id)).toEqual(
    ["chat-b", "chat-c"],
  );
});

it("#240 R1-2 opens one same-numbered item and reads only the Board that listed it", async () => {
  await act(async () => {
    renderer = create(
      <OutcomesRouteScreen route={{ params: { environmentId: fixture.environmentId } }} />,
    );
  });
  const rows = renderer!.root.findAllByProps({ accessibilityRole: "button" });
  const second = rows.find((node) =>
    node
      .findAllByType("Text" as unknown as ComponentType)
      .some(({ props }) => Array.isArray(props.children) && props.children.includes("Item c")),
  )!;
  await act(async () => second.props.onPress());
  expect(rows.filter(({ props }) => props.accessibilityState.expanded)).toHaveLength(1);
  expect(fixture.issueRead.mock.calls.map(([arg]) => arg.input.projectId)).toEqual(["c"]);
  expect(renderer!.root.findAllByProps({ text: "Wanted for c" })).toHaveLength(1);
});

it("#240 R1-6 keeps the company header, running meetings and pinned chats in split view", async () => {
  fixture.split = true;
  await act(async () => {
    renderer = create(company({ tab: "chats" }));
  });
  expect(host("CompanyHeader").props.name).toBe("Company B");
  expect(
    renderer!.root.findAllByProps({ accessibilityLabel: "Meeting b, meeting running" }),
  ).toHaveLength(1);
  expect(
    renderer!.root.findAllByProps({ accessibilityLabel: "Chat b, pinned chat, Project b" }),
  ).toHaveLength(1);
  await act(() => host("CompanyHeader").props.onTab("agents"));
  expect(host("CompanyHeader").props.tab).toBe("agents");
});

it("#240 R1-8 keeps a cleared project filter cleared after switching tabs", async () => {
  await act(async () => {
    renderer = create(company({ tab: "chats", projectKey: "b" }));
  });
  expect(host("HomeHeader").props.selectedProjectKey).toBe("b");
  await act(() => host("HomeHeader").props.onProjectChange(null));
  await act(() => host("CompanyHeader").props.onTab("characters"));
  await act(() => host("CompanyHeader").props.onTab("chats"));
  expect(host("HomeHeader").props.selectedProjectKey).toBe(null);
});

it("#240 R1-8 follows the same Chats link twice", async () => {
  await act(async () => {
    renderer = create(company({ tab: "chats", projectKey: "b" }));
  });
  await act(() => host("CompanyHeader").props.onTab("characters"));
  await act(async () => renderer!.update(company({ tab: "chats", projectKey: "b" })));
  expect(host("CompanyHeader").props.tab).toBe("chats");
  expect(host("HomeHeader").props.selectedProjectKey).toBe("b");
});

it("#240 R1-1 opens Messages on the selected company's Board", async () => {
  await act(async () => {
    renderer = create(
      <BoardRouteScreen route={{ params: { environmentId: fixture.environmentId } }} />,
    );
  });
  expect(fixture.boardRead.mock.calls.map(([projectId]) => projectId)).toEqual(["b"]);
});

it("#240 review: unreadable company directory suppresses counts and offers retry", async () => {
  fixture.selected = -1;
  fixture.directoryError = "Your companies couldn't be read.";
  await act(async () => {
    renderer = create(company({ tab: "chats" }));
  });
  expect(host("CompanyHeader").props.counts).toBeNull();
  const retry = renderer!.root
    .findAllByProps({ accessibilityLabel: "Retry loading companies" })
    .at(-1);
  expect(retry).toBeDefined();
  await act(() => retry!.props.onPress());
  expect(fixture.retryDirectory).toHaveBeenCalledTimes(1);
});

it("#240 review: Messages waits during a company directory read", async () => {
  fixture.selected = -1;
  fixture.directoryLoading = true;
  await act(async () => {
    renderer = create(
      <BoardRouteScreen route={{ params: { environmentId: fixture.environmentId } }} />,
    );
  });
  expect(
    renderer!.root.findAllByProps({ accessibilityLabel: "Loading companies" }).length,
  ).toBeGreaterThan(0);
  expect(fixture.boardRead).not.toHaveBeenCalled();
});

const route = { params: { environmentId: fixture.environmentId } };
function hasAutomaticScrollInset(node: ReactTestInstance): boolean {
  for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
    if (ancestor.type === ("ScrollView" as unknown as ComponentType)) {
      return ancestor.props.contentInsetAdjustmentBehavior === "automatic";
    }
  }
  return false;
}

const rendered = (root = renderer!.root) =>
  root
    .findAll((node) => typeof node.type === "string")
    .flatMap((node) => [
      ...node.children.filter((child) => typeof child === "string"),
      node.props.accessibilityLabel,
      node.type === ("EmptyState" as unknown as ComponentType) ? node.props.title : null,
      node.type === ("EmptyState" as unknown as ComponentType) ? node.props.detail : null,
    ])
    .filter((part): part is string => typeof part === "string")
    .join(" ");

it.each([
  ["characters", "Character b", "Character a"],
  ["agents", "Agent b", "Agent a"],
] as const)("#240 R1-1 scopes the real %s tab", async (tab, visible, hidden) => {
  await act(async () => {
    renderer = create(company({ tab }));
  });
  expect(rendered()).toContain(visible);
  expect(rendered()).not.toContain(hidden);
});

it.each(["characters", "agents", "chats"] as const)(
  "#240 review: %s distinguishes a failed directory from a ready company",
  async (tab) => {
    fixture.selected = -1;
    fixture.directoryError = "Your companies couldn't be read.";
    await act(async () => {
      renderer = create(company({ tab }));
    });
    expect(rendered()).toContain(fixture.directoryError);
    expect(rendered()).not.toMatch(/No characters yet|No agents running|No threads/);
    expect(host("CompanyHeader").props.counts).toBeNull();
  },
);

it("#240 review: Characters shows progress while the directory is loading", async () => {
  fixture.selected = -1;
  fixture.directoryLoading = true;
  await act(async () => {
    renderer = create(company({ tab: "characters" }));
  });
  expect(rendered()).toContain("Loading companies");
  expect(rendered()).not.toContain("No characters yet");
});

it.each([
  ["Meetings", MeetingsRouteScreen, "No meetings yet"],
  ["Work", OutcomesRouteScreen, "No open work"],
  ["Messages", BoardRouteScreen, "No Board is attached"],
] as const)("#240 review: %s reports a failed directory with retry", async (_, Screen, empty) => {
  fixture.selected = -1;
  fixture.directoryError = "Your companies couldn't be read.";
  await act(async () => {
    renderer = create(<Screen route={route} />);
  });
  expect(rendered()).toContain(fixture.directoryError);
  expect(rendered()).not.toContain(empty);
  const retry = renderer!.root
    .findAllByProps({ accessibilityLabel: "Retry loading companies" })
    .at(-1);
  await act(() => retry!.props.onPress());
  expect(fixture.retryDirectory).toHaveBeenCalledTimes(1);
});

it.each([
  ["Meetings", MeetingsRouteScreen, "No meetings yet", "Loading meetings"],
  ["Work", OutcomesRouteScreen, "No open work", "Loading work"],
] as const)(
  "#240 review: %s does not treat an unready snapshot as empty work",
  async (_, Screen, empty, progress) => {
    fixture.snapshotStatus = "loading";
    await act(async () => {
      renderer = create(<Screen route={route} />);
    });
    expect(rendered()).toContain(progress);
    expect(rendered()).not.toContain(empty);
    fixture.snapshotStatus = "unavailable";
    await act(async () => renderer!.update(<Screen route={route} />));
    expect(rendered()).toContain("Snapshot unavailable");
    expect(rendered()).not.toContain(empty);
  },
);

it("#240 R1-1 Meetings only reads the selected company's projects", async () => {
  await act(async () => {
    renderer = create(<MeetingsRouteScreen route={route} />);
  });
  expect(rendered()).toContain("Meeting b");
  expect(rendered()).not.toContain("Meeting a");
  expect(fixture.meetingList.mock.calls.map(([arg]) => arg.input.projectId)).toEqual(["b", "c"]);
});

it("#240 R1-1 Company page counts only the selected company's unread meetings", async () => {
  await act(async () => {
    renderer = create(<CompanyPageRouteScreen route={route} />);
  });
  expect(fixture.meetingList.mock.calls.map(([arg]) => arg.input.projectId)).toEqual(["b", "c"]);
});

it("#240 R1-1 Work and Finished only show the selected company's work", async () => {
  await act(async () => {
    renderer = create(<OutcomesRouteScreen route={route} />);
  });
  expect(rendered()).toContain("Item b");
  expect(rendered()).not.toContain("Item a");
  const finished = renderer!.root.findAllByProps({ accessibilityRole: "tab" }).at(-1);
  await act(() => finished!.props.onPress());
  expect(rendered()).toContain("Outcome b");
  expect(rendered()).not.toContain("Outcome a");
});

it("#240 R1-1 Chats scopes pending tasks and hides the fixed environment filter", async () => {
  await act(async () => {
    renderer = create(company({ tab: "chats" }));
  });
  expect(host("div").props["data-home"].pendingTasks.map(({ id }: { id: string }) => id)).toEqual([
    "pending-b",
    "pending-c",
  ]);
  expect(host("HomeHeader").props.hideEnvironmentFilter).toBe(true);
});

it("#240 review: Issues never falls back to every Board during a directory read", async () => {
  fixture.selected = -1;
  fixture.directoryLoading = true;
  const issues = () => (
    <CompanyWorkspaceProvider>
      <IssuesRouteScreen />
    </CompanyWorkspaceProvider>
  );
  await act(async () => {
    renderer = create(issues());
  });
  expect(fixture.issueList).not.toHaveBeenCalled();
  fixture.directoryLoading = false;
  fixture.selected = 1;
  await act(async () => renderer!.update(issues()));
  expect(fixture.issueList.mock.calls.map(([arg]) => arg.input.projectId)).toEqual(["b", "c"]);
});

it("#240 review: a company with no projects never falls back to other Boards", async () => {
  fixture.selected = 2;
  await act(async () => {
    renderer = create(
      <CompanyWorkspaceProvider>
        <IssuesRouteScreen />
      </CompanyWorkspaceProvider>,
    );
  });
  expect(fixture.issueList).not.toHaveBeenCalled();
  expect(rendered()).toContain("No open issues");
});

it("#240 review: Rules waits for a company and passes its ID", async () => {
  fixture.selected = -1;
  fixture.directoryLoading = true;
  await act(async () => {
    renderer = create(<RulesRouteScreen route={route} />);
  });
  expect(fixture.memoryDecisions).not.toHaveBeenCalled();
  fixture.selected = 1;
  fixture.directoryLoading = false;
  await act(async () => renderer!.update(<RulesRouteScreen route={route} />));
  expect(fixture.memoryDecisions).toHaveBeenCalledWith({
    environmentId: fixture.environmentId,
    input: { companyId: "company-b", includeSuperseded: true },
  });
});

it("#240 review: Search waits for a company and passes its ID", async () => {
  vi.useFakeTimers();
  try {
    fixture.selected = -1;
    fixture.directoryLoading = true;
    await act(async () => {
      renderer = create(<SearchRouteScreen route={route} />);
    });
    expect(rendered()).toContain("Loading companies");
    expect(fixture.memorySearch).not.toHaveBeenCalled();
    fixture.selected = 1;
    fixture.directoryLoading = false;
    await act(async () => renderer!.update(<SearchRouteScreen route={route} />));
    await act(() => host("TextInput").props.onChangeText("fixture"));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(fixture.memorySearch).toHaveBeenCalledWith({
      environmentId: fixture.environmentId,
      input: { companyId: "company-b", query: "fixture" },
    });
  } finally {
    vi.useRealTimers();
  }
});

it("#240 review: Messages keeps a reply open when the Board scope is unchanged", async () => {
  await act(async () => {
    renderer = create(<BoardRouteScreen route={route} />);
  });
  const row = host("FlatList").props.renderItem({ item: fixture.message });
  await act(async () => row.props.onPress());
  const reply = () => renderer!.root.findByProps({ accessibilityLabel: "Your reply" });
  await act(() => reply().props.onChangeText("A draft reply"));
  fixture.copyCompany = true;
  await act(async () => renderer!.update(<BoardRouteScreen route={route} />));
  expect(fixture.boardRead).toHaveBeenCalledExactlyOnceWith("b");
  expect(reply().props.value).toBe("A draft reply");
});

it("#240 review: a second paired computer remains reachable in the company menu", async () => {
  fixture.multipleComputers = true;
  await act(async () => {
    renderer = create(company({ tab: "chats" }));
  });
  expect(host("CompanyHeader").props.menu).toContainEqual({
    id: "computer:environment-b",
    title: "Second computer",
    checked: false,
  });
  await act(() => host("CompanyHeader").props.onMenuItem("computer:environment-b"));
  expect(host("HomeHeader").props.selectedEnvironmentId).toBe("environment-b");
});

it("#240 review: opening a sidebar thread keeps its company and project filter", async () => {
  fixture.split = true;
  const { layout: Layout } = RootStack.config as {
    layout: ComponentType<{ children: ReactNode; state: NavigationState }>;
  };
  const routeTree = (showCompany: boolean) => {
    const name = showCompany ? "Home" : "Thread";
    const state: NavigationState = {
      index: 0,
      stale: false,
      type: "stack",
      key: "root",
      routeNames: ["Home", "Thread"],
      routes: [{ key: name, name }],
    };
    return (
      <Layout state={state}>
        {showCompany ? <CompanyRouteScreen route={{ params: { tab: "chats" } }} /> : null}
      </Layout>
    );
  };
  const sidebarThreads = () =>
    host("LegendList").props.data.flatMap((entry: { item?: { thread?: { id: string } } }) =>
      entry.item?.thread ? [entry.item.thread.id] : [],
    );
  await act(async () => {
    renderer = create(routeTree(true));
  });
  expect(sidebarThreads().sort()).toEqual(["chat-b", "chat-c"]);
  expect(fixture.sidebarHeader).toHaveBeenLastCalledWith(
    expect.objectContaining({
      filterIcon: "line.3.horizontal.decrease.circle",
    }),
  );
  const filterMenu = fixture.sidebarHeader.mock.lastCall![0].filterMenu;
  expect(filterMenu.items.some((item: { title: string }) => item.title === "Environment")).toBe(
    false,
  );
  const projectMenu = filterMenu.items.find((item: { title: string }) => item.title === "Project");
  await act(() =>
    projectMenu.items.find((item: { title: string }) => item.title === "Project b").onPress(),
  );
  expect(sidebarThreads()).toEqual(["chat-b"]);
  const { data, renderItem } = host("LegendList").props;
  const row = renderItem({
    item: data.find((entry: { type: string }) => entry.type === "v2-thread"),
  });
  await act(() => row.props.onSelectThread(row.props.thread));
  expect(fixture.navigate).toHaveBeenCalledWith("Thread", {
    environmentId: fixture.environmentId,
    threadId: "chat-b",
  });
  expect(fixture.dispatch).not.toHaveBeenCalled();
  await act(async () => renderer!.update(routeTree(false)));
  expect(sidebarThreads()).toEqual(["chat-b"]);
});

function sidebarList() {
  return host("LegendList");
}

function sidebarThreads() {
  return renderer!.root
    .findAllByType("LegendList" as unknown as ComponentType)
    .flatMap((list) => list.props.data)
    .flatMap((entry: { item?: { thread?: { id: string } } }) =>
      entry.item?.thread ? [entry.item.thread.id] : [],
    )
    .sort();
}

function enableDirectoryFixture() {
  fixture.realDirectory = true;
}

async function failDirectory(trigger: "foreground" | "disconnect", update: () => ReactElement) {
  fixture.readDirectory.mockResolvedValue({ _tag: "Failure" });
  if (trigger === "disconnect") {
    fixture.connected = false;
    await act(async () => renderer!.update(update()));
  } else {
    await returnToApp();
  }
}

async function returnToApp() {
  await act(async () => {
    for (const listener of Array.from(fixture.appStateListeners)) listener("active");
  });
}

async function recoverDirectory(assertDuringRead: () => void) {
  let complete!: (value: ReturnType<typeof directorySuccess>) => void;
  fixture.readDirectory.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  await returnToApp();
  assertDuringRead();
  await act(async () => complete(directorySuccess()));
}

it.each(["foreground", "disconnect"] as const)(
  "#240 P1 a reply draft survives a failed directory read on %s",
  async (trigger) => {
    enableDirectoryFixture();
    const screen = () => <BoardRouteScreen route={route} />;
    await act(async () => {
      renderer = create(screen());
    });
    await act(async () =>
      host("FlatList").props.renderItem({ item: fixture.message }).props.onPress(),
    );
    const reply = () => renderer!.root.findAllByProps({ accessibilityLabel: "Your reply" }).at(-1);
    await act(() => reply()!.props.onChangeText("A draft reply"));
    await failDirectory(trigger, screen);
    const assertDraft = () => expect(reply()?.props.value).toBe("A draft reply");
    assertDraft();
    await recoverDirectory(assertDraft);
    assertDraft();
    expect(fixture.boardRead).toHaveBeenCalledExactlyOnceWith("b");
  },
);

it("#240 P2 keeps the Chats list mounted while the real directory read fails and recovers", async () => {
  enableDirectoryFixture();
  const screen = () => company({ tab: "chats" });
  await act(async () => {
    renderer = create(screen());
  });
  const assertChats = () => expect(rendered()).toContain("Chat b, pinned chat");
  assertChats();
  await failDirectory("foreground", screen);
  assertChats();
  await recoverDirectory(assertChats);
  assertChats();
});

it("#240 P3 keeps scoped sidebar chats and actions and reports a failed refresh", async () => {
  enableDirectoryFixture();
  fixture.split = true;
  const screen = () => company({ tab: "chats" });
  await act(async () => {
    renderer = create(screen());
  });
  const scopedThreads = sidebarThreads();
  expect(scopedThreads).toContain("chat-b");
  const assertSidebar = () => {
    expect(sidebarThreads()).toEqual(scopedThreads);
    expect(fixture.sidebarHeader).toHaveBeenLastCalledWith(
      expect.objectContaining({ onOpenSettings: expect.any(Function) }),
    );
  };
  assertSidebar();
  await failDirectory("foreground", screen);
  assertSidebar();
  expect(rendered(sidebarList())).toContain("Your companies couldn't be read.");
  await recoverDirectory(assertSidebar);
  assertSidebar();
  expect(rendered(sidebarList())).not.toContain("Your companies couldn't be read.");
});

it("#240 P4 keeps the normal wide sidebar when no Turnless config is available", async () => {
  enableDirectoryFixture();
  fixture.split = true;
  fixture.noComputer = true;
  await act(async () => {
    renderer = create(company({ tab: "chats" }));
  });
  expect(sidebarThreads()).toEqual(["chat-a", "chat-b", "chat-c"]);
  expect(fixture.sidebarHeader).toHaveBeenLastCalledWith(
    expect.objectContaining({ onOpenSettings: expect.any(Function) }),
  );
});

it("#240 P4 keeps sidebar Settings and Connections reachable on an initial directory failure", async () => {
  enableDirectoryFixture();
  fixture.split = true;
  let fail!: (value: { _tag: string }) => void;
  fixture.readDirectory.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        fail = resolve;
      }),
  );
  await act(async () => {
    renderer = create(company({ tab: "chats" }));
  });
  expect(rendered(sidebarList())).toContain("Loading companies");
  expect(rendered(sidebarList())).not.toContain("No threads yet");
  expect(sidebarThreads()).toEqual([]);
  await act(async () => fail({ _tag: "Failure" }));
  expect(rendered(sidebarList())).toContain("Your companies couldn't be read.");
  expect(rendered(sidebarList())).not.toContain("No threads yet");
  expect(sidebarThreads()).toEqual([]);
  await act(() => fixture.sidebarHeader.mock.lastCall![0].onOpenSettings());
  const options = renderer!.root
    .findAllByType("ScreenOptions" as unknown as ComponentType)
    .find((node) => node.props.options.connectionOptions)?.props.options;
  await act(() => options.connectionOptions.onOpenEnvironments());
  expect(fixture.navigate).toHaveBeenCalledWith("SettingsSheet", {
    screen: "SettingsContent",
    params: { screen: "Settings" },
  });
  expect(fixture.navigate).toHaveBeenCalledWith("SettingsSheet", {
    screen: "SettingsContent",
    params: { screen: "SettingsEnvironments" },
  });
});

it("#240 P5 preserves typed search through a failed and pending refresh", async () => {
  enableDirectoryFixture();
  const screen = () => <SearchRouteScreen route={route} />;
  await act(async () => {
    renderer = create(screen());
  });
  await act(() => host("TextInput").props.onChangeText("invoice"));
  await failDirectory("foreground", screen);
  const assertSearch = () => expect(host("TextInput").props.value).toBe("invoice");
  assertSearch();
  await recoverDirectory(assertSearch);
  assertSearch();
});

it.each([
  ["P6", "Work", () => <OutcomesRouteScreen route={route} />, ["Item b"]],
  [
    "P7",
    "Issues",
    () => (
      <CompanyWorkspaceProvider>
        <IssuesRouteScreen />
      </CompanyWorkspaceProvider>
    ),
    ["Item b", "To-dos", "Outcomes"],
  ],
] as const)(
  "#240 %s keeps %s usable through a failed and pending refresh",
  async (_, _name, screen, texts) => {
    enableDirectoryFixture();
    await act(async () => {
      renderer = create(screen());
    });
    const assertContent = () => {
      for (const text of texts) expect(rendered()).toContain(text);
    };
    assertContent();
    await failDirectory("foreground", screen);
    assertContent();
    await recoverDirectory(assertContent);
    assertContent();
  },
);

it("#240 P8 falls back when the chosen computer is unpaired", async () => {
  fixture.multipleComputers = true;
  const screen = () => company({ tab: "chats" });
  await act(async () => {
    renderer = create(screen());
  });
  await act(() => host("CompanyHeader").props.onMenuItem("computer:environment-b"));
  expect(host("HomeHeader").props.selectedEnvironmentId).toBe("environment-b");
  fixture.multipleComputers = false;
  await act(async () => renderer!.update(screen()));
  expect(host("HomeHeader").props.selectedEnvironmentId).toBe("environment-a");
});

it("#240 P9 keeps the available computer reachable after a link's computer is unpaired", async () => {
  fixture.multipleComputers = true;
  const params = { tab: "chats", environmentId: "environment-b", projectKey: "b" };
  await act(async () => {
    renderer = create(company(params));
  });
  expect(host("HomeHeader").props.selectedEnvironmentId).toBe("environment-b");
  expect(host("HomeHeader").props.selectedProjectKey).toBe("b");
  fixture.multipleComputers = false;
  await act(async () => renderer!.update(company(params)));
  expect(host("HomeHeader").props.selectedEnvironmentId).toBe("environment-a");
  expect(host("HomeHeader").props.selectedProjectKey).toBeNull();
  expect(rendered()).toContain("Chat b, pinned chat");
});

it("#240 P12 labels the Meetings snapshot retry", async () => {
  fixture.snapshotStatus = "unavailable";
  await act(async () => {
    renderer = create(<MeetingsRouteScreen route={route} />);
  });
  const retry = renderer!.root
    .findAllByProps({ accessibilityLabel: "Retry loading meetings" })
    .at(-1);
  expect(retry).toBeDefined();
  await act(() => retry!.props.onPress());
  expect(fixture.retryDirectory).toHaveBeenCalledTimes(1);
});

it("#240 Chats shows only company projects in its filter menu", async () => {
  await act(async () => {
    renderer = create(company({ tab: "chats" }));
  });
  expect(host("HomeHeader").props.projects).toEqual([
    { key: "b", label: "Project b" },
    { key: "c", label: "Project c" },
  ]);
});

it("#240 the sidebar shows only company projects and pending tasks", async () => {
  fixture.split = true;
  await act(async () => {
    renderer = create(company({ tab: "chats" }));
  });
  const menu = fixture.sidebarHeader.mock.lastCall![0].filterMenu.items.find(
    (item: { title: string }) => item.title === "Project",
  );
  expect(menu.items.map((item: { title: string }) => item.title)).toEqual([
    "All projects",
    "Project b",
    "Project c",
  ]);
  const data = host("LegendList").props.data;
  expect(
    data
      .filter((entry: { type: string }) => entry.type === "v2-pending")
      .map((entry: { pendingTask: { id: string } }) => entry.pendingTask.id)
      .sort(),
  ).toEqual(["pending-b", "pending-c"]);
});

it("#240 the company header hides the old Meetings summary during a scope switch", async () => {
  const screen = () => company({ tab: "chats" });
  await act(async () => {
    renderer = create(screen());
  });
  expect(rendered()).toContain("Meeting b, meeting running");
  fixture.selected = 0;
  fixture.meetingList.mockImplementationOnce(() => new Promise(() => {}));
  await act(async () => renderer!.update(screen()));
  expect(rendered()).not.toContain("Meeting b, meeting running");
});

it("#240 Work reports unreadable Boards without claiming that work is empty", async () => {
  fixture.issueList
    .mockResolvedValueOnce({ _tag: "Failure" } as never)
    .mockResolvedValueOnce({ _tag: "Failure" } as never);
  await act(async () => {
    renderer = create(<OutcomesRouteScreen route={route} />);
  });
  expect(rendered()).toContain("Work may be out of date.");
  expect(rendered()).not.toContain("No open work");
});

it.each([
  ["opens a company with no projects", 2, false, "Company C", "No projects found"],
  ["switches to a company with no projects", 1, false, "Company C", "No projects found"],
  ["opens a company with projects and no chats", 1, true, "Company B", "No threads yet"],
] as const)(
  "#240 Q1 keeps the empty Chats header when it %s",
  async (_, selected, emptyChats, name, empty) => {
    fixture.realHome = true;
    fixture.selected = selected;
    fixture.emptyChats = emptyChats;
    const params = { tab: "chats" };
    await act(async () => {
      renderer = create(company(params));
    });
    if (selected === 1 && !emptyChats) {
      expect(host("CompanyHeader").props.name).toBe("Company B");
      await act(async () => {
        host("CompanyHeader").props.onMenuItem("company:company-c");
        renderer!.update(company(params));
      });
    }
    expect(rendered()).toContain(empty);
    const header = renderer!.root.findAllByType("CompanyHeader" as unknown as ComponentType).at(0);
    expect(header?.props.name).toBe(name);
    expect(hasAutomaticScrollInset(header!)).toBe(true);
    await act(() => header!.props.onTab("characters"));
    expect(host("CompanyHeader").props.tab).toBe("characters");
  },
);

it("#240 Q2 wide Chats scrolls its header and pins below the glass header", async () => {
  fixture.split = true;
  await act(async () => {
    renderer = create(company({ tab: "chats" }));
  });
  const header = host("CompanyHeader");
  const pin = renderer!.root.findByProps({ accessibilityLabel: "Chat b, pinned chat, Project b" });
  expect(hasAutomaticScrollInset(header)).toBe(true);
  expect(hasAutomaticScrollInset(pin)).toBe(true);
});

const issuesWithWorkspace = () => (
  <CompanyWorkspaceProvider>
    <IssuesRouteScreen />
  </CompanyWorkspaceProvider>
);

it.each(["initial failure", "failed refresh"] as const)(
  "#240 Q3 Issues insets its retry under the glass header on %s",
  async (when) => {
    enableDirectoryFixture();
    if (when === "initial failure") fixture.readDirectory.mockResolvedValue({ _tag: "Failure" });
    await act(async () => {
      renderer = create(issuesWithWorkspace());
    });
    if (when === "failed refresh") {
      expect(rendered()).toContain("Item b");
      await failDirectory("foreground", issuesWithWorkspace);
    }
    const retry = renderer!.root
      .findAllByProps({ accessibilityLabel: "Retry loading companies" })
      .at(-1);
    expect(retry).toBeDefined();
    expect(hasAutomaticScrollInset(retry!)).toBe(true);
    if (when === "failed refresh") {
      expect(rendered()).toContain("Item b");
    } else {
      expect(fixture.issueList).not.toHaveBeenCalled();
    }
  },
);

it("#240 Q5 keeps a reply open and refreshes the Board when the company gains a project", async () => {
  enableDirectoryFixture();
  await act(async () => {
    renderer = create(<BoardRouteScreen route={route} />);
  });
  const row = host("FlatList").props.renderItem({ item: fixture.message });
  await act(async () => row.props.onPress());
  const reply = () => renderer!.root.findAllByProps({ accessibilityLabel: "Your reply" }).at(-1);
  await act(() => reply()!.props.onChangeText("A draft reply"));

  fixture.readDirectory.mockResolvedValue({
    _tag: "Success",
    value: {
      companies: fixture.companies.map((entry) =>
        entry.id === "company-b" ? { ...entry, projectIds: [...entry.projectIds, "a"] } : entry,
      ),
    },
  });
  await returnToApp();
  expect(reply()?.props.value).toBe("A draft reply");
  expect(rendered()).toContain("Synthetic message");
  expect(fixture.boardRead.mock.calls).toEqual([["b"], ["b"]]);
  await act(() => renderer!.root.findByProps({ label: "All messages" }).props.onPress());
  expect(renderer!.root.findByProps({ title: "Project" }).props.actions).toContainEqual({
    id: "a",
    title: "Project a",
  });
});

it("#240 closes a message and switches Boards when its project leaves the company", async () => {
  enableDirectoryFixture();
  await act(async () => {
    renderer = create(<BoardRouteScreen route={route} />);
  });
  const row = host("FlatList").props.renderItem({ item: fixture.message });
  await act(async () => row.props.onPress());
  expect(rendered()).toContain("Your reply");

  fixture.readDirectory.mockResolvedValue({
    _tag: "Success",
    value: {
      companies: fixture.companies.map((entry) =>
        entry.id === "company-b" ? { ...entry, projectIds: ["c"] } : entry,
      ),
    },
  });
  await returnToApp();
  expect(rendered()).not.toContain("Your reply");
  expect(rendered()).not.toContain("Synthetic message");
  expect(fixture.boardRead.mock.calls).toEqual([["b"], ["c"]]);
});

it.each([
  ["Messages", () => <BoardRouteScreen route={route} />, "Search Board"],
  ["Meetings", () => <MeetingsRouteScreen route={route} />, "Meeting b"],
  ["Work", () => <OutcomesRouteScreen route={route} />, "Item b"],
  ["Rules", () => <RulesRouteScreen route={route} />, "No rules yet"],
  ["Search", () => <SearchRouteScreen route={route} />, "Search"],
  ["Issues", issuesWithWorkspace, "Item b"],
] as const)("#240 keeps the directory retry visible on loaded %s", async (_, screen, content) => {
  enableDirectoryFixture();
  await act(async () => {
    renderer = create(screen());
  });
  expect(rendered()).toContain(content);
  await failDirectory("foreground", screen);
  expect(rendered()).toContain(content);
  expect(rendered()).toContain("Your companies couldn't be read.");
  const retry = renderer!.root
    .findAllByProps({ accessibilityLabel: "Retry loading companies" })
    .at(-1);
  expect(retry).toBeDefined();
  fixture.readDirectory.mockResolvedValue(directorySuccess());
  await act(async () => retry!.props.onPress());
  expect(rendered()).not.toContain("Your companies couldn't be read.");
  expect(rendered()).toContain(content);
});

it("#240 choosing a project drops the previously requested unpaired computer", async () => {
  fixture.multipleComputers = true;
  const params = { tab: "chats", environmentId: "environment-b" };
  const screen = () => company(params);
  await act(async () => {
    renderer = create(screen());
  });
  expect(host("HomeHeader").props.selectedEnvironmentId).toBe("environment-b");
  fixture.multipleComputers = false;
  await act(async () => renderer!.update(screen()));
  await act(() => host("HomeHeader").props.onProjectChange("b"));
  expect(host("HomeHeader").props.selectedProjectKey).toBe("b");

  fixture.multipleComputers = true;
  await act(async () => renderer!.update(screen()));
  expect(host("HomeHeader").props.selectedEnvironmentId).toBe("environment-a");
  expect(host("HomeHeader").props.selectedProjectKey).toBe("b");
});

it("#240 opens Company page without a computer in the link", async () => {
  fixture.multipleComputers = true;
  await act(async () => {
    renderer = create(
      <CompanyWorkspaceProvider>
        <CompanyPageRouteScreen route={{ params: undefined }} />
      </CompanyWorkspaceProvider>,
    );
  });
  const search = renderer!.root
    .findAllByProps({ accessibilityLabel: "Search everything the company wrote" })
    .at(-1);
  expect(search).toBeDefined();
  await act(() => search!.props.onPress());
  expect(fixture.navigate).toHaveBeenCalledWith("Search", { environmentId: fixture.environmentId });
});

function deferredRead<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function buttonWithText(text: string) {
  return renderer!.root
    .findAllByType("Pressable" as unknown as ComponentType)
    .find((node) =>
      node
        .findAllByType("Text" as unknown as ComponentType)
        .some(({ props }) => props.children === text),
    )!;
}

const meetingsScreen = () => <MeetingsRouteScreen route={route} />;
const workScreen = () => <OutcomesRouteScreen route={route} />;
const boardScreen = () => <BoardRouteScreen route={route} />;
const meetingTitle = () => renderer!.root.findByProps({ placeholder: "What's this about?" });
const replyField = () => renderer!.root.findByProps({ accessibilityLabel: "Your reply" });

async function changeCompanyProjects(projects: string[], screen: () => ReactElement) {
  fixture.companyProjects = projects;
  await act(async () => renderer!.update(screen()));
}

async function openMeetingDraft() {
  await act(async () => {
    renderer = create(meetingsScreen());
  });
  const startMeeting = host("ScreenOptions").props.options.headerRight();
  await act(() => startMeeting.props.onPress());
  await act(() => meetingTitle().props.onChangeText("A synthetic agenda"));
  await act(() => buttonWithText("Project c").props.onPress());
  await act(() => buttonWithText("Invite c").props.onPress());
}

it("#240 A M1 keeps the open meeting sheet and its choices when a project joins", async () => {
  await openMeetingDraft();
  const pending = deferredRead<Awaited<ReturnType<typeof fixture.meetingList>>>();
  fixture.meetingList.mockReturnValueOnce(pending.promise);
  await changeCompanyProjects(["a", "b", "c"], meetingsScreen);
  expect(host("Modal").props.visible).toBe(true);
  expect(meetingTitle().props.value).toBe("A synthetic agenda");
  expect(buttonWithText("Invite c")).toBeDefined();
  expect(rendered()).toContain("✓");
  const list = fixture.meetingList.getMockImplementation()!;
  await act(async () => pending.resolve(await list({ input: { projectId: "a" } })));
  expect(host("Modal").props.visible).toBe(true);
  expect(rendered()).toContain("Meeting a");
  expect(rendered()).toContain("✓");
});

it("#240 A removes a departed meeting project and ignores its late list and start responses", async () => {
  const list = fixture.meetingList.getMockImplementation()!;
  await openMeetingDraft();
  const start = deferredRead<unknown>();
  fixture.meetingMutate.mockReturnValueOnce(start.promise);
  await act(() => buttonWithText("Start").props.onPress());
  expect(fixture.meetingMutate.mock.lastCall?.[0].input).toMatchObject({
    projectId: "c",
    members: ["member-c"],
  });

  const late = deferredRead<Awaited<ReturnType<typeof fixture.meetingList>>>();
  fixture.meetingList
    .mockResolvedValueOnce(await list({ input: { projectId: "a" } }))
    .mockResolvedValueOnce(await list({ input: { projectId: "b" } }))
    .mockReturnValueOnce(late.promise);
  await changeCompanyProjects(["a", "b", "c"], meetingsScreen);
  await changeCompanyProjects(["b"], meetingsScreen);
  await act(async () => {
    late.resolve(await list({ input: { projectId: "c" } }));
    start.resolve({ _tag: "Success", value: { status: "accepted", meetingId: "new-meeting" } });
  });
  expect(host("Modal").props.visible).toBe(true);
  expect(meetingTitle().props.value).toBe("A synthetic agenda");
  expect(rendered()).not.toContain("Invite c");
  expect(rendered()).not.toContain("Meeting c");
  expect(buttonWithText("Start").props.disabled).toBe(true);
  expect(fixture.navigate).not.toHaveBeenCalled();

  fixture.companyProjects = null;
  fixture.selected = 0;
  await act(async () => renderer!.update(meetingsScreen()));
  expect(host("Modal").props.visible).toBe(false);
  expect(meetingTitle().props.value).toBe("");
  expect(rendered()).not.toContain("Meeting b");
});

it("#240 A W1 keeps Finished on project changes and resets it for another company", async () => {
  await act(async () => {
    renderer = create(workScreen());
  });
  await act(() => buttonWithText("Finished").props.onPress());
  expect(rendered()).toContain("Outcome c");
  await changeCompanyProjects(["a", "b"], workScreen);
  expect(buttonWithText("Finished").props.accessibilityState.selected).toBe(true);
  expect(rendered()).toContain("Outcome a");
  expect(rendered()).not.toContain("Outcome c");

  fixture.companyProjects = null;
  fixture.selected = 2;
  await act(async () => renderer!.update(workScreen()));
  expect(buttonWithText("Work").props.accessibilityState.selected).toBe(true);
  expect(rendered()).not.toContain("Outcome a");
});

it("#240 A hides a departed Board's open work and ignores its late list", async () => {
  await act(async () => {
    renderer = create(workScreen());
  });
  const row = renderer!.root
    .findAllByProps({ accessibilityRole: "button" })
    .find((node) => rendered(node).includes("Item c"))!;
  await act(async () => row.props.onPress());
  expect(renderer!.root.findAllByProps({ text: "Wanted for c" })).toHaveLength(1);

  const late = deferredRead<Awaited<ReturnType<typeof fixture.issueList>>>();
  const list = fixture.issueList.getMockImplementation()!;
  fixture.issueList.mockReturnValueOnce(late.promise);
  await changeCompanyProjects(["a", "b", "c"], workScreen);
  await changeCompanyProjects(["b"], workScreen);
  await act(async () => late.resolve(await list({ input: { projectId: "a" } })));
  expect(rendered()).toContain("Item b");
  expect(rendered()).not.toMatch(/Item [ac]/);
  expect(renderer!.root.findAllByProps({ text: "Wanted for c" })).toHaveLength(0);
});

it("#240 A keeps Issues search mounted and ignores the old project reads", async () => {
  await act(async () => {
    renderer = create(issuesWithWorkspace());
  });
  const search = () => renderer!.root.findByProps({ accessibilityLabel: "Search issues" });
  await act(async () => search().props.onChangeText("Item"));
  expect(rendered()).toContain("Item c");

  const list = fixture.issueList.getMockImplementation()!;
  const late = deferredRead<Awaited<ReturnType<typeof fixture.issueList>>>();
  fixture.issueList.mockReturnValueOnce(late.promise);
  const previousInput = search();
  await changeCompanyProjects(["a", "b", "c"], issuesWithWorkspace);
  expect(search()).toBe(previousInput);
  expect(search().props.value).toBe("Item");
  expect(rendered()).not.toContain("Item c");

  await changeCompanyProjects(["b"], issuesWithWorkspace);
  await act(async () => late.resolve(await list({ input: { projectId: "a" } })));
  expect(rendered()).toContain("Item b");
  expect(rendered()).not.toMatch(/Item [ac]/);
});

async function openBoardMessage() {
  const list = host("FlatList");
  await act(async () => list.props.renderItem({ item: list.props.data[0] }).props.onPress());
}

async function mountBoard() {
  await act(async () => {
    renderer = create(boardScreen());
  });
  await openBoardMessage();
}

it.each(["disconnect", "pending", "failed"] as const)(
  "#240 B keeps Board people through a %s",
  async (event) => {
    fixture.boardSnapshot.mockResolvedValueOnce({
      people: [{ id: "writer", title: "Writer One" }],
      posts: [fixture.message],
      total: 1,
      nextOffset: null,
    });
    await mountBoard();
    expect(rendered()).toContain("Writer One");

    if (event === "disconnect") {
      fixture.prepared = { _tag: "None", value: {} };
      await act(async () => renderer!.update(boardScreen()));
      expect(rendered()).toContain("Your computer is disconnected");
    } else {
      if (event === "pending") {
        fixture.boardSnapshot.mockReturnValueOnce(deferredRead<never>().promise);
      } else {
        fixture.boardSnapshot.mockRejectedValueOnce(new Error("Synthetic read failure"));
      }
      await changeCompanyProjects(["a", "b", "c"], boardScreen);
      expect(rendered()).toContain(event === "pending" ? "Loading Board" : "Could not load Board.");
    }
    expect(rendered()).toContain("Writer One");
    expect(rendered()).not.toContain("writer ·");

    await changeCompanyProjects(["c"], boardScreen);
    expect(rendered()).not.toContain("Writer One");
  },
);

it("#240 B keeps the person's name when changing the People filter", async () => {
  fixture.boardSnapshot.mockResolvedValueOnce({
    people: [{ id: "writer", title: "Writer One" }],
    posts: [fixture.message],
    total: 1,
    nextOffset: null,
  });
  await act(async () => {
    renderer = create(boardScreen());
  });
  const menu = () => renderer!.root.findByProps({ title: "People" });
  expect(menu().props.actions).toContainEqual({ id: "writer", title: "Writer One" });
  fixture.boardSnapshot.mockReturnValueOnce(deferredRead<never>().promise);
  await act(async () => menu().props.onPressAction({ nativeEvent: { event: "writer" } }));
  expect(menu().props.actions).toContainEqual({ id: "writer", title: "Writer One" });
  expect(renderer!.root.findByProps({ label: "Writer One" })).toBeDefined();
  expect(host("FlatList").props.data).toEqual([]);
  expect(host("FlatList").props.ListEmptyComponent).toBeNull();
});

it("#240 B does not display the previous company's names when switching companies", async () => {
  fixture.boardSnapshot.mockResolvedValueOnce({
    people: [{ id: "writer", title: "Writer One" }],
    posts: [fixture.message],
    total: 1,
    nextOffset: null,
  });
  await mountBoard();
  expect(rendered()).toContain("Writer One");
  fixture.selected = 0;
  await changeCompanyProjects(["b", "c"], boardScreen);
  expect(rendered()).not.toContain("Writer One");
  expect(rendered()).not.toContain("Your reply");
});

it("#240 C b2 drops a reply draft when its project leaves the company", async () => {
  await mountBoard();
  await act(() => replyField().props.onChangeText("Draft for project b"));
  await changeCompanyProjects(["c"], boardScreen);
  await openBoardMessage();
  expect(replyField().props.value).toBe("");
});

async function pickBoardProject(projectId: string) {
  await act(() => renderer!.root.findByProps({ label: "All messages" }).props.onPress());
  await act(async () =>
    renderer!.root.findByProps({ title: "Project" }).props.onPressAction({
      nativeEvent: { event: projectId },
    }),
  );
}

it("#240 C b3 drops the reply draft when choosing another Board", async () => {
  await mountBoard();
  await act(() => replyField().props.onChangeText("Draft for project b"));
  await pickBoardProject("c");
  await openBoardMessage();
  expect(replyField().props.value).toBe("");
});

it("#240 C b4 a late reply completion does not reopen the old Board message", async () => {
  await mountBoard();
  const sent = deferredRead<{ ok: boolean; message: string }>();
  fixture.sendReply.mockReturnValueOnce(sent.promise);
  await act(() => replyField().props.onChangeText("Reply for project b"));
  await act(() => renderer!.root.findByProps({ label: "Send reply" }).props.onPress());
  expect(fixture.sendReply).toHaveBeenCalledWith("b", fixture.message.id, "Reply for project b");
  await pickBoardProject("c");
  await act(async () => sent.resolve({ ok: true, message: "Sent" }));
  expect(rendered()).not.toContain("Synthetic message");
  expect(rendered()).not.toContain("Your reply");
});

it("#240 C i2 Issues never reports an empty list while the directory is blocked", async () => {
  enableDirectoryFixture();
  const pending = deferredRead<{ _tag: string }>();
  fixture.readDirectory.mockReturnValueOnce(pending.promise);
  await act(async () => {
    renderer = create(issuesWithWorkspace());
  });
  expect(rendered()).not.toContain("No open issues");
  expect(rendered()).toContain("Loading companies");
  await act(async () => pending.resolve({ _tag: "Failure" }));
  expect(rendered()).not.toContain("No open issues");
  expect(rendered()).toContain("Retry loading companies");
  expect(fixture.issueList).not.toHaveBeenCalled();
});

async function deferPollReads<T extends { _tag: string }>(
  read: {
    (value: { input: { projectId: string } }): Promise<T>;
    mockClear(): unknown;
    mockReturnValueOnce(value: Promise<T>): unknown;
  },
  firstFails: boolean,
) {
  const response = await read({ input: { projectId: "b" } });
  read.mockClear();
  const success = deferredRead<T>();
  const failure = deferredRead<T>();
  if (!firstFails) read.mockReturnValueOnce(success.promise);
  read.mockReturnValueOnce(failure.promise);
  read.mockReturnValueOnce(deferredRead<never>().promise);
  return {
    read,
    succeed: () => success.resolve(response),
    fail: () => failure.resolve({ ...response, _tag: "Failure" }),
  };
}

const polledScreens = [
  [
    "Meetings",
    meetingsScreen,
    (firstFails: boolean) => deferPollReads(fixture.meetingList, firstFails),
    "Meeting b",
  ],
  [
    "Work",
    workScreen,
    (firstFails: boolean) => deferPollReads(fixture.issueList, firstFails),
    "Item b",
  ],
] as const;

it.each(polledScreens)(
  "#240 recheck %s accepts slow reads and reports slow failures",
  async (screenName, screen, defer, row) => {
    vi.useFakeTimers();
    fixture.companyProjects = ["b"];
    const { read, succeed, fail } = await defer(false);

    await act(async () => {
      renderer = create(screen());
    });
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    await act(async () => succeed());
    expect(rendered().includes(row)).toBe(true);

    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(read).toHaveBeenCalledTimes(3);
    await act(async () => fail());
    expect(rendered().includes(screenName + " may be out of date.")).toBe(true);
  },
);

it.each(polledScreens)(
  "#240 recheck %s reports a slow first read failure",
  async (screenName, screen, defer) => {
    vi.useFakeTimers();
    fixture.companyProjects = ["b"];
    const { fail } = await defer(true);
    await act(async () => {
      renderer = create(screen());
    });
    await act(async () => vi.advanceTimersByTimeAsync(12_000));
    await act(async () => fail());
    expect(rendered().includes(screenName + " may be out of date.")).toBe(true);
  },
);

it.each(polledScreens)(
  "#240 recheck %s ignores a late answer after a newer poll has landed",
  async (screenName, screen, defer, row) => {
    vi.useFakeTimers();
    fixture.companyProjects = ["b"];
    const { succeed, fail } = await defer(false);
    await act(async () => {
      renderer = create(screen());
    });
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    await act(async () => fail());
    expect(rendered().includes(screenName + " may be out of date.")).toBe(true);

    await act(async () => succeed());
    expect(rendered().includes(screenName + " may be out of date.")).toBe(true);
    expect(rendered().includes(row)).toBe(false);
  },
);

it("#240 recheck W2 keeps an open Work item expanded when a project joins", async () => {
  await act(async () => {
    renderer = create(workScreen());
  });
  const row = renderer!.root
    .findAllByProps({ accessibilityRole: "button" })
    .find((node) => rendered(node).includes("Item c"))!;
  await act(async () => row.props.onPress());
  expect(renderer!.root.findAllByProps({ text: "Wanted for c" })).toHaveLength(1);

  await changeCompanyProjects(["a", "b", "c"], workScreen);
  expect(rendered().includes("Item a")).toBe(true);
  expect(renderer!.root.findAllByProps({ text: "Wanted for c" })).toHaveLength(1);
});

it("#240 M4 keeps a new project's meetings when the previous scope's poll finishes", async () => {
  vi.useFakeTimers();
  fixture.companyProjects = ["b"];
  await act(async () => {
    renderer = create(meetingsScreen());
  });
  expect(rendered()).toContain("Meeting b");
  expect(rendered()).not.toContain("Meeting c");

  const late = deferredRead<Awaited<ReturnType<typeof fixture.meetingList>>>();
  fixture.meetingList.mockReturnValueOnce(late.promise);
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  expect(fixture.meetingList.mock.calls.map(([arg]) => arg.input.projectId)).toEqual(["b", "b"]);

  await changeCompanyProjects(["b", "c"], meetingsScreen);
  expect(rendered()).toContain("Meeting c");
  const oldResponse = await readFixtureMeetings({ input: { projectId: "b" } });
  await act(async () => late.resolve(oldResponse));
  expect(rendered().includes("Meeting c")).toBe(true);
});

it("#240 recheck M2 clears the draft choice when its Board disappears from a ready snapshot", async () => {
  await openMeetingDraft();
  fixture.snapshotProjects = ["b"];
  await act(async () => renderer!.update(meetingsScreen()));

  expect(rendered().includes("Invite b")).toBe(true);
  expect(rendered().includes("Invite c")).toBe(false);
  expect(meetingTitle().props.value).toBe("A synthetic agenda");
  expect(buttonWithText("Start").props.disabled).toBe(true);

  fixture.meetingMutate.mockResolvedValue({
    _tag: "Success",
    value: { status: "accepted", meetingId: "new-meeting" },
  });
  await act(() => buttonWithText("Invite b").props.onPress());
  await act(async () => buttonWithText("Start").props.onPress());
  expect(fixture.meetingMutate.mock.lastCall?.[0].input).toMatchObject({
    projectId: "b",
    members: ["member-b"],
  });
});

it("#240 recheck M3 keeps the draft choice while the Board snapshot is unavailable", async () => {
  await openMeetingDraft();
  fixture.snapshotStatus = "unavailable";
  await act(async () => renderer!.update(meetingsScreen()));
  expect(buttonWithText("Start").props.disabled).toBe(true);

  fixture.snapshotStatus = "ready";
  await act(async () => renderer!.update(meetingsScreen()));
  expect(rendered().includes("✓")).toBe(true);
  expect(buttonWithText("Start").props.disabled).toBe(false);
});

it("#240 recheck m7 pins the Board when the first member is picked", async () => {
  await act(async () => {
    renderer = create(meetingsScreen());
  });
  await act(() => host("ScreenOptions").props.options.headerRight().props.onPress());
  await act(() => meetingTitle().props.onChangeText("A synthetic agenda"));
  await act(() => buttonWithText("Invite b").props.onPress());
  const pending = deferredRead<Awaited<ReturnType<typeof fixture.meetingList>>>();
  const list = fixture.meetingList.getMockImplementation()!;
  fixture.meetingList.mockReturnValueOnce(pending.promise);
  await changeCompanyProjects(["a", "b", "c"], meetingsScreen);
  await act(async () => pending.resolve(await list({ input: { projectId: "a" } })));

  fixture.meetingMutate.mockResolvedValue({
    _tag: "Success",
    value: { status: "accepted", meetingId: "new-meeting" },
  });
  await act(async () => buttonWithText("Start").props.onPress());
  expect(fixture.meetingMutate.mock.lastCall?.[0].input).toMatchObject({
    projectId: "b",
    members: ["member-b"],
  });
});

it("#240 recheck m6 does not claim a changed Board list is empty while it loads", async () => {
  fixture.companyProjects = [];
  await act(async () => {
    renderer = create(meetingsScreen());
  });
  expect(rendered().includes("No meetings yet")).toBe(true);
  fixture.meetingList.mockReturnValueOnce(deferredRead<never>().promise);
  await changeCompanyProjects(["b"], meetingsScreen);
  expect(rendered().includes("No meetings yet")).toBe(false);
  expect(rendered().includes("Loading meetings")).toBe(true);
});

it("#240 recheck w1 hides departed work while the replacement Board read is pending", async () => {
  await act(async () => {
    renderer = create(workScreen());
  });
  expect(rendered().includes("Item b")).toBe(true);
  fixture.issueList.mockReturnValueOnce(deferredRead<never>().promise);
  await changeCompanyProjects(["c"], workScreen);
  expect(rendered().includes("Item b")).toBe(false);
});

const boardWithWriter = () => ({
  people: [{ id: "writer", title: "Writer One" }],
  posts: [fixture.message],
  total: 1,
  nextOffset: null,
});

it("#240 recheck B2 keeps a refresh running while a message is inspected", async () => {
  fixture.boardSnapshot.mockResolvedValueOnce(boardWithWriter());
  await act(async () => {
    renderer = create(boardScreen());
  });
  const pending = deferredRead<ReturnType<typeof boardWithWriter>>();
  fixture.boardSnapshot.mockReturnValueOnce(pending.promise);
  await act(async () => renderer!.root.findByProps({ label: "Refresh" }).props.onPress());
  await openBoardMessage();
  expect(rendered().includes("Synthetic message")).toBe(true);

  await act(async () =>
    pending.resolve({
      ...boardWithWriter(),
      posts: [fixture.message, { ...fixture.message, id: "another-message" }],
      total: 2,
    }),
  );
  await act(() => renderer!.root.findByProps({ label: "All messages" }).props.onPress());
  expect(host("FlatList").props.data.map((row: typeof fixture.message) => row.id)).toEqual([
    fixture.message.id,
    "another-message",
  ]);
});

it("#240 recheck B3 disables retained message rows while disconnected", async () => {
  fixture.boardSnapshot.mockResolvedValueOnce(boardWithWriter());
  await act(async () => {
    renderer = create(boardScreen());
  });
  fixture.prepared = { _tag: "None", value: {} };
  await act(async () => renderer!.update(boardScreen()));

  const list = host("FlatList");
  expect(list.props.data).toHaveLength(1);
  expect(list.props.renderItem({ item: list.props.data[0] }).props.disabled).toBe(true);
});

it.each([
  [
    "D1 discards a pending message after picking another Board",
    () =>
      act(async () =>
        renderer!.root.findByProps({ title: "Project" }).props.onPressAction({
          nativeEvent: { event: "c" },
        }),
      ),
  ],
  [
    "D2 discards a pending message after its Board leaves the company",
    () => changeCompanyProjects(["c"], boardScreen),
  ],
] as const)("#240 %s", async (_name, changeBoard) => {
  const late = deferredRead<Awaited<ReturnType<typeof fixture.fetchBoardMessage>>>();
  fixture.fetchBoardMessage.mockReturnValueOnce(late.promise);
  await mountBoard();
  expect(fixture.fetchBoardMessage).toHaveBeenCalledWith(
    expect.objectContaining({ projectId: "b", messageId: fixture.message.id }),
  );

  await changeBoard();
  expect(fixture.boardRead.mock.lastCall).toEqual(["c"]);
  await act(async () => late.resolve({ message: fixture.message, replies: [] }));

  expect(renderer!.root.findAllByProps({ label: "All messages" })).toHaveLength(0);
  expect(host("FlatList").props.data).toHaveLength(1);
});

it("#240 D3 reports a failed message read and keeps the Board list", async () => {
  fixture.fetchBoardMessage.mockRejectedValueOnce(new Error("Synthetic read failure"));
  await mountBoard();

  expect(rendered().includes("Could not open this message. Refresh Board to retry.")).toBe(true);
  expect(host("FlatList").props.data).toEqual([fixture.message]);
});

it.each(["b5 departure", "b6 project pick"] as const)(
  "#240 recheck %s drops previous Board names while the next read is pending",
  async (change) => {
    fixture.boardSnapshot.mockResolvedValueOnce(boardWithWriter());
    await mountBoard();
    expect(rendered().includes("Writer One")).toBe(true);
    fixture.boardSnapshot.mockReturnValueOnce(deferredRead<never>().promise);
    if (change === "b5 departure") await changeCompanyProjects(["c"], boardScreen);
    else await pickBoardProject("c");

    expect(fixture.boardRead.mock.lastCall).toEqual(["c"]);
    expect(renderer!.root.findByProps({ title: "People" }).props.actions).toEqual([
      { id: "", title: "All people" },
    ]);
  },
);

it("#240 recheck b9 drops a departed project from the menu while disconnected", async () => {
  await act(async () => {
    renderer = create(boardScreen());
  });
  const options = () => renderer!.root.findByProps({ title: "Project" }).props.actions;
  expect(options()).toContainEqual({ id: "c", title: "Project c" });
  fixture.prepared = { _tag: "None", value: {} };
  await changeCompanyProjects(["b"], boardScreen);
  expect(options()).toEqual([{ id: "b", title: "Project b" }]);
});
